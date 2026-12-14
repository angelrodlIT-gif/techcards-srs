"""Audio failures, quotas, access checks and text-only learning (issue #24).

Pins the statements in docs/AUDIO_PRIVACY.md. Every test is hermetic: non-loopback
connections from Python are refused before any other fixture here runs, ``.env`` and
settings variables (in any letter case) are ignored, AWS variables are cleared, and the
database is always in-memory SQLite: this module never reads ``TEST_DATABASE_URL``.
"""

import logging
import os
import socket
import sqlite3
import urllib.request
from base64 import b64encode
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from io import BytesIO
from ipaddress import ip_address
from unittest.mock import Mock

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError, ReadTimeoutError
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app import interviews, listening, main, models, personal_data, pronunciation
from app import spoken as spoken_api
from app.config import Settings, get_settings
from app.db import get_database_dialect, get_db
from app.main import app
from app.models import Base, Card, ErrorLog
from app.spoken import get_transcriber

LOCAL = "http://127.0.0.1"
FIXED_NOW = datetime(2026, 3, 2, 23, 59, 59, tzinfo=UTC)
REMOTE_PEER = ("203.0.113.7", 50000)
OPT_IN = {"Polly-Opt-In": "true"}
RECORD = {"Recording-Consent": "true", "Content-Type": "audio/webm"}
TRANSCRIPT = "A resolver caches a DNS answer until its time to live expires."
FIELDS = "deck_id front back kind source_label accepted_answers explanation".split()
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
def fixed_clock(monkeypatch):
    """Freeze wall-clock reads across the module so no test depends on the real date."""
    current = [FIXED_NOW]

    class FixedDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return current[0] if tz is None else current[0].astimezone(tz)

    for module in (models, main, interviews):
        monkeypatch.setattr(module, "datetime", FixedDateTime)
    monkeypatch.setattr(main, "utc_now", lambda: current[0])
    return current


@pytest.fixture(autouse=True)
def hermetic_settings(network_guard, fixed_clock, monkeypatch):
    for key in list(os.environ):
        if key.lower() in CLEARED_ENV:
            monkeypatch.delenv(key)
    monkeypatch.setitem(Settings.model_config, "env_file", None)
    monkeypatch.setenv("AWS_CONFIG_FILE", os.devnull)
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", os.devnull)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def local_engine():
    """In-memory SQLite, whatever TEST_DATABASE_URL says."""
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys=ON")

    return engine


@pytest.fixture
def db_engine(hermetic_settings):
    engine = local_engine()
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
    """Same Host as ``client``, so the peer address is the only difference."""
    return TestClient(app, base_url=LOCAL, client=REMOTE_PEER)


def stream(audio: bytes, content_type="audio/mpeg"):
    return {"AudioStream": BytesIO(audio), "ContentType": content_type}


@pytest.fixture
def polly(hermetic_settings, monkeypatch):
    settings = Settings(
        _env_file=None, polly_enabled=True, polly_region="us-east-1", polly_voice_id="Joanna"
    )
    monkeypatch.setattr(listening, "get_settings", lambda: settings)
    monkeypatch.setattr(main, "listening_audio", listening.ListeningAudio())
    speech = Mock(side_effect=lambda **_: stream(b"mock-mp3"))
    aws_client = Mock(return_value=Mock(synthesize_speech=speech))
    monkeypatch.setattr(listening.boto3, "client", aws_client)
    speech.aws_client = aws_client
    return speech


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


def use_transcriber(sent, during=None, text="Transcript of the sent take."):
    class Transcriber:
        name = "fake"

        def transcribe(self, media_type, audio, before_send):
            if during is not None:
                during()
            before_send()
            sent.append(audio)  # First byte written: the provider has the audio.
            return text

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


