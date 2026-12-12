import asyncio
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event, Semaphore
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, delete, event, select, text, update
from sqlalchemy.orm import Session
from starlette.requests import Request

import app.card_locks as card_locks_module
import app.main as api
from app.card_locks import card_locks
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
    original = api.read_spoken_card

    def edit_elsewhere_then_lock(db, card_id):
        # Another worker commits an edit after this request read the revision and
        # before the recheck; its cleanup never reaches this worker's cache.
        with Session(db_engine) as other:
            other.execute(
                update(Card).where(Card.id == card_id).values(spoken_revision=uuid4().hex)
            )
            other.commit()
        return original(db, card_id)

    monkeypatch.setattr(api, "read_spoken_card", edit_elsewhere_then_lock)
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
    original = api.read_spoken_card

    def delete_elsewhere_then_lock(db, card_id):
        assert spoken_recordings.get(spoken_key) is not None
        # Another worker deletes the card after this request read its revision; that
        # worker's cleanup never reaches this worker's cache, which keeps the clip.
        with Session(db_engine) as other:
            other.execute(delete(Card).where(Card.id == card_id))
            other.commit()
        return original(db, card_id)

    spoken_key = (card["id"], spoken_revision(db_engine, card["id"]))
    monkeypatch.setattr(api, "read_spoken_card", delete_elsewhere_then_lock)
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


@pytest.fixture
def other_worker(db_engine):
    """A separate connection pool, as another API worker process would have."""
    engine = create_engine(
        db_engine.url, connect_args={"timeout": 10} if is_sqlite(db_engine) else {}
    )
    try:
        yield engine
    finally:
        engine.dispose()


def is_sqlite(engine):
    return engine.dialect.name == "sqlite"


class BlockingTranscriber(FakeTranscriber):
    """A slow provider: ``transcribe`` waits until the test releases it."""

    def __init__(self):
        super().__init__()
        self.entered, self.release = Event(), Event()

    def transcribe(self, media_type, audio):
        self.entered.set()
        assert self.release.wait(10)
        return super().transcribe(media_type, audio)


def card_state(engine, card_id):
    """The committed spoken revision as another worker sees it; None once deleted."""
    with Session(engine) as db:
        return db.scalar(select(Card.spoken_revision).where(Card.id == card_id))


def unchanged_after(engine, card_id, initial, seconds=0.3):
    time.sleep(seconds)
    return card_state(engine, card_id) == initial


# Every write in this process that can delete a card or rotate its spoken revision.
API_CHANGES = ("edit", "delete_clip", "erase", "delete_card", "delete_deck")


def change_via_api(client, card, change):
    card_id = card["id"]
    requests = {
        "edit": lambda: client.put(
            f"/cards/{card_id}", json=card_payload(card, front="Explain a VPC in one minute.")
        ),
        "delete_clip": lambda: client.delete(f"/study/{card_id}/spoken/recording"),
        "erase": lambda: client.delete(f"/personal-data/recordings/{card_id}"),
        "delete_card": lambda: client.delete(f"/cards/{card_id}"),
        "delete_deck": lambda: client.delete(f"/decks/{card['deck_id']}"),
    }
    response = requests[change]()
    assert response.status_code in {200, 204}, response.text
    return response


def change_elsewhere(engine, card_id, change):
    """Commit a change from another worker, whose cleanup never reaches this cache."""
    statement = (
        delete(Card).where(Card.id == card_id)
        if change == "delete_card"
        # An edit, a clip deletion and a personal-data erase all rotate the revision.
        else update(Card).where(Card.id == card_id).values(spoken_revision=uuid4().hex)
    )
    with Session(engine) as other:
        other.execute(statement)
        other.commit()


@pytest.fixture
def slow_transcriber():
    slow = BlockingTranscriber()
    app.dependency_overrides[get_transcriber] = lambda: slow
    try:
        yield slow
    finally:
        slow.release.set()


