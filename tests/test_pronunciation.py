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


def test_recording_etag_rotation_and_if_match_preconditions(client):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    # Initial GET returns 404 with current ETag
    initial_get = client.get(recording)
    assert initial_get.status_code == 404
    rev0 = initial_get.headers["etag"]
    assert rev0.startswith('"') and rev0.endswith('"')
    assert initial_get.headers["cache-control"] == "no-store"

    # If-Match: * on empty recording returns 412 for GET and DELETE
    assert client.get(recording, headers={"If-Match": "*"}).status_code == 412
    assert client.delete(recording, headers={"If-Match": "*"}).status_code == 412

    # POST with matching If-Match commits take A and rotates ETag
    post_a = client.post(recording, content=b"take-a", headers={**HEADERS, "If-Match": rev0})
    assert post_a.status_code == 201
    rev_a = post_a.headers["etag"]
    assert rev_a != rev0
    assert post_a.headers["cache-control"] == "no-store"

    # GET returns matching ETag; mismatched If-Match returns 412
    get_a = client.get(recording, headers={"If-Match": rev_a})
    assert get_a.status_code == 200
    assert get_a.content == b"take-a"
    assert get_a.headers["etag"] == rev_a
    assert client.get(recording, headers={"If-Match": rev0}).status_code == 412

    # Second POST rotates ETag again (rev_b != rev_a)
    post_b = client.post(recording, content=b"take-b", headers={**HEADERS, "If-Match": rev_a})
    assert post_b.status_code == 201
    rev_b = post_b.headers["etag"]
    assert rev_b != rev_a

    # Late POST with stale If-Match (e.g. withdrawn take targeting rev_a) fails with 412
    stale_post = client.post(
        recording, content=b"withdrawn", headers={**HEADERS, "If-Match": rev_a}
    )
    assert stale_post.status_code == 412
    assert stale_post.headers["etag"] == rev_b
    assert client.get(recording).content == b"take-b"

    # Conditional DELETE with stale If-Match fails with 412 and preserves take-b
    stale_delete = client.delete(recording, headers={"If-Match": rev_a})
    assert stale_delete.status_code == 412
    assert stale_delete.headers["etag"] == rev_b
    assert client.get(recording).content == b"take-b"

    # Malformed If-Match fails with 412
    assert client.delete(recording, headers={"If-Match": "not-a-quoted-etag"}).status_code == 412

    # Conditional DELETE with matching If-Match succeeds with 204 and rotates ETag
    del_b = client.delete(recording, headers={"If-Match": rev_b})
    assert del_b.status_code == 204
    rev_after_del = del_b.headers["etag"]
    assert rev_after_del != rev_b
    assert del_b.headers["cache-control"] == "no-store"
    assert client.get(recording).status_code == 404


def test_conditional_upload_rejects_midstream_revision_change_with_412(client, monkeypatch):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"
    rev0 = client.get(recording).headers["etag"]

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
        withdrawn_b = jobs.submit(
            client.post,
            recording,
            content=b"withdrawn-b",
            headers={**HEADERS, "If-Match": rev0, "X-Test-Pause": "1"},
        )
        try:
            assert paused.acquire(timeout=5)
            # Newer consented take C commits while B is streaming
            post_c = client.post(
                recording, content=b"consented-c", headers={**HEADERS, "If-Match": rev0}
            )
            assert post_c.status_code == 201
            rev_c = post_c.headers["etag"]
        finally:
            resume.set()
        res_b = withdrawn_b.result(timeout=5)
    assert res_b.status_code == 412
    assert res_b.headers["etag"] == rev_c
    assert client.get(recording).content == b"consented-c"


def test_recording_client_take_id_header_roundtrip_and_validation(client):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    # Invalid X-Client-Take-Id is rejected with 400
    bad = client.post(
        recording,
        content=b"clip",
        headers={**HEADERS, "X-Client-Take-Id": "bad take id with spaces"},
    )
    assert bad.status_code == 400

    # Valid X-Client-Take-Id is echoed on POST and returned on GET
    post_a = client.post(
        recording,
        content=b"identical-audio",
        headers={**HEADERS, "X-Client-Take-Id": "client-1.take_a"},
    )
    assert post_a.status_code == 201
    assert post_a.headers["x-client-take-id"] == "client-1.take_a"
    etag_a = post_a.headers["etag"]

    get_a = client.get(recording)
    assert get_a.status_code == 200
    assert get_a.headers["etag"] == etag_a
    assert get_a.headers["x-client-take-id"] == "client-1.take_a"

    # Another client uploading identical bytes gets a distinct ETag and X-Client-Take-Id
    post_b = client.post(
        recording,
        content=b"identical-audio",
        headers={**HEADERS, "X-Client-Take-Id": "client-2.take_b"},
    )
    assert post_b.status_code == 201
    assert post_b.headers["etag"] != etag_a
    assert post_b.headers["x-client-take-id"] == "client-2.take_b"

    get_b = client.get(recording)
    assert get_b.status_code == 200
    assert get_b.headers["etag"] == post_b.headers["etag"]
    assert get_b.headers["x-client-take-id"] == "client-2.take_b"


def test_upload_without_if_match_cannot_recreate_recording_after_midstream_delete(
    client, monkeypatch
):
    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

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
        legacy_upload = jobs.submit(
            client.post,
            recording,
            content=b"stale-after-delete",
            headers={**HEADERS, "X-Test-Pause": "1"},
        )
        try:
            assert paused.acquire(timeout=5)
            # DELETE rotates pronunciation_revision while legacy POST (no If-Match) is streaming
            del_res = client.delete(recording)
            assert del_res.status_code == 204
        finally:
            resume.set()
        upload_res = legacy_upload.result(timeout=5)

    assert upload_res.status_code == 409
    assert client.get(recording).status_code == 404


def test_upload_without_if_match_cannot_recreate_recording_after_post_validation_delete(
    client, monkeypatch
):
    import app.main as api

    deck = client.post("/decks", json={"name": "Practice"}).json()
    card = client.post(
        "/cards",
        json={"deck_id": deck["id"], "front": "Repeat", "back": "Deploy the service"},
    ).json()
    recording = f"/study/{card['id']}/pronunciation/recording"

    validated, resume = Event(), Event()
    original = api.run_in_threadpool
    calls = 0

    async def pause_after_second_snapshot(func, *args, **kwargs):
        nonlocal calls
        calls += 1
        is_second_snapshot = calls == 2
        result = await original(func, *args, **kwargs)
        if is_second_snapshot:
            validated.set()
            assert await asyncio.to_thread(resume.wait, 5)
        return result

    monkeypatch.setattr(api, "run_in_threadpool", pause_after_second_snapshot)
    with ThreadPoolExecutor(max_workers=1) as jobs:
        legacy_upload = jobs.submit(
            client.post,
            recording,
            content=b"stale-before-store",
            headers=HEADERS,
        )
        try:
            assert validated.wait(5)
            assert client.delete(recording).status_code == 204
        finally:
            resume.set()
        upload_res = legacy_upload.result(timeout=5)

    assert upload_res.status_code == 409
    assert client.get(recording).status_code == 404
