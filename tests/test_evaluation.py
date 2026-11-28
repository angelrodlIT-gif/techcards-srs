from concurrent.futures import ThreadPoolExecutor

import pytest


def evaluate(client, source, **draft):
    response = client.post(
        "/cards/generate/evaluate",
        json={"source_text": source, "front": "What did you do?", "back": "Answer.", **draft},
    )
    assert response.status_code == 200
    return response.json()["findings"]


def test_comma_separated_metrics_compare_the_whole_number(client):
    assert evaluate(client, "Uptime rose 1,170%.", back="Uptime rose 2,170%.") == [
        {"field": "back", "code": "unsupported_metric"}
    ]
    assert evaluate(client, "Uptime rose 1,170%.", back="Uptime rose 1170%.") == []


def test_claim_evidence_keeps_the_actor_and_achievement_together(client):
    source = "I led the PostgreSQL migration. My colleague led the Docker migration."
    assert evaluate(client, source, back="I led the Docker migration.") == [
        {"field": "back", "code": "unsupported_claim"}
    ]
    assert evaluate(client, source, back="I led the PostgreSQL migration.") == []


@pytest.mark.parametrize("field", ["front", "back", "explanation", "accepted_answers"])
def test_sentence_placeholders_are_reported_in_every_field(client, field):
    value = "I led the PostgreSQL migration [project]."
    draft = {field: [value] if field == "accepted_answers" else value}
    finding_field = "accepted_answers[0]" if field == "accepted_answers" else field
    assert {"field": finding_field, "code": "unresolved_placeholder"} in evaluate(
        client, "I led the PostgreSQL migration.", kind="sentence", **draft
    )


def test_mock_interview_scaffold_is_allowed_only_as_the_main_answer(client):
    from app.generator import MockGenerator

    source = "Docker is used by the support team."
    draft = next(
        card for card in MockGenerator().generate(source, 6) if card.kind == "interview_phrase"
    )
    fields = {"front": draft.front, "back": draft.back, "kind": draft.kind}
    assert evaluate(client, source, **fields) == []
    assert {"field": "explanation", "code": "unresolved_placeholder"} in evaluate(
        client, source, **fields, explanation=draft.back
    )


def test_parallel_evaluations_leave_the_due_queue_empty(client):
    deck = client.post("/decks", json={"name": "Drafts"}).json()
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [
            pool.submit(evaluate, client, "I saved $50,000.", back="I saved $50,000.")
            for _ in range(2)
        ]
        assert [future.result(timeout=10) for future in futures] == [[], []]
    assert client.get(f"/decks/{deck['id']}/due").json() == []