@pytest.mark.parametrize("change", API_CHANGES)
def test_change_in_this_worker_waits_until_transcription_returns(
    client, other_worker, slow_transcriber, monkeypatch, change
):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"in flight", headers=RECORD)
    initial = card_state(other_worker, card["id"])
    observed = {}
    original = spoken_recordings.get

    with ThreadPoolExecutor(2) as pool:

        def start_change_after_recheck(key):
            # The recheck passed and the clip was not read yet: the change starts now.
            monkeypatch.setattr(spoken_recordings, "get", original)
            observed["change"] = pool.submit(change_via_api, client, card, change)
            observed["before_call"] = unchanged_after(other_worker, card["id"], initial)
            return original(key)

        monkeypatch.setattr(spoken_recordings, "get", start_change_after_recheck)
        job = pool.submit(client.post, f"{path}/transcribe", headers=approve(clip))
        assert slow_transcriber.entered.wait(5)
        # The bytes are with the provider and the change has still not committed.
        observed["during_call"] = unchanged_after(other_worker, card["id"], initial)
        slow_transcriber.release.set()
        response = job.result(timeout=10)
        observed["change"].result(timeout=10)

    assert (observed["before_call"], observed["during_call"]) == (True, True)
    assert response.status_code == 200
    assert response.json()["transcript"] == "Traffic leaves through the NAT gateway."
    assert slow_transcriber.calls == [("audio/webm", b"in flight")]
    # Only once the clip was no longer in use did the change commit.
    assert card_state(other_worker, card["id"]) != initial
    assert client.get(f"{path}/recording").status_code == 404
    assert client.post(f"{path}/transcribe", headers=approve(clip)).status_code == 404
    assert slow_transcriber.calls == [("audio/webm", b"in flight")]
    assert card_locks._locks == {}


def watch_replay_send(monkeypatch, on_message):
    """Run ``on_message`` before each ASGI message of a spoken replay is sent."""
    original = api.CurrentSpokenClip.__call__

    async def call(self, scope, receive, send):
        async def watched(message):
            await on_message(message)
            await send(message)

        await original(self, scope, receive, watched)

    monkeypatch.setattr(api.CurrentSpokenClip, "__call__", call)
    return lambda: monkeypatch.setattr(api.CurrentSpokenClip, "__call__", original)


@pytest.mark.parametrize("change", API_CHANGES)
def test_change_in_this_worker_waits_until_replay_body_is_sent(
    client, other_worker, monkeypatch, change
):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    assert client.post(spoken, content=b"in flight", headers=RECORD).status_code == 201
    initial = card_state(other_worker, card["id"])
    observed = {}

    with ThreadPoolExecutor(1) as pool:

        async def before_send(message):
            if message["type"] == "http.response.body":
                # The response was built and its headers sent; the body is not out yet.
                observed["change"] = pool.submit(change_via_api, client, card, change)
                observed["before_body"] = await asyncio.to_thread(
                    unchanged_after, other_worker, card["id"], initial
                )

        restore = watch_replay_send(monkeypatch, before_send)
        replay = client.get(spoken)
        observed["change"].result(timeout=10)
        restore()

    assert replay.status_code == 200
    assert replay.content == b"in flight"
    assert observed["before_body"] is True
    assert card_state(other_worker, card["id"]) != initial
    assert client.get(spoken).status_code == 404
    assert card_locks._locks == {}


@pytest.mark.parametrize("worker", ["this", "other"])
@pytest.mark.parametrize("change", ["edit", "delete_card"])
def test_change_committed_after_replay_response_is_built_is_never_sent(
    client, other_worker, monkeypatch, worker, change
):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    assert client.post(spoken, content=b"stale", headers=RECORD).status_code == 201
    original = api.CurrentSpokenClip.__call__

    async def change_then_send(self, scope, receive, send):
        # The endpoint already returned the response object; nothing was sent yet.
        if worker == "this":
            await asyncio.to_thread(change_via_api, client, card, change)
        else:
            await asyncio.to_thread(change_elsewhere, other_worker, card["id"], change)
        await original(self, scope, receive, send)

    monkeypatch.setattr(api.CurrentSpokenClip, "__call__", change_then_send)
    replay = client.get(spoken)
    assert replay.status_code == 404
    assert b"stale" not in replay.content
    detail = "Card not found" if change == "delete_card" else "Recording not found"
    assert replay.json() == {"detail": detail}


# Another API worker process, serving one card write through the app's own code path.
WORKER_PROCESS = """
import json, sys
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session
from app.db import get_db
from app.main import app

url, card, change = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3]
engine = create_engine(url, connect_args={"timeout": 10} if url.startswith("sqlite") else {})
if url.startswith("sqlite"):
    event.listen(engine, "connect", lambda conn, _: conn.execute("PRAGMA foreign_keys=ON"))

def override_db():
    with Session(engine) as session:
        yield session

app.dependency_overrides[get_db] = override_db
fields = "deck_id front back kind source_label accepted_answers explanation".split()
with TestClient(app) as client:
    print("ready", flush=True)
    sys.stdin.readline()
    if change == "edit":
        payload = {name: card[name] for name in fields}
        payload["front"] = "Explain a VPC in one minute."
        response = client.put(f"/cards/{card['id']}", json=payload)
    else:
        response = client.delete(f"/cards/{card['id']}")
    print(response.status_code, flush=True)
"""


