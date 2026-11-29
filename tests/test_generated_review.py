import json
from concurrent.futures import ThreadPoolExecutor
from random import Random
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.db import get_db
from app.generated_review import supports_question
from app.main import app
from app.models import Card, Deck, GeneratedApproval

COMBINED = "I migrated 10 AWS services and 5 GCP services to AWS."
COORDINATED = "I worked with AWS, then my colleague led production migrations."
COUNT = "How many AWS services did you migrate?"
LEAD = "Who led production migrations?"

EVALUATION_CASES = [
    (COUNT, "10 AWS services", COMBINED, True),
    ("How many GCP services did you migrate?", "5 GCP services", COMBINED, True),
    (COUNT, "5 GCP services", COMBINED, False),
    (COUNT, "5 AWS services", COMBINED, False),
    (COUNT, "10 AWS services", "I migrated 10 AWS services and 5 AWS services to GCP.", False),
    (COUNT, "10 AWS services", COMBINED.replace("I migrated", "My colleague migrated"), False),
    (COUNT, "10 AWS services", COMBINED.replace("I migrated", "I never migrated"), False),
    (COUNT, "10 AWS services", COMBINED.replace("GCP services", "GCP databases"), False),
    (COUNT, "١٠ AWS services", COMBINED.replace("10", "١٠"), True),
    (COUNT, "1² AWS services", COMBINED.replace("10", "1²"), False),
    (COUNT, "½ AWS services", COMBINED.replace("10", "½"), False),
    (LEAD, "my colleague", COORDINATED, True),
    (LEAD, COORDINATED, COORDINATED, True),
    (LEAD, COORDINATED.replace("my colleague ", ""), COORDINATED, False),
    (LEAD, "my colleague", COORDINATED.replace("led", "never led"), False),
    (LEAD, "my manager", COORDINATED.replace("my colleague", "my manager"), False),
    ("Who led production deployments?", COORDINATED, COORDINATED, False),
    ("What did you lead?", COORDINATED, COORDINATED, False),
    ("How much did you save?", "I saved $50,000.", "I saved $50,000.", True),
    ("How much did you spend?", "I saved $50,000.", "I saved $50,000.", False),
    ("How much did you save?", "I never saved $50,000.", "I never saved $50,000.", False),
    ("How much did you save?", "My colleague saved $50,000.", "My colleague saved $50,000.", False),
    ("How much did you save?", "I saved $2,170.", "I saved $1,170.", False),
    ("How much did you save?", "I saved $².", "I saved $².", False),
    (
        "What did you lead?",
        "I led the Docker migration.",
        "I led the PostgreSQL migration. My colleague led the Docker migration.",
        False,
    ),
    (
        "What did you lead?",
        "I led the PostgreSQL migration [project].",
        "I led the PostgreSQL migration.",
        False,
    ),
    (
        "How did you reduce latency?",
        "I reduced AWS latency from 100ms to 200ms.",
        "I reduced AWS latency from 200ms to 100ms.",
        False,
    ),
    (
        "How did you reduce latency?",
        "I reduced AWS latency to 200ms.",
        "I reduced AWS latency from 200ms to 100ms and database latency from 300ms to 200ms.",
        False,
    ),
    (
        "What AWS experience do you have?",
        "Practice: I have worked with AWS to lead the production migration.",
        "Cloud support role working with AWS infrastructure.",
        False,
    ),
    (
        "What AWS experience do you have?",
        "Practice: I have worked with AWS to [task], and led production migrations. "
        "Use a truthful example.",
        "Cloud support role using AWS. My colleague led production migrations.",
        False,
    ),
    ("What was the metric?", "٢١٧٠%.", "١١٧٠%.", False),
]


@pytest.mark.parametrize(("front", "back", "quote", "supported"), EVALUATION_CASES)
def test_question_support(front, back, quote, supported):
    assert supports_question(front, back, quote, quote) is supported


