import pytest

from app.main import app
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


def drill_card(client, template_id="net-vpc"):
    deck = client.post("/decks", json={"name": "Spoken drills"}).json()
    response = client.post(f"/templates/{template_id}/cards", json={"deck_id": deck["id"]})
    assert response.status_code == 201
    return response.json()


@pytest.mark.parametrize("template_id", DRILLS)
def test_record_replay_and_discard_each_drill(client, template_id):
    card = drill_card(client, template_id)
    recording = f"/study/{card['id']}/spoken/recording"
    assert client.post(recording, content=b"clip", headers=RECORD).json() == {
        "card_id": card["id"],
        "media_type": "audio/webm",
        "size_bytes": 4,
        "expires_in_seconds": 3600,
    }
    replay = client.get(recording)
    assert (replay.content, replay.headers["cache-control"]) == (b"clip", "no-store")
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


def test_spoken_recording_is_in_personal_audio_export(client):
    card = drill_card(client, "star-troubleshooting")
    recording = f"/study/{card['id']}/spoken/recording"
    assert client.post(recording, content=b"story", headers=RECORD).status_code == 201
    export = client.get("/personal-data/export?include_recordings=true").json()
    assert export["data"]["recordings"] == [
        {
            "card_id": card["id"],
            "media_type": "audio/webm",
            "audio_base64": "c3Rvcnk=",
            "kind": "spoken",
        }
    ]
    assert client.delete(f"/cards/{card['id']}").status_code == 204
    assert client.get(recording).status_code == 404


def test_transcription_requires_opt_in_and_is_disabled_by_default(client):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    assert client.post(f"{path}/recording", content=b"clip", headers=RECORD).status_code == 201
    assert client.post(f"{path}/transcribe").status_code == 422
    assert client.post(f"{path}/transcribe", headers={"Transcription-Opt-In": "1"}).status_code == (
        422
    )
    disabled = client.post(f"{path}/transcribe", headers=OPT_IN)
    assert disabled.status_code == 503
    assert "type your transcript" in disabled.json()["detail"].lower()


def test_transcription_never_runs_without_opt_in(client, transcriber):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    assert client.post(f"{path}/transcribe").status_code == 422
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


def test_feedback_uses_corrected_transcript_with_interview_rubric(client, transcriber):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    clip = client.post(f"{path}/recording", content=b"clip", headers=RECORD)
    transcriber.result = "A private sub net needs a direct route to an internet gate way"
    machine = client.post(f"{path}/transcribe", headers=approve(clip)).json()["transcript"]

    unreviewed = {"transcript": machine, "transcript_reviewed": False}
    assert client.post(f"{path}/feedback", json=unreviewed).status_code == 422
    assert client.post(f"{path}/feedback", json={"transcript": machine}).status_code == 422
    assert (
        client.post(
            f"{path}/feedback", json={"transcript": machine, "transcript_reviewed": "true"}
        ).status_code
        == 422
    )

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
    forwarded = {"X-Forwarded-For": "10.0.0.1"}
    path = f"/study/{card['id']}/spoken/feedback"
    assert client.post(path, json=payload, headers=forwarded).status_code == 403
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
    assert sorted(export["data"]["recordings"], key=lambda clip: "kind" in clip) == [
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


def test_transcription_rejects_a_clip_replaced_after_replay(client, transcriber):
    card = drill_card(client)
    path = f"/study/{card['id']}/spoken"
    client.post(f"{path}/recording", content=b"first", headers=RECORD)
    replay = client.get(f"{path}/recording")
    assert replay.content == b"first"
    approved = {**OPT_IN, "If-Match": replay.headers["ETag"]}

    # Another tab replaces the clip, and a pronunciation clip exists too.
    client.post(f"{path}/recording", content=b"second", headers=RECORD)
    client.post(f"/study/{card['id']}/pronunciation/recording", content=b"first", headers=RECORD)
    stale = client.post(f"{path}/transcribe", headers=approved)
    assert stale.status_code == 412
    assert client.post(f"{path}/transcribe", headers=OPT_IN).status_code == 428
    assert client.post(f"{path}/transcribe", headers={**OPT_IN, "If-Match": "*"}).status_code == (
        412
    )
    assert transcriber.calls == []

    current = client.get(f"{path}/recording")
    fresh = {**OPT_IN, "If-Match": current.headers["ETag"]}
    assert client.post(f"{path}/transcribe", headers=fresh).status_code == 200
    assert transcriber.calls == [("audio/webm", b"second")]