class WorkerProcess:
    """A separate API worker process; ``start`` makes it send one write through the API."""

    def __init__(self, engine, card, change):
        url = engine.url.render_as_string(hide_password=False)
        self.process = subprocess.Popen(
            [sys.executable, "-c", WORKER_PROCESS, url, json.dumps(card), change],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            cwd=Path(__file__).resolve().parent.parent,
        )
        assert self.process.stdout.readline().strip() == "ready"

    def start(self):
        self.process.stdin.write("go\n")
        self.process.stdin.flush()

    def status(self, timeout=15):
        output, _ = self.process.communicate(timeout=timeout)
        return int(output.strip())

    def stop(self):
        if self.process.poll() is None:
            self.process.kill()
        self.process.communicate()


def changes_within(engine, card_id, initial, seconds):
    """Whether the committed card state changes within ``seconds``."""
    deadline = time.monotonic() + seconds
    while card_state(engine, card_id) == initial:
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)
    return True


@pytest.mark.parametrize("change", ["edit", "delete_card"])
@pytest.mark.parametrize("route", ["replay", "transcribe"])
def test_change_from_another_worker_process_waits_until_clip_is_out(
    client, other_worker, slow_transcriber, monkeypatch, route, change
):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"in flight", headers=RECORD)
    initial = card_state(other_worker, card["id"])
    worker = WorkerProcess(other_worker, card, change)
    observed = {}
    original = spoken_recordings.get
    try:

        def start_change_after_recheck(key):
            # The recheck passed and the clip was not read yet: the other process
            # starts its write now, with its own connections and no shared memory.
            monkeypatch.setattr(spoken_recordings, "get", original)
            worker.start()
            observed["before_use"] = changes_within(other_worker, card["id"], initial, 1)
            return original(key)

        async def before_send(message):
            if message["type"] == "http.response.body":
                observed["before_body"] = await asyncio.to_thread(
                    changes_within, other_worker, card["id"], initial, 0.5
                )

        monkeypatch.setattr(spoken_recordings, "get", start_change_after_recheck)
        if route == "replay":
            restore = watch_replay_send(monkeypatch, before_send)
            response = client.get(f"{path}/recording")
            restore()
        else:
            with ThreadPoolExecutor(1) as pool:
                job = pool.submit(client.post, f"{path}/transcribe", headers=approve(clip))
                assert slow_transcriber.entered.wait(5)
                observed["during_call"] = changes_within(other_worker, card["id"], initial, 0.5)
                slow_transcriber.release.set()
                response = job.result(timeout=10)
        assert worker.status() in {200, 204}
    finally:
        worker.stop()

    # The other process committed only once the clip was no longer in use.
    assert observed["before_use"] is False
    assert response.status_code == 200
    if route == "replay":
        assert response.content == b"in flight"
        assert observed["before_body"] is False
    else:
        assert observed["during_call"] is False
        assert response.json()["transcript"] == "Traffic leaves through the NAT gateway."
        assert slow_transcriber.calls == [("audio/webm", b"in flight")]
    assert card_state(other_worker, card["id"]) != initial
    assert client.get(f"{path}/recording").status_code == 404
    assert client.post(f"{path}/transcribe", headers=approve(clip)).status_code == 404
    # Nothing was sent to the transcriber after the change.
    assert len(slow_transcriber.calls) == (route == "transcribe")
    assert card_locks._locks == {} and card_locks._files == {}


