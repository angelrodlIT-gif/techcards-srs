# TechCards SRS — Portfolio Walkthrough and Learning Journey

This guide documents a reproducible, end-to-end portfolio walkthrough of **TechCards SRS** validated against `main` (`d9147ba`, Alembic revision `0009`, 41 OpenAPI routes, and the local cockpit UI at `/ui/`). It maps shipped capabilities to target remote IT roles, records live runtime observations and limits, lists accessibility/usability follow-up PR candidates, and provides a readiness review before May applications.

All examples below use **synthetic `DEMO` study data** on an isolated local stack. Never ingest employer-confidential, client, NDA, or personal data.

---

## Reproducible End-to-End Walkthrough

The core learning journey connects five stages:

**Selected vacancy → Curated cards → Recall-first review → Mock interview → Corrected-error practice**

### Prerequisites and isolated launch

Start a clean local stack (PostgreSQL 16 + Alembic migrations + FastAPI API + `/ui/`). Use either the standard Compose stack (`http://127.0.0.1:8000`) or an isolated verification instance so existing local study data stays untouched:

```bash
# Option A: standard local loopback stack
docker compose up --build -d

# Option B: isolated disposable stack with fresh PostgreSQL volume
.cursor/skills/verify-techcards-srs/scripts/control-techcards.sh launch --run-id demo-walkthrough
.cursor/skills/verify-techcards-srs/scripts/control-techcards.sh doctor demo-walkthrough --save
```

Set `BASE_URL` to your running loopback URL (for example `http://127.0.0.1:8000`). For a read-only visual tour of the UI without writing to PostgreSQL, open `${BASE_URL}/ui/?data=demo` (or toggle **Datos demo** in the sidebar).

### Stage 1: Selected vacancy intake (`/sources` and `/ui/` `Crear → Fuentes`)

Create a study deck, record a synthetic vacancy excerpt as a `draft` source, refine it, and approve it into a scheduled card:

```bash
DECK_ID=$(curl -fsS -X POST "$BASE_URL/decks" -H "Content-Type: application/json" \
  -d '{"name":"DEMO Cloud Support & AWS","description":"Synthetic portfolio walkthrough deck."}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')

SRC_ID=$(curl -fsS -X POST "$BASE_URL/sources" -H "Content-Type: application/json" \
  -d '{"label":"DEMO Vacancy: Remote Cloud Support Engineer","url":"https://example.org/jobs/demo-cloud-support-engineer","excerpt":"This support role requires Python scripting and Linux troubleshooting."}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')

curl -fsS -X PUT "$BASE_URL/sources/$SRC_ID" -H "Content-Type: application/json" \
  -d '{"label":"DEMO Vacancy: Remote Cloud Support Engineer (AWS/Linux)","url":"https://example.org/jobs/demo-cloud-support-engineer","excerpt":"This support role requires Python scripting and Linux troubleshooting."}'

curl -fsS -X POST "$BASE_URL/sources/$SRC_ID/approve" -H "Content-Type: application/json" \
  -d "{\"deck_id\":$DECK_ID,\"front\":\"Summarize the core technical requirements for the DEMO Cloud Support Engineer vacancy.\",\"back\":\"Python scripting and Linux troubleshooting in a remote cloud support environment.\",\"kind\":\"interview_phrase\",\"accepted_answers\":[\"Python scripting and Linux troubleshooting\"],\"explanation\":\"Grounded directly in the approved vacancy excerpt.\"}"
```

**Observed result:** `POST /decks` (`201`), `POST /sources` (`201`, `status: "draft"`), `PUT /sources/{id}` (`200`), and `POST /sources/{id}/approve` (`201`) transitioned the source to `approved` and created `card_id=1` due today (UTC) with `source_label` set to the vacancy label. The same source CRUD and approval flow works in `/ui/` under **Crear → Fuentes**.

### Stage 2: Curated cards (`/cards/generate/*`, `/templates`, `/cards`)

Curate cards through all three supported paths. The generated-card review gate requires: (a) a question/answer pair recognized by the offline evaluator ([app/generated_review.py](../app/generated_review.py)), and (b) resending the complete evaluated payload (signed `draft_id`/`draft_token`, card fields, `source_text`, `quote`, `evaluation_id`, and all four `confirmation` booleans) on `POST /cards/generate/approve`:

```bash
VACANCY_TEXT="This support role requires Python scripting and Linux troubleshooting."

# 1. Generate editable drafts (writes nothing to cards yet)
GEN_JSON=$(curl -fsS -X POST "$BASE_URL/cards/generate" -H "Content-Type: application/json" \
  -d "{\"deck_id\":$DECK_ID,\"text\":\"$VACANCY_TEXT\",\"max_cards\":4}")

# Build the complete evaluator-recognized payload from the first draft
EVAL_PAYLOAD=$(printf '%s' "$GEN_JSON" | python3 -c '
import json, sys
d0 = json.load(sys.stdin)[0]
print(json.dumps({
    "draft_id": d0["draft_id"],
    "draft_token": d0["draft_token"],
    "deck_id": d0["deck_id"],
    "front": "What scripting skill does the vacancy require?",
    "back": "Python scripting",
    "kind": d0["kind"],
    "source_text": "This support role requires Python scripting and Linux troubleshooting.",
    "quote": "This support role requires Python scripting and Linux troubleshooting.",
    "accepted_answers": [],
    "explanation": None,
}))')

# 2. Evaluate draft -> quote_verified=true, answer_in_quote=true, non-null evaluation_id
EVAL_JSON=$(curl -fsS -X POST "$BASE_URL/cards/generate/evaluate" -H "Content-Type: application/json" \
  -d "$EVAL_PAYLOAD")

# 3. Approve with the complete evaluated payload + evaluation_id + 4 confirmation checks -> HTTP 201
APPROVE_PAYLOAD=$(python3 -c '
import json, sys
p, e = json.loads(sys.argv[1]), json.loads(sys.argv[2])
p["evaluation_id"] = e["evaluation_id"]
p["confirmation"] = {
    "english_usefulness": True,
    "technical_accuracy": True,
    "unambiguous": True,
    "source_grounding": True,
}
print(json.dumps(p))' "$EVAL_PAYLOAD" "$EVAL_JSON")

curl -fsS -w "\napprove_http=%{http_code}\n" \
  -X POST "$BASE_URL/cards/generate/approve" -H "Content-Type: application/json" -d "$APPROVE_PAYLOAD"

# 4. Repeat the exact same approval -> HTTP 409 (replay rejected)
curl -sS -o /dev/null -w "replay_http=%{http_code}\n" \
  -X POST "$BASE_URL/cards/generate/approve" -H "Content-Type: application/json" -d "$APPROVE_PAYLOAD"

# 5. Built-in templates (/templates) -> cards 3 and 4
curl -fsS -X POST "$BASE_URL/templates/net-vpc/cards" -H "Content-Type: application/json" -d "{\"deck_id\":$DECK_ID}"
curl -fsS -X POST "$BASE_URL/templates/star-troubleshooting/cards" -H "Content-Type: application/json" -d "{\"deck_id\":$DECK_ID}"

# 6. Manual multi-format cards (/cards: cloze + listening) -> cards 5 and 6
curl -fsS -X POST "$BASE_URL/cards" -H "Content-Type: application/json" \
  -d "{\"deck_id\":$DECK_ID,\"front\":\"In a private subnet, outbound IPv4 traffic for OS patches routes through a ____.\",\"back\":\"NAT Gateway\",\"kind\":\"cloze\",\"accepted_answers\":[\"NAT gateway\"],\"explanation\":\"Private subnets route 0.0.0.0/0 to a NAT Gateway in a public subnet.\",\"source_label\":\"DEMO AWS Networking\"}"

LISTENING_ID=$(curl -fsS -X POST "$BASE_URL/cards" -H "Content-Type: application/json" \
  -d "{\"deck_id\":$DECK_ID,\"front\":\"Listen and summarize how DNS TTL affects a service cutover.\",\"back\":\"Lower the DNS TTL before the cutover window so recursive resolvers expire stale records faster.\",\"kind\":\"listening\",\"source_label\":\"DEMO DNS Ops\"}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
```