@pytest.mark.parametrize(("front", "back", "source", "supported"), EVALUATION_CASES)
def test_evaluation_context_approval(client, front, back, source, supported):
    payload = draft_payload(
        client, front, back, source if len(source) >= 10 else f"Metric: {source}"
    )
    payload.update(kind="behavioral", quote=source)
    evaluated = client.post("/cards/generate/evaluate", json=payload)
    assert evaluated.status_code == 200
    evaluation_id = evaluated.json()["evaluation_id"]
    assert bool(evaluation_id) is supported
    approval = client.post(
        "/cards/generate/approve", json={**payload, "evaluation_id": evaluation_id or "0" * 64}
    )
    assert approval.status_code == (201 if supported else 422)
    due = client.get(f"/decks/{payload['deck_id']}/due").json()
    assert due == ([approval.json()] if supported else [])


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
            "Which control is stateful?",
            "Network ACLs are stateless.",
            "Security groups are stateful. Network ACLs are stateless.",
            id="stateless-acl",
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
        pytest.param(
            "How many AWS services did you migrate?",
            "I migrated ٢١٧٠ AWS services.",
            "I migrated ١١٧٠ AWS services.",
            id="unicode-digit",
        ),
        *(
            pytest.param(
                "How many AWS services did you migrate?",
                f"I migrated {number} AWS services.",
                f"I migrated {number} AWS services.",
                id=f"nondecimal-{label}",
            )
            for label, number in (
                ("superscript", "1²"),
                ("subscript", "₁₂"),
                ("fraction", "½"),
                ("circled", "①"),
                ("fifth", "⅕"),
                ("roman", "Ⅻ"),
                ("ideograph", "一"),
            )
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "I migrated 5 AWS services.",
            "I migrated 5 AWS services. I migrated 5 AWS services to GCP.",
            id="ambiguous-equal-counts",
        ),
        pytest.param(
            "Which AWS control is stateful?",
            "Security groups are stateful.",
            "This is a false statement: Security groups are stateful.",
            id="embedded-quote",
        ),
        pytest.param(
            "How much did you save?",
            "I saved $2,170.25.",
            "I saved $1,170.25.",
            id="different-complete-amount",
        ),
        pytest.param(
            "How much did you save?",
            "I saved $1,2,300.25.",
            "I saved $1,2,300.25.",
            id="malformed-amount",
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "I migrated 2 170 AWS services.",
            "I migrated 1 170 AWS services. My colleague migrated 2 170 AWS services.",
            id="grouped-count-wrong-actor",
        ),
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
    if len(source) < 10:
        source = f"Excerpt: {source}"
    payload = draft_payload(client, front, back, source)
    evaluation = client.post("/cards/generate/evaluate", json=payload)
    assert evaluation.status_code == 200
    assert evaluation.json()["status"] == "needs_human_review"
    assert evaluation.json()["evaluation_id"] is None
    response = client.post(
        "/cards/generate/approve",
        json={**payload, "evaluation_id": "0" * 64},
    )
    assert response.status_code == 422
    assert response.json() == {"detail": "Evaluate the exact draft and source before approving"}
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
        "quote": back
        if back.endswith(".") and back in source
        else source.split(". ", 1)[0].rstrip(".") + ".",
        "confirmation": CONFIRMATION.copy(),
    }


