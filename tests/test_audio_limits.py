"""Audio failure, quota, access and offline behaviour (issue #24, docs/AUDIO_PRIVACY.md).

Every test in this module ignores a local ``.env`` file, settings variables in any case and
cloud variables, so a checkout whose ``.env`` or environment enables Polly, an external
generator or holds an invalid value still runs the same configuration. Non-loopback
connections from Python are refused before any fixture runs, and a ``TEST_DATABASE_URL``
that is not SQLite, a Unix socket or a loopback host is replaced by in-memory SQLite.
"""

import os
import socket
import urllib.request
from io import BytesIO
from ipaddress import ip_address
from unittest.mock import Mock

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError, ReadTimeoutError
from fastapi.testclient import TestClient
from sqlalchemy.engine import make_url

from app import listening, main, pronunciation
from app.config import Settings, get_settings
from app.main import app
from app.spoken import get_transcriber

OPT_IN = {"Host": "127.0.0.1", "Polly-Opt-In": "true"}
RECORD = {"Recording-Consent": "true", "Content-Type": "audio/webm"}
TRANSCRIPT = "A resolver caches a DNS answer until its time to live expires."
# Matched case-insensitively: pydantic-settings reads ``generator_provider`` like
# ``GENERATOR_PROVIDER``. Every Settings field is cleared, plus the AWS SDK variables.
CLEARED_ENV = {name.lower() for name in Settings.model_fields} | {
    "aws_access_key_id",
    "aws_secret_access_key",
    "aws_session_token",
    "aws_profile",
    "aws_region",
    "aws_default_region",
}


def is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ip_address(host.split("%")[0]).is_loopback
    except ValueError:
        return False


def is_local_database(url: str) -> bool:
    """SQLite, a Unix socket or a loopback host. libpq connects outside Python's socket."""
    parsed = make_url(url)
    if parsed.drivername.startswith("sqlite"):
        return True
    host = parsed.host or parsed.query.get("host")
    if isinstance(host, tuple):
        host = host[0] if len(host) == 1 else "multiple"
    return host is None or host.startswith("/") or is_loopback(host)


@pytest.fixture(autouse=True)
def network_guard(monkeypatch):
    """Refuse non-loopback connections from Python for the whole test, fixtures included."""
    attempts = []
    connect = socket.socket.connect

    def loopback_only(sock, address):
        # Loopback stays reachable for a local test database (CI runs PostgreSQL there).
        if sock.family in (socket.AF_INET, socket.AF_INET6) and not is_loopback(address[0]):
            attempts.append(address)
            raise OSError("network disabled for this test")
        return connect(sock, address)

    monkeypatch.setattr(socket.socket, "connect", loopback_only)
    return attempts


@pytest.fixture(autouse=True)
def hermetic_settings(network_guard, monkeypatch):
    """Ignore ``.env``, settings and cloud variables, and use only a local test database."""
    for key in list(os.environ):
        if key.lower() in CLEARED_ENV:
            monkeypatch.delenv(key)
    if not is_local_database(os.environ.get("TEST_DATABASE_URL", "sqlite://")):
        # A remote TEST_DATABASE_URL would make these tests depend on network and
        # credentials; this module runs on in-memory SQLite instead.
        monkeypatch.setenv("TEST_DATABASE_URL", "sqlite://")
    monkeypatch.setitem(Settings.model_config, "env_file", None)
    monkeypatch.setenv("AWS_CONFIG_FILE", "/nonexistent")
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", "/nonexistent")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def db_engine(hermetic_settings, db_engine):
    """The shared engine, created only after the guard and settings above are in place."""
    return db_engine


@pytest.fixture(autouse=True)
def local_host(hermetic_settings, client):
    client.headers["Host"] = "127.0.0.1"