def test_module_ignores_env_file_and_test_database_url(tmp_path, monkeypatch):
    (tmp_path / ".env").write_text("GENERATOR_PROVIDER=typo\nPOLLY_ENABLED=true\n")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TEST_DATABASE_URL", "postgresql://u:p@127.0.0.1/db?host=remote.example")

    settings = get_settings()

    assert settings.generator_provider == "mock"
    assert settings.polly_enabled is False
    assert str(local_engine().url) == "sqlite://"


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


def test_failed_synthesis_counts_against_the_budget(client, polly, monkeypatch):
    monkeypatch.setattr(listening, "monotonic", lambda: 0)
    monkeypatch.setattr(listening, "SYNTHESIS_ATTEMPTS_PER_HOUR", 2)
    first = f"/study/{create_card(client)['id']}/audio"
    second = f"/study/{create_card(client, back='Routers forward packets.')['id']}/audio"

    polly.side_effect = OSError("down")
    assert client.post(first, headers=OPT_IN).status_code == 503
    polly.side_effect = lambda **_: stream(b"mock-mp3")
    assert client.post(first, headers=OPT_IN).status_code == 200

    # One failed and one successful attempt used the whole budget of two.
    assert client.post(second, headers=OPT_IN).status_code == 429
    assert polly.call_count == 2


def test_polly_cache_is_bounded_and_outlives_card_deletion(client, polly, monkeypatch):
    card = create_card(client)
    assert client.post(f"/study/{card['id']}/audio", headers=OPT_IN).status_code == 200
    assert polly.aws_client.call_count == 1
    assert client.delete(f"/cards/{card['id']}").status_code == 204
    assert client.delete(f"/personal-data/decks/{card['deck_id']}").status_code == 204

    # The entry is keyed by text, so another card with the same text reuses it, and the
    # cache hit creates no AWS client.
    other = create_card(client)
    assert client.post(f"/study/{other['id']}/audio", headers=OPT_IN).content == b"mock-mp3"
    assert polly.call_count == 1
    assert polly.aws_client.call_count == 1

    monkeypatch.setattr(listening, "CACHE_ENTRIES", 2)
    for text in ("one", "two"):
        main.listening_audio.get(text)
    assert len(main.listening_audio._cache) == 2
    main.listening_audio.get(TRANSCRIPT)
    assert polly.call_count == 4


def test_expired_polly_entry_is_never_served_and_is_purged_only_by_a_later_lookup(
    client, polly, monkeypatch
):
    now = 0
    monkeypatch.setattr(listening, "monotonic", lambda: now)
    enabled = listening.get_settings
    first = f"/study/{create_card(client)['id']}/audio"
    second = f"/study/{create_card(client, back='Routers forward packets.')['id']}/audio"
    assert client.post(first, headers=OPT_IN).status_code == 200

    now = listening.CACHE_TTL_SECONDS
    # A request that never reaches the lookup (Polly disabled) leaves the bytes cached.
    monkeypatch.setattr(listening, "get_settings", lambda: Settings(_env_file=None))
    assert client.post(first, headers=OPT_IN).status_code == 503
    assert len(main.listening_audio._cache) == 1

    # The next lookup with Polly enabled and configured purges it, and it is never served.
    monkeypatch.setattr(listening, "get_settings", enabled)
    assert client.post(second, headers=OPT_IN).status_code == 200
    assert len(main.listening_audio._cache) == 1
    assert polly.call_args.kwargs["Text"] == "Routers forward packets."
    assert client.post(first, headers=OPT_IN).status_code == 200
    assert polly.call_count == 3


