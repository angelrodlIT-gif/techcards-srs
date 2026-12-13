import asyncio
import os
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Semaphore
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, delete, event, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request

import app.main as api
import app.personal_data as personal_data
from app.main import app
from app.models import Base, Card
from app.pronunciation import MAX_CLIPS, recordings, same_revision, spoken_recordings
from app.spoken import TranscriptionUnavailable, get_transcriber

RECORD = {"Recording-Consent": "true", "Content-Type": "audio/webm"}
OPT_IN = {"Transcription-Opt-In": "true"}
DRILLS = (
    "net-vpc",
    "net-subnetting",
    "net-dns",
    "net-tcp-handshake",
    "star-troubleshooting",
    "star-collaboration",
)


class FakeTranscriber:
    name = "fake"

    def __init__(self, result="Traffic leaves through the NAT gateway."):
        self.result = result
        self.calls = []

    def transcribe(self, media_type, audio, before_send):
        before_send()  # The request is built; the audio leaves only if this passes.
        self.calls.append((media_type, audio))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


@pytest.fixture
def db_engine(tmp_path):
    # A file database (not the shared in-memory one) lets concurrent requests interleave.
    url = os.getenv("TEST_DATABASE_URL", f"sqlite:///{tmp_path / 'test.db'}")
    engine = create_engine(url, pool_timeout=5)
    if url.startswith("sqlite"):

        @event.listens_for(engine, "connect")
        def enable_foreign_keys(connection, _):
            connection.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    try:
        yield engine
    finally:
        Base.metadata.drop_all(engine)
        engine.dispose()


@pytest.fixture(autouse=True)
def direct_host(client):
    client.headers["Host"] = "localhost"


@pytest.fixture
def transcriber():
    fake = FakeTranscriber()
    app.dependency_overrides[get_transcriber] = lambda: fake
    return fake


def approve(clip):
    return {**OPT_IN, "If-Match": clip.headers["ETag"]}


def drill_card(client, template_id="net-vpc", deck_id=None):
    if deck_id is None:
        deck_id = client.post("/decks", json={"name": "Spoken drills"}).json()["id"]
    response = client.post(f"/templates/{template_id}/cards", json={"deck_id": deck_id})
    assert response.status_code == 201
    return response.json()


def card_payload(card, **changes):
    fields = "deck_id front back kind source_label accepted_answers explanation".split()
    return {**{name: card[name] for name in fields}, **changes}


def spoken_revision(db_engine, card_id):
    with Session(db_engine) as db:
        return db.get(Card, card_id).spoken_revision


@pytest.mark.parametrize("template_id", DRILLS)
def test_record_replay_and_discard_each_drill(client, template_id):
    card = drill_card(client, template_id)
    recording = f"/study/{card['id']}/spoken/recording"
    uploaded = client.post(recording, content=b"clip", headers=RECORD)
    assert uploaded.status_code == 201
    assert uploaded.json() == {
        "card_id": card["id"],
        "media_type": "audio/webm",
        "size_bytes": 4,
        "expires_in_seconds": 3600,
    }
    replay = client.get(recording)
    assert (replay.content, replay.headers["cache-control"]) == (b"clip", "no-store")
    assert replay.headers["etag"] == uploaded.headers["etag"]
    assert client.delete(recording).status_code == 204
    assert client.get(recording).status_code == 404


def test_recording_requires_consent_loopback_and_eligible_card(client):
    card = drill_card(client)
    recording = f"/study/{card['id']}/spoken/recording"
    assert client.post(recording, content=b"clip").status_code == 422
    forwarded = {**RECORD, "X-Forwarded-For": "127.0.0.1"}
    assert client.post(recording, content=b"clip", headers=forwarded).status_code == 403
    assert client.post(recording, content=b"", headers=RECORD).status_code == 422
    other = client.post(
        "/cards", json={"deck_id": card["deck_id"], "front": "Word", "back": "Meaning"}
    ).json()
    other_recording = f"/study/{other['id']}/spoken/recording"
    assert client.post(other_recording, content=b"clip", headers=RECORD).status_code == 409
    assert client.post("/study/999/spoken/recording", headers=RECORD).status_code == 404


def test_spoken_recording_is_in_personal_audio_export(client, db_engine):
    card = drill_card(client, "star-troubleshooting")
    recording = f"/study/{card['id']}/spoken/recording"
    assert client.post(recording, content=b"story", headers=RECORD).status_code == 201
    key = (card["id"], spoken_revision(db_engine, card["id"]))
    export = client.get("/personal-data/export?include_recordings=true").json()
    assert export["data"]["recordings"] == [
        {
            "card_id": card["id"],
            "media_type": "audio/webm",
            "audio_base64": "c3Rvcnk=",
            "kind": "spoken",
        }
    ]
    assert "spoken_revision" not in export["data"]["cards"][0]
    assert client.delete(f"/cards/{card['id']}").status_code == 204
    assert spoken_recordings.snapshot({key}) == {}
    assert client.get(recording).status_code == 404


def test_transcription_requires_opt_in_and_is_disabled_by_default(client):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    assert clip.status_code == 201
    assert client.post(f"{path}/transcribe").status_code == 422
    assert client.post(f"{path}/transcribe", headers={"Transcription-Opt-In": "1"}).status_code == (
        422
    )
    disabled = client.post(f"{path}/transcribe", headers=approve(clip))
    assert disabled.status_code == 503
    assert "type your transcript" in disabled.json()["detail"].lower()


def test_transcription_never_runs_without_opt_in(client, transcriber):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    assert client.post(f"{path}/transcribe").status_code == 422
    no_opt_in = {"If-Match": clip.headers["ETag"]}
    assert client.post(f"{path}/transcribe", headers=no_opt_in).status_code == 422
    forwarded = {**approve(clip), "Forwarded": "for=127.0.0.1"}
    assert client.post(f"{path}/transcribe", headers=forwarded).status_code == 403
    assert transcriber.calls == []


def test_transcription_flags_likely_misheard_terms(client, transcriber):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    assert client.post(f"{path}/transcribe", headers=OPT_IN).status_code == 404
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    transcriber.result = "  A bee pea sea routes through the NAT gateway.  "
    response = client.post(f"{path}/transcribe", headers=approve(clip))
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert body["provider"] == "fake"
    assert body["transcript"] == "A bee pea sea routes through the NAT gateway."
    assert body["check_terms"] == ["CIDR", "IGW", "NACLs"]
    assert body["needs_review"] is True
    assert transcriber.calls == [("audio/webm", b"clip")]


def test_star_transcription_checks_star_parts(client, transcriber):
    card = drill_card(client, "star-collaboration")
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    transcriber.result = "The situation was an outage. My action was a rollback."
    body = client.post(f"{path}/transcribe", headers=approve(clip)).json()
    assert body["check_terms"] == ["task", "result"]


