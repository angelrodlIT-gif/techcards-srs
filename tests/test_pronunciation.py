import asyncio
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Semaphore

import pytest
from sqlalchemy import create_engine, event
from starlette.requests import Request

from app.models import Base

HEADERS = {"Recording-Consent": "true", "Content-Type": "audio/webm"}


@pytest.fixture
def db_engine(tmp_path):
    url = os.getenv("TEST_DATABASE_URL", f"sqlite:///{tmp_path / 'test.db'}")
    engine = create_engine(url, pool_size=1, max_overflow=0, pool_timeout=2)
    Base.metadata.create_all(engine)
    try:
        yield engine
    finally:
        Base.metadata.drop_all(engine)
        engine.dispose()


@pytest.fixture(autouse=True)
def direct_host(client):
    client.headers["Host"] = "localhost"


@pytest.mark.parametrize("change", ["edit", "recreate", "none"])
def test_upload_revalidates_after_streaming(client, db_engine, monkeypatch, change):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    payload = {"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"}
    card = client.post("/cards", json=payload).json()
    recording = f"/study/{card['id']}/pronunciation/recording"
    card_url = f"/cards/{card['id']}"
    current_recording = recording
    paused, resume = Semaphore(0), Event()
    connections = set()

    def checkout(_, record, __):
        connections.add(record)

    def checkin(_, record):
        connections.remove(record)

    event.listen(db_engine, "checkout", checkout)
    event.listen(db_engine, "checkin", checkin)
    original = Request.stream

    async def stream(request):
        if request.headers.get("x-test-pause"):
            paused.release()
            assert await asyncio.to_thread(resume.wait, 5)
        async for chunk in original(request):
            yield chunk

    monkeypatch.setattr(Request, "stream", stream)
    with ThreadPoolExecutor(max_workers=4) as jobs:
        old = jobs.submit(
            client.post, recording, content=b"old", headers={**HEADERS, "X-Test-Pause": "1"}
        )
        try:
            assert paused.acquire(timeout=5), old.result() if old.done() else None
            if change == "none":
                peers = [
                    jobs.submit(
                        client.post,
                        recording,
                        content=b"old",
                        headers={**HEADERS, "X-Test-Pause": "1"},
                    )
                    for _ in range(2)
                ]
                for _ in peers:
                    assert paused.acquire(timeout=5)
                assert not connections
                assert jobs.submit(client.get, card_url).result(timeout=2).status_code == 200
            else:
                if change == "edit":
                    assert (
                        client.put(card_url, json={**payload, "back": "New reference"}).status_code
                        == 200
                    )
                else:
                    assert client.delete(card_url).status_code == 204
                    replacement = client.post("/cards", json=payload).json()
                    assert replacement["id"] > card["id"]
                    current_recording = f"/study/{replacement['id']}/pronunciation/recording"
                assert (
                    client.post(current_recording, content=b"new", headers=HEADERS).status_code
                    == 201
                )
        finally:
            resume.set()
        if change == "none":
            assert all(peer.result(timeout=5).status_code == 201 for peer in peers)
        assert (
            old.result(timeout=5).status_code == {"none": 201, "edit": 409, "recreate": 404}[change]
        )
    assert client.get(current_recording).content == (b"old" if change == "none" else b"new")


def test_recording_controls_and_transcript_fallback(client):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    base = f"/study/{card['id']}/pronunciation"
    recording = f"{base}/recording"
    assert client.post(recording, content=b"audio").status_code == 422
    assert (
        client.post(
            recording, content=b"audio", headers={**HEADERS, "X-Forwarded-For": "127.0.0.1"}
        ).status_code
        == 403
    )
    assert (
        client.post(recording, content=b"x" * (512 * 1024 + 1), headers=HEADERS).status_code == 413
    )
    assert client.post(recording, content=b"clip", headers=HEADERS).status_code == 201
    replay = client.get(recording)
    assert replay.content == b"clip"
    assert replay.headers["cache-control"] == "no-store"
    assert client.delete(recording).status_code == 204
    assert client.get(recording).status_code == 404
    result = client.post(
        f"{base}/compare", json={"microphone_available": False, "spoken_transcript": "Deploy"}
    ).json()
    assert result["recording_status"] == "microphone_denied_fallback"
    assert result["matched_terms"] == ["deploy"]
    assert result["missing_terms"] == ["the", "service"]


