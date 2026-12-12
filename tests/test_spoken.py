import asyncio
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Semaphore
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, delete, event, text, update
from sqlalchemy.orm import Session
from starlette.requests import Request

import app.main as api
from app.main import app
from app.models import Base, Card
from app.pronunciation import MAX_CLIPS, spoken_recordings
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

    def transcribe(self, media_type, audio):
        self.calls.append((media_type, audio))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


@pytest.fixture
def db_engine(tmp_path):
    # A file database with one pooled connection lets concurrent requests interleave.
    url = os.getenv("TEST_DATABASE_URL", f"sqlite:///{tmp_path / 'test.db'}")
    engine = create_engine(url, pool_size=1, max_overflow=0, pool_timeout=2)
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
def test_replay_after_edit_never_serves_stale_clip(client, db_engine, transcriber, changes):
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
    original = api.save

    def pause_after_commit(db, obj):
        saved = original(db, obj)
        db.commit()
        committed.set()
        assert uploaded.wait(5)
        return saved

    monkeypatch.setattr(api, "save", pause_after_commit)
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
    original = spoken_recordings.get

    def get_then_edit_elsewhere(key):
        found = original(key)
        # Another worker commits an edit between this request's revision read and the
        # cache lookup; its cleanup never reaches this worker's cache.
        with Session(db_engine) as other:
            other.execute(update(Card).where(Card.id == key[0]).values(spoken_revision=uuid4().hex))
            other.commit()
        return found

    monkeypatch.setattr(spoken_recordings, "get", get_then_edit_elsewhere)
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


def legacy_card(client, db_engine):
    """A card inserted without a spoken revision, as rows written before 0010 or raw SQL."""
    deck_id = client.post("/decks", json={"name": "Legacy"}).json()["id"]
    template = client.get("/templates").json()
    vpc = next(item for item in template if item["id"] == "net-vpc")
    with Session(db_engine) as db:
        card_id = db.execute(
            text(
                "INSERT INTO cards (deck_id, front, back, kind, repetitions, interval_days,"
                " ease_factor, due_date) VALUES (:deck, :front, :back, 'interview_phrase',"
                " 0, 0, 2.5, CURRENT_DATE) RETURNING id"
            ),
            {"deck": deck_id, "front": vpc["front"], "back": vpc["back"]},
        ).scalar_one()
        db.commit()
    assert spoken_revision(db_engine, card_id) == "0"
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
    original = spoken_recordings.get

    def get_then_delete_elsewhere(key):
        found = original(key)
        assert found is not None
        # Another worker deletes the card after this request read its revision; that
        # worker's cleanup never reaches this worker's cache, which keeps the clip.
        with Session(db_engine) as other:
            other.execute(delete(Card).where(Card.id == key[0]))
            other.commit()
        return found

    monkeypatch.setattr(spoken_recordings, "get", get_then_delete_elsewhere)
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
    assert client.delete(f"{path}/recording").status_code == 204
    assert spoken_revision(db_engine, card["id"]) != "0"
    spoken_recordings.put((card["id"], "0"), "audio/webm", b"legacy")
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