@pytest.mark.parametrize(
    "result", [TranscriptionUnavailable(), OSError("timeout"), "   ", "bad\x00text", None]
)
def test_transcription_failures_fall_back_to_typing(client, transcriber, result):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    transcriber.result = result
    response = client.post(f"{path}/transcribe", headers=approve(clip))
    assert response.status_code == 503
    assert "type your transcript" in response.json()["detail"].lower()


def test_transcription_rejects_a_clip_replaced_after_replay(client, transcriber):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    client.post(f"{path}/recording", content=b"first", headers=RECORD)
    replay = client.get(f"{path}/recording")
    assert replay.content == b"first"
    approved = approve(replay)

    # Another tab replaces the clip, and a pronunciation clip with the old bytes exists too.
    client.post(f"{path}/recording", content=b"second", headers=RECORD)
    client.post(f"/study/{card['id']}/pronunciation/recording", content=b"first", headers=RECORD)
    assert client.post(f"{path}/transcribe", headers=approved).status_code == 412
    assert client.post(f"{path}/transcribe", headers=OPT_IN).status_code == 428
    assert client.post(f"{path}/transcribe", headers={**OPT_IN, "If-Match": "*"}).status_code == (
        412
    )
    assert transcriber.calls == []

    current = client.get(f"{path}/recording")
    assert client.post(f"{path}/transcribe", headers=approve(current)).status_code == 200
    assert transcriber.calls == [("audio/webm", b"second")]


def test_feedback_uses_corrected_transcript_with_interview_rubric(client, transcriber):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    transcriber.result = "A private sub net needs a direct route to an internet gate way"
    machine = client.post(f"{path}/transcribe", headers=approve(clip)).json()["transcript"]

    unreviewed = {"transcript": machine, "transcript_reviewed": False}
    assert client.post(f"{path}/feedback", json=unreviewed).status_code == 422
    assert client.post(f"{path}/feedback", json={"transcript": machine}).status_code == 422
    loose = {"transcript": machine, "transcript_reviewed": "true"}
    assert client.post(f"{path}/feedback", json=loose).status_code == 422

    corrected = "A private subnet needs a direct route to an internet gateway for outbound IPv4."
    response = client.post(
        f"{path}/feedback", json={"transcript": corrected, "transcript_reviewed": True}
    )
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert body["transcript"] == corrected
    assert body["kind"] == "interview_phrase"
    assert body["prompt"] == card["front"]
    assert "route the private subnet to the NAT gateway" in body["feedback"]["technical_accuracy"]
    assert body["feedback"]["star_structure"].startswith("STAR is optional")
    assert body["error_suggestion"] is None
    assert client.get("/errors").json() == []
    assert client.get("/interviews").json() == []


def test_star_feedback_works_text_only_without_audio(client):
    card = drill_card(client, "star-troubleshooting")
    story = "Situation: A deploy failed.\nTask: Restore service.\nAction: I rolled back."
    response = client.post(
        f"/study/{card['id']}/spoken/feedback",
        json={"transcript": story, "transcript_reviewed": True},
    )
    assert response.status_code == 200
    feedback = response.json()["feedback"]
    assert feedback["star_structure"].startswith("Unlabeled STAR elements: result.")
    assert feedback["uncertainty_note"] == "Offline feedback is limited and requires human review."


def test_feedback_rejects_ineligible_card_and_remote_peer(client):
    card = drill_card(client)
    payload = {"transcript": "Answer", "transcript_reviewed": True}
    path = f"/study/{card['id']}/spoken/feedback"
    assert client.post(path, json=payload, headers={"X-Forwarded-For": "10.0.0.1"}).status_code == (
        403
    )
    other = client.post(
        "/cards", json={"deck_id": card["deck_id"], "front": "Word", "back": "Meaning"}
    ).json()
    assert client.post(f"/study/{other['id']}/spoken/feedback", json=payload).status_code == 409


def test_error_draft_requires_consent_and_local_storage(client, db_engine):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken/feedback"
    payload = {"transcript": "I am agree", "transcript_reviewed": True, "save_error_draft": True}
    assert client.post(path, json=payload).status_code == 422
    assert client.post(path, json={**payload, "consent": "true"}).status_code == 422
    if db_engine.dialect.name == "sqlite":
        assert client.post(path, json={**payload, "consent": True}).status_code == 403
    assert client.get("/errors").json() == []


def test_star_error_draft_reuses_approval_flow(client, db_engine, monkeypatch):
    if db_engine.dialect.name == "sqlite":
        monkeypatch.setattr("app.main.uses_local_postgres", lambda db: True)
    card = drill_card(client, "star-collaboration")
    story = "Situation: Our release slipped. Action: I am agree to explain the risk."
    response = client.post(
        f"/study/{card['id']}/spoken/feedback",
        json={
            "transcript": story,
            "transcript_reviewed": True,
            "save_error_draft": True,
            "consent": True,
        },
    )
    assert response.status_code == 200
    suggestion = response.json()["error_suggestion"]
    error = suggestion["error"]
    assert error["status"] == "draft"
    assert error["attempted"] == f"Prompt: {card['front']}\nAnswer: {story}"
    assert suggestion["suggested_card"]["kind"] == "behavioral"
    assert "Missing STAR elements: Task, Result." in error["rationale"]
    assert len(client.get("/cards").json()) == 1

    approved = client.post(f"/errors/{error['id']}/approve", json={"deck_id": card["deck_id"]})
    assert approved.status_code == 201
    assert approved.json()["card"]["kind"] == "behavioral"
    assert approved.json()["card"]["error_id"] == error["id"]


def test_spoken_and_pronunciation_clips_are_independent(client):
    card = drill_card(client)
    assert card["kind"] == "interview_phrase"
    spoken = f"/study/{card['id']}/spoken/recording"
    pronunciation = f"/study/{card['id']}/pronunciation/recording"
    assert client.post(pronunciation, content=b"accent", headers=RECORD).status_code == 201
    assert client.post(spoken, content=b"answer", headers=RECORD).status_code == 201
    assert client.get(pronunciation).content == b"accent"
    assert client.get(spoken).content == b"answer"

    export = client.get("/personal-data/export?include_recordings=true").json()
    assert export["data"]["recordings"] == [
        {"card_id": card["id"], "media_type": "audio/webm", "audio_base64": "YWNjZW50"},
        {
            "card_id": card["id"],
            "media_type": "audio/webm",
            "audio_base64": "YW5zd2Vy",
            "kind": "spoken",
        },
    ]

    assert client.delete(spoken).status_code == 204
    assert client.get(spoken).status_code == 404
    assert client.get(pronunciation).content == b"accent"

    assert client.post(spoken, content=b"again", headers=RECORD).status_code == 201
    assert client.delete(pronunciation).status_code == 204
    assert client.get(pronunciation).status_code == 404
    assert client.get(spoken).content == b"again"

    assert client.post(pronunciation, content=b"accent", headers=RECORD).status_code == 201
    assert client.delete(f"/personal-data/recordings/{card['id']}").status_code == 204
    assert client.get(pronunciation).status_code == 404
    assert client.get(spoken).status_code == 404
    assert client.delete(f"/personal-data/recordings/{card['id']}").status_code == 404

    assert client.post(spoken, content=b"only", headers=RECORD).status_code == 201
    assert client.delete(f"/personal-data/recordings/{card['id']}").status_code == 204
    assert client.get(spoken).status_code == 404


