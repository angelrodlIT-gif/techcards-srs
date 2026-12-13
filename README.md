# TechCards SRS

[![CI](https://github.com/angelrodlIT-gif/techcards-srs/actions/workflows/ci.yml/badge.svg)](https://github.com/angelrodlIT-gif/techcards-srs/actions/workflows/ci.yml)

Learn technical English for remote IT roles by turning pasted vacancies, articles
or interview material into flashcards. This small FastAPI backend combines deck/card
CRUD, SM-2 scheduling and a deterministic offline generator. No API keys required.
There is no frontend or authentication: run locally on loopback only.

Built with Python 3.12, FastAPI, SQLAlchemy 2, PostgreSQL, Alembic and Pydantic Settings.
The mock recognizes a fixed glossary and creates interview practice templates; it is
not a hosted AI model and does not understand arbitrary documents.

## Quickstart — Windows PowerShell, macOS and Linux

Prerequisites: Git and Docker with Compose v2. On Windows install/start Docker Desktop
with Linux containers enabled. No local Python or Make installation is needed.

```console
git clone https://github.com/angelrodlIT-gif/techcards-srs.git
cd techcards-srs
docker compose up --build -d
docker compose ps -a
docker compose logs migrate api
```

Compose waits for PostgreSQL and runs `alembic upgrade head` in the one-shot `migrate`
service before starting the API. `migrate` exiting with code 0 is expected.
Open http://localhost:8000/docs for interactive requests; liveness: http://localhost:8000/health.
Open the training cockpit UI at http://127.0.0.1:8000/ui/ (details in [UI Cabina](docs/UI_CABINA.md)).
Data persists in the Compose volume. These explicit migration commands also work on PowerShell:

```console
docker compose run --rm migrate
docker compose run --rm migrate alembic current
```

Run the complete test suite with an isolated SQLite database, and lint:

```console
docker compose --profile test run --build --rm tests
docker compose --profile test run --rm tests ruff check .
docker compose --profile test run --rm tests ruff format --check .
```

The test image includes application code, migrations and tests. Host-side lint with
`uv` (below) also checks the full repository. To stop the app:

```console
docker compose down
```

`docker compose down --volumes` **deletes local study data**; use only for an intentional reset.

## Try a study session

Use **Try it out** in `/docs` with the offline mock. For copy-and-paste
commands, use the [runbook walkthrough](docs/API_RUNBOOK.md#local-study-session-walkthrough).

1. Create a deck with `POST /decks` and copy its returned `id`.
2. Call `POST /cards/generate` with that `deck_id` and
   `"text": "This support role requires Python scripting and Linux troubleshooting."`.
   `GET /decks/{deck_id}/due` returns an empty array.
3. Take the first draft and set `front` to `What scripting skill does the vacancy require?`
   and `back` to `Python scripting`. Set both `source_text` and `quote` to the full
   vacancy sentence from step 2. Send the edited draft to `POST /cards/generate/evaluate`.
4. Review the draft, then send the same payload to `POST /cards/generate/approve`
   with the returned `evaluation_id` and
   `"confirmation": {"english_usefulness":true,"technical_accuracy":true,"unambiguous":true,"source_grounding":true}`.
   Copy the card `id` from the `201` response. The due queue now contains that card,
   and repeating the approval returns `409`.
5. Answer the card aloud, then `POST /reviews` with the approved card's `id` as
   `card_id` and `"quality": 4`. `GET /cards/{card_id}` shows the updated
   schedule and the due queue is empty again.

Grades: 0–2 recall failure, 3 difficult correct recall, 4 correct with hesitation,
5 easy correct recall. Failed cards return tomorrow. `POST /reviews` is intentionally
not idempotent—a second request counts as another review, so do not blindly auto-retry
after a timeout or `5xx` (see [MVP design](docs/MVP.md#review-transactions-and-retry-semantics)).
PUT replaces editable fields and keeps the schedule; deleting a deck removes its cards
and review history. For full request/response examples, SM-2 grading, UTC rules,
deletion cascades, loopback limits and a clean-install checklist, see the
[Core API study and troubleshooting runbook](docs/API_RUNBOOK.md).

## Local Python development (optional)

Install [uv](https://docs.astral.sh/uv/getting-started/installation/), then:

```console
uv sync --frozen
uv run ruff check .
uv run ruff format --check .
uv run pytest -q
docker compose up db -d
uv run alembic upgrade head
uv run uvicorn app.main:app --reload
```

These commands are portable to PowerShell; tests default to in-memory SQLite with
foreign keys enabled. They never connect to the normal application database.
Python 3.12 and exact dependencies are selected by `uv.lock`.
CI also runs migrations (upgrade, schema comparison, downgrade and upgrade), the
API tests against disposable PostgreSQL, and a Docker runtime build.
`TEST_DATABASE_URL` is only for disposable test databases: tests create/drop tables.

## Configuration and provider seam

Defaults work without an `.env`. `.env.example` contains local development placeholders
only. Optional copy: PowerShell `Copy-Item .env.example .env`; Unix `cp .env.example .env`.
Never commit `.env`. Compose sets the container database host to `db`; the host-side
Python default uses `localhost:5435`. PostgreSQL inside the Compose network always
uses `db:5432`. Set `POSTGRES_HOST_PORT` in `.env` (default `5435`) to change the
published host port. If running Python on the host with a different port, also update
`DATABASE_URL` to use that same port; it is independently configurable. For example,
set `POSTGRES_HOST_PORT=5540` and use `localhost:5540` in `DATABASE_URL`. For special-character passwords provide a properly
URL-encoded database URL when configuring a custom environment.

`GENERATOR_PROVIDER=mock` is the default offline deterministic provider (no API keys or network calls).
`GENERATOR_PROVIDER=openai_compatible` is an explicit opt-in HTTP JSON adapter configured via
environment variables (`GENERATOR_API_KEY`, `GENERATOR_MODEL`, `GENERATOR_BASE_URL`,
`GENERATOR_TIMEOUT_SECONDS`, `GENERATOR_MAX_INPUT_CHARS`); misconfiguration or upstream failure
returns `503`/`504`/`502` with no silent fallback to `mock`. Unknown providers fail validation.
See [Opt-in AI generator](docs/API_RUNBOOK.md#opt-in-ai-generator-generator_provideropenai_compatible)
for cost, privacy, and error semantics. `CardGenerator` in `app/generator.py` remains the
injectable provider protocol.

## Project map and troubleshooting

- `app/sm2.py`: pure scheduling; `app/models.py`: persisted data.
- `app/main.py`: routes and transaction boundary; `app/generator.py`: provider seam.
- `migrations/`: versioned schema; `tests/`: scheduling and API checks.
- [Personal English learning plan](docs/PROJECT_PLAN.md): vision, Saturday milestones and workflow.
- [MVP design](docs/MVP.md): scope, endpoints, architecture and role/skills mapping.
- [Core API study and troubleshooting runbook](docs/API_RUNBOOK.md): end-to-end study walkthrough, SM-2 grades, UTC dates, deletion cascades, loopback limits and clean-install checklist.
- [Portfolio walkthrough and May readiness guide](docs/PORTFOLIO_WALKTHROUGH.md): live-verified vacancy-to-remediation walkthrough, real feature-to-role mapping, known limits, a11y/usability follow-ups and May application readiness.
- [Audio privacy, accessibility and operational limits](docs/AUDIO_PRIVACY.md): where recordings, transcripts and Polly audio live, who can read or delete them, quotas and cost, failure fallbacks, the text-only path and the UI accessibility audit.
- [Backup, restore and migration recovery](docs/BACKUP_RESTORE.md): disposable `pg_dump`/`pg_restore` drill, migration recovery and volume safety.
- [Saturday exercises](docs/NEXT_STEPS.md): six optional learning tasks.

If startup fails, inspect `docker compose ps -a` and `docker compose logs db migrate api`.
A busy host port 5435 requires setting `POSTGRES_HOST_PORT` to a free port and updating
`DATABASE_URL` for host-side Python clients. For port 8000, free it or change the API
host-side mapping in `compose.yaml`. After changing DB credentials, an existing volume keeps the original
PostgreSQL credentials; restore the original settings or intentionally reset disposable data.
`/health` checks the API process only, not database connectivity.

AWS (ECS or Lambda, RDS, S3, Polly, CloudWatch), Terraform, GitHub Actions deployment,
The [learning summary](docs/LEARNING_EVENTS.md) reports observed review and
error-correction counts. FSRS and longitudinal retention analysis remain future phases.
No adoption, retention or business impact metrics have been measured.

MIT licensed. SM-2 scheduling follows the [original algorithm](https://super-memory.org/english/ol/sm2.htm),
with the documented day-level relearning policy in the MVP design.