def add_evaluation(client, payload):
    response = client.post("/cards/generate/evaluate", json=payload)
    assert response.status_code == 200
    result = response.json()
    assert result["answer_in_quote"]
    assert result["evaluation_id"]
    payload["evaluation_id"] = result["evaluation_id"]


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
            "How many AWS services did you migrate?",
            "I migrated ١٠ AWS services.",
            "I migrated ١٠ AWS services.",
            id="unicode-count",
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "I migrated १२ AWS services.",
            "I migrated १२ AWS services.",
            id="devanagari-count",
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "I migrated １２ AWS services.",
            "I migrated １２ AWS services.",
            id="fullwidth-count",
        ),
        *(
            pytest.param(
                "How much did you save?",
                f"I saved ${amount}.",
                f"I saved ${amount}.",
                id=f"savings-{label}",
            )
            for label, amount in (
                ("decimal", "50,000.25"),
                ("thin-space", "50\u2009000"),
                ("nbsp", "50\u00a0000"),
                ("narrow-nbsp", "50\u202f000"),
            )
        ),
        pytest.param(
            "How many AWS services did you migrate?",
            "I migrated 1,170 AWS services.",
            "I migrated 1,170 AWS services. My colleague migrated 2,170 AWS services.",
            id="grouped-count",
        ),
        pytest.param(
            "How much did you save?", "I saved $50,000.", "I saved $50,000.", id="exact-metric"
        ),
    ],
)
def test_reviewed_fixture_is_due_once(client, front, back, source):
    payload = draft_payload(client, front, back, source)
    add_evaluation(client, payload)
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


@pytest.mark.parametrize(
    "separator",
    [
        pytest.param("\n\n", id="paragraph"),
        pytest.param("\t", id="tab"),
        pytest.param("\r", id="cr"),
        pytest.param("\f", id="form-feed"),
        pytest.param("\v", id="vertical-tab"),
        pytest.param("\x85", id="nel"),
        pytest.param("\u2028", id="line"),
        pytest.param("\u2029", id="paragraph-separator"),
        pytest.param("\u2002", id="en-space"),
        pytest.param(" \u2009", id="mixed-spaces"),
    ],
)
@pytest.mark.parametrize(
    ("front", "statement"),
    [
        ("How much did you save?", "I saved $50{}000.25."),
        ("How many AWS services did you migrate?", "I migrated 50{}000 AWS services."),
    ],
    ids=["savings", "count"],
)
def test_control_whitespace_never_groups_metrics(client, separator, front, statement):
    source = statement.format(separator)
    payload = draft_payload(client, front, source, source)
    result = client.post("/cards/generate/evaluate", json=payload)
    assert result.status_code == 200
    assert result.json()["evaluation_id"] is None
    approval = client.post("/cards/generate/approve", json={**payload, "evaluation_id": "0" * 64})
    assert approval.status_code == 422
    assert client.get(f"/decks/{payload['deck_id']}/due").json() == []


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
        "evaluation_id": None,
        "quote_verified": False,
        "answer_in_quote": False,
        "alternative_answer_indices": [1, 2, 3],
    }


def test_approval_rejects_missing_evidence_and_draft_tampering(client):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    add_evaluation(client, payload)
    placeholder_claim = "I led the PostgreSQL migration [project]."
    for edits in (
        {"quote": "SECURITY GROUPS"},
        {"back": "Network ACLs"},
        {"kind": "sentence", "explanation": placeholder_claim},
        {"kind": "sentence", "accepted_answers": [placeholder_claim]},
    ):
        evaluated = client.post("/cards/generate/evaluate", json={**payload, **edits})
        assert evaluated.status_code == 200
        assert evaluated.json()["evaluation_id"] is None
        assert client.post("/cards/generate/approve", json={**payload, **edits}).status_code == 422
    for edits in (
        {"source_text": "Security groups are stateful. Network ACLs are stateless."},
        {"draft_id": str(uuid4())},
    ):
        edited = {**payload, **edits}
        assert client.post("/cards/generate/approve", json=edited).status_code == 422
        add_evaluation(client, edited)
        assert client.post("/cards/generate/approve", json=edited).status_code == 404
    assert client.get(f"/decks/{payload['deck_id']}/due").json() == []


def test_recreated_sqlite_deck_rejects_stale_draft(client, db_engine):
    if db_engine.dialect.name != "sqlite":
        pytest.skip("Exercises SQLite with an explicitly restored deck ID")
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    add_evaluation(client, payload)
    deck_id = payload["deck_id"]
    assert client.delete(f"/decks/{deck_id}").status_code == 204
    with Session(db_engine) as db:
        db.add(Deck(id=deck_id, name="Replacement"))
        db.commit()
    assert client.post("/cards/generate/approve", json=payload).status_code == 404
    assert client.get(f"/decks/{deck_id}/due").json() == []