def test_spoken_uploads_never_evict_pronunciation_clips(client):
    deck = client.post("/decks", json={"name": "Spoken drills"}).json()
    card = drill_card(client, deck_id=deck["id"])
    pronunciation = f"/study/{card['id']}/pronunciation/recording"
    assert client.post(pronunciation, content=b"accent", headers=RECORD).status_code == 201

    drills = [drill_card(client, deck_id=deck["id"]) for _ in range(MAX_CLIPS + 1)]
    for drill in drills:
        path = f"/study/{drill['id']}/spoken/recording"
        assert client.post(path, content=b"answer", headers=RECORD).status_code == 201

    assert client.get(pronunciation).content == b"accent"
    # The spoken queue still enforces its own limit: only the oldest spoken clip is evicted.
    assert client.get(f"/study/{drills[0]['id']}/spoken/recording").status_code == 404
    for drill in drills[1:]:
        assert client.get(f"/study/{drill['id']}/spoken/recording").content == b"answer"


def test_pronunciation_uploads_never_evict_spoken_clips(client):
    deck = client.post("/decks", json={"name": "Spoken drills"}).json()
    card = drill_card(client, deck_id=deck["id"])
    spoken = f"/study/{card['id']}/spoken/recording"
    assert client.post(spoken, content=b"answer", headers=RECORD).status_code == 201

    payload = {"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"}
    for _ in range(MAX_CLIPS + 1):
        other = client.post("/cards", json=payload).json()
        path = f"/study/{other['id']}/pronunciation/recording"
        assert client.post(path, content=b"accent", headers=RECORD).status_code == 201

    assert client.get(spoken).content == b"answer"


@pytest.mark.parametrize(
    "changes",
    [
        {"front": "Explain a VPC in one minute."},
        {"back": "A VPC is an isolated virtual network."},
        {"kind": "behavioral"},
        {"deck": True},
    ],
    ids=["front", "back", "kind", "deck"],
)
def test_replay_after_drill_edit_never_serves_stale_clip(client, db_engine, transcriber, changes):
    """Every field that rotates the spoken revision refuses the old clip."""
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    stale = client.post(spoken, content=b"stale", headers=RECORD)
    assert stale.status_code == 201
    old_key = (card["id"], spoken_revision(db_engine, card["id"]))
    if changes.pop("deck", False):
        changes["deck_id"] = client.post("/decks", json={"name": "Moved"}).json()["id"]

    assert client.put(f"/cards/{card['id']}", json=card_payload(card, **changes)).status_code == 200
    assert spoken_revision(db_engine, card["id"]) != old_key[1]
    assert spoken_recordings.snapshot({old_key}) == {}
    assert client.get(spoken).status_code == 404

    # A worker that never ran the edit's cleanup still holds the old clip; it stays unreachable.
    spoken_recordings.put(old_key, "audio/webm", b"stale")
    assert client.get(spoken).status_code == 404
    assert client.post(
        f"/study/{card['id']}/spoken/transcribe", headers=approve(stale)
    ).status_code == (404)
    assert transcriber.calls == []
    export = client.get("/personal-data/export?include_recordings=true").json()
    assert export["data"]["recordings"] == []

    assert client.post(spoken, content=b"fresh", headers=RECORD).status_code == 201
    assert client.get(spoken).content == b"fresh"


def test_edit_outside_the_drill_keeps_spoken_clip_and_front_edit_keeps_pronunciation(
    client, db_engine
):
    """An explanation edit rotates neither revision; a front edit rotates only the spoken one."""
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    pronunciation = f"/study/{card['id']}/pronunciation/recording"
    assert client.post(spoken, content=b"answer", headers=RECORD).status_code == 201
    assert client.post(pronunciation, content=b"accent", headers=RECORD).status_code == 201
    revision = spoken_revision(db_engine, card["id"])

    edited = card_payload(card, explanation="Mention route tables.")
    assert client.put(f"/cards/{card['id']}", json=edited).status_code == 200
    assert spoken_revision(db_engine, card["id"]) == revision
    assert client.get(spoken).content == b"answer"
    assert client.get(pronunciation).content == b"accent"

    edited = card_payload(card, front="Explain a VPC in one minute.")
    assert client.put(f"/cards/{card['id']}", json=edited).status_code == 200
    assert client.get(spoken).status_code == 404
    assert client.get(pronunciation).content == b"accent"


def test_edit_during_spoken_upload_rejects_the_stale_clip(client, monkeypatch):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    card_url = f"/cards/{card['id']}"
    paused, resume = Semaphore(0), Event()
    original = Request.stream

    async def stream(request):
        if request.headers.get("x-test-pause"):
            paused.release()
            assert await asyncio.to_thread(resume.wait, 5)
        async for chunk in original(request):
            yield chunk

    monkeypatch.setattr(Request, "stream", stream)
    with ThreadPoolExecutor(max_workers=2) as jobs:
        old = jobs.submit(
            client.post, spoken, content=b"old", headers={**RECORD, "X-Test-Pause": "1"}
        )
        try:
            assert paused.acquire(timeout=5), old.result() if old.done() else None
            edited = card_payload(card, front="Explain a VPC in one minute.")
            assert client.put(card_url, json=edited).status_code == 200
            assert client.post(spoken, content=b"new", headers=RECORD).status_code == 201
        finally:
            resume.set()
        assert old.result(timeout=5).status_code == 409
    assert client.get(spoken).content == b"new"


def test_edit_after_upload_validation_rejects_the_stale_clip(client, db_engine, monkeypatch):
    card = drill_card(client)
    old_key = (card["id"], spoken_revision(db_engine, card["id"]))
    spoken = f"/study/{card['id']}/spoken/recording"
    validated, resume = Event(), Event()
    original = api.run_in_threadpool
    calls = 0

    async def pause_after_validation(func, *args, **kwargs):
        nonlocal calls
        calls += 1
        is_second_validation = calls == 2
        result = await original(func, *args, **kwargs)
        if is_second_validation:
            validated.set()
            assert await asyncio.to_thread(resume.wait, 10)
        return result

    monkeypatch.setattr(api, "run_in_threadpool", pause_after_validation)
    with ThreadPoolExecutor(max_workers=1) as jobs:
        stale = jobs.submit(client.post, spoken, content=b"stale", headers=RECORD)
        try:
            assert validated.wait(5)
            edited = card_payload(card, back="A VPC is an isolated virtual network.")
            assert client.put(f"/cards/{card['id']}", json=edited).status_code == 200
        finally:
            resume.set()
        assert stale.result(timeout=5).status_code == 409
    new_key = (card["id"], spoken_revision(db_engine, card["id"]))
    assert spoken_recordings.snapshot({old_key, new_key}) == {}
    assert client.get(spoken).status_code == 404