**Observed result:** `POST /cards/generate` returned 4 drafts with `status: "needs_human_review"`. `POST /cards/generate/evaluate` returned `quote_verified: true`, `answer_in_quote: true`, and a non-null `evaluation_id`. `POST /cards/generate/approve` returned `201` (`card_id=2`) and persisted 1 receipt row in `generated_approvals`; repeating the same approval returned `409`. The two template cards (`card_id=3`, `card_id=4`) and two manual cards (`card_id=5` `cloze`, `card_id=6` `listening`) each returned `201`, bringing the deck to 6 due cards.

**Observed UI gap:** Submitting the vacancy text in `/ui/` at **Crear → Generar desde texto** calls `POST /cards/generate`, receives `needs_human_review` drafts without a persisted `id`, shows a toast (`"Se generaron propuestas sin guardar. Usa Tarjeta manual para crear una tarjeta."`), and drops the drafts (`0` preview items) because `/ui/` does not yet wire `/cards/generate/evaluate` or `/cards/generate/approve`.

### Stage 3: Recall-first review (`/study/*` and `/ui/` `Modo foco`)

Run two recall-safe review cycles—one passing (`quality: 4` on `card_id=1`, `interview_phrase`) and one failing (`quality: 2` on `card_id=2`, `vocabulary`)—then check the Docker Compose loopback boundary on listening audio and pronunciation:

```bash
# Review 1 (pass: quality 4 on card 1, interview_phrase)
CARD1=$(curl -fsS "$BASE_URL/study/next?deck_id=$DECK_ID" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["card_id"])')
curl -fsS -X POST "$BASE_URL/study/$CARD1/reveal"
curl -fsS -X POST "$BASE_URL/study/$CARD1/grade" -H "Content-Type: application/json" -d '{"quality":4}'

# Review 2 (fail: quality 2 on card 2, vocabulary)
CARD2=$(curl -fsS "$BASE_URL/study/next?deck_id=$DECK_ID" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["card_id"])')
curl -fsS -X POST "$BASE_URL/study/$CARD2/reveal"
curl -fsS -X POST "$BASE_URL/study/$CARD2/grade" -H "Content-Type: application/json" -d '{"quality":2}'

# Verify Docker Compose bridge loopback boundary on listening audio & pronunciation -> HTTP 403
curl -sS -w "\naudio_http=%{http_code}\n" -X POST -H "Polly-Opt-In: true" "$BASE_URL/study/$LISTENING_ID/audio"
curl -sS -w "\npronunciation_http=%{http_code}\n" -X POST -H "Content-Type: application/json" \
  "$BASE_URL/study/$CARD1/pronunciation/compare" -d '{"microphone_available":false}'
```

**Observed result:** Grading `card_id=1` with `quality: 4` advanced `repetitions: 1`, `interval_days: 1`, `ease_factor: 2.5` (next due tomorrow UTC). Grading `card_id=2` with `quality: 2` reset `repetitions: 0`, lowered `ease_factor: 2.18`, and scheduled `interval_days: 1`. In `/ui/` (**Modo foco**), keyboard shortcuts (`Space` reveal, `0–5` grade, `Esc` exit) and the dashboard progress ring + 12-week heatmap reflected the live reviews immediately.

**Observed audio/pronunciation runtime limit (Docker Compose):** Both `POST /study/{card_id}/audio` with `Polly-Opt-In: true` (via `curl` or the **Escuchar audio (opt-in)** button in `/ui/` **Modo foco**) and `POST /study/{card_id}/pronunciation/compare` against the Compose-published port returned **HTTP `403`** (`"...requires a direct loopback connection"`). Unlike `/interviews`, listening audio and pronunciation reject requests arriving across the Docker bridge gateway; they require running Uvicorn directly on host loopback (`127.0.0.1`), and Polly synthesis also requires explicit `POLLY_ENABLED=true` plus AWS credentials.

### Stage 4: Vacancy-linked mock interview (`/interviews/*` — API / `/docs` only)

Start a 3-turn text mock interview linked to the approved vacancy `source_id`, submit answers in order with explicit consent, review the offline rubric feedback, and complete the session:

