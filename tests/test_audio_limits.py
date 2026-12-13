"""Audio failures, quotas, access checks and offline learning (issue #24).

Pins the behaviour described in docs/AUDIO_PRIVACY.md. Every test here is hermetic:
non-loopback connections from Python are refused before the other fixtures here run, a local
``.env`` file and settings variables (in any letter case) are ignored, AWS variables are
cleared, and the database is always in-memory SQLite, whatever ``TEST_DATABASE_URL`` says.
"""

import logging
import os
import socket
import urllib.request
from base64 import b64encode
from contextlib import contextmanager
from io import BytesIO
from ipaddress import ip_address
from unittest.mock import Mock

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError, ReadTimeoutError
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app import interviews, listening, main, personal_data, pronunciation
from app import spoken as spoken_api
from app.config import Settings, get_settings
from app.db import get_database_dialect, get_db
from app.main import app
from app.models import Base, Card
from app.spoken import TranscriptionUnavailable, get_transcriber

LOCAL = "http://127.0.0.1"
REMOTE_PEER = ("203.0.113.7", 50000)
OPT_IN = {"Polly-Opt-In": "true"}
RECORD = {"Recording-Consent": "true", "Content-Type": "audio/webm"}
TRANSCRIPT = "A resolver caches a DNS answer until its time to live expires."
# pydantic-settings matches variable names case-insensitively, so clear them that way.
CLEARED_ENV = {name.lower() for name in Settings.model_fields} | {
    "aws_access_key_id",
    "aws_secret_access_key",
    "aws_session_token",
    "aws_profile",
    "aws_region",
    "aws_default_region",
}


def is_loopback(host: str) -> bool:
    try:
        return host == "localhost" or ip_address(host.split("%")[0]).is_loopback
    except ValueError:
        return False


@pytest.fixture(autouse=True)
def network_guard(monkeypatch):
    """Refuse non-loopback connections from Python for the whole test, fixtures included."""
    attempts = []
    connect = socket.socket.connect

    def loopback_only(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6) and not is_loopback(address[0]):
            attempts.append(address)
            raise OSError("network disabled for this test")
        return connect(sock, address)

    monkeypatch.setattr(socket.socket, "connect", loopback_only)
    return attempts


@pytest.fixture(autouse=True)
def hermetic_settings(network_guard, monkeypatch):
    for key in list(os.environ):
        if key.lower() in CLEARED_ENV:
            monkeypatch.delenv(key)
    monkeypatch.setitem(Settings.model_config, "env_file", None)
    monkeypatch.setenv("AWS_CONFIG_FILE", os.devnull)
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", os.devnull)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def db_engine(hermetic_settings):
    """In-memory SQLite only: this module never reads TEST_DATABASE_URL."""
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    try:
        yield engine
    finally:
        engine.dispose()


@pytest.fixture
def client(db_engine):
    def override_db():
        with Session(db_engine) as session:
            yield session

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_database_dialect] = lambda: "sqlite"
    try:
        with TestClient(app, base_url=LOCAL, client=("127.0.0.1", 50000)) as test_client:
            yield test_client
    finally:
        app.dependency_overrides.clear()


@pytest.fixture
def remote(client):
    """Same allowed Host as ``client``, so the peer address is the only difference."""
    return TestClient(app, base_url=LOCAL, client=REMOTE_PEER)


@pytest.fixture
def polly(hermetic_settings, monkeypatch):
    settings = Settings(
        _env_file=None, polly_enabled=True, polly_region="us-east-1", polly_voice_id="Joanna"
    )
    monkeypatch.setattr(listening, "get_settings", lambda: settings)
    monkeypatch.setattr(main, "listening_audio", listening.ListeningAudio())
    speech = Mock(side_effect=lambda **_: stream(b"mock-mp3"))
    monkeypatch.setattr(
        listening.boto3, "client", Mock(return_value=Mock(synthesize_speech=speech))
    )
    return speech


def stream(audio: bytes, content_type="audio/mpeg"):
    return {"AudioStream": BytesIO(audio), "ContentType": content_type}


def create_card(client, *, kind="listening", back=TRANSCRIPT, front="What does a resolver cache?"):
    deck_id = client.post("/decks", json={"name": "Audio limits"}).json()["id"]
    response = client.post(
        "/cards", json={"deck_id": deck_id, "kind": kind, "front": front, "back": back}
    )
    assert response.status_code == 201
    return response.json()


def create_drill(client, template="net-vpc"):
    deck_id = client.post("/decks", json={"name": "Spoken"}).json()["id"]
    return client.post(f"/templates/{template}/cards", json={"deck_id": deck_id}).json()


def test_module_ignores_env_file(tmp_path, monkeypatch):
    (tmp_path / ".env").write_text("GENERATOR_PROVIDER=typo\nPOLLY_ENABLED=true\n")
    monkeypatch.chdir(tmp_path)

    settings = get_settings()

    assert settings.generator_provider == "mock"
    assert settings.polly_enabled is False