def test_edit_cleanup_preserves_upload_accepted_after_commit(client, monkeypatch):
    card = drill_card(client)
    card_url = f"/cards/{card['id']}"
    spoken = f"/study/{card['id']}/spoken/recording"
    pronunciation = f"/study/{card['id']}/pronunciation/recording"
    assert client.post(spoken, content=b"previous", headers=RECORD).status_code == 201
    assert client.post(pronunciation, content=b"accent", headers=RECORD).status_code == 201
    committed, uploaded = Event(), Event()
    original = spoken_recordings.delete

    def pause_before_cleanup(key):
        # The edit committed and released the card; its cleanup has not run yet.
        committed.set()
        assert uploaded.wait(5)
        original(key)

    monkeypatch.setattr(spoken_recordings, "delete", pause_before_cleanup)
    with ThreadPoolExecutor(max_workers=1) as jobs:
        edit = jobs.submit(
            client.put, card_url, json=card_payload(card, front="Explain a VPC in one minute.")
        )
        try:
            assert committed.wait(5)
            assert client.get(spoken).status_code == 404
            assert client.post(spoken, content=b"valid", headers=RECORD).status_code == 201
        finally:
            uploaded.set()
        assert edit.result(timeout=5).status_code == 200
    assert client.get(spoken).content == b"valid"
    assert client.get(pronunciation).content == b"accent"


@pytest.mark.parametrize("route", ["replay", "transcribe"])
def test_edit_committed_after_revision_read_never_serves_cached_clip(
    client, db_engine, transcriber, monkeypatch, route
):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"stale", headers=RECORD)
    assert clip.status_code == 201
    original = api.current_spoken_clip

    def edit_elsewhere_then_recheck(bind, key, *clip):
        # Another worker commits an edit after this request read the revision and
        # before the recheck; its cleanup never reaches this worker's cache.
        with Session(db_engine) as other:
            other.execute(update(Card).where(Card.id == key[0]).values(spoken_revision=uuid4().hex))
            other.commit()
        return original(bind, key, *clip)

    monkeypatch.setattr(api, "current_spoken_clip", edit_elsewhere_then_recheck)
    if route == "replay":
        assert client.get(f"{path}/recording").status_code == 404
    else:
        response = client.post(f"{path}/transcribe", headers=approve(clip))
        assert response.status_code == 404
    assert transcriber.calls == []


def test_transcription_rejects_non_ascii_if_match(client, transcriber):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    assert client.post(f"{path}/recording", content=b"clip", headers=RECORD).status_code == 201
    assert client.get(f"{path}/recording").content == b"clip"

    response = client.post(f"{path}/transcribe", headers={**OPT_IN, "If-Match": b"\xe9"})
    assert response.status_code == 412
    assert transcriber.calls == []


def legacy_card(client, db_engine, card_id=None, deck_id=None):
    """A card inserted by raw SQL without a spoken revision, optionally with a given ID."""
    if deck_id is None:
        deck_id = client.post("/decks", json={"name": "Legacy"}).json()["id"]
    template = client.get("/templates").json()
    vpc = next(item for item in template if item["id"] == "net-vpc")
    with Session(db_engine) as db:
        card_id = db.execute(
            text(
                "INSERT INTO cards (id, deck_id, front, back, kind, repetitions, interval_days,"
                " ease_factor, due_date) VALUES (COALESCE(:id, (SELECT COALESCE(MAX(id), 0) + 1"
                " FROM cards)), :deck, :front, :back, 'interview_phrase', 0, 0, 2.5,"
                " CURRENT_DATE) RETURNING id"
            ),
            {"id": card_id, "deck": deck_id, "front": vpc["front"], "back": vpc["back"]},
        ).scalar_one()
        db.commit()
    # The database default gives the row its own random revision.
    revision = spoken_revision(db_engine, card_id)
    assert len(revision) == 32 and int(revision, 16) >= 0
    return client.get(f"/cards/{card_id}").json()


def test_spoken_revision_is_never_null(db_engine):
    assert Card.__table__.c.spoken_revision.nullable is False
    assert Card.__table__.c.spoken_revision.server_default is not None


@pytest.mark.parametrize("legacy", [False, True], ids=["new", "legacy"])
@pytest.mark.parametrize("route", ["replay", "transcribe"])
def test_card_deleted_before_recheck_never_serves_cached_clip(
    client, db_engine, transcriber, monkeypatch, route, legacy
):
    card = legacy_card(client, db_engine) if legacy else drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"private", headers=RECORD)
    assert clip.status_code == 201
    original = api.current_spoken_clip

    def delete_elsewhere_then_recheck(bind, key, *clip):
        assert spoken_recordings.get(spoken_key) is not None
        # Another worker deletes the card after this request read its revision (and,
        # for transcription, after If-Match was validated, right before the provider
        # call); that worker's cleanup never reaches this worker's cache.
        with Session(db_engine) as other:
            other.execute(delete(Card).where(Card.id == key[0]))
            other.commit()
        return original(bind, key, *clip)

    spoken_key = (card["id"], spoken_revision(db_engine, card["id"]))
    monkeypatch.setattr(api, "current_spoken_clip", delete_elsewhere_then_recheck)
    if route == "replay":
        response = client.get(f"{path}/recording")
    else:
        response = client.post(f"{path}/transcribe", headers=approve(clip))
    assert response.status_code == 404
    assert response.json() == {"detail": "Card not found"}
    assert b"private" not in response.content
    assert transcriber.calls == []


def test_legacy_card_with_default_revision_still_works(client, db_engine, transcriber):
    card = legacy_card(client, db_engine)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"legacy", headers=RECORD)
    assert clip.status_code == 201
    replay = client.get(f"{path}/recording")
    assert replay.content == b"legacy"
    assert client.post(f"{path}/transcribe", headers=approve(replay)).status_code == 200
    assert transcriber.calls == [("audio/webm", b"legacy")]
    export = client.get("/personal-data/export?include_recordings=true").json()
    assert [entry.get("kind") for entry in export["data"]["recordings"]] == ["spoken"]

    # Deleting rotates the default revision away; a stale copy elsewhere stays unreachable.
    default = spoken_revision(db_engine, card["id"])
    assert client.delete(f"{path}/recording").status_code == 204
    assert spoken_revision(db_engine, card["id"]) != default
    spoken_recordings.put((card["id"], default), "audio/webm", b"legacy")
    assert client.get(f"{path}/recording").status_code == 404

    assert client.post(f"{path}/recording", content=b"again", headers=RECORD).status_code == 201
    edited = card_payload(card, front="Explain a VPC in one minute.")
    assert client.put(f"/cards/{card['id']}", json=edited).status_code == 200
    assert client.get(f"{path}/recording").status_code == 404