@pytest.fixture
def polly(hermetic_settings, monkeypatch):
    settings = Settings(
        _env_file=None, polly_enabled=True, polly_region="us-east-1", polly_voice_id="Joanna"
    )
    monkeypatch.setattr(listening, "get_settings", lambda: settings)
    monkeypatch.setattr(main, "listening_audio", listening.ListeningAudio())
    speech = Mock(
        side_effect=lambda **_: {"AudioStream": BytesIO(b"mock-mp3"), "ContentType": "audio/mpeg"}
    )
    factory = Mock(return_value=Mock(synthesize_speech=speech))
    monkeypatch.setattr(listening.boto3, "client", factory)
    return speech


def create_card(client, *, kind="listening", back=TRANSCRIPT, front="What does a resolver cache?"):
    deck_id = client.post("/decks", json={"name": "Audio limits"}).json()["id"]
    response = client.post(
        "/cards", json={"deck_id": deck_id, "kind": kind, "front": front, "back": back}
    )
    assert response.status_code == 201
    return response.json()


def stream(audio: bytes, content_type="audio/mpeg"):
    return {"AudioStream": BytesIO(audio), "ContentType": content_type}


def test_module_ignores_env_file(tmp_path, monkeypatch):
    env = tmp_path / ".env"
    env.write_text("GENERATOR_PROVIDER=typo\nPOLLY_ENABLED=true\n")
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
def test_invalid_or_failed_synthesis_falls_back_to_the_transcript(client, polly, failure):
    polly.side_effect = failure if isinstance(failure, Exception) else lambda **_: failure
    card = create_card(client)
    path = f"/study/{card['id']}"

    response = client.post(f"{path}/audio", headers=OPT_IN)

    assert response.status_code == 503
    assert response.json() == {"detail": "Audio unavailable. Reveal for the transcript."}
    assert "polly" not in response.text.lower()
    assert client.post(f"{path}/reveal").json()["back"] == TRANSCRIPT
    # A failed attempt is not cached: the next request tries again.
    polly.side_effect = lambda **_: stream(b"mock-mp3")
    assert client.post(f"{path}/audio", headers=OPT_IN).content == b"mock-mp3"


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

    # Pronunciation reference audio draws from the same per-worker budget.
    exhausted = client.post(f"/study/{third['id']}/pronunciation/audio", headers=OPT_IN)
    assert exhausted.status_code == 429
    assert exhausted.json() == {"detail": "Synthesis budget exhausted. Reveal for the transcript."}
    assert client.post(f"/study/{first['id']}/audio", headers=OPT_IN).status_code == 200
    assert polly.call_count == 2

    now = 3600
    response = client.post(f"/study/{third['id']}/pronunciation/audio", headers=OPT_IN)
    assert response.status_code == 200
    assert polly.call_count == 3


def test_synthesis_cache_is_bounded(polly, monkeypatch):
    monkeypatch.setattr(listening, "CACHE_ENTRIES", 2)
    monkeypatch.setattr(listening, "SYNTHESIS_ATTEMPTS_PER_HOUR", 10)
    audio = main.listening_audio
    for text in ("one", "two", "three"):
        audio.get(text)
    assert len(audio._cache) == 2
    audio.get("one")
    assert polly.call_count == 4


def test_spoken_upload_limits(client):
    deck_id = client.post("/decks", json={"name": "Spoken"}).json()["id"]
    card = client.post("/templates/net-dns/cards", json={"deck_id": deck_id}).json()
    path = f"/study/{card['id']}/spoken/recording"
    too_big = b"x" * (pronunciation.MAX_BYTES + 1)

    # A valid media type, so the missing consent header alone causes the 422.
    no_consent = {"Content-Type": "audio/webm"}
    assert client.post(path, content=b"clip", headers=no_consent).status_code == 422
    assert client.post(path, content=too_big, headers=RECORD).status_code == 413
    assert client.post(path, content=b"", headers=RECORD).status_code == 422
    wrong_type = {**RECORD, "Content-Type": "video/mp4"}
    assert client.post(path, content=b"clip", headers=wrong_type).status_code == 415
    assert client.get(path).status_code == 404
    exact = b"x" * pronunciation.MAX_BYTES
    accepted = client.post(path, content=exact, headers=RECORD)
    assert accepted.status_code == 201
    assert accepted.json()["expires_in_seconds"] == pronunciation.TTL == 3600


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
    deck_id = client.post("/decks", json={"name": "Spoken"}).json()["id"]
    card = client.post("/templates/net-vpc/cards", json={"deck_id": deck_id}).json()
    path = f"/study/{card['id']}/spoken/recording"
    assert client.post(path, content=b"clip", headers=RECORD).status_code == 201
    assert client.get(path).content == b"clip"

    assert [timer.interval for timer in timers] == [3600]
    timers[0].function()

    assert client.get(path).status_code == 404