@pytest.mark.parametrize(
    "failure",
    [
        pytest.param({"ContentType": "audio/mpeg"}, id="missing-stream"),
        pytest.param(stream(b"<html>", "text/html"), id="wrong-content-type"),
        pytest.param(stream(b""), id="empty-audio"),
        pytest.param(stream(b"x" * (listening.MAX_AUDIO_BYTES + 1)), id="oversized-audio"),
        pytest.param(ReadTimeoutError(endpoint_url="https://polly"), id="read-timeout"),
        pytest.param(EndpointConnectionError(endpoint_url="https://polly"), id="provider-down"),
        pytest.param(
            ClientError({"Error": {"Code": "ThrottlingException"}}, "SynthesizeSpeech"),
            id="provider-quota",
        ),
        pytest.param(OSError("connection reset"), id="socket-error"),
    ],
)
def test_failed_synthesis_falls_back_to_the_transcript(client, polly, failure):
    polly.side_effect = failure if isinstance(failure, Exception) else lambda **_: failure
    path = f"/study/{create_card(client)['id']}"

    response = client.post(f"{path}/audio", headers=OPT_IN)

    assert response.status_code == 503
    assert response.json() == {"detail": "Audio unavailable. Reveal for the transcript."}
    assert client.post(f"{path}/reveal").json()["back"] == TRANSCRIPT
    # The failure was not cached: the next request calls the provider again.
    polly.side_effect = lambda **_: stream(b"mock-mp3")
    assert client.post(f"{path}/audio", headers=OPT_IN).content == b"mock-mp3"
    assert polly.call_count == 2


def test_hourly_budget_is_shared_and_cache_hits_are_free(client, polly, monkeypatch):
    now = 0
    monkeypatch.setattr(listening, "monotonic", lambda: now)
    monkeypatch.setattr(listening, "SYNTHESIS_ATTEMPTS_PER_HOUR", 2)
    first = create_card(client)
    second = create_card(client, back="Routers forward packets between networks.")
    third = create_card(client, kind="sentence", back="Deploy the service.")

    for _ in range(3):
        assert client.post(f"/study/{first['id']}/audio", headers=OPT_IN).status_code == 200
    assert client.post(f"/study/{second['id']}/audio", headers=OPT_IN).status_code == 200
    assert polly.call_count == 2

    exhausted = client.post(f"/study/{third['id']}/pronunciation/audio", headers=OPT_IN)
    assert exhausted.status_code == 429
    assert exhausted.json() == {"detail": "Synthesis budget exhausted. Reveal for the transcript."}
    assert client.post(f"/study/{first['id']}/audio", headers=OPT_IN).status_code == 200

    now = 3600
    response = client.post(f"/study/{third['id']}/pronunciation/audio", headers=OPT_IN)
    assert response.status_code == 200
    assert polly.call_count == 3


def test_polly_cache_is_bounded_and_outlives_card_deletion(client, polly, monkeypatch):
    card = create_card(client)
    assert client.post(f"/study/{card['id']}/audio", headers=OPT_IN).status_code == 200
    assert client.delete(f"/cards/{card['id']}").status_code == 204
    assert client.delete(f"/personal-data/decks/{card['deck_id']}").status_code == 204

    # The entry is keyed by text, so another card with the same text reuses it.
    other = create_card(client)
    assert client.post(f"/study/{other['id']}/audio", headers=OPT_IN).status_code == 200
    assert polly.call_count == 1

    monkeypatch.setattr(listening, "CACHE_ENTRIES", 2)
    for text in ("one", "two"):
        main.listening_audio.get(text)
    assert len(main.listening_audio._cache) == 2
    main.listening_audio.get(TRANSCRIPT)
    assert polly.call_count == 4


def test_expired_polly_entry_is_never_served_and_is_purged_only_by_a_later_lookup(
    client, polly, monkeypatch
):
    """Pins the Polly cache row of docs/AUDIO_PRIVACY.md: 24 h is a logical expiry."""
    now = 0
    monkeypatch.setattr(listening, "monotonic", lambda: now)
    enabled = listening.get_settings
    first = f"/study/{create_card(client)['id']}/audio"
    second = f"/study/{create_card(client, back='Routers forward packets.')['id']}/audio"
    assert client.post(first, headers=OPT_IN).status_code == 200

    now = listening.CACHE_TTL_SECONDS
    # A request that never reaches the lookup (Polly disabled) leaves the bytes in RAM.
    monkeypatch.setattr(listening, "get_settings", lambda: Settings(_env_file=None))
    assert client.post(first, headers=OPT_IN).status_code == 503
    assert len(main.listening_audio._cache) == 1

    # The next lookup with Polly enabled and configured purges it before it could be served.
    monkeypatch.setattr(listening, "get_settings", enabled)
    assert client.post(second, headers=OPT_IN).status_code == 200
    assert len(main.listening_audio._cache) == 1
    assert polly.call_args.kwargs["Text"] == "Routers forward packets."
    assert client.post(first, headers=OPT_IN).status_code == 200
    assert polly.call_count == 3