def test_concurrent_approval_uses_one_receipt(client, db_engine):
    if isinstance(db_engine.pool, StaticPool):
        pytest.skip("Requires separate database connections")
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    add_evaluation(client, payload)
    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(
            executor.map(lambda _: client.post("/cards/generate/approve", json=payload), range(2))
        )
    assert sorted(response.status_code for response in responses) == [201, 409]
    assert len(client.get(f"/decks/{payload['deck_id']}/due").json()) == 1


def test_approval_requires_evaluation_of_exact_edits(client):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    assert client.post("/cards/generate/approve", json=payload).status_code == 422
    add_evaluation(client, payload)
    for edits in ({"front": "Which AWS control is stateful?"}, {"source_label": "Edited label"}):
        edited = {**payload, **edits}
        assert client.post("/cards/generate/approve", json=edited).status_code == 422
    assert client.get(f"/decks/{payload['deck_id']}/due").json() == []
    add_evaluation(client, edited)
    assert client.post("/cards/generate/approve", json=edited).status_code == 201


@pytest.mark.parametrize("path", ["", "/evaluate", "/approve"])
@pytest.mark.parametrize("chunked", [False, True])
def test_generated_review_rejects_oversized_body_before_parsing(client, path, chunked):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    add_evaluation(client, payload)
    body = json.dumps({**payload, "extra": "x" * (3 * 1024 * 1024)}).encode()
    content = (body[i : i + 65536] for i in range(0, len(body), 65536)) if chunked else body
    response = client.post(
        f"/cards/generate{path}", content=content, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 413
    if chunked:
        assert response.request.headers["transfer-encoding"] == "chunked"
    else:
        assert int(response.request.headers["content-length"]) == len(body)
    assert client.get(f"/decks/{payload['deck_id']}/due").json() == []


def test_approval_write_failure_is_sanitized(client, db_engine, caplog):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    add_evaluation(client, payload)
    marker = "PRIVATE_REJECTED_DRAFT"
    with db_engine.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE rejected_draft (value TEXT CHECK (length(value) = 0))"
        )

    def fail_card_write(connection, cursor, statement, parameters, context, executemany):
        if statement.startswith("INSERT INTO cards"):
            parameter = "?" if db_engine.dialect.name == "sqlite" else "%s"
            cursor.execute(f"INSERT INTO rejected_draft VALUES ({parameter})", (marker,))

    event.listen(db_engine, "before_cursor_execute", fail_card_write)
    try:
        response = client.post("/cards/generate/approve", json=payload)
        assert response.status_code == 500
        assert response.json() == {"detail": "Database operation failed"}
        assert marker not in response.text + caplog.text
        assert client.get(f"/decks/{payload['deck_id']}/due").json() == []
    finally:
        event.remove(db_engine, "before_cursor_execute", fail_card_write)
        with db_engine.begin() as connection:
            connection.exec_driver_sql("DROP TABLE rejected_draft")
    assert client.post("/cards/generate/approve", json=payload).status_code == 201


def test_documented_vacancy_study_session(client):
    source = "This support role requires Python scripting and Linux troubleshooting."
    payload = draft_payload(
        client, "What scripting skill does the vacancy require?", "Python scripting", source
    )
    add_evaluation(client, payload)
    approval = client.post("/cards/generate/approve", json=payload)
    assert approval.status_code == 201
    card_id = approval.json()["id"]
    due_path = f"/decks/{payload['deck_id']}/due"
    assert [card["id"] for card in client.get(due_path).json()] == [card_id]
    assert client.post("/cards/generate/approve", json=payload).status_code == 409
    review = client.post("/reviews", json={"card_id": card_id, "quality": 4})
    assert review.status_code == 201
    assert review.json()["card_id"] == card_id
    assert client.get(f"/cards/{card_id}").json()["repetitions"] == 1
    assert client.get(due_path).json() == []