```bash
SESS=$(curl -fsS -X POST "$BASE_URL/interviews" -H "Content-Type: application/json" \
  -d "{\"role\":\"cloud_support\",\"source_id\":$SRC_ID}")
SESS_ID=$(echo "$SESS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
T1_ID=$(echo "$SESS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["turns"][0]["id"])')
T2_ID=$(echo "$SESS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["turns"][1]["id"])')
T3_ID=$(echo "$SESS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["turns"][2]["id"])')

# Turn 1 (technical): known misconception triggers offline rubric correction
curl -fsS -X POST "$BASE_URL/interviews/$SESS_ID/turns/$T1_ID/answer" -H "Content-Type: application/json" \
  -d '{"answer":"An ALB 504 means the target is healthy.","consent":true}'
curl -fsS -X POST "$BASE_URL/interviews/$SESS_ID/turns/$T1_ID/review" -H "Content-Type: application/json" \
  -d '{"decision":"edited","notes":"Explain ALB idle timeout vs target health check and log remediation error."}'

# Turn 2 (follow_up) and Turn 3 (behavioral)
curl -fsS -X POST "$BASE_URL/interviews/$SESS_ID/turns/$T2_ID/answer" -H "Content-Type: application/json" \
  -d '{"answer":"I would check ALB access logs for target_processing_time and verify backend keep-alive timeouts.","consent":true}'
curl -fsS -X POST "$BASE_URL/interviews/$SESS_ID/turns/$T2_ID/review" -H "Content-Type: application/json" \
  -d '{"decision":"accepted"}'
curl -fsS -X POST "$BASE_URL/interviews/$SESS_ID/turns/$T3_ID/answer" -H "Content-Type: application/json" \
  -d '{"answer":"During a synthetic drill the API did not responded in Monday because a query depends of an unindexed column.","consent":true}'
curl -fsS -X POST "$BASE_URL/interviews/$SESS_ID/turns/$T3_ID/review" -H "Content-Type: application/json" \
  -d '{"decision":"edited","notes":"Add explicit Situation/Task/Action/Result headings and fix phrasing."}'

curl -fsS -X POST "$BASE_URL/interviews/$SESS_ID/complete"
```

**Observed result:** Worked cleanly over Docker Compose (`INTERVIEW_TRUST_COMPOSE_GATEWAY=true` in [compose.yaml](../compose.yaml)). Linking `source_id` appended `"Relate your answer to the responsibilities in the linked vacancy."` to Turn 1. The offline rubric corrected the recognized ALB 504 misconception on Turn 1, surfaced an explicit uncertainty note on every turn, and flagged unlabeled STAR elements (`situation, task, action, result`) on Turn 3.

**Observed UI and workflow gaps:**
- `/ui/` has **no Interviews view or navigation item**; mock interviews are currently API/Swagger-only.
- There is **no direct action or foreign-key bridge** from an interview turn to `/errors/suggest`; the learner must manually copy interview answers into the remediation step below.

### Stage 5: Corrected-error practice and verification (`/errors/*` → `/study/next?remediation_only=true`)

Submit both interview mistakes (technical and STAR) for deterministic remediation, approve the technical error into a linked card (leaving the STAR suggestion in `draft` for later review), practice only remediation cards, and confirm metrics and persistence:

```bash
# 1. Suggest technical remediation (error 1 -> approve into linked card 7)
ERR_ID=$(curl -fsS -X POST "$BASE_URL/errors/suggest" -H "Content-Type: application/json" \
  -d '{"category":"technical","prompt":"An AWS Application Load Balancer returns intermittent 504s. How would you triage it?","answer":"The target did not responded in Monday and it depends of the ALB idle timeout.","consent":true}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["error"]["id"])')

# 2. Suggest STAR remediation (error 2 -> keep in draft to exercise draft tracking)
curl -fsS -X POST "$BASE_URL/errors/suggest" -H "Content-Type: application/json" \
  -d '{"category":"star","prompt":"Describe a real support incident you handled under time pressure.","answer":"During a synthetic drill the API did not responded in Monday because a query depends of an unindexed column.","consent":true}'

REM_CARD_ID=$(curl -fsS -X POST "$BASE_URL/errors/$ERR_ID/approve" -H "Content-Type: application/json" \
  -d "{\"deck_id\":$DECK_ID}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["card"]["id"])')

# 3. Drill only corrected-error cards (also supported in /ui/ Modo foco via "Solo errores")
curl -fsS "$BASE_URL/study/next?deck_id=$DECK_ID&remediation_only=true"
curl -fsS -X POST "$BASE_URL/study/$REM_CARD_ID/reveal"
curl -fsS -X POST "$BASE_URL/study/$REM_CARD_ID/grade" -H "Content-Type: application/json" -d '{"quality":5}'

# Confirm remediation queue is now empty -> HTTP 204
curl -sS -o /dev/null -w "remediation_empty_http=%{http_code}\n" \
  "$BASE_URL/study/next?deck_id=$DECK_ID&remediation_only=true"

# 4. Verify analytics, progress breakdown, and exports
curl -fsS "$BASE_URL/analytics/learning"
curl -fsS "$BASE_URL/analytics/progress"
curl -fsS "$BASE_URL/errors/export"
curl -fsS "$BASE_URL/personal-data/export"
```