def test_spoken_upload_limits(client):
    path = f"/study/{create_drill(client, 'net-dns')['id']}/spoken/recording"

    # A valid media type, so the missing consent header alone causes the 422.
    assert (
        client.post(path, content=b"clip", headers={"Content-Type": "audio/webm"}).status_code
        == 422
    )
    too_big = b"x" * (pronunciation.MAX_BYTES + 1)
    assert client.post(path, content=too_big, headers=RECORD).status_code == 413
    assert client.post(path, content=b"", headers=RECORD).status_code == 422
    video = {**RECORD, "Content-Type": "video/mp4"}
    assert client.post(path, content=b"clip", headers=video).status_code == 415
    assert client.get(path).status_code == 404
    exact = client.post(path, content=b"x" * pronunciation.MAX_BYTES, headers=RECORD)
    assert exact.status_code == 201
    assert exact.json()["expires_in_seconds"] == pronunciation.TTL == 3600


def test_recordings_expire_after_their_ttl(client, monkeypatch):
    timers = []

    class FakeTimer:
        def __init__(self, interval, function):
            self.interval, self.function, self.daemon = interval, function, False
            timers.append(self)

        def start(self):
            pass

        def cancel(self):
            pass

    monkeypatch.setattr(pronunciation, "Timer", FakeTimer)
    path = f"/study/{create_drill(client)['id']}/spoken/recording"
    assert client.post(path, content=b"clip", headers=RECORD).status_code == 201
    assert client.get(path).content == b"clip"

    assert [timer.interval for timer in timers] == [3600]
    timers[0].function()

    # The timer removes the bytes from the store itself, not only from replay.
    assert not main.spoken_recordings._clips
    assert client.get(path).status_code == 404


@pytest.mark.parametrize(
    "result",
    [TimeoutError("read timed out"), "x" * 5001, 42],
    ids=["timeout", "oversized-transcript", "non-text"],
)
def test_transcription_failure_falls_back_to_typed_text(client, result):
    class Transcriber:
        name = "fake"

        def transcribe(self, media_type, audio, before_send):
            before_send()
            if isinstance(result, Exception):
                raise result
            return result

    app.dependency_overrides[get_transcriber] = Transcriber
    path = f"/study/{create_drill(client)['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    headers = {"Transcription-Opt-In": "true", "If-Match": clip.headers["ETag"]}

    response = client.post(f"{path}/transcribe", headers=headers)

    assert response.status_code == 503
    assert response.json() == {"detail": "Transcription failed. Type your transcript instead."}
    typed = {
        "transcript": "Private subnets route through a NAT gateway.",
        "transcript_reviewed": True,
    }
    assert client.post(f"{path}/feedback", json=typed).status_code == 200


def test_transcription_can_send_a_take_replaced_after_capture(client):
    """Pins docs/AUDIO_PRIVACY.md#several-workers-and-replaced-takes, in one worker."""
    path = f"/study/{create_drill(client)['id']}/spoken"
    sent = []

    class Transcriber:
        name = "fake"

        def transcribe(self, media_type, audio, before_send):
            # Take 2 arrives after the API captured take 1 and before ``before_send``.
            assert client.post(f"{path}/recording", content=b"take-2", headers=RECORD).is_success
            before_send()
            sent.append(audio)
            return "Transcript of take one."

    app.dependency_overrides[get_transcriber] = Transcriber
    take_1 = client.post(f"{path}/recording", content=b"take-1", headers=RECORD)
    headers = {"Transcription-Opt-In": "true", "If-Match": take_1.headers["ETag"]}

    response = client.post(f"{path}/transcribe", headers=headers)

    assert response.status_code == 200
    assert response.json()["transcript"] == "Transcript of take one."
    assert sent == [b"take-1"]
    assert client.get(f"{path}/recording").content == b"take-2"