@pytest.mark.parametrize(
    "result",
    [TimeoutError("read timed out"), "x" * 5001, 42],
    ids=["timeout", "oversized-transcript", "non-text"],
)
def test_transcription_timeout_or_invalid_text_falls_back(client, result):
    class Transcriber:
        name = "fake"

        def transcribe(self, media_type, audio, before_send):
            before_send()
            if isinstance(result, Exception):
                raise result
            return result

    app.dependency_overrides[get_transcriber] = Transcriber
    deck_id = client.post("/decks", json={"name": "Spoken"}).json()["id"]
    card = client.post("/templates/net-vpc/cards", json={"deck_id": deck_id}).json()
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    headers = {"Transcription-Opt-In": "true", "If-Match": clip.headers["ETag"]}

    response = client.post(f"{path}/transcribe", headers=headers)

    assert response.status_code == 503
    assert response.json() == {"detail": "Transcription failed. Type your transcript instead."}
    feedback = client.post(
        f"{path}/feedback",
        json={
            "transcript": "Private subnets route through a NAT gateway.",
            "transcript_reviewed": True,
        },
    )
    assert feedback.status_code == 200


def test_saved_transcript_is_readable_without_the_loopback_check(client, db_engine, monkeypatch):
    """Pins the limit in docs/AUDIO_PRIVACY.md#who-can-read-a-saved-transcript.

    Spoken routes refuse a remote client, but once a reviewed transcript is saved as an
    error draft, the error, card and personal-data routes return it to any client.
    """
    if db_engine.dialect.name == "sqlite":
        monkeypatch.setattr(main, "uses_local_postgres", lambda db: True)
    deck_id = client.post("/decks", json={"name": "Spoken"}).json()["id"]
    card = client.post("/templates/net-vpc/cards", json={"deck_id": deck_id}).json()
    feedback = f"/study/{card['id']}/spoken/feedback"
    spoken = "Private subnets reach the internet through a NAT gateway in a public subnet."
    payload = {
        "transcript": spoken,
        "transcript_reviewed": True,
        "save_error_draft": True,
        "consent": True,
    }
    # Not entered as a context manager: no lifespan, same dependency overrides. Both
    # clients send the allowed Host 127.0.0.1, so the peer address is the only difference.
    remote = TestClient(app, base_url="http://127.0.0.1", client=("203.0.113.7", 50000))
    assert client.headers["Host"] == "127.0.0.1"

    assert remote.post(feedback, json=payload).status_code == 403
    saved = client.post(feedback, json=payload)
    assert saved.status_code == 200
    error_id = saved.json()["error_suggestion"]["error"]["id"]

    assert spoken in remote.get(f"/errors/{error_id}").json()["attempted"]
    assert any(spoken in row["attempted"] for row in remote.get("/errors").json())
    assert spoken in remote.get("/errors/export").json()["items"][0]["attempted"]
    exported = remote.get("/personal-data/export")
    assert exported.status_code == 200
    assert spoken in exported.json()["data"]["error_logs"][0]["attempted"]

    approved = client.post(f"/errors/{error_id}/approve", json={"deck_id": deck_id})
    assert approved.status_code == 201
    card_id = approved.json()["card"]["id"]
    assert spoken in remote.get(f"/cards/{card_id}").json()["front"]

    # Deleting the draft with its card removes both rows.
    assert client.delete(f"/errors/{error_id}", params={"delete_card": "true"}).status_code == 204
    assert remote.get(f"/errors/{error_id}").status_code == 404
    assert remote.get(f"/cards/{card_id}").status_code == 404


