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


@pytest.mark.parametrize(
    ("front", "back", "source", "correct"),
    [
        (
            "Which AWS control is stateful?",
            "AWS documentation asks whether the firewall is stateful.",
            "AWS documentation asks whether the firewall is stateful. "
            "Security groups are stateful.",
            "Security groups are stateful.",
        ),
        (
            "Which AWS control is stateful?",
            "Network ACLs are stateless.",
            "Network ACLs are stateless. Security groups are stateful.",
            "Security groups are stateful.",
        ),
        (
            "Which AWS control is stateful?",
            "The firewall might be stateful.",
            "The firewall might be stateful. Security groups are stateful.",
            "Security groups are stateful.",
        ),
        (
            "How many AWS services did you migrate?",
            "I migrated 5 GCP services to AWS.",
            "I migrated 10 AWS services. I migrated 5 GCP services to AWS.",
            "I migrated 10 AWS services.",
        ),
        (
            "How many AWS services did you migrate?",
            "I deleted 5 AWS services.",
            "I migrated 10 AWS services. I deleted 5 AWS services.",
            "I migrated 10 AWS services.",
        ),
        (
            "How many AWS services did you migrate?",
            "I migrated 5 GCP services to 10 AWS services.",
            "I migrated 7 AWS services. I migrated 5 GCP services to 10 AWS services.",
            "I migrated 7 AWS services.",
        ),
        (
            "How many Azure workloads did you migrate?",
            "I migrated 5 Linux VMs to Azure workloads.",
            "I migrated 10 Azure workloads. I migrated 5 Linux VMs to Azure workloads.",
            "I migrated 10 Azure workloads.",
        ),
    ],
)
def test_grounded_answers_must_resolve_property_and_count_questions(
    client, front, back, source, correct
):
    assert {"field": "back", "code": "unresolved_question"} in evaluate(
        client, source, front=front, back=back
    )
    assert evaluate(client, source, front=front, back=correct) == []


def test_alternate_answers_must_resolve_the_question(client):
    assert evaluate(
        client,
        "Security groups are stateful. Network ACLs are stateless.",
        front="Which AWS control is stateful?",
        back="Security groups are stateful.",
        accepted_answers=["Network ACLs are stateless."],
    ) == [{"field": "accepted_answers[0]", "code": "unresolved_question"}]


@pytest.mark.parametrize("separator", [" ", "\u202f", "\u2009", "\u00a0", ".", ","])
def test_thousands_grouping_compares_complete_values(client, separator):
    source = f"1{separator}170% at first. 2 later."
    assert evaluate(client, source, back=f"2{separator}170%.") == [
        {"field": "back", "code": "unsupported_metric"}
    ]
    assert evaluate(client, source, back="1170%.") == []


@pytest.mark.parametrize("source", ["1,170.00%.", "1.170,00%.", "1\u202f170,00%."])
def test_equivalent_metric_values_ignore_trailing_decimal_zeroes(client, source):
    assert evaluate(client, source, back="1170%.") == []


def test_ungrouped_comma_lists_are_separate_numbers(client):
    assert evaluate(client, "The list contains 1,2,3.", back="The list contains 2.") == []
    assert evaluate(client, "The list contains 1,2,3.", back="The list contains 123.") == [
        {"field": "back", "code": "unsupported_metric"}
    ]


def test_wrapped_claims_and_list_items_keep_their_boundaries(client):
    assert evaluate(client, "Reference.", back="I\nled Docker.") == [
        {"field": "back", "code": "unsupported_claim"}
    ]
    assert evaluate(client, "I led Docker.", back="I\nled Docker.") == []
    assert (
        evaluate(client, "- I led Docker\n- My colleague led the migration", back="I led Docker.")
        == []
    )


def test_placeholder_reports_raw_answer_index_and_can_span_lines(client):
    assert evaluate(
        client,
        "Reference.",
        back="[project\nname]",
        accepted_answers=["", "OK", "OK", "[task]"],
    ) == [
        {"field": "back", "code": "unresolved_placeholder"},
        {"field": "accepted_answers[3]", "code": "unresolved_placeholder"},
    ]


def test_max_size_pathological_input_completes_within_two_seconds(client):
    from time import monotonic

    punctuation = "[" + "9" * 4999
    start = monotonic()
    evaluate(
        client,
        "1,23." * 4000,
        front="How many " + "a " * 2495,
        back=punctuation,
        explanation="1" + " " * 4998 + "x",
        accepted_answers=[punctuation] * 20,
    )
    assert monotonic() - start < 2


def test_evaluation_bounds_the_http_body_even_with_chunked_input(client):
    def chunks():
        yield b'{"front":"'
        for _ in range(33):
            yield b"a" * 65536
        yield b'"}'

    response = client.post(
        "/cards/generate/evaluate",
        content=chunks(),
        headers={"content-type": "application/json"},
    )
    assert response.status_code == 413