def test_personal_data_recording_erase_reaches_other_workers(client, db_engine):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    assert client.post(spoken, content=b"answer", headers=RECORD).status_code == 201
    old_key = (card["id"], spoken_revision(db_engine, card["id"]))
    assert client.delete(f"/personal-data/recordings/{card['id']}").status_code == 204
    assert spoken_recordings.snapshot({old_key}) == {}
    # A worker that did not serve the erase still holds the clip under the old revision.
    spoken_recordings.put(old_key, "audio/webm", b"answer")
    assert client.get(spoken).status_code == 404
    export = client.get("/personal-data/export?include_recordings=true").json()
    assert export["data"]["recordings"] == []


def test_deck_deletion_discards_spoken_clips(client, db_engine):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    assert client.post(spoken, content=b"answer", headers=RECORD).status_code == 201
    key = (card["id"], spoken_revision(db_engine, card["id"]))
    assert client.delete(f"/decks/{card['deck_id']}").status_code == 204
    assert spoken_recordings.snapshot({key}) == {}
    assert client.get(spoken).status_code == 404


def test_recreated_card_with_reused_id_never_serves_old_clip(client, db_engine, transcriber):
    first = legacy_card(client, db_engine)
    path = f"/study/{first['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"deleted card", headers=RECORD)
    assert clip.status_code == 201
    old_key = (first["id"], spoken_revision(db_engine, first["id"]))
    # Another worker deletes the card by raw SQL and re-creates it with the same ID and
    # no explicit revision; this worker's cache still holds the old incarnation's clip.
    with Session(db_engine) as other:
        other.execute(delete(Card).where(Card.id == first["id"]))
        other.commit()
    second = legacy_card(client, db_engine, card_id=first["id"], deck_id=first["deck_id"])
    assert second["id"] == first["id"]
    assert spoken_recordings.get(old_key) == ("audio/webm", b"deleted card")
    assert spoken_revision(db_engine, second["id"]) != old_key[1]

    replay = client.get(f"{path}/recording")
    assert replay.status_code == 404
    assert b"deleted card" not in replay.content
    assert client.post(f"{path}/transcribe", headers=approve(clip)).status_code == 404
    assert transcriber.calls == []


def test_rows_inserted_without_revision_get_distinct_revisions(client, db_engine):
    deck_id = client.post("/decks", json={"name": "Raw"}).json()["id"]
    cards = [legacy_card(client, db_engine, deck_id=deck_id) for _ in range(3)]
    revisions = {spoken_revision(db_engine, card["id"]) for card in cards}
    assert len(revisions) == 3


# Concurrency: replay and transcription hold no database lock while the clip is in use.

FAST = 2.0  # seconds; a write that waited on a transcription would exceed this


def is_postgres(engine):
    return engine.dialect.name == "postgresql"


def timed(call):
    started = time.monotonic()
    result = call()
    return result, time.monotonic() - started


def change_card(client, db_engine, card, change, worker="this"):
    """Apply ``change`` to ``card`` through this worker's API or as another worker would."""
    card_url = f"/cards/{card['id']}"
    if worker == "other":
        # Another worker commits directly; its cache cleanup never reaches this worker.
        with Session(db_engine) as other:
            if change == "delete_card":
                other.execute(delete(Card).where(Card.id == card["id"]))
            else:
                other.execute(
                    update(Card).where(Card.id == card["id"]).values(spoken_revision=uuid4().hex)
                )
            other.commit()
        return None
    if change == "edit":
        response = client.put(card_url, json=card_payload(card, front="Explain a VPC briefly."))
    elif change == "delete_card":
        response = client.delete(card_url)
    elif change == "delete_clip":
        response = client.delete(f"/study/{card['id']}/spoken/recording")
    elif change == "erase_recordings":
        response = client.delete(f"/personal-data/recordings/{card['id']}")
    else:
        raise AssertionError(change)
    assert response.status_code in {200, 204}, response.text
    return response


REPLAY_CHANGES = [
    ("this", "edit"),
    ("this", "delete_card"),
    ("this", "delete_clip"),
    ("other", "edit"),
    ("other", "delete_card"),
]


@pytest.mark.parametrize(("worker", "change"), REPLAY_CHANGES)
def test_change_committed_after_replay_response_is_built_is_never_sent(
    client, db_engine, monkeypatch, worker, change
):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    assert client.post(spoken, content=b"private clip", headers=RECORD).status_code == 201
    old_key = (card["id"], spoken_revision(db_engine, card["id"]))
    original = api.CurrentSpokenClip.__call__
    built = []

    async def change_then_send(self, scope, receive, send):
        # The endpoint has returned its response; the change commits before the body
        # is sent. The bytes must be revalidated at send time, not at construction.
        built.append(self.key)
        await run_in_threadpool(change_card, client, db_engine, card, change, worker)
        await original(self, scope, receive, send)

    monkeypatch.setattr(api.CurrentSpokenClip, "__call__", change_then_send)
    response = client.get(spoken)
    assert built == [old_key]
    assert response.status_code == 404
    assert b"private clip" not in response.content
    assert response.headers["cache-control"] == "no-store"
    if worker == "other":
        # The other worker's change never cleaned this worker's cache: still unreachable.
        assert spoken_recordings.get(old_key) == ("audio/webm", b"private clip")


class BlockingTranscriber:
    """A slow provider: each call blocks until the test releases it."""

    name = "slow"

    def __init__(self):
        self.started, self.release = Event(), Event()
        self.calls = []

    def transcribe(self, media_type, audio, before_send):
        before_send()
        self.calls.append((media_type, audio))
        self.started.set()
        assert self.release.wait(15)
        return "Traffic leaves a private subnet through the NAT gateway."


@pytest.fixture
def slow_transcriber():
    fake = BlockingTranscriber()
    app.dependency_overrides[get_transcriber] = lambda: fake
    try:
        yield fake
    finally:
        fake.release.set()


def postgres_lock_waiters(engine):
    with engine.connect() as db:
        return db.execute(
            text(
                "SELECT count(*) FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()"
                " AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"
            )
        ).scalar_one()


def postgres_open_transactions(engine):
    """Backends of this database inside a transaction, other than the caller."""
    with engine.connect() as db:
        return db.execute(
            text(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()"
                " AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'"
            )
        ).scalar_one()