@pytest.fixture
def offline(hermetic_settings, network_guard, monkeypatch):
    """No cloud credentials or audio settings, and no outbound network except loopback."""
    monkeypatch.setattr(main, "listening_audio", listening.ListeningAudio())
    attempts = network_guard

    def no_cloud(*args, **kwargs):
        attempts.append(args)
        raise AssertionError("no cloud client may be created")

    monkeypatch.setattr(listening.boto3, "client", no_cloud)
    monkeypatch.setattr(urllib.request, "urlopen", no_cloud)
    return attempts


@pytest.mark.usefixtures("private_postgres_logging")
def test_text_learning_works_without_audio_or_cloud_credentials(client, offline):
    settings = get_settings()
    assert settings.generator_provider == "mock"
    assert settings.polly_enabled is False
    assert settings.generator_api_key is None

    deck_id = client.post("/decks", json={"name": "Offline"}).json()["id"]
    manual = client.post(
        "/cards", json={"deck_id": deck_id, "front": "What is DNS?", "back": "Name resolution."}
    )
    assert manual.status_code == 201
    listening_card = client.post(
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

    # Audio is unavailable, but each audio card still has a text path.
    audio = client.post(f"/study/{listening_card['id']}/audio", headers={"Polly-Opt-In": "true"})
    assert audio.status_code == 503
    assert client.post(f"/study/{listening_card['id']}/reveal").json()["back"] == TRANSCRIPT
    spoken = f"/study/{drill['id']}/spoken"
    clip = client.post(f"{spoken}/recording", content=b"clip", headers=RECORD)
    transcribe = client.post(
        f"{spoken}/transcribe",
        headers={"Transcription-Opt-In": "true", "If-Match": clip.headers["ETag"]},
    )
    assert transcribe.status_code == 503
    typed = (
        "Situation: the API failed. Task: restore it. Action: I rolled back. "
        "Result: errors dropped."
    )
    feedback = client.post(
        f"{spoken}/feedback", json={"transcript": typed, "transcript_reviewed": True}
    )
    assert feedback.status_code == 200
    compare = client.post(
        f"/study/{manual.json()['id']}/pronunciation/compare",
        json={"microphone_available": False, "spoken_transcript": "Name resolution"},
    )
    assert compare.json()["recording_status"] == "microphone_denied_fallback"

    # The SM-2 loop runs on text alone.
    graded = set()
    while (prompt := client.get("/study/next", params={"deck_id": deck_id})).status_code == 200:
        card_id = prompt.json()["card_id"]
        assert card_id not in graded
        assert client.post(f"/study/{card_id}/reveal").status_code == 200
        assert client.post(f"/study/{card_id}/grade", json={"quality": 4}).status_code == 201
        graded.add(card_id)
    assert graded == {manual.json()["id"], listening_card["id"], drill["id"]}

    client.headers["Host"] = "localhost"
    created = client.post("/interviews", json={"role": "cloud_support"})
    assert created.status_code == 201
    session = created.json()
    turn = session["turns"][0]
    answer = client.post(
        f"/interviews/{session['id']}/turns/{turn['id']}/answer",
        json={"answer": "I checked the security group and the route table.", "consent": True},
    )
    assert answer.status_code == 200
    assert client.get("/personal-data/export").status_code == 200
    assert offline == []
    # The guard itself works: a public address is refused before any packet is sent.
    with pytest.raises(OSError, match="network disabled"):
        socket.create_connection(("192.0.2.1", 443), timeout=1)