def test_edit_preserves_upload_completed_after_reference_commit(client, monkeypatch):
    import app.main as api

    deck = client.post("/decks", json={"name": "Practice"}).json()
    payload = {"deck_id": deck["id"], "front": "Repeat", "back": "First reference"}
    card = client.post("/cards", json=payload).json()
    card_url = f"/cards/{card['id']}"
    recording = f"/study/{card['id']}/pronunciation/recording"
    assert client.post(recording, content=b"previous", headers=HEADERS).status_code == 201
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
        edit = jobs.submit(client.put, card_url, json={**payload, "back": "New reference"})
        try:
            assert committed.wait(5)
            assert client.post(recording, content=b"valid", headers=HEADERS).status_code == 201
        finally:
            uploaded.set()
        assert edit.result(timeout=5).status_code == 200
    assert client.get(recording).content == b"valid"


def test_stale_upload_cannot_evict_recreated_cards_recording(client, monkeypatch):
    import app.main as api
    from app.pronunciation import MAX_CLIPS

    deck = client.post("/decks", json={"name": "Practice"}).json()
    payload = {"deck_id": deck["id"], "front": "Repeat", "back": "Reference"}
    card = client.post("/cards", json=payload).json()
    card_url = f"/cards/{card['id']}"
    recording = f"/study/{card['id']}/pronunciation/recording"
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
        stale = jobs.submit(client.post, recording, content=b"stale", headers=HEADERS)
        try:
            assert validated.wait(5)
            assert client.delete(card_url).status_code == 204
            replacement = client.post("/cards", json=payload).json()
            assert replacement["id"] > card["id"]
            current_recording = f"/study/{replacement['id']}/pronunciation/recording"
            assert (
                client.post(current_recording, content=b"new", headers=HEADERS).status_code == 201
            )
            assert client.get(current_recording).content == b"new"
            for _ in range(MAX_CLIPS - 1):
                other = client.post("/cards", json=payload).json()
                path = f"/study/{other['id']}/pronunciation/recording"
                assert client.post(path, content=b"other", headers=HEADERS).status_code == 201
        finally:
            resume.set()
        rejected = stale.result(timeout=5)
    replay = client.get(current_recording)
    assert (rejected.status_code, replay.status_code, replay.content) == (409, 200, b"new")


def test_personal_export_and_erasure_of_current_recording(client):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards", json={"deck_id": deck["id"], "front": "Repeat", "back": "Answer"}
    ).json()
    card_id = card["id"]
    recording = f"/study/{card_id}/pronunciation/recording"
    assert client.post(recording, content=b"sample", headers=HEADERS).status_code == 201

    export = "/personal-data/export"
    assert "recordings" not in client.get(export).json()["data"]
    audio_export = f"{export}?include_recordings=true"
    assert client.get(audio_export, headers={"Forwarded": "for=localhost"}).status_code == 403
    snapshot = client.get(audio_export)
    assert snapshot.headers["Cache-Control"] == "no-store"
    assert snapshot.json()["data"]["recordings"] == [
        {"card_id": card_id, "media_type": "audio/webm", "audio_base64": "c2FtcGxl"}
    ]

    erase = f"/personal-data/recordings/{card_id}"
    assert client.delete(erase, headers={"Forwarded": "for=localhost"}).status_code == 403
    assert client.delete(erase).status_code == 204
    assert client.delete(erase).status_code == 404
    assert client.get(recording).status_code == 404
    assert client.get(audio_export).json()["data"]["recordings"] == []
    assert client.get(f"/cards/{card_id}").status_code == 200