@pytest.mark.parametrize("route", ["", "/evaluate", "/approve"])
@pytest.mark.parametrize("escape", [rb"\u0000", rb"\ud800", rb"\udfff"])
@pytest.mark.parametrize(
    "path",
    [
        ("text",),
        ("source_text",),
        ("quote",),
        ("front",),
        ("back",),
        ("source_label",),
        ("explanation",),
        ("accepted_answers", 0),
        ("kind",),
        ("draft_token",),
        ("draft_id",),
        ("evaluation_id",),
        ("confirmation", "english_usefulness"),
        ("confirmation", "technical_accuracy"),
        ("confirmation", "unambiguous"),
        ("confirmation", "source_grounding"),
        ("deck_id",),
        ("max_cards",),
        ("status",),
        ("question",),
        ("answer",),
        ("evidence",),
        ("tags", 0),
        ("deck", "title"),
        ("source_url",),
        ("extra", 0, "value"),
        ("extra", 0, "key-MALFORMED"),
        ("key-MALFORMED",),
    ],
    ids=lambda path: ".".join(map(str, path)),
)
def test_generated_routes_reject_malformed_strings(client, db_engine, route, escape, path):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    add_evaluation(client, payload)
    payload.update(
        text=payload["source_text"],
        accepted_answers=["Security groups"],
        tags=["security"],
        deck={"title": "Review"},
        extra=[{}],
    )
    target = payload
    for part in path[:-1]:
        target = target[part]
    field = path[-1]
    target[field] = "label-MALFORMED-with-invalid-text" if field != "key-MALFORMED" else "value"
    body = json.dumps(payload).encode("ascii").replace(b"MALFORMED", escape)
    assert escape in body
    response = client.post(
        f"/cards/generate{route}", content=body, headers={"Content-Type": "application/json"}
    )

    assert response.status_code == 422
    result = response.json()
    assert "evaluation_id" not in result
    # Approval must fail during input validation even when the edit invalidates the signature.
    assert result == {"detail": "Invalid generated-card request"}
    with Session(db_engine) as session:
        assert session.scalar(select(func.count()).select_from(Card)) == 0
        assert session.scalar(select(func.count()).select_from(GeneratedApproval)) == 0


@pytest.mark.parametrize("route", ["", "/evaluate", "/approve"])
@pytest.mark.parametrize(
    "duplicate",
    [
        rb'"text":"bad\u0000", "source_text":"bad\u0000",',
        rb'"source_label":"bad\u0000",',
        rb'"front":"bad\u0000",',
        rb'"extra":[{"label":"bad\u0000","l\u0061bel":"valid"}],',
        rb'"source_label":null,',
    ],
    ids=["source-text", "source-label", "front", "nested-escaped-key", "same-value"],
)
def test_generated_routes_reject_duplicate_json_keys(client, db_engine, route, duplicate):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    payload["source_label"] = None
    add_evaluation(client, payload)
    payload["text"] = payload["source_text"]
    body = b"{" + duplicate + json.dumps(payload).encode("ascii")[1:]
    response = client.post(
        f"/cards/generate{route}", content=body, headers={"Content-Type": "application/json"}
    )

    assert response.status_code == 422
    assert "evaluation_id" not in response.json()
    with Session(db_engine) as session:
        assert session.scalar(select(func.count()).select_from(Card)) == 0
        assert session.scalar(select(func.count()).select_from(GeneratedApproval)) == 0