**Observed result:**
- `POST /errors/suggest` (`201`) caught all three mechanical phrasing issues (`'did not responded' -> 'did not respond'`, `'depends of' -> 'depends on'`, `'in monday' -> 'on Monday'`) on both submissions (plus missing STAR elements on `error_id=2`) and returned `draft` entries with `suggested_card` previews without writing to `cards`.
- `POST /errors/{id}/approve` (`201`) atomically created `card_id=7` linked via `error_id=1` and `source_label="error:1"` while `error_id=2` remained `draft`.
- `GET /study/next?deck_id=1&remediation_only=true` returned only `card_id=7`; grading it (`quality: 5`) updated `interval_days: 1`, `ease_factor: 2.6`, and drained the remediation queue (`204 No Content` on the next call).
- `GET /analytics/learning` and `/ui/` **Analítica** reported `reviews.recall: 2/3 (67%)`, `sessions: 1`, `error_correction.current_drafts: 1`, `current_approved: 1`, and `error_correction.first_review_recall: 1/1 (100%)`.
- `GET /analytics/progress` returned `due: 4/7`, `by_format` (`interview_phrase: 2/2`, `vocabulary: 0/1`), `by_topic` (`deck_id: 1 → 2/3`), and `recurring_errors: []` (API-only; not yet rendered in `/ui/`).
- `GET /errors/export` returned `count: 2` (`error_id=1` approved with `card.id=7`, `error_id=2` draft with `card: null`).
- `GET /personal-data/export` (`format_version: 1`) exported all six persisted collections (`decks: 1`, `cards: 7`, `reviews: 3`, `error_logs: 2`, `sources: 1`, `interview_sessions: 1`), matching read-only PostgreSQL table counts alongside `generated_approvals: 1` and `alembic_version: 0009`.

When finished with an isolated stack, always tear it down:

```bash
.cursor/skills/verify-techcards-srs/scripts/control-techcards.sh cleanup demo-walkthrough
```

---

## Validated Feature-to-Target-Role Map (`main`)

Every row below was checked against current code, routes, migrations, and `/ui/` on `main`:

| Target role | Real capability on `main` | Validated code / endpoints | `/ui/` surface | Honest boundary |
| --- | --- | --- | --- | --- |
| **Cloud Support** | Reproducible containerized stack, health/DB separation, troubleshooting runbooks, backup/restore drills | [Dockerfile](../Dockerfile), [compose.yaml](../compose.yaml), `GET /health`, [API_RUNBOOK.md](API_RUNBOOK.md), [BACKUP_RESTORE.md](BACKUP_RESTORE.md) | Connection badge (`/health`) | Loopback-only single-host Compose; no live cloud incident telemetry or pager integration. |
| **Cloud Support / Junior AWS** | Vacancy-grounded technical & STAR drills, deterministic offline mock interviews, remediation loop | [app/interviews.py](../app/interviews.py) (`/interviews/*`), [app/templates.py](../app/templates.py) (`/templates/*`), [app/remediation.py](../app/remediation.py) (`/errors/suggest`) | Templates, Sources, Errors Kanban, Focus Mode (`Solo errores`) | Interviews are API-only; offline rubrics recognize a small fixed set of claims/phrases and require human review. |
| **Junior AWS Cloud Engineer** | AWS architecture ADR + first Terraform slice (private VPC, 2-AZ DB subnets, Single-AZ RDS PostgreSQL 16 with TLS & Secrets Manager ref) + opt-in Polly synthesis seam | [docs/AWS_ARCHITECTURE.md](AWS_ARCHITECTURE.md), [infra/aws/](../infra/aws/README.md), [app/listening.py](../app/listening.py) (`/study/{id}/audio`) | Listening audio button in Focus Mode | Terraform is validated only for the private DB slice; no live AWS account deployment, ECS/ALB/Cognito edge, OIDC deploy, or CloudWatch alarms yet (`#26`–`#28`). Polly is disabled by default. |
| **Python Backend (FastAPI + PostgreSQL)** | Typed REST API (41 routes), Pydantic validation, atomic SM-2 review transactions (`SELECT ... FOR UPDATE`), advisory write locking, 9 reversible/guarded Alembic migrations, pluggable `CardGenerator` (`mock` + opt-in `openai_compatible`), generated-card approval receipts | [app/main.py](../app/main.py), [app/sm2.py](../app/sm2.py), [app/models.py](../app/models.py), [app/schemas.py](../app/schemas.py), [app/generator.py](../app/generator.py), [app/generated_review.py](../app/generated_review.py), [migrations/](../migrations/versions/), [.github/workflows/ci.yml](../.github/workflows/ci.yml) | Deck/Card CRUD, Sources, Focus Mode, Errors | Single trusted local operator (no user accounts/auth); SQLite tests skip PostgreSQL row locks (CI tests both SQLite and disposable PostgreSQL). |
| **Python Backend / Privacy Engineering** | Loopback/no-proxy guards, PostgreSQL private-logging enforcement for interview writes, consistent personal-data export/delete/retention controls | [app/personal_data.py](../app/personal_data.py) (`/personal-data/*`), [app/pronunciation.py](../app/pronunciation.py) (`/study/{id}/pronunciation/*`), [scripts/save_private_export.py](../scripts/save_private_export.py) | None (API/CLI only) | Audio recordings stay in single-worker RAM (1h TTL, lost on restart); historical unverified provenance reconstruction remains open (`#31`). |
| **Data / Analytics** | Versioned event semantics (`semantics_version: 1`), `America/Cancun` date-windowed recall/lapse/session/remediation metrics, format/topic breakdown, recurring-error grouping, data-quality counters | [app/learning.py](../app/learning.py) (`GET /analytics/learning`), [app/progress.py](../app/progress.py) (`GET /analytics/progress`), [docs/LEARNING_EVENTS.md](LEARNING_EVENTS.md) | **Analítica** renders `/analytics/learning` + 12-week heatmap | `active_study_seconds` and `response_seconds` are unmeasured (`null`); `/analytics/progress` is API-only; no retention cohorts, FSRS, or measured learning outcomes yet. |

---

## Real Limits, Observations, and External Dependencies

### Observed runtime and product limits
- **Local single-operator trust model:** No authentication, user table, or multi-tenant isolation; must remain on loopback unless fronted by the authenticated edge specified in [AWS_ARCHITECTURE.md](AWS_ARCHITECTURE.md).
- **Offline heuristics are intentionally narrow:** `MockGenerator` (`app/generator.py`), `generated_review.py` approval recognition, `interviews.py` `CORRECTIONS` (3 exact claims), and `remediation.py` `PHRASE_RULES` (6 phrasing patterns) exercise contracts deterministically offline; they do not evaluate arbitrary technical claims or replace human review.
- **Docker Compose vs. direct host loopback:** `compose.yaml` sets `INTERVIEW_TRUST_COMPOSE_GATEWAY=true` so `/interviews` works through the published Compose port, whereas `/study/{id}/audio`, `/study/{id}/pronunciation/*`, and `/personal-data/export?include_recordings=true` enforce strict direct loopback (`403` through the Docker bridge unless run on host loopback or inside the `api` container).
- **Split UI / API experience:** `/ui/` covers core decks, manual cards, templates, sources, recall-first study, errors, and `/analytics/learning`, while generated-card review/approval, mock interviews, pronunciation practice, `/analytics/progress`, and `/personal-data/*` require Swagger UI (`/docs`) or HTTP clients.
- **No measured impact claims:** Small self-graded samples cannot prove CEFR progression, durable retention, or hiring outcomes; `README.md` line 8 also still states `"There is no frontend"` despite linking `/ui/` on line 30.

