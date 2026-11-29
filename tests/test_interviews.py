import json

import pytest
from sqlalchemy import event


@pytest.fixture(autouse=True)
def private_postgres_logging(db_engine):
    if db_engine.dialect.name != "postgresql":
        yield
        return

    def configure(connection, *_):
        with connection.cursor() as cursor:
            cursor.execute("SET log_error_verbosity = terse")
            cursor.execute("SET log_min_error_statement = panic")
            cursor.execute("SET log_parameter_max_length_on_error = 0")
            cursor.execute("SET log_parameter_max_length = 0")
            cursor.execute("SET log_statement = none")
        connection.commit()

    event.listen(db_engine, "checkout", configure)
    try:
        yield
    finally:
        event.remove(db_engine, "checkout", configure)


@pytest.mark.parametrize("role", ["cloud_support", "junior_aws", "python_backend"])
def test_interview_lifecycle(client, role):
    client.headers["Host"] = "localhost"
    created = client.post("/interviews", json={"role": role})
    assert created.status_code == 201
    session = created.json()
    path = f"/interviews/{session['id']}"
    turns = session["turns"]
    assert [turn["kind"] for turn in turns] == ["technical", "follow_up", "behavioral"]
    assert client.post(path + "/complete").status_code == 409
    for turn in turns:
        answer = f"{path}/turns/{turn['id']}/answer"
        assert client.post(answer, json={"answer": "I checked the evidence."}).status_code == 422
        result = client.post(answer, json={"answer": "I checked the evidence.", "consent": True})
        assert result.status_code == 200
        assert set(result.json()["feedback"]) == {
            "english_clarity",
            "technical_accuracy",
            "star_structure",
            "uncertainty_note",
        }
        review = f"{path}/turns/{turn['id']}/review"
        assert client.post(review, json={"decision": "accepted"}).status_code == 200
    assert client.post(path + "/complete").json()["completed"] is True
    exported = client.get("/personal-data/export").json()["data"]["interview_sessions"]
    assert exported[0]["turns"][0]["answer"] == "I checked the evidence."
    assert client.delete(f"/personal-data/interview_sessions/{session['id']}").status_code == 204
    assert client.get(path).status_code == 404
    assert client.get("/personal-data/export").json()["data"]["interview_sessions"] == []


def test_interview_rejects_invalid_inputs_without_echo(client, db_engine):
    client.headers["Host"] = "localhost"
    base = "/interviews"
    for source_id in (True, 0, 2**63):
        assert (
            client.post(base, json={"role": "cloud_support", "source_id": source_id}).status_code
            == 422
        )
    if db_engine.dialect.name == "postgresql":
        request = {"role": "cloud_support", "source_id": 2**31}
        assert client.post(base, json=request).status_code == 422
    created = client.post(base, json={"role": "cloud_support"}).json()
    path = f"{base}/{created['id']}/turns/{created['turns'][0]['id']}/answer"
    for value in ("", "\x00private", "\ud800private", "a" * 5001):
        response = client.post(
            path,
            content=json.dumps({"answer": value, "consent": True}),
            headers={"Content-Type": "application/json"},
        )
        assert response.status_code == 422
        assert "private" not in response.text
    assert client.get(f"{base}/{created['id']}").json()["turns"][0]["answer"] is None


def test_interview_claim_evidence_source_erasure_and_stale_ids(client):
    client.headers["Host"] = "localhost"
    source = client.post("/sources", json={"label": "Support", "url": "https://example.org/job"})
    assert source.status_code == 201
    source_id = source.json()["id"]
    new_session = {"role": "cloud_support", "source_id": source_id}
    original = client.post("/interviews", json=new_session).json()
    path = f"/interviews/{original['id']}"
    first, second, _ = [turn["id"] for turn in original["turns"]]
    answer = {"answer": "An ALB 504 means the target is healthy.", "consent": True}
    assert client.post(f"{path}/turns/{second}/answer", json=answer).status_code == 409
    result = client.post(f"{path}/turns/{first}/answer", json=answer).json()
    assert answer["answer"].rstrip(".") in result["feedback"]["technical_accuracy"]
    assert "idle timeout" in result["feedback"]["technical_accuracy"]
    assert client.delete(f"/sources/{source_id}").status_code == 204
    assert client.get(path).json()["source_id"] is None
    assert client.delete(path).status_code == 204
    replacement = client.post("/interviews", json={"role": "cloud_support"}).json()
    assert replacement["id"] != original["id"]
    assert replacement["turns"][0]["id"] != first
    assert client.post(f"{path}/turns/{first}/answer", json=answer).status_code == 404
    assert (
        client.post(f"{path}/turns/{first}/review", json={"decision": "accepted"}).status_code
        == 404
    )
    assert client.delete(path).status_code == 404
    assert client.get(f"/interviews/{replacement['id']}").json()["turns"][0]["answer"] is None