def test_route_checks_match_the_documented_groups(client, remote, monkeypatch):
    """Samples each group in docs/AUDIO_PRIVACY.md#access-controls from a non-loopback peer."""
    listen = create_card(client)["id"]
    spoken = f"/study/{create_drill(client)['id']}/spoken"
    sound = f"/study/{create_card(client, kind='sentence', back='Deploy it.')['id']}/pronunciation"
    compare = {"microphone_available": False, "spoken_transcript": "Deploy it."}
    reviewed = {"transcript": "A NAT gateway sits in a public subnet.", "transcript_reviewed": True}
    transcribe = {"Transcription-Opt-In": "true", "If-Match": '"x"'}
    loopback_only = [
        ("POST", f"/study/{listen}/audio", {"headers": OPT_IN}),
        ("POST", f"{sound}/audio", {"headers": OPT_IN}),
        ("POST", f"{sound}/recording", {"headers": RECORD, "content": b"clip"}),
        ("GET", f"{sound}/recording", {}),
        ("DELETE", f"{sound}/recording", {}),
        ("POST", f"{sound}/compare", {"json": compare}),
        ("POST", f"{spoken}/recording", {"headers": RECORD, "content": b"clip"}),
        ("GET", f"{spoken}/recording", {}),
        ("DELETE", f"{spoken}/recording", {}),
        ("POST", f"{spoken}/transcribe", {"headers": transcribe}),
        ("POST", f"{spoken}/feedback", {"json": reviewed}),
        ("GET", "/personal-data/export?include_recordings=true", {}),
        ("DELETE", f"/personal-data/recordings/{listen}", {}),
    ]
    for method, url, options in loopback_only:
        assert remote.request(method, url, **options).status_code == 403, url
        assert client.request(method, url, **options).status_code != 403, url

    # No check: these answer the remote peer.
    for url in ("/errors", f"/cards/{listen}", "/errors/export", "/personal-data/export"):
        assert remote.get(url).status_code == 200, url
    assert remote.post(f"/study/{listen}/reveal").status_code == 200

    # Interview check: refused from the remote peer until it is the trusted gateway.
    assert client.post("/interviews", json={"role": "cloud_support"}).status_code == 201
    interview_routes = ("/interviews", "/analytics/progress", "/personal-data/export")
    # Its Origin check compares the header only when it is present.
    for url in interview_routes:
        assert client.get(url).status_code == 200, url
        assert client.get(url, headers={"Origin": LOCAL}).status_code == 200, url
        assert client.get(url, headers={"Origin": "http://evil.test"}).status_code == 403, url
    for url in interview_routes:
        assert remote.get(url).status_code == 403, url
    monkeypatch.setattr(interviews, "compose_gateway", lambda: REMOTE_PEER[0])
    monkeypatch.setattr(main, "compose_gateway", lambda: REMOTE_PEER[0])
    for url in interview_routes:
        assert remote.get(url).status_code == 200, url
    # The plain loopback check has no gateway exception.
    for method, url, options in loopback_only:
        assert remote.request(method, url, **options).status_code == 403, url


def test_saved_transcript_is_readable_without_the_loopback_check(client, remote, monkeypatch):
    """Pins docs/AUDIO_PRIVACY.md#who-can-read-a-saved-transcript."""
    monkeypatch.setattr(main, "uses_local_postgres", lambda db: True)
    drill = create_drill(client)
    feedback = f"/study/{drill['id']}/spoken/feedback"
    spoken = "Private subnets reach the internet through a NAT gateway in a public subnet."
    payload = {
        "transcript": spoken,
        "transcript_reviewed": True,
        "save_error_draft": True,
        "consent": True,
    }

    assert remote.post(feedback, json=payload).status_code == 403
    saved = client.post(feedback, json=payload)
    assert saved.status_code == 200
    error_id = saved.json()["error_suggestion"]["error"]["id"]

    assert spoken in remote.get(f"/errors/{error_id}").json()["attempted"]
    assert any(spoken in row["attempted"] for row in remote.get("/errors").json())
    assert spoken in remote.get("/errors/export").json()["items"][0]["attempted"]
    assert (
        spoken in remote.get("/personal-data/export").json()["data"]["error_logs"][0]["attempted"]
    )

    approved = client.post(f"/errors/{error_id}/approve", json={"deck_id": drill["deck_id"]})
    assert approved.status_code == 201
    card_id = approved.json()["card"]["id"]
    assert spoken in remote.get(f"/cards/{card_id}").json()["front"]

    # A plain delete keeps the approved card; delete_card=true removes it.
    assert client.delete(f"/errors/{error_id}").status_code == 204
    assert spoken in remote.get(f"/cards/{card_id}").json()["front"]
    again = client.post(feedback, json=payload).json()["error_suggestion"]["error"]["id"]
    second = client.post(f"/errors/{again}/approve", json={"deck_id": drill["deck_id"]})
    second_card = second.json()["card"]["id"]
    assert client.delete(f"/errors/{again}", params={"delete_card": "true"}).status_code == 204
    assert remote.get(f"/cards/{second_card}").status_code == 404


@pytest.fixture
def offline(network_guard, monkeypatch):
    """No cloud clients may be created; non-loopback connections are already refused."""
    monkeypatch.setattr(main, "listening_audio", listening.ListeningAudio())

    def no_cloud(*args, **kwargs):
        network_guard.append(args)
        raise AssertionError("no cloud client may be created")

    monkeypatch.setattr(listening.boto3, "client", no_cloud)
    monkeypatch.setattr(urllib.request, "urlopen", no_cloud)
    return network_guard