@pytest.mark.parametrize(
    ("kind", "route", "reader"),
    [
        ("listening", "audio", "require"),
        ("sentence", "pronunciation/audio", "pronunciation_card"),
    ],
)
@pytest.mark.parametrize("change", ["delete-card", "edit-back"])
def test_polly_request_in_flight_completes_with_the_text_it_read(
    client, db_engine, polly, monkeypatch, kind, route, reader, change
):
    card = create_card(client, kind=kind)
    new_back = "Routers forward packets."
    edited = {**{name: card[name] for name in FIELDS}, "back": new_back}
    changes = {
        "delete-card": lambda: client.delete(f"/cards/{card['id']}"),
        "edit-back": lambda: client.put(f"/cards/{card['id']}", json=edited),
    }
    events = []
    committed = False
    original_reader = getattr(main, reader)

    def read_then_commit(*args, **kwargs):
        nonlocal committed
        result = original_reader(*args, **kwargs)
        # Commit the change after the audio route reads the card and before Polly is called.
        if not committed and isinstance(result, Card) and result.id == card["id"]:
            committed = True
            events.append("card-read")
            assert changes[change]().status_code in {200, 204}
            with Session(db_engine) as verify_db:
                row = verify_db.get(Card, card["id"])
                if change == "delete-card":
                    assert row is None
                else:
                    assert row is not None and row.back == new_back
            events.append("change-committed")
        return result

    def synthesize_after_commit(**request):
        assert events == ["card-read", "change-committed"]
        assert request["Text"] == TRANSCRIPT
        events.append("polly-called")
        return stream(b"old-text-mp3")

    monkeypatch.setattr(main, reader, read_then_commit)
    polly.side_effect = synthesize_after_commit

    response = client.post(f"/study/{card['id']}/{route}", headers=OPT_IN)

    assert events == ["card-read", "change-committed", "polly-called"]
    assert response.status_code == 200
    assert response.content == b"old-text-mp3"
    assert polly.call_args.kwargs["Text"] == TRANSCRIPT


def test_spoken_upload_limits(client):
    path = f"/study/{create_drill(client, 'net-dns')['id']}/spoken/recording"

    # A valid media type, so the missing consent header alone causes the 422.
    no_consent = client.post(path, content=b"clip", headers={"Content-Type": "audio/webm"})
    assert no_consent.status_code == 422
    too_big = b"x" * (pronunciation.MAX_BYTES + 1)
    assert client.post(path, content=too_big, headers=RECORD).status_code == 413
    assert client.post(path, content=b"", headers=RECORD).status_code == 422
    video = {**RECORD, "Content-Type": "video/mp4"}
    assert client.post(path, content=b"clip", headers=video).status_code == 415
    assert client.get(path).status_code == 404
    exact = client.post(path, content=b"x" * pronunciation.MAX_BYTES, headers=RECORD)
    assert exact.status_code == 201
    assert exact.json()["expires_in_seconds"] == pronunciation.TTL == 3600


@pytest.fixture
def timers(monkeypatch):
    started = []

    class FakeTimer:
        def __init__(self, interval, function):
            self.interval, self.function, self.daemon = interval, function, False
            started.append(self)

        def start(self):
            pass

        def cancel(self):
            pass

    monkeypatch.setattr(pronunciation, "Timer", FakeTimer)
    return started


def test_recordings_expire_after_their_ttl(client, timers):
    path = f"/study/{create_drill(client)['id']}/spoken/recording"
    assert client.post(path, content=b"clip", headers=RECORD).status_code == 201
    assert client.get(path).content == b"clip"

    assert [timer.interval for timer in timers] == [3600]
    timers[0].function()

    # The timer removes the entry from the store itself, not only from replay.
    assert not main.spoken_recordings._clips
    assert client.get(path).status_code == 404


def test_clip_captured_before_expiry_still_reaches_the_transcriber(client, timers):
    path = f"/study/{create_drill(client)['id']}/spoken"
    sent = []
    # The 1-hour timer fires after the API captured the clip and before ``before_send``.
    use_transcriber(sent, during=lambda: timers[0].function())
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    headers = {"Transcription-Opt-In": "true", "If-Match": clip.headers["ETag"]}

    response = client.post(f"{path}/transcribe", headers=headers)

    assert response.status_code == 200
    assert sent == [b"clip"]
    assert not main.spoken_recordings._clips
    assert client.get(f"{path}/recording").status_code == 404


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