@pytest.mark.parametrize("change", ["delete_card", "rotate_revision"])
@pytest.mark.parametrize("route", ["replay", "transcribe"])
def test_raw_sql_change_from_another_worker_after_recheck(
    client, db_engine, other_worker, slow_transcriber, monkeypatch, route, change
):
    """A write that bypasses the API: ordered by row locks on PostgreSQL only."""
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"in flight", headers=RECORD)
    committed, observed = Event(), {}
    original = spoken_recordings.get

    with ThreadPoolExecutor(2) as pool:

        def commit_elsewhere():
            change_elsewhere(other_worker, card["id"], change)
            committed.set()

        def start_change_after_recheck(key):
            monkeypatch.setattr(spoken_recordings, "get", original)
            observed["change"] = pool.submit(commit_elsewhere)
            observed["committed_before_use"] = committed.wait(1)
            return original(key)

        async def before_send(message):
            if message["type"] == "http.response.body":
                observed["committed_before_body"] = await asyncio.to_thread(committed.wait, 0.5)

        monkeypatch.setattr(spoken_recordings, "get", start_change_after_recheck)
        if route == "replay":
            restore = watch_replay_send(monkeypatch, before_send)
            response = client.get(f"{path}/recording")
            restore()
        else:
            job = pool.submit(client.post, f"{path}/transcribe", headers=approve(clip))
            assert slow_transcriber.entered.wait(5)
            observed["committed_during_call"] = committed.wait(0.5)
            slow_transcriber.release.set()
            response = job.result(timeout=10)
        observed["change"].result(timeout=10)

    assert committed.is_set()
    if is_sqlite(db_engine):
        # SQLite has no row locks and raw SQL takes no card lock, so the write commits
        # at once. docs/SPOKEN_DRILLS.md states this limit; the clip was already
        # checked out, and a transcript returned after the change is discarded.
        assert observed["committed_before_use"] is True
        if route == "replay":
            assert (response.status_code, response.content) == (200, b"in flight")
        else:
            assert response.status_code == 409
            assert response.json() == {
                "detail": "Card changed during transcription. The transcript was discarded."
            }
            assert slow_transcriber.calls == [("audio/webm", b"in flight")]
    else:
        # The row lock makes the other worker wait until the clip is no longer in use.
        assert observed["committed_before_use"] is False
        assert response.status_code == 200
        if route == "replay":
            assert response.content == b"in flight"
            assert observed["committed_before_body"] is False
        else:
            assert observed["committed_during_call"] is False
            assert slow_transcriber.calls == [("audio/webm", b"in flight")]
    assert client.get(f"{path}/recording").status_code == 404
    assert client.post(f"{path}/transcribe", headers=approve(clip)).status_code == 404


# Holds the cross-process lock of one card, as a replay in another worker would.
LOCK_HOLDER = """
import sys
from app.card_locks import card_locks
assert card_locks.acquire([int(sys.argv[2])], 0, sys.argv[1])
print("held", flush=True)
sys.stdin.readline()
card_locks.release([int(sys.argv[2])], sys.argv[1])
"""


def test_sqlite_card_locks_span_worker_processes(client, db_engine, monkeypatch):
    if not is_sqlite(db_engine):
        pytest.skip("PostgreSQL orders worker processes with row locks")
    card = drill_card(client)
    other = drill_card(client, "net-dns", deck_id=card["deck_id"])
    with Session(db_engine) as db:
        path = card_locks_module.card_lock_path(db)
    assert path == f"{Path(db_engine.url.database).resolve()}.card-locks"
    holder = subprocess.Popen(
        [sys.executable, "-c", LOCK_HOLDER, path, str(card["id"])],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        cwd=Path(__file__).resolve().parent.parent,
    )
    try:
        assert holder.stdout.readline().strip() == "held"
        monkeypatch.setattr(card_locks_module, "CARD_LOCK_TIMEOUT", 0.3)
        busy = (503, {"detail": "Card is busy. Retry in a moment."})
        spoken = f"/study/{card['id']}/spoken/recording"
        assert client.post(spoken, content=b"clip", headers=RECORD).status_code == 201
        edited = card_payload(card, front="Explain a VPC in one minute.")
        for response in (
            client.get(spoken),
            client.put(f"/cards/{card['id']}", json=edited),
            client.delete(f"/cards/{card['id']}"),
        ):
            assert (response.status_code, response.json()) == busy
        # Other cards are never held up by the busy one.
        started = time.monotonic()
        edited_other = card_payload(other, front="Explain DNS resolution step by step.")
        assert client.put(f"/cards/{other['id']}", json=edited_other).status_code == 200
        assert time.monotonic() - started < 1
        holder.stdin.write("release\n")
        holder.stdin.flush()
        assert holder.wait(10) == 0
    finally:
        if holder.poll() is None:
            holder.kill()
        holder.communicate()
    assert client.get(spoken).content == b"clip"
    assert client.put(f"/cards/{card['id']}", json=edited).status_code == 200
    assert card_locks._locks == {} and card_locks._files == {}