def test_text_learning_works_without_audio_or_cloud_credentials(client, offline):
    settings = get_settings()
    assert settings.generator_provider == "mock"
    assert settings.polly_enabled is False
    assert settings.generator_api_key is None

    deck_id = client.post("/decks", json={"name": "Offline"}).json()["id"]
    manual = client.post(
        "/cards", json={"deck_id": deck_id, "front": "What is DNS?", "back": "Name resolution."}
    ).json()
    listen = client.post(
        "/cards",
        json={"deck_id": deck_id, "kind": "listening", "front": "Listen", "back": TRANSCRIPT},
    ).json()
    drill = client.post("/templates/star-troubleshooting/cards", json={"deck_id": deck_id}).json()
    drafts = client.post(
        "/cards/generate",
        json={"deck_id": deck_id, "text": "AWS Linux troubleshooting support role", "max_cards": 2},
    )
    assert drafts.status_code == 200
    assert len(drafts.json()) == 2

    # Audio is unavailable, and each audio card keeps a text path.
    assert client.post(f"/study/{listen['id']}/audio", headers=OPT_IN).status_code == 503
    assert client.post(f"/study/{listen['id']}/reveal").json()["back"] == TRANSCRIPT
    # No clip is ever uploaded: transcription answers 503 before looking for one, and
    # typed feedback needs no recording.
    spoken = f"/study/{drill['id']}/spoken"
    assert client.get(f"{spoken}/recording").status_code == 404
    transcribe = {"Transcription-Opt-In": "true", "If-Match": '"never-uploaded"'}
    unavailable = client.post(f"{spoken}/transcribe", headers=transcribe)
    assert unavailable.status_code == 503
    assert unavailable.json() == {
        "detail": "Transcription unavailable. Type your transcript instead."
    }
    typed = "Situation: the API failed. Task: restore it. Action: I rolled back. Result: it worked."
    feedback = client.post(
        f"{spoken}/feedback", json={"transcript": typed, "transcript_reviewed": True}
    )
    assert feedback.status_code == 200
    assert feedback.json()["feedback"]
    compare = client.post(
        f"/study/{manual['id']}/pronunciation/compare",
        json={"microphone_available": False, "spoken_transcript": "Name resolution"},
    )
    assert compare.json()["recording_status"] == "microphone_denied_fallback"

    graded = set()
    while (prompt := client.get("/study/next", params={"deck_id": deck_id})).status_code == 200:
        card_id = prompt.json()["card_id"]
        assert card_id not in graded
        assert client.post(f"/study/{card_id}/reveal").status_code == 200
        assert client.post(f"/study/{card_id}/grade", json={"quality": 4}).status_code == 201
        graded.add(card_id)
    assert graded == {manual["id"], listen["id"], drill["id"]}

    session = client.post("/interviews", json={"role": "cloud_support"}).json()
    answer = client.post(
        f"/interviews/{session['id']}/turns/{session['turns'][0]['id']}/answer",
        json={"answer": "I checked the security group and the route table.", "consent": True},
    )
    assert answer.status_code == 200
    assert client.get("/personal-data/export").status_code == 200
    with_audio = client.get("/personal-data/export?include_recordings=true")
    assert with_audio.json()["data"]["recordings"] == []
    assert offline == []
    with pytest.raises(OSError, match="network disabled"):
        socket.create_connection(("192.0.2.1", 443), timeout=1)


def revisions(db_engine, card_id):
    with Session(db_engine) as db:
        card = db.get(Card, card_id)
        return card.pronunciation_revision, card.spoken_revision


@pytest.mark.parametrize(
    ("changes", "rotated"),
    [
        ({"explanation": "Mention route tables."}, set()),
        ({"accepted_answers": ["An isolated virtual network."]}, set()),
        ({"source_label": "manual"}, set()),
        ({"front": "Explain a VPC in one minute."}, {"spoken"}),
        ({"back": "A VPC is an isolated virtual network."}, {"pronunciation", "spoken"}),
        ({"kind": "behavioral"}, {"pronunciation", "spoken"}),
        ({"deck": True}, {"pronunciation", "spoken"}),
    ],
    ids=["explanation", "accepted-answers", "source-label", "front", "back", "kind", "deck"],
)
def test_card_edit_invalidates_only_the_clips_whose_revision_it_rotates(
    client, db_engine, changes, rotated
):
    """Pins docs/AUDIO_PRIVACY.md#card-edits for the worker that holds both clips.

    `PUT /cards/{id}` rotates the pronunciation revision when the deck, kind or back
    changes, and the spoken revision when any of those or the front changes. Any other
    edit keeps both clips available for replay, transcription and export in this worker.
    """

    class Transcriber:
        name = "fake"

        def transcribe(self, media_type, audio, before_send):
            before_send()
            return "Transcript of the kept take."

    app.dependency_overrides[get_transcriber] = Transcriber
    card = create_drill(client)
    path = f"/study/{card['id']}"
    spoken = client.post(f"{path}/spoken/recording", content=b"answer", headers=RECORD)
    assert spoken.status_code == 201
    accent = client.post(f"{path}/pronunciation/recording", content=b"accent", headers=RECORD)
    assert accent.status_code == 201
    before = dict(zip(("pronunciation", "spoken"), revisions(db_engine, card["id"]), strict=True))
    if changes.pop("deck", False):
        changes["deck_id"] = client.post("/decks", json={"name": "Moved"}).json()["id"]
    fields = "deck_id front back kind source_label accepted_answers explanation".split()
    payload = {**{name: card[name] for name in fields}, **changes}

    assert client.put(f"/cards/{card['id']}", json=payload).status_code == 200

    after = dict(zip(("pronunciation", "spoken"), revisions(db_engine, card["id"]), strict=True))
    assert {kind for kind in before if before[kind] != after[kind]} == rotated
    # A worker that never ran the edit's cleanup still holds the old clips.
    pronunciation.recordings.put((card["id"], before["pronunciation"]), "audio/webm", b"accent")
    pronunciation.spoken_recordings.put((card["id"], before["spoken"]), "audio/webm", b"answer")

    exported = client.get("/personal-data/export?include_recordings=true").json()
    kinds = {entry.get("kind", "pronunciation") for entry in exported["data"]["recordings"]}
    assert kinds == {"pronunciation", "spoken"} - rotated
    transcribe = {"Transcription-Opt-In": "true", "If-Match": spoken.headers["ETag"]}
    transcribed = client.post(f"{path}/spoken/transcribe", headers=transcribe)
    replayed = client.get(f"{path}/spoken/recording")
    if "spoken" in rotated:
        assert replayed.status_code in {404, 409}
        assert transcribed.status_code in {404, 409}
    else:
        assert replayed.content == b"answer"
        assert transcribed.json()["transcript"] == "Transcript of the kept take."
    replayed = client.get(f"{path}/pronunciation/recording")
    if "pronunciation" in rotated:
        assert replayed.status_code in {404, 409}
    else:
        assert replayed.content == b"accent"