@pytest.mark.parametrize("method", ["GET", "DELETE"])
@pytest.mark.parametrize(
    "header",
    [
        "Forwarded",
        "X-Forwarded-For",
        "X-Forwarded-Host",
        "X-Forwarded-Proto",
        "X-Forwarded-Port",
        "X-Forwarded-Prefix",
        "X-Forwarded-Custom",
        "X-Real-IP",
        "Via",
        "CF-Connecting-IP",
        "True-Client-IP",
        "X-Client-IP",
        "X-Cluster-Client-IP",
        "Fastly-Client-IP",
    ],
)
def test_recording_controls_reject_proxy_headers(client, header, method):
    path = (
        "/personal-data/export?include_recordings=true"
        if method == "GET"
        else "/personal-data/recordings/1"
    )
    assert client.request(method, path, headers={header: "proxy"}).status_code == 403


def test_recording_etag_preconditions_and_take_id_withdrawal(client):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    # Empty slot returns 404 with authoritative empty-slot ETag.
    empty = client.get(recording)
    assert empty.status_code == 404
    empty_etag = empty.headers["etag"]
    assert empty_etag.endswith('#empty"')

    # First upload succeeds with If-Match matching empty-slot ETag.
    take_a = client.post(
        recording,
        content=b"same-bytes",
        headers={**HEADERS, "X-Pronunciation-Take-Id": "take-a", "If-Match": empty_etag},
    )
    assert take_a.status_code == 201
    etag_a = take_a.headers["etag"]
    assert take_a.headers["x-pronunciation-take-id"] == "take-a"
    assert take_a.json()["etag"] == etag_a
    assert take_a.json()["take_id"] == "take-a"

    # GET returns ETag and supports 304 Not Modified via If-None-Match.
    fetched = client.get(recording)
    assert fetched.status_code == 200
    assert fetched.headers["etag"] == etag_a
    assert fetched.headers["x-pronunciation-take-id"] == "take-a"
    assert client.get(recording, headers={"If-None-Match": etag_a}).status_code == 304

    # Another tab attempting first save with stale empty-slot ETag gets 412.
    stale_first = client.post(
        recording,
        content=b"other-bytes",
        headers={**HEADERS, "X-Pronunciation-Take-Id": "take-stale", "If-Match": empty_etag},
    )
    assert stale_first.status_code == 412
    assert stale_first.headers["etag"] == etag_a

    # Targeted withdrawal of take-b before take-b arrives records tombstone without deleting take-a.
    withdraw_b = client.delete(recording, headers={"X-Pronunciation-Take-Id": "take-b"})
    assert withdraw_b.status_code == 204
    assert withdraw_b.headers["x-pronunciation-clip-deleted"] == "false"
    assert client.get(recording).headers["etag"] == etag_a

    # Late-arriving POST for withdrawn take-b is rejected with 409 and never overwrites take-a.
    late_b = client.post(
        recording,
        content=b"same-bytes",
        headers={**HEADERS, "X-Pronunciation-Take-Id": "take-b", "If-Match": etag_a},
    )
    assert late_b.status_code == 409
    assert client.get(recording).headers["etag"] == etag_a

    # Replacing take-a with byte-identical take-c produces a distinct ETag.
    take_c = client.post(
        recording,
        content=b"same-bytes",
        headers={**HEADERS, "X-Pronunciation-Take-Id": "take-c", "If-Match": etag_a},
    )
    assert take_c.status_code == 201
    etag_c = take_c.headers["etag"]
    assert etag_c != etag_a

    # Conditional DELETE with stale etag_a returns 412 and preserves take-c.
    stale_delete = client.delete(recording, headers={"If-Match": etag_a})
    assert stale_delete.status_code == 412
    assert stale_delete.headers["etag"] == etag_c
    assert client.get(recording).headers["etag"] == etag_c

    # Targeted DELETE for take-c removes take-c.
    del_c = client.delete(
        recording, headers={"X-Pronunciation-Take-Id": "take-c", "If-Match": etag_c}
    )
    assert del_c.status_code == 204
    assert del_c.headers["x-pronunciation-clip-deleted"] == "true"
    assert client.get(recording).status_code == 404