def postgres_waiting_backends(engine):
    with engine.connect() as connection:
        return connection.scalar(
            text(
                "SELECT count(*) FROM pg_stat_activity "
                "WHERE datname = current_database() AND wait_event_type = 'Lock'"
            )
        )


def postgres_write_lock_holders(engine):
    with engine.connect() as connection:
        return connection.scalar(
            text("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted")
        )


def test_postgres_card_write_waits_for_a_card_in_use_without_the_write_lock(
    client, db_engine, other_worker
):
    if is_sqlite(db_engine):
        pytest.skip("Only PostgreSQL orders worker processes with row locks")
    card = drill_card(client)
    other = drill_card(client, "net-dns", deck_id=card["deck_id"])
    with ThreadPoolExecutor(1) as pool, Session(other_worker) as transcription:
        # Another worker is transcribing the card: it holds FOR SHARE on the row.
        transcription.execute(
            select(Card.id).where(Card.id == card["id"]).with_for_update(read=True)
        )
        edited = card_payload(card, front="Explain a VPC in one minute.")
        waiting = pool.submit(client.put, f"/cards/{card['id']}", json=edited)
        deadline = time.monotonic() + 5
        while postgres_waiting_backends(other_worker) < 1:
            assert time.monotonic() < deadline and not waiting.done()
            time.sleep(0.02)
        # The waiting edit holds no personal-data write lock.
        assert postgres_write_lock_holders(other_worker) == 0
        started = time.monotonic()
        edited_other = card_payload(other, front="Explain DNS resolution step by step.")
        assert client.put(f"/cards/{other['id']}", json=edited_other).status_code == 200
        assert client.post("/decks", json={"name": "Another deck"}).status_code == 201
        assert time.monotonic() - started < 2
        assert not waiting.done()
        transcription.rollback()
        assert waiting.result(timeout=10).status_code == 200
    assert client.get(f"/cards/{card['id']}").json()["front"] == "Explain a VPC in one minute."
    assert card_locks._locks == {}


def test_postgres_card_write_waits_a_bounded_time_for_a_card_in_use(
    client, db_engine, other_worker, monkeypatch
):
    if is_sqlite(db_engine):
        pytest.skip("Only PostgreSQL orders worker processes with row locks")
    card = drill_card(client)
    monkeypatch.setattr(card_locks_module, "CARD_LOCK_TIMEOUT", 0.3)
    busy = (503, {"detail": "Card is busy. Retry in a moment."})
    edited = card_payload(card, front="Explain a VPC in one minute.")
    with Session(other_worker) as transcription:
        transcription.execute(
            select(Card.id).where(Card.id == card["id"]).with_for_update(read=True)
        )
        started = time.monotonic()
        for response in (
            client.put(f"/cards/{card['id']}", json=edited),
            client.delete(f"/cards/{card['id']}"),
            client.delete(f"/decks/{card['deck_id']}"),
        ):
            assert (response.status_code, response.json()) == busy
        assert time.monotonic() - started < 3
        transcription.rollback()
    assert card_locks._locks == {}
    assert client.put(f"/cards/{card['id']}", json=edited).status_code == 200


def test_slow_transcription_never_blocks_writes_to_other_cards(
    client, other_worker, slow_transcriber
):
    card = drill_card(client)
    other = drill_card(client, "net-dns", deck_id=card["deck_id"])
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"answer", headers=RECORD)

    with ThreadPoolExecutor(2) as pool:
        job = pool.submit(client.post, f"{path}/transcribe", headers=approve(clip))
        assert slow_transcriber.entered.wait(5)
        started = time.monotonic()
        edited = card_payload(other, front="Explain DNS resolution step by step.")
        assert client.put(f"/cards/{other['id']}", json=edited).status_code == 200
        assert client.post(f"/study/{other['id']}/grade", json={"quality": 4}).status_code == 201
        new_card = {"deck_id": card["deck_id"], "front": "A", "back": "B"}
        created = client.post("/cards", json=new_card)
        assert created.status_code == 201
        assert client.delete(f"/cards/{created.json()['id']}").status_code == 204
        with Session(other_worker) as db:
            db.execute(update(Card).where(Card.id == other["id"]).values(explanation="Ports"))
            db.commit()
        # SQLite's busy timeout is 5 seconds; none of these writes waited for the call.
        assert time.monotonic() - started < 2
        # A write to the card being transcribed waits instead of failing.
        same = pool.submit(
            client.put, f"/cards/{card['id']}", json=card_payload(card, front="VPC in brief.")
        )
        time.sleep(0.3)
        assert not same.done()
        slow_transcriber.release.set()
        assert job.result(timeout=10).status_code == 200
        assert same.result(timeout=10).status_code == 200
    assert client.get(f"{path}/recording").status_code == 404


