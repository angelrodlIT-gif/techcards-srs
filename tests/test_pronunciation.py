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


def test_recording_etag_and_conditional_requests(client):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    # Empty slot returns 404 with empty-state ETag
    empty_res = client.get(recording)
    assert empty_res.status_code == 404
    empty_etag = empty_res.headers.get("etag")
    assert empty_etag and empty_etag.endswith(':none"')

    # Conditional POST with If-None-Match: * succeeds on empty slot
    first = client.post(recording, content=b"take-a", headers={**HEADERS, "If-None-Match": "*"})
    assert first.status_code == 201
    etag_a = first.headers.get("etag")
    assert etag_a and etag_a != empty_etag

    # GET returns matching ETag
    fetched = client.get(recording)
    assert fetched.status_code == 200
    assert fetched.headers.get("etag") == etag_a
    assert fetched.content == b"take-a"

    # Stale If-None-Match: * or stale If-Match (empty_etag) returns 412 and keeps take-a
    assert (
        client.post(
            recording, content=b"take-b", headers={**HEADERS, "If-None-Match": "*"}
        ).status_code
        == 412
    )
    assert (
        client.post(
            recording, content=b"take-b", headers={**HEADERS, "If-Match": empty_etag}
        ).status_code
        == 412
    )
    assert client.get(recording).content == b"take-a"

    # Conditional POST with matching If-Match replaces take-a atomically with new ETag
    second = client.post(recording, content=b"take-b", headers={**HEADERS, "If-Match": etag_a})
    assert second.status_code == 201
    etag_b = second.headers.get("etag")
    assert etag_b and etag_b != etag_a

    # Conditional DELETE with stale ETag returns 412 and does not delete take-b
    assert client.delete(recording, headers={"If-Match": etag_a}).status_code == 412
    assert client.get(recording).content == b"take-b"

    # Conditional DELETE with current ETag succeeds with 204
    assert client.delete(recording, headers={"If-Match": etag_b}).status_code == 204
    after_delete = client.get(recording)
    assert after_delete.status_code == 404
    assert after_delete.headers.get("etag") != empty_etag

    # Stale If-Match after DELETE returns 412 (never recreates deleted slot)
    assert (
        client.post(
            recording, content=b"take-c", headers={**HEADERS, "If-Match": etag_b}
        ).status_code
        == 412
    )
    assert client.get(recording).status_code == 404


def test_atomic_cache_replacement_at_max_clips_capacity():
    from app.pronunciation import MAX_CLIPS, RecordingStore

    store = RecordingStore()
    try:
        keys = [(i, f"rev-{i}") for i in range(1, MAX_CLIPS + 1)]
        for idx, key in enumerate(keys):
            store.put(key, "audio/webm", f"clip-{idx}".encode())

        # Replace an existing key at full capacity: MUST NOT evict any unrelated key
        target_key = keys[0]
        etag_before = store.current_etag(target_key)
        etag_after = store.put(target_key, "audio/webm", b"replaced", if_match=etag_before)
        assert etag_after != etag_before
        for key in keys:
            assert store.get(key) is not None

        # Concurrent replacements on existing keys interleaved with one new key:
        # at most ONE oldest key may be evicted (never an extra unrelated key).
        new_key = (MAX_CLIPS + 1, "rev-new")
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [
                pool.submit(store.put, keys[1], "audio/webm", b"r1"),
                pool.submit(store.put, keys[2], "audio/webm", b"r2"),
                pool.submit(store.put, new_key, "audio/webm", b"new"),
                pool.submit(store.put, keys[3], "audio/webm", b"r3"),
            ]
            for f in futs:
                f.result(timeout=5)

        remaining = [k for k in [*keys, new_key] if store.get(k) is not None]
        assert len(remaining) == MAX_CLIPS
        assert new_key in remaining
        assert keys[1] in remaining and keys[2] in remaining and keys[3] in remaining
    finally:
        store.clear()


def test_upload_take_id_and_cancel_tombstone(client):
    deck = client.post("/decks", json={"name": "UploadTakeId"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    # Invalid header value is rejected with 422
    bad = client.post(
        recording,
        content=b"bad",
        headers={**HEADERS, "X-Upload-Take-Id": 'bad "take" id'},
    )
    assert bad.status_code == 422

    # Backwards compatibility: omitting X-Upload-Take-Id succeeds and omits response header
    legacy = client.post(recording, content=b"legacy", headers=HEADERS)
    assert legacy.status_code == 201
    assert "x-upload-take-id" not in legacy.headers
    legacy_get = client.get(recording)
    assert legacy_get.status_code == 200
    assert "x-upload-take-id" not in legacy_get.headers
    assert client.delete(recording).status_code == 204

    # POST with X-Upload-Take-Id echoes it on POST and GET
    up_c = client.post(
        recording,
        content=b"same-bytes",
        headers={**HEADERS, "If-None-Match": "*", "X-Upload-Take-Id": "take-tab2-c"},
    )
    assert up_c.status_code == 201
    assert up_c.headers.get("x-upload-take-id") == "take-tab2-c"
    etag_c = up_c.headers["etag"]

    got_c = client.get(recording)
    assert got_c.status_code == 200
    assert got_c.headers.get("x-upload-take-id") == "take-tab2-c"
    assert got_c.headers.get("etag") == etag_c

    # Canceling another tab's withdrawn upload ID does NOT delete tab 2's clip C
    cancel_b = client.delete(recording, headers={"X-Cancel-Upload-Id": "take-tab1-b"})
    assert cancel_b.status_code == 204
    still_c = client.get(recording)
    assert still_c.status_code == 200
    assert still_c.headers.get("etag") == etag_c
    assert still_c.headers.get("x-upload-take-id") == "take-tab2-c"

    # A late POST carrying the canceled X-Upload-Take-Id is rejected with 410 Gone
    late_b = client.post(
        recording,
        content=b"same-bytes",
        headers={**HEADERS, "X-Upload-Take-Id": "take-tab1-b"},
    )
    assert late_b.status_code == 410
    assert client.get(recording).headers.get("etag") == etag_c

    # Conditional DELETE with mismatched X-Cancel-Upload-Id + current ETag fails with 412
    # and preserves clip C while tombstoning the canceled upload ID
    mismatch = client.delete(
        recording,
        headers={"If-Match": etag_c, "X-Cancel-Upload-Id": "take-other-d"},
    )
    assert mismatch.status_code == 412
    assert client.get(recording).headers.get("etag") == etag_c
    assert (
        client.post(
            recording,
            content=b"late-d",
            headers={**HEADERS, "X-Upload-Take-Id": "take-other-d"},
        ).status_code
        == 410
    )

    # Canceling the actual currently stored upload ID deletes it cleanly
    cancel_c = client.delete(recording, headers={"X-Cancel-Upload-Id": "take-tab2-c"})
    assert cancel_c.status_code == 204
    assert client.get(recording).status_code == 404
    # Retrying the canceled upload ID after deletion is still rejected with 410 Gone
    assert (
        client.post(
            recording,
            content=b"same-bytes",
            headers={**HEADERS, "If-None-Match": "*", "X-Upload-Take-Id": "take-tab2-c"},
        ).status_code
        == 410
    )