def approved_source_card(client, deck_id):
    source = client.post("/sources", json={"label": "VPC notes", "excerpt": "NAT gateway"}).json()
    vpc = next(item for item in client.get("/templates").json() if item["id"] == "net-vpc")
    approved = client.post(
        f"/sources/{source['id']}/approve",
        json={
            "deck_id": deck_id,
            "front": vpc["front"],
            "back": vpc["back"],
            "kind": "interview_phrase",
        },
    )
    assert approved.status_code == 201, approved.text
    return source, approved.json()["card"]


def test_slow_transcription_never_blocks_other_writes(client, db_engine, slow_transcriber):
    """A provider call holds no database lock: no write waits for it on SQLite or PostgreSQL.

    Card X comes from an approved source. While X is being transcribed, deleting that
    source (which sets X.source_id to NULL), editing another card Y and creating a deck
    all finish at once. Nothing waits under the global write lock, so no write can hit
    SQLite's busy timeout or a bounded wait.
    """
    deck_id = client.post("/decks", json={"name": "Spoken drills"}).json()["id"]
    source, card_x = approved_source_card(client, deck_id)
    card_y = drill_card(client, "net-dns", deck_id=deck_id)
    path = f"/study/{card_x['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"answer", headers=RECORD)
    assert clip.status_code == 201

    with ThreadPoolExecutor(max_workers=1) as jobs:
        transcription = jobs.submit(client.post, f"{path}/transcribe", headers=approve(clip))
        try:
            assert slow_transcriber.started.wait(5), transcription.result()
            if is_postgres(db_engine):
                assert postgres_open_transactions(db_engine) == 0
            edited_y = card_payload(card_y, front="Explain DNS resolution briefly.")
            response, elapsed = timed(lambda: client.put(f"/cards/{card_y['id']}", json=edited_y))
            assert (response.status_code, elapsed < FAST) == (200, True)
            response, elapsed = timed(lambda: client.post("/decks", json={"name": "Another"}))
            assert (response.status_code, elapsed < FAST) == (201, True)
            response, elapsed = timed(lambda: client.delete(f"/sources/{source['id']}"))
            assert (response.status_code, elapsed < FAST) == (204, True)
            response, elapsed = timed(
                lambda: client.post(f"/study/{card_y['id']}/grade", json={"quality": 4})
            )
            assert (response.status_code, elapsed < FAST) == (201, True)
            if is_postgres(db_engine):
                assert postgres_lock_waiters(db_engine) == 0
            assert not transcription.done()
        finally:
            slow_transcriber.release.set()
        result = transcription.result(timeout=10)
    # The source deletion only unlinked X; its drill and spoken revision are unchanged.
    assert result.status_code == 200, result.text
    with Session(db_engine) as db:
        assert db.get(Card, card_x["id"]).source_id is None
    assert slow_transcriber.calls == [("audio/webm", b"answer")]


@pytest.mark.parametrize("change", ["edit", "delete_card", "delete_clip", "erase_recordings"])
def test_change_during_transcription_commits_at_once_and_discards_transcript(
    client, db_engine, slow_transcriber, change
):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"answer", headers=RECORD)
    old_key = (card["id"], spoken_revision(db_engine, card["id"]))

    with ThreadPoolExecutor(max_workers=1) as jobs:
        transcription = jobs.submit(client.post, f"{path}/transcribe", headers=approve(clip))
        try:
            assert slow_transcriber.started.wait(5), transcription.result()
            # The change to the card in use neither waits for the provider nor fails.
            _, elapsed = timed(lambda: change_card(client, db_engine, card, change))
            assert elapsed < FAST
            assert spoken_recordings.get(old_key) is None
        finally:
            slow_transcriber.release.set()
        result = transcription.result(timeout=10)
    assert result.status_code == 409
    assert "transcript was discarded" in result.json()["detail"]
    assert "NAT gateway" not in result.text


@pytest.mark.parametrize("worker", ["this", "other"])
def test_change_committed_before_provider_call_never_sends_audio(
    client, db_engine, transcriber, monkeypatch, worker
):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"private", headers=RECORD)
    original = api.current_spoken_clip
    rechecks = []

    def change_then_recheck(bind, key, *clip):
        # If-Match has been validated; this recheck is the last step before the audio
        # would be handed to the provider.
        if not rechecks:
            change_card(client, db_engine, card, "delete_card", worker)
        rechecks.append(key)
        return original(bind, key, *clip)

    monkeypatch.setattr(api, "current_spoken_clip", change_then_recheck)
    response = client.post(f"{path}/transcribe", headers=approve(clip))
    assert response.status_code == 404
    assert len(rechecks) == 1
    assert transcriber.calls == []


@pytest.mark.parametrize(("worker", "change"), REPLAY_CHANGES)
def test_change_committed_after_replay_clip_is_captured_is_never_sent(
    client, db_engine, monkeypatch, worker, change
):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    assert client.post(spoken, content=b"private clip", headers=RECORD).status_code == 201
    original = api.CurrentSpokenClip.revalidate
    captured = []

    def change_then_revalidate(self, clip):
        # resolve() has captured the bytes; the change commits after that and before
        # anything is sent. Only the final reread stands between the bytes and the client.
        captured.append(clip)
        change_card(client, db_engine, card, change, worker)
        return original(self, clip)

    monkeypatch.setattr(api.CurrentSpokenClip, "revalidate", change_then_revalidate)
    response = client.get(spoken)
    assert captured == [("audio/webm", b"private clip")]
    assert response.status_code == 404
    assert b"private clip" not in response.content
    assert "etag" not in response.headers
    assert response.headers["cache-control"] == "no-store"
    if change == "delete_card":
        assert response.json() == {"detail": "Card not found"}


class DispatchingTranscriber:
    """A provider adapter that builds its request, then rechecks right before sending."""

    name = "dispatching"

    def __init__(self, before_recheck=lambda: None, after_recheck=lambda: None):
        self.before_recheck, self.after_recheck = before_recheck, after_recheck
        self.built, self.sent = [], []

    def transcribe(self, media_type, audio, before_send):
        self.built.append(media_type)  # Request built and connection open.
        self.before_recheck()
        before_send()
        self.after_recheck()
        self.sent.append(audio)  # First byte written.
        return "Traffic leaves a private subnet through the NAT gateway."


def use_transcriber(fake):
    app.dependency_overrides[get_transcriber] = lambda: fake
    return fake


@pytest.mark.parametrize("change", ["edit", "delete_card"])
@pytest.mark.parametrize("worker", ["this", "other"])
def test_change_committed_right_before_dispatch_never_sends_audio(
    client, db_engine, worker, change
):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"private", headers=RECORD)
    fake = use_transcriber(
        DispatchingTranscriber(lambda: change_card(client, db_engine, card, change, worker))
    )

    response = client.post(f"{path}/transcribe", headers=approve(clip))
    # The change committed after the request was built but before the recheck that
    # precedes the first byte: nothing is sent.
    assert fake.built == ["audio/webm"]
    assert fake.sent == []
    assert response.status_code == 404
    if change == "delete_card":
        assert response.json() == {"detail": "Card not found"}