class Worker:
    """One API process: its own in-memory clip stores, sharing the database with the others."""

    def __init__(self):
        self.recordings = pronunciation.RecordingStore()
        self.spoken = pronunciation.RecordingStore()


@contextmanager
def serving(worker):
    """Handle the requests inside this block as ``worker`` would."""
    targets = [
        (main, "recordings", worker.recordings),
        (main, "spoken_recordings", worker.spoken),
        (main.CurrentPronunciationClip, "store", worker.recordings),
        (main.CurrentSpokenClip, "store", worker.spoken),
        (spoken_api, "spoken_recordings", worker.spoken),
        (personal_data, "recordings", worker.recordings),
        (personal_data, "spoken_recordings", worker.spoken),
    ]
    saved = [(target, name, getattr(target, name)) for target, name, _ in targets]
    for target, name, value in targets:
        setattr(target, name, value)
    try:
        yield
    finally:
        for target, name, value in saved:
            setattr(target, name, value)


def recording_transcriber(sent, during=None):
    class Transcriber:
        name = "fake"

        def transcribe(self, media_type, audio, before_send):
            before_send()
            sent.append(audio)
            if during is not None:
                during()
            return "Transcript of the sent take."

    app.dependency_overrides[get_transcriber] = Transcriber


def exported_clips(client):
    export = client.get("/personal-data/export?include_recordings=true")
    assert export.status_code == 200
    return {
        (entry.get("kind", "pronunciation"), entry["audio_base64"])
        for entry in export.json()["data"]["recordings"]
    }


def encoded(audio: bytes) -> str:
    return b64encode(audio).decode("ascii")


def test_worker_with_an_older_take_still_serves_exports_and_transcribes_it(client):
    """Pins docs/AUDIO_PRIVACY.md#several-workers-and-replaced-takes (another worker)."""
    a, b, c = Worker(), Worker(), Worker()
    sent = []
    recording_transcriber(sent)
    path = f"/study/{create_drill(client)['id']}/spoken"
    with serving(a):
        take_1 = client.post(f"{path}/recording", content=b"take-1", headers=RECORD)
    with serving(b):
        take_2 = client.post(f"{path}/recording", content=b"take-2", headers=RECORD)
        assert client.get(f"{path}/recording").content == b"take-2"

    with serving(a):
        replay = client.get(f"{path}/recording")
        assert replay.content == b"take-1"
        assert replay.headers["ETag"] == take_1.headers["ETag"]
        assert exported_clips(client) == {("spoken", encoded(b"take-1"))}
        newer = {"Transcription-Opt-In": "true", "If-Match": take_2.headers["ETag"]}
        assert client.post(f"{path}/transcribe", headers=newer).status_code == 412
        older = {"Transcription-Opt-In": "true", "If-Match": take_1.headers["ETag"]}
        assert client.post(f"{path}/transcribe", headers=older).status_code == 200
    assert sent == [b"take-1"]

    # A worker without a clip answers 404 before it looks at If-Match (no 428).
    with serving(c):
        assert client.get(f"{path}/recording").status_code == 404
        no_match = {"Transcription-Opt-In": "true"}
        assert client.post(f"{path}/transcribe", headers=no_match).status_code == 404
        assert exported_clips(client) == set()
    assert sent == [b"take-1"]