def test_audio_routes_refuse_a_non_loopback_peer(client, remote, monkeypatch):
    listen = create_card(client)["id"]
    spoken = f"/study/{create_drill(client)['id']}/spoken"
    sound = f"/study/{create_card(client, kind='sentence', back='Deploy it.')['id']}/pronunciation"
    compare = {"microphone_available": False, "spoken_transcript": "Deploy it."}
    reviewed = {"transcript": "A NAT gateway sits in a public subnet.", "transcript_reviewed": True}
    transcribe = {"Transcription-Opt-In": "true", "If-Match": '"x"'}
    audio_routes = [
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
    for method, url, options in audio_routes:
        assert remote.request(method, url, **options).status_code == 403, url
        assert client.request(method, url, **options).status_code != 403, url

    # No Compose gateway exception: trusting the remote peer as the gateway changes nothing.
    monkeypatch.setattr(interviews, "compose_gateway", lambda: REMOTE_PEER[0])
    monkeypatch.setattr(main, "compose_gateway", lambda: REMOTE_PEER[0])
    assert remote.get("/analytics/progress").status_code == 200
    for method, url, options in audio_routes:
        assert remote.request(method, url, **options).status_code == 403, url


def test_saved_transcript_is_readable_without_the_loopback_check(
    client, remote, polly, monkeypatch
):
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

    error = remote.get(f"/errors/{error_id}").json()
    assert error["attempted"] == f"Prompt: {drill['front']}\nAnswer: {spoken}"
    assert "NAT gateway" in error["corrected"]
    assert any(spoken in row["attempted"] for row in remote.get("/errors").json())
    assert spoken in remote.get("/errors/export").json()["items"][0]["attempted"]
    assert any(
        spoken in row["attempted"]
        for row in client.get("/personal-data/export").json()["data"]["error_logs"]
    )

    approved = client.post(f"/errors/{error_id}/approve", json={"deck_id": drill["deck_id"]})
    assert approved.status_code == 201
    card = remote.get(f"/cards/{approved.json()['card']['id']}").json()
    assert card["kind"] == "interview_phrase"
    assert card["front"] == f"Correct: {error['attempted']}"
    assert card["back"] == error["corrected"]
    # With Polly enabled and opt-in, a cache miss sends the approved card's back to AWS.
    audio = client.post(f"/study/{card['id']}/pronunciation/audio", headers=OPT_IN)
    assert audio.status_code == 200
    assert polly.call_args.kwargs["Text"] == error["corrected"]

    # A plain delete keeps the approved card; delete_card=true removes it.
    assert client.delete(f"/errors/{error_id}").status_code == 204
    assert remote.get(f"/cards/{card['id']}").status_code == 200
    again = client.post(feedback, json=payload).json()["error_suggestion"]["error"]["id"]
    second = client.post(f"/errors/{again}/approve", json={"deck_id": drill["deck_id"]})
    second_card = second.json()["card"]["id"]
    assert client.delete(f"/errors/{again}", params={"delete_card": "true"}).status_code == 204
    assert remote.get(f"/cards/{second_card}").status_code == 404


@pytest.fixture
def offline(network_guard, monkeypatch):
    """No cloud client may be created; non-loopback connections are already refused."""
    monkeypatch.setattr(main, "listening_audio", listening.ListeningAudio())

    def no_cloud(*args, **kwargs):
        network_guard.append(args)
        raise AssertionError("no cloud client may be created")

    monkeypatch.setattr(listening.boto3, "client", no_cloud)
    monkeypatch.setattr(urllib.request, "urlopen", no_cloud)
    return network_guard


def test_text_learning_works_without_audio_or_cloud_credentials(client, offline):
    # Module-wide fixed_clock keeps grading on FIXED_NOW (23:59:59 UTC), independent of real time.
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
    assert exported_clips(client) == set()
    assert offline == []
    with pytest.raises(OSError, match="network disabled"):
        socket.create_connection(("192.0.2.1", 443), timeout=1)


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


def revisions(db_engine, card_id):
    with Session(db_engine) as db:
        card = db.get(Card, card_id)
        return {"pronunciation": card.pronunciation_revision, "spoken": card.spoken_revision}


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
def test_card_edit_rotates_only_the_documented_revisions(client, db_engine, changes, rotated):
    a, b = Worker(), Worker()
    card = create_drill(client)
    path = f"/study/{card['id']}"
    clips = {"spoken": b"answer", "pronunciation": b"accent"}
    with serving(a):
        for kind, audio in clips.items():
            assert client.post(f"{path}/{kind}/recording", content=audio, headers=RECORD).is_success
    before = revisions(db_engine, card["id"])
    # Worker B received the same clips earlier, under the same revisions.
    b.recordings.put((card["id"], before["pronunciation"]), "audio/webm", clips["pronunciation"])
    b.spoken.put((card["id"], before["spoken"]), "audio/webm", clips["spoken"])
    if changes.pop("deck", False):
        changes["deck_id"] = client.post("/decks", json={"name": "Moved"}).json()["id"]

    with serving(a):
        response = client.put(
            f"/cards/{card['id']}", json={**{name: card[name] for name in FIELDS}, **changes}
        )
    assert response.status_code == 200

    after = revisions(db_engine, card["id"])
    assert {kind for kind in before if before[kind] != after[kind]} == rotated
    # Worker A ran the edit: it dropped only the rotated clips. Nothing is re-inserted.
    stores = {"spoken": a.spoken, "pronunciation": a.recordings}
    held = {kind for kind, store in stores.items() if store.snapshot({(card["id"], before[kind])})}
    assert held == set(clips) - rotated
    for worker in (a, b):
        with serving(worker):
            for kind, audio in clips.items():
                replay = client.get(f"{path}/{kind}/recording")
                if kind in rotated:
                    assert replay.status_code in {404, 409}, (kind, replay.status_code)
                    assert replay.content != audio
                else:
                    assert replay.content == audio
            kept = {(kind, encoded(clips[kind])) for kind in set(clips) - rotated}
            assert exported_clips(client) == kept


def test_worker_with_an_older_take_keeps_serving_it(client):
    a, b, c = Worker(), Worker(), Worker()
    sent = []
    use_transcriber(sent)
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

    # A worker that never received a take does not serve or export one.
    with serving(c):
        assert client.get(f"{path}/recording").status_code == 404
        assert exported_clips(client) == set()


def test_etag_covers_only_the_clip_bytes(client):
    received = []

    class Transcriber:
        name = "fake"

        def transcribe(self, media_type, audio, before_send):
            before_send()
            received.append((media_type, audio))
            return "Transcript of the sent take."

    app.dependency_overrides[get_transcriber] = Transcriber
    path = f"/study/{create_drill(client)['id']}/spoken"
    first = client.post(f"{path}/recording", content=b"same-bytes", headers=RECORD)
    ogg = {**RECORD, "Content-Type": "audio/ogg"}
    second = client.post(f"{path}/recording", content=b"same-bytes", headers=ogg)
    assert second.headers["ETag"] == first.headers["ETag"]

    # The first take's ETag authorizes sending the second take, with its own media type.
    headers = {"Transcription-Opt-In": "true", "If-Match": first.headers["ETag"]}
    assert client.post(f"{path}/transcribe", headers=headers).status_code == 200
    assert received == [("audio/ogg", b"same-bytes")]

    assert client.post(f"{path}/recording", content=b"other-bytes", headers=ogg).is_success
    assert client.post(f"{path}/transcribe", headers=headers).status_code == 412
    assert len(received) == 1


@pytest.mark.parametrize(
    "change", ["delete-spoken-recording", "erase-recordings", "rotating-edit", "delete-card"]
)
def test_change_in_another_worker_leaves_its_bytes(client, db_engine, change):
    a, b = Worker(), Worker()
    card = create_drill(client)
    path = f"/study/{card['id']}/spoken"
    with serving(a):
        assert client.post(f"{path}/recording", content=b"answer", headers=RECORD).is_success
    key = (card["id"], revisions(db_engine, card["id"])["spoken"])
    requests = {
        "delete-spoken-recording": lambda: client.delete(f"{path}/recording"),
        "erase-recordings": lambda: client.delete(f"/personal-data/recordings/{card['id']}"),
        "rotating-edit": lambda: client.put(
            f"/cards/{card['id']}",
            json={**{name: card[name] for name in FIELDS}, "front": "Explain a VPC briefly."},
        ),
        "delete-card": lambda: client.delete(f"/cards/{card['id']}"),
    }

    with serving(b):
        assert requests[change]().status_code in {200, 204, 404}

    # Worker A never ran the cleanup: its copy stays until expiry, eviction or restart,
    # although requests that start now are refused.
    assert a.spoken.snapshot({key}) == {key: ("audio/webm", b"answer")}
    with serving(a):
        assert client.get(f"{path}/recording").status_code == 404
        assert exported_clips(client) == set()


@pytest.mark.parametrize(
    ("endpoint", "setup", "expected_status", "keeps_card", "keeps_clips"),
    [
        ("delete-source", "source", 204, True, True),
        ("personal-delete-source", "source", 204, False, False),
        ("delete-deck", "drill", 204, False, False),
        ("personal-delete-deck", "drill", 204, False, False),
        ("delete-card", "drill", 204, False, False),
        ("personal-delete-card", "drill", 204, False, False),
        ("delete-error", "error", 204, True, True),
        ("delete-error-with-card", "error", 204, False, False),
        ("personal-delete-error", "error", 204, False, False),
        ("retention-error-logs", "error", 200, False, False),
        ("retention-error-logs-post-2099", "error", 200, False, False),
        ("personal-erase-recordings-empty-worker", "drill", 404, True, False),
    ],
)
def test_deletion_endpoints_handle_linked_cards_and_clips_per_endpoint(
    client, db_engine, fixed_clock, endpoint, setup, expected_status, keeps_card, keeps_clips
):
    if endpoint == "retention-error-logs-post-2099":
        fixed_clock[0] = datetime(2150, 6, 15, 12, 0, 0, tzinfo=UTC)
    a, b = Worker(), Worker()
    deck_id = client.post("/decks", json={"name": "Deletion matrix"}).json()["id"]
    source_id = error_id = None
    if setup == "source":
        src = client.post(
            "/sources", json={"label": "RFC 1035", "excerpt": "DNS caches answers by TTL."}
        ).json()
        source_id = src["id"]
        approved = client.post(
            f"/sources/{source_id}/approve",
            json={
                "deck_id": deck_id,
                "front": "Explain DNS caching.",
                "back": TRANSCRIPT,
                "kind": "interview_phrase",
            },
        )
        assert approved.status_code == 201
        card = approved.json()["card"]
    elif setup == "error":
        err = client.post(
            "/errors",
            json={
                "attempted": "DNS never caches.",
                "corrected": TRANSCRIPT,
                "rationale": "Resolvers cache until TTL expires.",
            },
        ).json()
        error_id = err["id"]
        approved = client.post(
            f"/errors/{error_id}/approve",
            json={"deck_id": deck_id, "kind": "interview_phrase"},
        )
        assert approved.status_code == 201
        card = approved.json()["card"]
    else:
        card = client.post("/templates/net-vpc/cards", json={"deck_id": deck_id}).json()

    path = f"/study/{card['id']}"
    clips = {"pronunciation": b"accent", "spoken": b"answer"}
    with serving(a):
        for kind, audio in clips.items():
            assert client.post(f"{path}/{kind}/recording", content=audio, headers=RECORD).is_success
    before = revisions(db_engine, card["id"])
    pron_key = (card["id"], before["pronunciation"])
    spoken_key = (card["id"], before["spoken"])
    # Worker B also cached both clips under the same revisions (unless testing empty-worker erase).
    if endpoint != "personal-erase-recordings-empty-worker":
        b.recordings.put(pron_key, "audio/webm", clips["pronunciation"])
        b.spoken.put(spoken_key, "audio/webm", clips["spoken"])

    def retention_cutoff() -> str:
        with Session(db_engine) as verify_db:
            created = verify_db.get(ErrorLog, error_id).created_at
        created_utc = created.replace(tzinfo=created.tzinfo or UTC).astimezone(UTC)
        assert created_utc == fixed_clock[0]
        return (created_utc + timedelta(seconds=1)).isoformat()

    actions = {
        "delete-source": lambda: client.delete(f"/sources/{source_id}"),
        "personal-delete-source": lambda: client.delete(f"/personal-data/sources/{source_id}"),
        "delete-deck": lambda: client.delete(f"/decks/{deck_id}"),
        "personal-delete-deck": lambda: client.delete(f"/personal-data/decks/{deck_id}"),
        "delete-card": lambda: client.delete(f"/cards/{card['id']}"),
        "personal-delete-card": lambda: client.delete(f"/personal-data/cards/{card['id']}"),
        "delete-error": lambda: client.delete(f"/errors/{error_id}"),
        "delete-error-with-card": lambda: client.delete(
            f"/errors/{error_id}", params={"delete_card": "true"}
        ),
        "personal-delete-error": lambda: client.delete(f"/personal-data/error_logs/{error_id}"),
        "retention-error-logs": lambda: client.post(
            "/personal-data/retention",
            json={"collection": "error_logs", "before": retention_cutoff()},
        ),
        "retention-error-logs-post-2099": lambda: client.post(
            "/personal-data/retention",
            json={"collection": "error_logs", "before": retention_cutoff()},
        ),
        "personal-erase-recordings-empty-worker": lambda: client.delete(
            f"/personal-data/recordings/{card['id']}"
        ),
    }

    # Run the delete on worker A, except empty-worker erase which runs on worker B (no clips).
    executor = b if endpoint == "personal-erase-recordings-empty-worker" else a
    other = a if executor is b else b
    with serving(executor):
        assert actions[endpoint]().status_code == expected_status

    card_response = client.get(f"/cards/{card['id']}")
    assert card_response.status_code == (200 if keeps_card else 404)
    if endpoint == "delete-source":
        with Session(db_engine) as verify_db:
            assert verify_db.get(Card, card["id"]).source_id is None

    if keeps_clips:
        assert a.recordings.snapshot({pron_key}) == {pron_key: ("audio/webm", b"accent")}
        assert a.spoken.snapshot({spoken_key}) == {spoken_key: ("audio/webm", b"answer")}
        for worker in (a, b):
            with serving(worker):
                for kind, audio in clips.items():
                    assert client.get(f"{path}/{kind}/recording").content == audio
                assert exported_clips(client) == {
                    ("pronunciation", encoded(b"accent")),
                    ("spoken", encoded(b"answer")),
                }
    else:
        # The executing worker removed its own copies; the other worker keeps its bytes in RAM
        # until expiry/eviction/restart, but rechecks starting after commit refuse them.
        assert executor.recordings.snapshot({pron_key}) == {}
        assert executor.spoken.snapshot({spoken_key}) == {}
        assert other.recordings.snapshot({pron_key}) == {pron_key: ("audio/webm", b"accent")}
        assert other.spoken.snapshot({spoken_key}) == {spoken_key: ("audio/webm", b"answer")}
        for worker in (a, b):
            with serving(worker):
                for kind in clips:
                    assert client.get(f"{path}/{kind}/recording").status_code == 404
                assert exported_clips(client) == set()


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


def test_database_failure_log_omits_the_exception_text(client, db_engine, caplog, monkeypatch):
    caplog.set_level(logging.DEBUG)
    monkeypatch.setattr(main, "uses_local_postgres", lambda db: True)
    path = f"/study/{create_drill(client)['id']}/spoken/feedback"
    typed = "My private spoken answer about the NAT gateway."

    @event.listens_for(db_engine, "before_cursor_execute")
    def fail_on_saving_the_transcript(conn, cursor, statement, parameters, context, many):
        if statement.lstrip().upper().startswith("INSERT INTO ERROR_LOGS"):
            # The driver error, and the SQLAlchemy error wrapping it, both carry the text.
            raise sqlite3.OperationalError(f"disk I/O error while saving {typed}")

    payload = {
        "transcript": typed,
        "transcript_reviewed": True,
        "save_error_draft": True,
        "consent": True,
    }
    response = client.post(path, json=payload)

    assert response.status_code == 500
    assert response.json() == {"detail": "Database operation failed"}
    records = [record for record in caplog.records if record.name == "app.main"]
    assert [record.getMessage() for record in records] == ["Database operation failed"]
    assert records[0].exc_info is None
    assert typed not in caplog.text


def test_no_store_covers_successes_but_not_errors(client, remote, polly):
    sent = []
    use_transcriber(sent)
    listen = create_card(client)["id"]
    drill_id = create_drill(client)["id"]
    path = f"/study/{drill_id}/spoken"
    pron = f"/study/{drill_id}/pronunciation"
    clip = client.post(f"{path}/recording", content=b"answer", headers=RECORD)
    assert client.post(f"{pron}/recording", content=b"accent", headers=RECORD).status_code == 201
    transcribe = {"Transcription-Opt-In": "true", "If-Match": clip.headers["ETag"]}
    reviewed = {"transcript": "A NAT gateway sits in a public subnet.", "transcript_reviewed": True}
    successes = [
        client.post(f"/study/{listen}/audio", headers=OPT_IN),
        client.post(f"{pron}/audio", headers=OPT_IN),
        client.get(f"{pron}/recording"),
        client.get(f"{path}/recording"),
        client.post(f"{path}/transcribe", headers=transcribe),
        client.post(f"{path}/feedback", json=reviewed),
        client.get("/personal-data/export"),
        client.get("/personal-data/export?include_recordings=true"),
    ]
    for response in successes:
        assert response.status_code == 200, response.url
        assert response.headers["Cache-Control"] == "no-store", response.url

    # Validation runs before the endpoint and repeats the rejected text without no-store.
    rejected = "My private spoken answer. " + "x" * 5000
    invalid = client.post(
        f"{path}/feedback", json={"transcript": rejected, "transcript_reviewed": True}
    )
    assert invalid.status_code == 422
    assert invalid.json()["detail"][0]["input"] == rejected
    assert "cache-control" not in invalid.headers

    polly.side_effect = OSError("down")
    other = create_card(client, back="Routers forward packets.")["id"]
    errors = [
        remote.post(f"{path}/feedback", json=reviewed),
        client.post(f"/study/{other}/audio", headers=OPT_IN),
        remote.get("/personal-data/export?include_recordings=true"),
    ]
    assert [response.status_code for response in errors] == [403, 503, 403]
    for response in errors:
        assert "cache-control" not in response.headers, response.url

    # Replay's send-time recheck answers with no-store even when it finds no clip.
    assert client.delete(f"{path}/recording").status_code == 204
    assert client.delete(f"{pron}/recording").status_code == 204
    for replay in (f"{path}/recording", f"{pron}/recording"):
        missing = client.get(replay)
        assert missing.status_code == 404
        assert missing.headers["Cache-Control"] == "no-store"
