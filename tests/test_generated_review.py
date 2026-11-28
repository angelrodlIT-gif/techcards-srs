from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from sqlalchemy.pool import StaticPool

from app.db import get_db
from app.main import app


@pytest.mark.parametrize(
    ("front", "back", "source"),
    [
        pytest.param(
            "Which AWS control is stateful?",
            "Network ACLs are stateless.",
            "AWS security groups are stateful. Network ACLs are stateless.",
            id="irrelevant-acl",
        ),
        pytest.param(
            "Which AWS control is stateful?",
            "AWS documentation asks whether the firewall is stateful.",
            "AWS documentation asks whether the firewall is stateful.",
            id="indirect-question",
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "I migrated 5 GCP services to AWS.",
            "I migrated 10 AWS services. I migrated 5 GCP services to AWS.",
            id="destination",
        ),
        pytest.param(
            "Which AWS control is stateful?",
            "The cache is stateful.",
            "Security groups are stateful. The cache is stateful.",
            id="wrong-category",
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "My colleague migrated 5 AWS services.",
            "I migrated 10 AWS services. My colleague migrated 5 AWS services.",
            id="wrong-actor",
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "I never migrated 5 AWS services.",
            "I migrated 10 AWS services. I never migrated 5 AWS services.",
            id="negation",
        ),
        pytest.param("What was the metric?", "٢١٧٠%.", "١١٧٠%.", id="unicode-digit"),
        pytest.param(
            "What was the metric?", "2 170%.", "1 170% at first. 2 later.", id="space-grouping"
        ),
        pytest.param(
            "What was the metric?",
            "2\u202f170%.",
            "1\u202f170% at first. 2 later.",
            id="nbsp-grouping",
        ),
        pytest.param("What was the metric?", "1170%", "1,170.00%", id="decimal-equivalence"),
        pytest.param("What was the metric?", "1,2,3", "1,2,3", id="list"),
        pytest.param("What did you lead?", "I\nled Docker.", "Reference.", id="line-break"),
        pytest.param(
            "What did you lead?", "[project\nname]", "Reference.", id="multiline-placeholder"
        ),
    ],
)
def test_uncertain_draft_cannot_enter_due_queue(client, front, back, source):
    # Preserve short excerpts exactly as part of a valid generation input.
    source = f"Excerpt: {source}"
    payload = draft_payload(client, front, back, source)
    payload.pop("confirmation")
    payload["accepted_answers"] = ["", "OK", "OK", "[task]"]
    evaluation = client.post("/cards/generate/evaluate", json=payload)
    assert evaluation.status_code == 200
    assert evaluation.json()["status"] == "needs_human_review"
    assert evaluation.json()["alternative_answer_indices"] == [1, 2, 3]
    assert client.post("/cards/generate/approve", json=payload).status_code == 422
    assert client.get(f"/decks/{payload['deck_id']}/due").json() == []


CONFIRMATION = {
    "english_usefulness": True,
    "technical_accuracy": True,
    "unambiguous": True,
    "source_grounding": True,
}


def draft_payload(client, front, back, source):
    deck = client.post("/decks", json={"name": "Review"}).json()
    response = client.post("/cards/generate", json={"deck_id": deck["id"], "text": source})
    assert response.status_code == 200
    draft = response.json()[0]
    assert draft["status"] == "needs_human_review"
    assert client.get(f"/decks/{deck['id']}/due").json() == []
    return {
        **draft,
        "front": front,
        "back": back,
        "source_text": source,
        "quote": source,
        "confirmation": CONFIRMATION.copy(),
    }


@pytest.mark.parametrize(
    ("front", "back", "source"),
    [
        pytest.param(
            "What scripting skill does the vacancy require?",
            "Python scripting",
            "This support role requires Python scripting and Linux troubleshooting.",
            id="vacancy",
        ),
        pytest.param(
            "Which AWS control is stateful?",
            "Security groups",
            "Security groups are stateful. Network ACLs are stateless.",
            id="aws-vpc",
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "I migrated 10 AWS services.",
            "I migrated 10 AWS services. My colleague migrated 5 GCP services to AWS.",
            id="interview",
        ),
        pytest.param(
            "How much did you save?", "I saved $50,000.", "I saved $50,000.", id="exact-metric"
        ),
    ],
)
def test_reviewed_fixture_is_due_once(client, front, back, source):
    payload = draft_payload(client, front, back, source)
    assert client.post("/cards/generate/evaluate", json=payload).json()["answer_in_quote"]
    for check in CONFIRMATION:
        incomplete = {**CONFIRMATION, check: False}
        assert (
            client.post(
                "/cards/generate/approve", json={**payload, "confirmation": incomplete}
            ).status_code
            == 422
        )
    approval = client.post("/cards/generate/approve", json=payload)
    assert approval.status_code == 201
    assert approval.json()["back"] == back
    assert client.post("/cards/generate/approve", json=payload).status_code == 409
    assert client.get(f"/decks/{payload['deck_id']}/due").json() == [approval.json()]
    assert client.delete(f"/cards/{approval.json()['id']}").status_code == 204
    assert client.post("/cards/generate/approve", json=payload).status_code == 409


def test_evaluation_has_no_database_dependency(client):
    def unavailable():
        pytest.fail("evaluation opened a database session")

    app.dependency_overrides[get_db] = unavailable
    response = client.post(
        "/cards/generate/evaluate",
        json={
            "kind": "vocabulary",
            "front": "How many?",
            "back": "2170%",
            "source_text": "The original metric was ١١٧٠%.",
            "quote": "The original metric was 1170%.",
            "accepted_answers": ["", "ＯＫ", "OK", "[project\nname]", "\u202f"],
        },
    )
    assert response.json() == {
        "status": "needs_human_review",
        "quote_verified": False,
        "answer_in_quote": False,
        "alternative_answer_indices": [1, 2, 3],
    }


def test_approval_rejects_missing_evidence_and_draft_tampering(client):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    for edits in ({"quote": "SECURITY GROUPS"}, {"back": "Network ACLs"}):
        assert client.post("/cards/generate/approve", json={**payload, **edits}).status_code == 422
    for edits in (
        {"source_text": "Security groups are stateful. Altered context."},
        {"draft_id": str(uuid4())},
    ):
        assert client.post("/cards/generate/approve", json={**payload, **edits}).status_code == 404
    assert client.get(f"/decks/{payload['deck_id']}/due").json() == []


def test_recreated_sqlite_deck_rejects_stale_draft(client, db_engine):
    if db_engine.dialect.name != "sqlite":
        pytest.skip("SQLite can reuse a deleted deck ID")
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    deck_id = payload["deck_id"]
    assert client.delete(f"/decks/{deck_id}").status_code == 204
    assert client.post("/decks", json={"name": "Replacement"}).json()["id"] == deck_id
    assert client.post("/cards/generate/approve", json=payload).status_code == 404
    assert client.get(f"/decks/{deck_id}/due").json() == []


def test_concurrent_approval_uses_one_receipt(client, db_engine):
    if isinstance(db_engine.pool, StaticPool):
        pytest.skip("Requires separate database connections")
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(
            executor.map(lambda _: client.post("/cards/generate/approve", json=payload), range(2))
        )
    assert sorted(response.status_code for response in responses) == [201, 409]
    assert len(client.get(f"/decks/{payload['deck_id']}/due").json()) == 1