def test_spoken_use_and_card_writes_wait_a_bounded_time_for_a_busy_card(
    client, transcriber, monkeypatch
):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"busy", headers=RECORD)
    monkeypatch.setattr(card_locks_module, "CARD_LOCK_TIMEOUT", 0.2)
    busy = {"detail": "Card is busy. Retry in a moment."}
    edited = card_payload(card, front="Explain a VPC in one minute.")
    with card_locks.hold([card["id"]]):
        # Another request of this process is using or changing the card.
        for response in (
            client.get(f"{path}/recording"),
            client.post(f"{path}/transcribe", headers=approve(clip)),
            client.put(f"/cards/{card['id']}", json=edited),
            client.delete(f"/cards/{card['id']}"),
        ):
            assert (response.status_code, response.json()) == (503, busy)
    assert transcriber.calls == []
    assert card_locks._locks == {}
    assert client.get(f"{path}/recording").content == b"busy"
    assert client.post(f"{path}/transcribe", headers=approve(clip)).status_code == 200


def test_transcription_waits_a_bounded_time_for_a_postgres_row_lock(
    client, db_engine, other_worker, transcriber, monkeypatch
):
    if is_sqlite(db_engine):
        pytest.skip("Only PostgreSQL takes a row lock for spoken clips")
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"busy", headers=RECORD)
    monkeypatch.setattr(api, "SPOKEN_ROW_LOCK_TIMEOUT_MS", 200)
    with Session(other_worker) as writer:
        # Another worker is in the middle of changing the card and holds its row.
        writer.execute(select(Card.id).where(Card.id == card["id"]).with_for_update())
        response = client.post(f"{path}/transcribe", headers=approve(clip))
        writer.rollback()
    assert response.status_code == 503
    assert response.json() == {"detail": "Card is busy. Retry in a moment."}
    assert transcriber.calls == []
    assert client.post(f"{path}/transcribe", headers=approve(clip)).status_code == 200


def test_write_waiting_for_a_busy_card_holds_no_database_lock(client, other_worker):
    card = drill_card(client)
    other = drill_card(client, "net-dns")
    in_use, release = Event(), Event()

    def use_card():
        # A replay or transcription of the card in this process.
        with card_locks.hold([card["id"]]):
            in_use.set()
            assert release.wait(10)

    with ThreadPoolExecutor(2) as pool:
        use = pool.submit(use_card)
        assert in_use.wait(5)
        deletion = pool.submit(client.delete, f"/decks/{card['deck_id']}")
        deadline = time.monotonic() + 5
        while card_locks._locks[card["id"]][1] < 2:
            # Wait until the deletion is queued on the card lock.
            assert time.monotonic() < deadline and not deletion.done()
            time.sleep(0.01)
        started = time.monotonic()
        # The waiting deletion holds no database lock: other writes go through at once,
        # including another worker adding a card to the deck being deleted.
        edited = card_payload(other, front="Explain DNS resolution step by step.")
        assert client.put(f"/cards/{other['id']}", json=edited).status_code == 200
        with Session(other_worker) as db:
            added = Card(deck_id=card["deck_id"], front="F", back="B", kind="behavioral")
            db.add(added)
            db.commit()
            added_id = added.id
        assert time.monotonic() - started < 2
        assert not deletion.done()
        release.set()
        use.result(timeout=5)
        assert deletion.result(timeout=10).status_code == 204
    # The restarted deletion also locked and deleted the card added meanwhile.
    assert card_state(other_worker, card["id"]) is None
    assert card_state(other_worker, added_id) is None
    assert card_state(other_worker, other["id"]) is not None
    assert card_locks._locks == {}


def test_replay_releases_the_card_when_sending_fails(client, monkeypatch):
    card = drill_card(client)
    spoken = f"/study/{card['id']}/spoken/recording"
    assert client.post(spoken, content=b"clip", headers=RECORD).status_code == 201

    async def client_went_away(message):
        if message["type"] == "http.response.body":
            raise OSError("client disconnected")

    restore = watch_replay_send(monkeypatch, client_went_away)
    with pytest.raises(OSError):
        client.get(spoken)
    restore()
    assert card_locks._locks == {}
    assert client.get(spoken).content == b"clip"