@pytest.mark.parametrize("route", ["", "/evaluate", "/approve"])
def test_generated_routes_fail_closed_on_malformed_json(client, db_engine, caplog, route):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    add_evaluation(client, payload)
    payload["text"] = payload["source_text"]
    valid = json.dumps(payload).encode("ascii")
    private_text = b"private-test-passage"

    def extra(raw):
        return b'{"extra":' + raw + b"," + valid[1:]

    def invalid_field(field, raw):
        prefix = json.dumps(field).encode("ascii") + b": "
        return valid.replace(prefix + json.dumps(payload[field]).encode("ascii"), prefix + raw, 1)

    invalid_texts = [
        b'"' + private_text + escape + b'"' for escape in (rb"\u0000", rb"\ud800", rb"\udfff")
    ]
    numbers = [b"NaN", b"Infinity", b"-Infinity", b"1e9999", b"-1e9999", b"9" * 5000]
    malformed_values = [
        *numbers,
        b'{"x":1,"x":1}',
        b"[" * 65 + b"0" + b"]" * 65,
        b"[" * 1500 + b"0" + b"]" * 1500,
        *invalid_texts,
    ]
    bodies = [extra(b"[1e9999," + invalid_texts[0] + b"]")]
    bodies.extend(extra(value) for value in malformed_values)
    bodies.extend([b"", b"not JSON", b"null", b"[]", b'"scalar"', b"{}"])
    bodies.extend(
        invalid_field("deck_id", value)
        for value in (
            b'{"note":"' + private_text + b'"}',
            b"9223372036854775808",
            b'"9223372036854775808"',
        )
    )
    rng = Random(18)
    for number in numbers:
        bodies.append(extra(b"[" + number + b"," + rng.choice(invalid_texts) + b"]"))
    for _ in range(20):
        values = rng.sample(malformed_values, 2)
        bodies.append(extra(b"[" + b",".join(values) + b"]"))

    for index, body in enumerate(bodies):
        response = client.post(
            f"/cards/generate{route}", content=body, headers={"Content-Type": "application/json"}
        )
        assert 400 <= response.status_code < 500, index
        assert "evaluation_id" not in response.json(), index
        assert private_text not in response.content, index
    assert private_text.decode() not in caplog.text

    with Session(db_engine) as session:
        assert session.scalar(select(func.count()).select_from(Card)) == 0
        assert session.scalar(select(func.count()).select_from(GeneratedApproval)) == 0


@pytest.mark.parametrize("deck_id", [0, -1, 2**31 - 1, 2**31, 2**63 - 1, 2**63])
def test_generated_routes_respect_deck_id_range(client, db_engine, deck_id):
    payload = draft_payload(
        client, "Which control is stateful?", "Security groups", "Security groups are stateful."
    )
    add_evaluation(client, payload)
    payload["deck_id"] = deck_id
    if deck_id <= 0 or deck_id >= 2**63:
        expected = (422, 422, 422)
    elif db_engine.dialect.name == "postgresql" and deck_id >= 2**31:
        expected = (404, 404, 404)
    else:
        expected = (200, 200, 201)
        with Session(db_engine) as session:
            session.add(Deck(id=deck_id, name="Boundary ID"))
            session.commit()

    generated = client.post(
        "/cards/generate", json={"deck_id": deck_id, "text": payload["source_text"]}
    )
    assert generated.status_code == expected[0]
    if generated.status_code == 200:
        draft = generated.json()[0]
        payload.update(draft_id=draft["draft_id"], draft_token=draft["draft_token"])

    evaluation = client.post("/cards/generate/evaluate", json=payload)
    assert evaluation.status_code == expected[1]
    if evaluation.status_code == 200:
        payload["evaluation_id"] = evaluation.json()["evaluation_id"]
        assert payload["evaluation_id"]
    else:
        assert "evaluation_id" not in evaluation.json()

    approval = client.post("/cards/generate/approve", json=payload)
    assert approval.status_code == expected[2]
    count = int(approval.status_code == 201)
    with Session(db_engine) as session:
        assert session.scalar(select(func.count()).select_from(Card)) == count
        assert session.scalar(select(func.count()).select_from(GeneratedApproval)) == count
