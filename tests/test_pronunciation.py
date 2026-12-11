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


def test_etag_and_if_match_preconditions_on_post_get_delete(client):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    # Initial GET returns 404 with strong empty-slot ETag and Cache-Control: no-store
    initial = client.get(recording)
    assert initial.status_code == 404
    assert initial.headers["cache-control"] == "no-store"
    empty_etag = initial.headers["etag"]
    assert empty_etag.endswith(':none"')

    # Conditional POST with wrong If-Match fails with 412 and returns current ETag
    wrong = client.post(
        recording, content=b"wrong", headers={**HEADERS, "If-Match": '"stale:none"'}
    )
    assert wrong.status_code == 412
    assert wrong.headers["etag"] == empty_etag
    assert wrong.headers["cache-control"] == "no-store"

    # Conditional POST with matching empty ETag succeeds and returns new clip ETag
    first = client.post(recording, content=b"take-a", headers={**HEADERS, "If-Match": empty_etag})
    assert first.status_code == 201
    assert first.headers["cache-control"] == "no-store"
    etag_a = first.headers["etag"]
    assert etag_a != empty_etag

    # GET returns the exact same strong ETag
    fetched = client.get(recording)
    assert fetched.status_code == 200
    assert fetched.content == b"take-a"
    assert fetched.headers["etag"] == etag_a

    # A stale POST carrying empty_etag is rejected with 412 (cannot overwrite take A)
    stale_post = client.post(
        recording, content=b"late-withdrawn", headers={**HEADERS, "If-Match": empty_etag}
    )
    assert stale_post.status_code == 412
    assert stale_post.headers["etag"] == etag_a
    assert client.get(recording).content == b"take-a"

    # Replacement POST with matching etag_a succeeds and rotates ETag even with identical bytes
    second = client.post(recording, content=b"take-a", headers={**HEADERS, "If-Match": etag_a})
    assert second.status_code == 201
    etag_b = second.headers["etag"]
    assert etag_b != etag_a

    # Conditional DELETE with stale etag_a fails with 412 and preserves take B
    stale_delete = client.delete(recording, headers={"If-Match": etag_a})
    assert stale_delete.status_code == 412
    assert stale_delete.headers["etag"] == etag_b
    assert client.get(recording).headers["etag"] == etag_b

    # Conditional DELETE with matching etag_b succeeds and rotates revision ETag
    deleted = client.delete(recording, headers={"If-Match": etag_b})
    assert deleted.status_code == 204
    assert deleted.headers["cache-control"] == "no-store"
    after_delete_etag = deleted.headers["etag"]
    assert after_delete_etag != empty_etag
    assert after_delete_etag.endswith(':none"')
    assert client.get(recording).status_code == 404


def test_atomic_cache_replacement_at_capacity_evicts_no_extra_clip(client, monkeypatch):
    import app.pronunciation as pron

    store = pron.RecordingStore(max_clips=3)
    store.put((1, "r0"), "audio/webm", b"c1")
    store.put((2, "r0"), "audio/webm", b"c2")
    store.put((3, "r0"), "audio/webm", b"c3")

    # Replacing card 1 atomically with a rotated key keeps all 3 slots without evicting card 2 or 3
    store.put((1, "r1"), "audio/webm", b"c1-new", replace_key=(1, "r0"))
    assert store.get((1, "r0")) is None
    assert store.get((1, "r1")) == ("audio/webm", b"c1-new")
    assert store.get((2, "r0")) == ("audio/webm", b"c2")
    assert store.get((3, "r0")) == ("audio/webm", b"c3")

    # End-to-end HTTP replacement at capacity=3 leaves all 3 cards intact
    monkeypatch.setattr(pron, "MAX_CLIPS", 3)
    deck = client.post("/decks", json={"name": "Cap"}).json()
    cards = [
        client.post(
            "/cards", json={"deck_id": deck["id"], "front": f"F{i}", "back": f"B{i}"}
        ).json()
        for i in range(4)
    ]
    etags = []
    for i in range(3):
        r = client.post(
            f"/study/{cards[i]['id']}/pronunciation/recording",
            content=f"clip-{i}".encode(),
            headers=HEADERS,
        )
        assert r.status_code == 201
        etags.append(r.headers["etag"])

    # Replace card 0 at capacity: cards 1 and 2 must NOT be evicted
    replaced = client.post(
        f"/study/{cards[0]['id']}/pronunciation/recording",
        content=b"clip-0-v2",
        headers={**HEADERS, "If-Match": etags[0]},
    )
    assert replaced.status_code == 201
    assert client.get(f"/study/{cards[0]['id']}/pronunciation/recording").content == b"clip-0-v2"
    assert client.get(f"/study/{cards[1]['id']}/pronunciation/recording").content == b"clip-1"
    assert client.get(f"/study/{cards[2]['id']}/pronunciation/recording").content == b"clip-2"

    # Now inserting card 3 evicts at most 1 unrelated clip, leaving 3 clips total
    fourth = client.post(
        f"/study/{cards[3]['id']}/pronunciation/recording",
        content=b"clip-3",
        headers=HEADERS,
    )
    assert fourth.status_code == 201
    present = sum(
        1
        for c in cards
        if client.get(f"/study/{c['id']}/pronunciation/recording").status_code == 200
    )
    assert present == 3