def test_non_rotating_edit_keeps_clips_only_on_the_worker_that_holds_them(client):
    """Pins docs/AUDIO_PRIVACY.md#card-edits across workers."""
    a, b = Worker(), Worker()
    card = create_drill(client)
    path = f"/study/{card['id']}"
    with serving(a):
        for kind, audio in (("spoken", b"answer"), ("pronunciation", b"accent")):
            uploaded = client.post(f"{path}/{kind}/recording", content=audio, headers=RECORD)
            assert uploaded.status_code == 201
    fields = "deck_id front back kind source_label accepted_answers explanation".split()
    payload = {**{name: card[name] for name in fields}, "explanation": "Mention route tables."}

    with serving(b):
        assert client.put(f"/cards/{card['id']}", json=payload).status_code == 200
        assert client.get(f"{path}/spoken/recording").status_code == 404
        assert client.get(f"{path}/pronunciation/recording").status_code == 404
        assert exported_clips(client) == set()
    with serving(a):
        assert client.get(f"{path}/spoken/recording").content == b"answer"
        assert client.get(f"{path}/pronunciation/recording").content == b"accent"
        assert exported_clips(client) == {
            ("spoken", encoded(b"answer")),
            ("pronunciation", encoded(b"accent")),
        }


@pytest.mark.parametrize(
    ("change", "status"),
    [
        ("delete-spoken-recording", 204),
        ("erase-recordings", 404),
        ("rotating-edit", 200),
        ("delete-card", 204),
    ],
)
def test_change_in_another_worker_refuses_the_clip_but_leaves_its_bytes(
    client, db_engine, change, status
):
    """Pins docs/AUDIO_PRIVACY.md#several-workers-and-replaced-takes (deletion)."""
    a, b = Worker(), Worker()
    card = create_drill(client)
    path = f"/study/{card['id']}/spoken"
    with serving(a):
        uploaded = client.post(f"{path}/recording", content=b"answer", headers=RECORD)
        assert uploaded.status_code == 201
    key = (card["id"], revisions(db_engine, card["id"])[1])
    fields = "deck_id front back kind source_label accepted_answers explanation".split()
    requests = {
        "delete-spoken-recording": lambda: client.delete(f"{path}/recording"),
        "erase-recordings": lambda: client.delete(f"/personal-data/recordings/{card['id']}"),
        "rotating-edit": lambda: client.put(
            f"/cards/{card['id']}",
            json={**{name: card[name] for name in fields}, "front": "Explain a VPC briefly."},
        ),
        "delete-card": lambda: client.delete(f"/cards/{card['id']}"),
    }

    with serving(b):
        assert requests[change]().status_code == status

    with serving(a):
        assert client.get(f"{path}/recording").status_code == 404
        assert exported_clips(client) == set()
    # Worker A never ran the cleanup: its copy stays until expiry, eviction or restart.
    assert a.spoken.snapshot({key}) == {key: ("audio/webm", b"answer")}


@pytest.mark.parametrize("worker", ["same", "other"])
@pytest.mark.parametrize(
    ("changes", "status"),
    [({"explanation": "Mention route tables."}, 200), ({"front": "Explain a VPC."}, 409)],
    ids=["non-rotating", "rotating"],
)
def test_edit_while_the_transcriber_runs(client, worker, changes, status):
    """Pins the transcription rows of docs/AUDIO_PRIVACY.md#several-workers-and-replaced-takes."""
    a, b = Worker(), Worker()
    card = create_drill(client)
    path = f"/study/{card['id']}/spoken"
    fields = "deck_id front back kind source_label accepted_answers explanation".split()
    payload = {**{name: card[name] for name in fields}, **changes}

    def edit():
        with serving(a if worker == "same" else b):
            assert client.put(f"/cards/{card['id']}", json=payload).status_code == 200

    sent = []
    recording_transcriber(sent, during=edit)
    with serving(a):
        clip = client.post(f"{path}/recording", content=b"answer", headers=RECORD)
        headers = {"Transcription-Opt-In": "true", "If-Match": clip.headers["ETag"]}
        response = client.post(f"{path}/transcribe", headers=headers)

    assert response.status_code == status
    assert sent == [b"answer"]
    assert ("Transcript of the sent take." in response.text) is (status == 200)