@pytest.mark.parametrize("worker", ["this", "other"])
def test_delete_between_dispatch_recheck_and_send_discards_transcript(client, db_engine, worker):
    """The documented residual window: the provider may get the bytes, never the API."""
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"private", headers=RECORD)
    fake = use_transcriber(
        DispatchingTranscriber(
            after_recheck=lambda: change_card(client, db_engine, card, "delete_card", worker)
        )
    )

    response = client.post(f"{path}/transcribe", headers=approve(clip))
    assert fake.sent == [b"private"]
    assert response.status_code == 409
    assert "transcript was discarded" in response.json()["detail"]
    assert "NAT gateway" not in response.text


class SkippingTranscriber:
    """An adapter that breaks the contract by never calling ``before_send``."""

    name = "skipping"

    def transcribe(self, media_type, audio, before_send):
        return "Traffic leaves a private subnet through the NAT gateway."


def test_adapter_that_skips_the_recheck_is_never_trusted(client):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"private", headers=RECORD)
    use_transcriber(SkippingTranscriber())

    response = client.post(f"{path}/transcribe", headers=approve(clip))
    assert response.status_code == 503
    assert "NAT gateway" not in response.text


# Personal-data export: every clip is revalidated as the last step before it is included.

AUDIO_EXPORT = "/personal-data/export?include_recordings=true"


def spoken_entry(card_id, audio_base64):
    return {
        "card_id": card_id,
        "media_type": "audio/webm",
        "audio_base64": audio_base64,
        "kind": "spoken",
    }


@pytest.mark.parametrize("moment", ["before_capture", "after_capture"])
@pytest.mark.parametrize("change", ["edit", "delete_card"])
@pytest.mark.parametrize("worker", ["this", "other"])
def test_export_leaves_out_clip_of_card_changed_after_keys_are_read(
    client, db_engine, monkeypatch, worker, change, moment
):
    deck_id = client.post("/decks", json={"name": "Spoken drills"}).json()["id"]
    changed = drill_card(client, deck_id=deck_id)
    kept = drill_card(client, "net-dns", deck_id=deck_id)
    for card, audio in ((changed, b"private"), (kept, b"story")):
        spoken = f"/study/{card['id']}/spoken/recording"
        assert client.post(spoken, content=audio, headers=RECORD).status_code == 201
    pronunciation = f"/study/{kept['id']}/pronunciation/recording"
    assert client.post(pronunciation, content=b"accent", headers=RECORD).status_code == 201
    old_key = (changed["id"], spoken_revision(db_engine, changed["id"]))
    events = []

    def apply_change():
        # The export has read its snapshot and the spoken keys. The change commits now,
        # in this worker (cache cleaned) or another one (this cache keeps the clip).
        if is_postgres(db_engine):
            assert postgres_open_transactions(db_engine) == 0
        change_card(client, db_engine, changed, change, worker)
        events.append(change)

    if moment == "before_capture":
        original_snapshot = spoken_recordings.snapshot

        def change_then_capture(keys):
            apply_change()
            return original_snapshot(keys)

        monkeypatch.setattr(spoken_recordings, "snapshot", change_then_capture)
    else:
        original_check = personal_data.current_spoken_clip

        def change_then_check(bind, key, *clip):
            # The clip bytes are already captured and encoded; only this reread remains.
            if key == old_key:
                assert clip == (("audio/webm", b"private"),)
                apply_change()
            return original_check(bind, key, *clip)

        monkeypatch.setattr(personal_data, "current_spoken_clip", change_then_check)

    response = client.get(AUDIO_EXPORT)
    assert events == [change]
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert "v2.json" in response.headers["content-disposition"]
    export = response.json()
    assert export["format_version"] == 2
    # The tables come from the snapshot, which still lists the card ...
    assert [card["id"] for card in export["data"]["cards"]] == [changed["id"], kept["id"]]
    # ... but its clip is left out; clips of unchanged cards are still exported.
    assert export["data"]["recordings"] == [
        {"card_id": kept["id"], "media_type": "audio/webm", "audio_base64": "YWNjZW50"},
        spoken_entry(kept["id"], "c3Rvcnk="),
    ]
    assert b"cHJpdmF0ZQ" not in response.content
    if worker == "other":
        assert spoken_recordings.get(old_key) == ("audio/webm", b"private")


# Pronunciation clips: the same send-time revalidation as spoken clips, and no NULL key.


def pronunciation_revision(db_engine, card_id):
    with Session(db_engine) as db:
        return db.get(Card, card_id).pronunciation_revision


def change_pronunciation(client, db_engine, card, change, worker):
    """Delete or edit a card, or erase its clips, in this worker or another one."""
    if worker == "other":
        # Another worker commits directly; its cache cleanup never reaches this worker.
        with Session(db_engine) as other:
            if change == "delete_card":
                other.execute(delete(Card).where(Card.id == card["id"]))
            else:
                rotated = {"pronunciation_revision": uuid4().hex}
                other.execute(update(Card).where(Card.id == card["id"]).values(rotated))
            other.commit()
        return
    if change == "delete_card":
        response = client.delete(f"/cards/{card['id']}")
    elif change == "edit":
        edited = card_payload(card, back="Traffic leaves through an internet gateway.")
        response = client.put(f"/cards/{card['id']}", json=edited)
    elif change == "delete_clip":
        response = client.delete(f"/study/{card['id']}/pronunciation/recording")
    else:
        response = client.delete(f"/personal-data/recordings/{card['id']}")
    assert response.status_code in {200, 204}, response.text


PRONUNCIATION_CHANGES = [
    ("other", "delete_card"),
    ("other", "edit"),
    ("this", "delete_card"),
    ("this", "edit"),
    ("this", "delete_clip"),
    ("this", "erase_recordings"),
]


def test_revisions_are_never_null(db_engine):
    card_columns = Card.__table__.c
    for column in (card_columns.pronunciation_revision, card_columns.spoken_revision):
        assert column.nullable is False
        assert column.server_default is not None
    deck = text("INSERT INTO decks (id, name, description) VALUES (1, 'D', '')")
    with Session(db_engine) as db:
        db.execute(deck)
        db.add(Card(deck_id=1, front="F", back="B"))
        db.commit()
        for column in ("pronunciation_revision", "spoken_revision"):
            with pytest.raises(IntegrityError):
                db.execute(text(f"UPDATE cards SET {column} = NULL"))
            db.rollback()


def test_null_revision_never_matches():
    assert not same_revision(None, None)
    assert not same_revision("a" * 32, None)
    assert same_revision("a" * 32, "a" * 32)
    # A NULL-keyed copy, however it got there, is never served.
    recordings._clips[(1, None)] = ("audio/webm", b"orphan", None)
    try:
        assert recordings.get((1, None)) is None
        assert recordings.snapshot({(1, None)}) == {}
    finally:
        recordings._clips.pop((1, None))