### External dependencies tracked outside this walkthrough
This documentation pass records the state of `main` without altering other workstreams or creating extra issues/PRs:
- **Reserved learner coding exercises (`good-first-for-angel`):** `#7`–`#11` (plus optional VM runner `#12` and personal vocabulary curation `#15`).
- **Remaining study/audio/data/cloud workstreams:** `#16` (study loop/error log closure), `#22`–`#24` (pronunciation, spoken drills, audio privacy/a11y limits), `#26`–`#28` (full Terraform provisioning, GitHub Actions OIDC deploy/rollback, AWS observability & recovery drills), `#30` (progress views UI/closure), and `#31` (historical provenance / personal-data controls closure).

---

## Accessibility and Usability Follow-Up PR Candidates

All items below were verified live on `/ui/` in headless Chromium (desktop `1280×900` and mobile `390×844`, real API + `?data=demo`) against `d9147ba` and are scoped as focused follow-up PR candidates:

| Priority | Route / Screen | Observed finding & evidence | Suggested follow-up PR |
| --- | --- | --- | --- |
| **High** | `/ui/` → `Crear` (`Tarjeta manual`, `Generar`, `Fuentes`) & all modals (`app/static/ui/views.js`) | Form `<label class="field-label">` elements lack `for`/`id` pairing (13/13 visible controls unlabeled across `Crear` tabs; only `#template-deck-target` is paired). Screen readers cannot announce field names and clicking labels does not focus inputs (WCAG 1.3.1 / 4.1.2). | Pair every `<label>` with deterministic input `id`/`htmlFor` attributes across views and modals + add DOM a11y test. |
| **High** | `/ui/` → `Crear → Generar desde texto` (`app/static/ui/app.js`, `views.js`) | Submitting valid text receives `needs_human_review` drafts from `POST /cards/generate`, displays a toast redirecting to `Tarjeta manual`, and drops all returned drafts (`0` preview cards). | Wire `POST /cards/generate/evaluate` and `/approve` (quote input + 4 confirmation checkboxes) in the Generate tab. |
| **High** | `/ui/` top-level navigation (`index.html`, `views.js`, `api.js`) | No UI screens for `/interviews`, `/analytics/progress`, `/study/{id}/pronunciation/*`, or `/personal-data/*`; no one-click handoff from an interview turn to `/errors/suggest`. | Add focused UI panels (starting with Interviews + "Send turn to Errors", then Progress breakdown under `Analítica`). |
| **Medium** | `/ui/` (`Cabina` dashboard, real API & `?data=demo`) | Missing `<h1>` landmark (`h1s: []`); heading hierarchy starts at `<h2>Actividad de 12 semanas</h2>` (WCAG 1.3.1 / 2.4.6). | Promote cockpit greeting/title to `<h1>` on Dashboard. |
| **Medium** | `/ui/` (`Cabina` & `Analítica` 12-week heatmap, `components.js`) | `role="grid"` with `role="row"` contains 84 `<button>` elements without `role="gridcell"` or roving `tabindex`/arrow keys (84 consecutive Tab stops), and `16×16 px` mobile touch targets at `390×844` (below WCAG 2.5.8 24×24 minimum). | Implement roving `tabindex` + arrow navigation with `role="gridcell"` (or simplify to non-grid summary + list) and enlarge/pad interactive targets. |
| **Medium** | `/ui/` → `Crear`, `Errores` (mobile), `Registrar error` modal (`views.js`) | `role="tablist"` widgets lack `aria-controls`, `role="tabpanel"` containers (`tabpanels: 0`), Left/Right arrow navigation, and an `aria-label` on the capture-error modal tablist (WCAG 4.1.2). | Complete WAI-ARIA Tabs wiring (`aria-controls`, `role="tabpanel"`, roving arrow keys, modal tablist label). |
| **Medium** | `/ui/` Command Palette (`Ctrl/Cmd+K`, `index.html`, `app.js`) | `#cmd-input` has `aria-controls="cmd-results"` without `role="combobox"`, `aria-expanded`, or `aria-activedescendant`; `role="option"` buttons have no `id` (`0/13`); `Tab` is not trapped inside the dialog. | Add combobox/activedescendant attributes, option IDs, and modal Tab focus trap matching `#modal-panel`. |
| **Medium** | `/ui/` all views (`index.html`, `views.js`) | Document sets `<html lang="es">` for Spanish UI chrome while study flashcards, templates, and rubrics are in English without `lang="en"` attributes (WCAG 3.1.2), causing screen-reader phonetic mismatches and mixed-language portfolio demos. | Add `lang="en"` to English study prompt/answer containers and consider an optional English UI copy toggle for portfolio demos. |
| **Medium** | `/ui/` → `Modo foco` (Listening card) under Compose | Clicking **Escuchar audio (opt-in)** returns HTTP `403` (`direct loopback connection`) through Docker Compose bridge; UI only prints the raw `403` detail without explaining the host-loopback requirement. | Clarify host-loopback vs. Docker Compose requirement in the audio error banner (and align README line 8 with `/ui/`). |
| **Low** | `/ui/` sidebar `#demo-variant-bar` (`index.html`) | Uses `role="radiogroup"` containing `<button aria-pressed>` (`radios: 0`) instead of `role="radio"` + `aria-checked` (or `role="group"` as used in `#demo-banner`). | Change `#demo-variant-bar` to `role="group"` (matching `#demo-banner`) or implement full radio semantics. |