@pytest.mark.parametrize("change", ["delete-card", "rotating-edit", "erase-recordings"])
@pytest.mark.parametrize(
    ("moment", "status", "provider_gets_audio"),
    [
        ("before-request", 404, False),
        ("before-send", 404, False),
        ("after-send", 409, True),
        ("after-send-then-provider-fails", 503, True),
    ],
)
def test_change_in_another_worker_around_before_send(
    client, change, moment, status, provider_gets_audio
):
    """Pins the transcription rows of docs/AUDIO_PRIVACY.md#several-workers-and-replaced-takes.

    Worker A holds the clip and serves the transcription; worker B commits the change.
    """
    a, b = Worker(), Worker()
    card = create_drill(client)
    path = f"/study/{card['id']}/spoken"
    fields = "deck_id front back kind source_label accepted_answers explanation".split()
    requests = {
        "delete-card": lambda: client.delete(f"/cards/{card['id']}"),
        "rotating-edit": lambda: client.put(
            f"/cards/{card['id']}",
            json={**{name: card[name] for name in fields}, "front": "Explain a VPC briefly."},
        ),
        # B holds neither clip, so the erase answers 404 after rotating both revisions.
        "erase-recordings": lambda: client.delete(f"/personal-data/recordings/{card['id']}"),
    }

    def change_in_b():
        with serving(b):
            assert requests[change]().status_code in {200, 204, 404}

    sent = []

    class Transcriber:
        name = "fake"

        def transcribe(self, media_type, audio, before_send):
            if moment == "before-send":
                change_in_b()
            before_send()
            sent.append(audio)  # First byte written: the provider has the audio.
            if moment.startswith("after-send"):
                change_in_b()
            if moment == "after-send-then-provider-fails":
                raise TranscriptionUnavailable
            return "Transcript of the sent take."

    app.dependency_overrides[get_transcriber] = Transcriber
    with serving(a):
        clip = client.post(f"{path}/recording", content=b"answer", headers=RECORD)
        if moment == "before-request":
            change_in_b()
        headers = {"Transcription-Opt-In": "true", "If-Match": clip.headers["ETag"]}
        response = client.post(f"{path}/transcribe", headers=headers)

    assert response.status_code == status
    assert sent == ([b"answer"] if provider_gets_audio else [])
    assert "Transcript of the sent take." not in response.text
    assert "cache-control" not in response.headers


def test_application_logs_carry_no_audio_or_transcript(client, caplog):
    caplog.set_level(logging.DEBUG)
    path = f"/study/{create_drill(client)['id']}/spoken"
    clip = b"private-voice-bytes"
    typed = "My private spoken answer about the NAT gateway."

    assert client.post(f"{path}/recording", content=clip, headers=RECORD).status_code == 201
    assert client.get(f"{path}/recording").content == clip
    reviewed = {"transcript": typed, "transcript_reviewed": True}
    assert client.post(f"{path}/feedback", json=reviewed).status_code == 200
    assert exported_clips(client) == {("spoken", encoded(clip))}

    assert clip.decode() not in caplog.text
    assert encoded(clip) not in caplog.text
    assert typed not in caplog.text


def test_audio_responses_send_no_store(client, polly):
    """Pins the caching-headers row of docs/AUDIO_PRIVACY.md."""
    sent = []
    recording_transcriber(sent)
    listen = create_card(client)["id"]
    path = f"/study/{create_drill(client)['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"answer", headers=RECORD)
    transcribe = {"Transcription-Opt-In": "true", "If-Match": clip.headers["ETag"]}
    reviewed = {"transcript": "A NAT gateway sits in a public subnet.", "transcript_reviewed": True}
    responses = [
        client.post(f"/study/{listen}/audio", headers=OPT_IN),
        client.get(f"{path}/recording"),
        client.post(f"{path}/transcribe", headers=transcribe),
        client.post(f"{path}/feedback", json=reviewed),
        client.get("/personal-data/export"),
        client.get("/personal-data/export?include_recordings=true"),
    ]
    for response in responses:
        assert response.status_code == 200, response.url
        assert response.headers["Cache-Control"] == "no-store", response.url
    for url in ("/errors/export", f"/cards/{listen}"):
        response = client.get(url)
        assert response.status_code == 200
        assert "cache-control" not in response.headers, url


def test_no_store_is_only_on_the_documented_responses(client, remote):
    """Pins the caching-headers row of docs/AUDIO_PRIVACY.md for error responses."""
    listen = create_card(client)["id"]
    path = f"/study/{create_drill(client)['id']}/spoken"
    rejected = "My private spoken answer. " + "x" * 5000

    # Validation runs before the endpoint sets the header and echoes the rejected text.
    invalid = client.post(
        f"{path}/feedback", json={"transcript": rejected, "transcript_reviewed": True}
    )
    assert invalid.status_code == 422
    assert invalid.json()["detail"][0]["input"] == rejected
    assert "cache-control" not in invalid.headers

    errors = [
        remote.post(f"{path}/feedback", json={"transcript": "Hi.", "transcript_reviewed": True}),
        client.post(f"/study/{listen}/audio", headers=OPT_IN),  # Polly disabled: 503.
        client.post(f"{path}/transcribe", headers={"Transcription-Opt-In": "true"}),  # 503.
        remote.get(f"{path}/recording"),
        remote.get("/personal-data/export?include_recordings=true"),
    ]
    assert [response.status_code for response in errors] == [403, 503, 503, 403, 403]
    for response in errors:
        assert "cache-control" not in response.headers, response.url

    # Replay's final recheck answers with no-store even when it finds no clip.
    missing = client.get(f"{path}/recording")
    assert missing.status_code == 404
    assert missing.headers["Cache-Control"] == "no-store"