@pytest.mark.parametrize("moment", ["before_capture", "after_capture"])
@pytest.mark.parametrize(("worker", "change"), PRONUNCIATION_CHANGES)
def test_pronunciation_replay_after_change_elsewhere_is_never_sent(
    client, db_engine, monkeypatch, worker, change, moment
):
    card = drill_card(client)
    recording = f"/study/{card['id']}/pronunciation/recording"
    assert client.post(recording, content=b"private accent", headers=RECORD).status_code == 201
    assert client.get(recording).content == b"private accent"
    old_key = (card["id"], pronunciation_revision(db_engine, card["id"]))
    events = []

    if moment == "before_capture":
        original_call = api.CurrentPronunciationClip.__call__

        async def change_then_send(self, scope, receive, send):
            # The endpoint read the revision and returned; the change commits before
            # the clip is captured.
            await run_in_threadpool(change_pronunciation, client, db_engine, card, change, worker)
            events.append(self.key)
            await original_call(self, scope, receive, send)

        monkeypatch.setattr(api.CurrentPronunciationClip, "__call__", change_then_send)
    else:
        original_check = api.current_pronunciation_clip

        def change_then_check(bind, key, clip):
            # The clip bytes are captured; only the reread remains before they are sent.
            if worker == "other":
                assert clip == ("audio/webm", b"private accent")
            change_pronunciation(client, db_engine, card, change, worker)
            events.append(key)
            return original_check(bind, key, clip)

        monkeypatch.setattr(api, "current_pronunciation_clip", change_then_check)

    response = client.get(recording)
    assert events == [old_key]
    assert response.status_code == 404
    assert b"private accent" not in response.content
    assert "etag" not in response.headers
    assert response.headers["cache-control"] == "no-store"
    if worker == "other":
        assert recordings.get(old_key) == ("audio/webm", b"private accent")


@pytest.mark.parametrize("moment", ["before_capture", "after_capture"])
@pytest.mark.parametrize("change", ["delete_card", "edit"])
def test_export_leaves_out_pronunciation_clip_changed_after_keys_are_read(
    client, db_engine, monkeypatch, change, moment
):
    deck_id = client.post("/decks", json={"name": "Pronunciation"}).json()["id"]
    changed = drill_card(client, deck_id=deck_id)
    kept = drill_card(client, "net-dns", deck_id=deck_id)
    for card, audio in ((changed, b"private"), (kept, b"accent")):
        path = f"/study/{card['id']}/pronunciation/recording"
        assert client.post(path, content=audio, headers=RECORD).status_code == 201
    old_key = (changed["id"], pronunciation_revision(db_engine, changed["id"]))
    events = []

    if moment == "before_capture":
        original_snapshot = recordings.snapshot

        def change_then_capture(keys):
            change_pronunciation(client, db_engine, changed, change, "other")
            events.append(change)
            return original_snapshot(keys)

        monkeypatch.setattr(recordings, "snapshot", change_then_capture)
    else:
        original_check = personal_data.current_pronunciation_clip

        def change_then_check(bind, key, clip):
            if key == old_key:
                assert clip == ("audio/webm", b"private")
                change_pronunciation(client, db_engine, changed, change, "other")
                events.append(change)
            return original_check(bind, key, clip)

        monkeypatch.setattr(personal_data, "current_pronunciation_clip", change_then_check)

    response = client.get(AUDIO_EXPORT)
    assert events == [change]
    export = response.json()
    assert [row["id"] for row in export["data"]["cards"]] == [changed["id"], kept["id"]]
    assert export["data"]["recordings"] == [
        {"card_id": kept["id"], "media_type": "audio/webm", "audio_base64": "YWNjZW50"}
    ]
    assert b"cHJpdmF0ZQ" not in response.content
    assert recordings.get(old_key) == ("audio/webm", b"private")


def test_reinserted_card_with_reused_id_never_inherits_cached_clips(client, db_engine, transcriber):
    first = legacy_card(client, db_engine)
    path = f"/study/{first['id']}"
    pronunciation = client.post(
        f"{path}/pronunciation/recording", content=b"old accent", headers=RECORD
    )
    spoken = client.post(f"{path}/spoken/recording", content=b"old answer", headers=RECORD)
    assert (pronunciation.status_code, spoken.status_code) == (201, 201)
    old_pronunciation = (first["id"], pronunciation_revision(db_engine, first["id"]))
    old_spoken = (first["id"], spoken_revision(db_engine, first["id"]))
    # Another worker deletes the card by raw SQL and inserts a row with the same ID and
    # no revisions; this worker's caches still hold the deleted card's clips.
    with Session(db_engine) as other:
        other.execute(delete(Card).where(Card.id == first["id"]))
        other.commit()
    second = legacy_card(client, db_engine, card_id=first["id"], deck_id=first["deck_id"])
    assert second["id"] == first["id"]
    new_pronunciation = pronunciation_revision(db_engine, second["id"])
    assert len(new_pronunciation) == 32 and int(new_pronunciation, 16) >= 0
    assert new_pronunciation != old_pronunciation[1]
    assert spoken_revision(db_engine, second["id"]) != old_spoken[1]
    assert recordings.get(old_pronunciation) == ("audio/webm", b"old accent")
    assert spoken_recordings.get(old_spoken) == ("audio/webm", b"old answer")

    for kind in ("pronunciation", "spoken"):
        replay = client.get(f"{path}/{kind}/recording")
        assert replay.status_code == 404
        assert b"old" not in replay.content
    assert client.post(f"{path}/spoken/transcribe", headers=approve(spoken)).status_code == 404
    assert transcriber.calls == []
    export = client.get(AUDIO_EXPORT)
    assert [row["id"] for row in export.json()["data"]["cards"]] == [first["id"]]
    assert export.json()["data"]["recordings"] == []


def test_erase_in_a_worker_without_the_clip_reaches_other_workers(client, db_engine, transcriber):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    clip = client.post(spoken, content=b"private", headers=RECORD)
    assert clip.status_code == 201
    key = (card["id"], spoken_revision(db_engine, card["id"]))
    # This worker holds no copy; another worker still does.
    spoken_recordings.delete(key)
    assert client.delete(f"/personal-data/recordings/{card['id']}").status_code == 404
    spoken_recordings.put(key, "audio/webm", b"private")

    assert spoken_revision(db_engine, card["id"]) != key[1]
    assert client.get(spoken).status_code == 404
    assert (
        client.post(f"/study/{card['id']}/spoken/transcribe", headers=approve(clip)).status_code
        == 404
    )
    assert client.get(AUDIO_EXPORT).json()["data"]["recordings"] == []
    assert transcriber.calls == []