def test_recording_store_atomic_replacement_at_capacity(monkeypatch):
    import app.pronunciation as pron

    monkeypatch.setattr(pron, "MAX_CLIPS", 3)
    store = pron.RecordingStore()
    try:
        store.put((1, "r1"), "audio/webm", b"c1", take_id="t1")
        store.put((2, "r2"), "audio/webm", b"c2", take_id="t2")
        store.put((3, "r3"), "audio/webm", b"c3", take_id="t3")
        assert len(store._clips) == 3

        # Replacing card 1 at capacity must not evict card 2 or card 3.
        store.put((1, "r1"), "audio/webm", b"c1-v2", take_id="t1-v2")
        assert len(store._clips) == 3
        assert store.get((1, "r1")) == ("audio/webm", b"c1-v2")
        assert store.get((2, "r2")) == ("audio/webm", b"c2")
        assert store.get((3, "r3")) == ("audio/webm", b"c3")

        # Replacing card 1 with a rotated key via replace_key is also atomic at capacity.
        store.put((1, "r1-new"), "audio/webm", b"c1-v3", take_id="t1-v3", replace_key=(1, "r1"))
        assert len(store._clips) == 3
        assert store.get((1, "r1-new")) == ("audio/webm", b"c1-v3")
        assert store.get((2, "r2")) == ("audio/webm", b"c2")
        assert store.get((3, "r3")) == ("audio/webm", b"c3")
    finally:
        store.clear()


def test_take_id_none_never_shares_the_empty_slot_etag(client):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    # Tab 1 observes the empty slot.
    empty_etag = client.get(recording).headers["etag"]

    # Tab 2 saves a take whose accepted id is literally "none".
    saved = client.post(
        recording,
        content=b"unseen-take",
        headers={**HEADERS, "X-Pronunciation-Take-Id": "none", "If-None-Match": "*"},
    )
    assert saved.status_code == 201
    assert saved.headers["etag"] != empty_etag

    # Tab 1's stale empty-slot precondition must not erase the take it never saw.
    stale_delete = client.delete(recording, headers={"If-Match": empty_etag})
    assert stale_delete.status_code == 412
    assert stale_delete.headers["etag"] == saved.headers["etag"]
    stale_post = client.post(
        recording,
        content=b"tab-1",
        headers={**HEADERS, "X-Pronunciation-Take-Id": "tab-1", "If-Match": empty_etag},
    )
    assert stale_post.status_code == 412
    kept = client.get(recording)
    assert kept.status_code == 200
    assert kept.content == b"unseen-take"
    assert kept.headers["x-pronunciation-take-id"] == "none"


def test_recording_responses_carry_authoritative_expiry(client, monkeypatch):
    import app.pronunciation as pron

    clock = [1000.0]
    monkeypatch.setattr(pron.time, "monotonic", lambda: clock[0])
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    saved = client.post(
        recording, content=b"clip", headers={**HEADERS, "X-Pronunciation-Take-Id": "take-a"}
    )
    assert saved.status_code == 201
    assert saved.headers["x-pronunciation-expires-in"] == str(pron.TTL)
    assert saved.json()["expires_in_seconds"] == pron.TTL

    clock[0] += 3000.5
    fetched = client.get(recording)
    assert fetched.status_code == 200
    assert fetched.headers["x-pronunciation-expires-in"] == str(pron.TTL - 3001)
    not_modified = client.get(recording, headers={"If-None-Match": fetched.headers["etag"]})
    assert not_modified.status_code == 304
    assert not_modified.headers["x-pronunciation-expires-in"] == str(pron.TTL - 3001)

    # Past the TTL the clip is gone even if the background expiry timer has not run yet.
    clock[0] += 600
    assert client.get(recording).status_code == 404