---

## Readiness before May applications

Per [PROJECT_PLAN.md](PROJECT_PLAN.md), **M6 polish is not a prerequisite to applying**. Use this checklist to evaluate real readiness before May applications using observed evidence rather than waiting for every follow-up PR:

### Ready to demonstrate in a portfolio interview today
- **Reproducible local demo (< 5 minutes):** Clean `docker compose up --build -d`, live `/ui/` cockpit + `/docs` OpenAPI tour, and the five-stage synthetic walkthrough above.
- **Backend and operational engineering signals:** Atomic SM-2 transactions with PostgreSQL row locking, 9 guarded Alembic migrations tested on upgrade/drift/downgrade in CI, explicit opt-in AI/audio boundaries, personal-data export/deletion controls, and a documented AWS architecture + private RDS Terraform foundation.
- **Engineering honesty:** Clear separation between shipped local features, deferred cloud/telemetry work, and unmeasured learning outcomes.

### Learner readiness checks (evaluate before applying, no polish required)
1. **Vacancy coverage:** At least 2–3 real target vacancies (Cloud Support, Junior AWS, Python Backend) distilled into approved sources and cards without confidential employer material.
2. **Spoken technical fluency:** Able to explain core topics (`net-vpc`, `net-subnetting`, `net-dns`, `net-tcp-handshake`, ALB 504 triage, PostgreSQL concurrency/transactions) aloud in clear English before revealing the card, then handle one follow-up question.
3. **Truthful STAR repertoire:** At least 2–3 real, non-fabricated STAR stories rehearsed aloud within 90–120 seconds with explicit Situation, Task, Action, and Result.
4. **Error-loop habit:** Recurring phrasing or technical mistakes from mock interviews logged in `/errors`, converted to cards, and verified via `GET /study/next?remediation_only=true`, `GET /analytics/learning`, and `GET /analytics/progress` (`recurring_errors`).
5. **Portfolio walk-through rehearsal:** Able to narrate one architectural decision (e.g., SM-2 transaction boundary or loopback privacy boundary), one real limitation, and one concrete follow-up PR in 3–5 minutes of English.

### Explicitly NOT blockers to May applications
- Completing the `/ui/` accessibility or feature-parity follow-up PRs listed in [Accessibility and Usability Follow-Up PR Candidates](#accessibility-and-usability-follow-up-pr-candidates).
- Deploying the live AWS pilot (`#26`–`#28`) before owner account/budget sign-off.
- Finishing every deferred M4/M6 enhancement (`#22`–`#24`, `#30`, `#31`) or self-hosted runner setup (`#12`).
