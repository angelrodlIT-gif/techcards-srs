from datetime import UTC, datetime, timedelta

from sqlalchemy import update
from sqlalchemy.orm import Session

from app.models import ErrorLog

PROGRESS = "/analytics/progress"


def test_progress_empty_and_private(client, set_clock):
    client.headers["Host"] = "localhost"
    set_clock(datetime(2026, 11, 24, 4, 45, tzinfo=UTC))
    response = client.get(PROGRESS)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {
        "start": None,
        "end": None,
        "date_timezone": "America/Cancun",
        "due_as_of": "2026-11-24",
        "due": {"numerator": 0, "denominator": 0},
        "by_format": [],
        "by_topic": [],
        "recurring_errors": [],
    }
    assert client.get(PROGRESS, headers={"origin": "https://example.com"}).status_code == 403
    assert client.get(PROGRESS, headers={"x-forwarded-for": "127.0.0.1"}).status_code == 403
    assert client.get(f"{PROGRESS}?start=%ED%A0%80").status_code == 422
    for start in ("2026-11-24\x00", "2026-02-30", "2026-11-24T00:00:00", "1" * 100):
        assert client.get(PROGRESS, params={"start": start}).status_code == 422
    assert (
        client.get(PROGRESS, params={"start": "2026-11-24", "end": "2026-11-23"}).status_code == 422
    )


def test_progress_counts_real_study_data(client, set_clock, db_engine):
    client.headers["Host"] = "localhost"
    reviewed = datetime(2026, 11, 24, 4, 45, tzinfo=UTC)
    set_clock(reviewed)
    deck_id = client.post("/decks", json={"name": "Networking"}).json()["id"]
    card_id = client.post("/cards", json={"deck_id": deck_id, "front": "a", "back": "b"}).json()[
        "id"
    ]
    assert client.post("/reviews", json={"card_id": card_id, "quality": 4}).status_code == 201
    draft = {"attempted": "private error", "corrected": "private correction", "rationale": "Reason"}
    errors = [client.post("/errors", json=draft).json()["id"] for _ in range(2)]
    set_clock(reviewed + timedelta(hours=1))
    third = client.post("/errors", json=draft).json()["id"]
    assert client.post(f"/errors/{third}/discard").status_code == 200
    with Session(db_engine) as db:
        db.execute(update(ErrorLog).values(created_at=reviewed))
        db.commit()
    response = client.get(PROGRESS, params={"start": "2026-11-23", "end": "2026-11-23"})
    assert response.status_code == 200
    result = response.json()
    recall = {"numerator": 1, "denominator": 1}
    assert result["due"] == {"numerator": 0, "denominator": 1}
    assert result["by_format"] == [{"kind": "vocabulary", "recall": recall}]
    assert result["by_topic"] == [{"deck_id": deck_id, "recall": recall}]
    assert result["recurring_errors"] == [{"error_ids": errors}]
    assert "private" not in response.text
    later = client.get(PROGRESS, params={"start": "2026-11-24"}).json()
    assert later["by_format"] == later["by_topic"] == later["recurring_errors"] == []
