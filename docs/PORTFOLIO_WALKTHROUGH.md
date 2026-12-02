# Portfolio Walkthrough and Learning Journey Guide

This guide provides a live-verified, English portfolio walkthrough of **TechCards SRS** from a selected job vacancy through curated flashcards, spaced-repetition review, a text-mode mock interview, corrected-error remediation, and honest progress reporting.

Every endpoint, response, UI screen, and limitation below was verified on commit `d9147ba` (Alembic revision `0009`, 41 OpenAPI routes plus the `/ui/` static training cockpit) against an isolated PostgreSQL 16 + FastAPI Docker Compose stack using **synthetic demo data only**. No adoption, retention, hiring, or CEFR claims are made.

## 1. Step-by-step walkthrough guide (synthetic demo data)

Prerequisites: Docker with Compose v2, `curl`, and `jq` (or Swagger UI at `/docs`). Run against a disposable stack or a fresh local instance so demo data stays separate from personal study records.

### Step 0 — Start the stack and verify entry points

```bash
docker compose up --build -d
API_URL=${API_URL:-http://127.0.0.1:8000}
curl -fsS "$API_URL/health"
```

Expected entry points:

- `GET /health` -> `200 {"status":"ok"}` (process liveness only; does not test PostgreSQL).
- `GET /docs` -> Swagger UI; `GET /openapi.json` -> OpenAPI schema (41 routes).
- `GET /ui/` (and `307` redirect from `GET /propuesta3`) -> vanilla ES-module training cockpit ([UI Cabina](UI_CABINA.md)).

### Step 1 — Select a vacancy and create a deck

Create a study deck and capture a synthetic vacancy as a `draft` source (`POST /sources` performs no web scraping or outbound fetches):

```bash
DECK_ID=$(curl -fsS --json '{
  "name": "Cloud Support & Backend Demo",
  "description": "Synthetic demo deck for the end-to-end learning walkthrough."
}' "$API_URL/decks" | jq -er '.id')

SRC_ID=$(curl -fsS --json '{
  "label": "Demo Vacancy - Junior Cloud Support / AWS Engineer",
  "url": "https://example.com/jobs/demo-cloud-support-aws",
  "excerpt": "This support role requires Python scripting and Linux troubleshooting. Candidates trace VPC networking, ALB 504 timeouts, and PostgreSQL uniqueness constraints."
}' "$API_URL/sources" | jq -er '.id')
```

Submitting a normalized equivalent URL (such as `HTTPS://EXAMPLE.COM:443/jobs/demo-cloud-support-aws/#apply`) returns `409 Conflict` via the partial unique index on `normalized_url` ([Source curation](SOURCES.md)).

### Step 2 — Curate cards from the vacancy

TechCards SRS exposes four real card-curation paths in `main`:

1. **Source-to-card approval (`POST /sources/{id}/approve`)** — works in both `/docs` and `/ui/` (`Crear -> Fuentes`):
   ```bash
   curl -fsS --json "{
     \"deck_id\": $DECK_ID,
     \"front\": \"How do you triage an ALB 504 Gateway Timeout when health checks pass?\",
     \"back\": \"Check target response times against the ALB idle timeout, inspect slow application or database queries, and review ALB access logs.\",
     \"kind\": \"interview_phrase\",
     \"accepted_answers\": [\"Inspect target latency, ALB idle timeout, and ALB access logs.\"],
     \"explanation\": \"Passing health checks do not prove individual slow requests succeeded.\"
   }" "$API_URL/sources/$SRC_ID/approve"
   ```
   Transitions the source from `draft` to `approved` and atomically creates a scheduled card with `source_label` and verified `source_id` provenance.

2. **Generated drafts with human review gate (`POST /cards/generate` -> `/evaluate` -> `/approve`)** — API / `/docs` path ([Study Loop](STUDY_LOOP.md#review-generated-cards)):
   ```bash
   SOURCE='This support role requires Python scripting and Linux troubleshooting.'
   DRAFTS=$(curl -fsS --json "$(jq -nc --argjson deck "$DECK_ID" --arg text "$SOURCE" \
     '{deck_id:$deck,text:$text,max_cards:3}')" "$API_URL/cards/generate")

   # Drafts are NOT persisted yet; edit the first draft and evaluate against exact quote
   DRAFT=$(jq -ec --arg source "$SOURCE" '.[0] + {
     front: "What scripting skill does the vacancy require?",
     back: "Python scripting",
     source_text: $source,
     quote: $source
   }' <<< "$DRAFTS")

   EVAL_ID=$(curl -fsS --json "$DRAFT" "$API_URL/cards/generate/evaluate" | jq -er '.evaluation_id')

   curl -fsS --json "$(jq -ec --arg eid "$EVAL_ID" '. + {
     evaluation_id: $eid,
     confirmation: {
       english_usefulness: true,
       technical_accuracy: true,
       unambiguous: true,
       source_grounding: true
     }
   }' <<< "$DRAFT")" "$API_URL/cards/generate/approve"
   ```
   Replaying the same approval returns `409 Draft was already approved`.

3. **Read-only template catalog (`GET /templates`, `POST /templates/{id}/cards`)** — works in `/docs` and `/ui/` (`Crear -> Plantillas`):
   ```bash
   curl -fsS "$API_URL/templates" | jq '[.[] | {id, category, kind}]'
   curl -fsS --json "{\"deck_id\": $DECK_ID}" "$API_URL/templates/net-vpc/cards"
   ```
   Serves 6 built-in templates (2 STAR behavioral scaffolds, 4 networking drills) without auto-seeding the database.

4. **Direct manual cards (`POST /cards`)** — supports all 8 API kinds (`vocabulary`, `interview_phrase`, `behavioral`, `sentence`, `cloze`, `es_en`, `listening`, `pronunciation`; see [Card practice formats](FORMATS.md)):
   ```bash
   curl -fsS --json "{
     \"deck_id\": $DECK_ID,
     \"front\": \"A ____ sits in a public subnet to forward outbound IPv4 traffic from private subnets.\",
     \"back\": \"NAT gateway\",
     \"kind\": \"cloze\",
     \"source_label\": \"demo-networking\"
   }" "$API_URL/cards"
   ```

### Step 3 — Recall-first spaced-repetition review

Run a recall-safe study cycle in `/ui/` (`Modo foco`: `Space` to reveal, `0–5` to grade) or over HTTP:

```bash
CARD_ID=$(curl -fsS "$API_URL/study/next?deck_id=$DECK_ID" | jq -er '.card_id')
curl -fsS -X POST "$API_URL/study/$CARD_ID/reveal"
curl -fsS --json '{"quality": 4}' "$API_URL/study/$CARD_ID/grade"
```

- `GET /study/next` hides `back`, `accepted_answers`, and `explanation` (`204` when nothing is due).
- `POST /study/{card_id}/grade` locks the card row (`SELECT ... FOR UPDATE` on PostgreSQL), computes the next SM-2 schedule in UTC, and writes the `reviews` history row in one transaction.
- Grade `4` advances `repetitions` to `1` and `interval_days` to `1`; a failing grade (`0–2`, e.g., `2`) resets `repetitions` to `0`, schedules `interval_days: 1`, and lowers `ease_factor` (e.g., `2.5` -> `2.18`).

### Step 4 — Text-mode mock interview (API / `/docs` only)

`/ui/` does not yet include an Interviews screen, so run this step via `/docs` or `curl` ([Text-mode mock interviews](INTERVIEWS.md)):

```bash
SESS=$(curl -fsS --json "{\"role\": \"cloud_support\", \"source_id\": $SRC_ID}" "$API_URL/interviews")
SESS_ID=$(jq -er '.id' <<< "$SESS")
T1=$(jq -er '.turns[0].id' <<< "$SESS")
T2=$(jq -er '.turns[1].id' <<< "$SESS")
T3=$(jq -er '.turns[2].id' <<< "$SESS")

# Turn 1 (technical): deliberate misconception triggers a recognized offline correction
curl -fsS --json '{"answer": "An ALB 504 means the target is healthy.", "consent": true}' \
  "$API_URL/interviews/$SESS_ID/turns/$T1/answer"
curl -fsS --json '{"decision": "accepted"}' \
  "$API_URL/interviews/$SESS_ID/turns/$T1/review"

# Turn 2 (follow_up) & Turn 3 (behavioral STAR)
curl -fsS --json '{"answer": "I check ALB access logs for target processing time, compare it to the idle timeout, and inspect slow PostgreSQL queries.", "consent": true}' \
  "$API_URL/interviews/$SESS_ID/turns/$T2/answer"
curl -fsS --json '{"decision": "edited", "notes": "Keep each sentence concise and name CloudWatch metrics."}' \
  "$API_URL/interviews/$SESS_ID/turns/$T2/review"

curl -fsS --json '{"answer": "Situation: A lab API returned timeouts under load.\nTask: Isolate proxy vs database latency.\nAction: Checked access logs and added a missing index.", "consent": true}' \
  "$API_URL/interviews/$SESS_ID/turns/$T3/answer"
curl -fsS --json '{"decision": "edited", "notes": "Add an observed Result without fabricating metrics."}' \
  "$API_URL/interviews/$SESS_ID/turns/$T3/review"

curl -fsS -X POST "$API_URL/interviews/$SESS_ID/complete"
```

Linking `source_id` appends a vacancy reminder to turn 1. All answers require `consent: true` and private PostgreSQL logging settings (verified before write).

### Step 5 — Practice corrected errors (remediation loop)

Because there is no automated interview-to-error bridge yet, manually transfer the mistaken Turn 1 prompt and answer from Step 4 into `POST /errors/suggest`, refine the draft via `PUT /errors/{id}` with the reviewed correction, approve it into a linked card, and practice remediation cards exclusively (works in both `/docs` and `/ui/` `Errores` + `Modo foco -> Solo errores`):

```bash
# Transfer Turn 1's exact prompt and answer from the completed Step 4 session
T1_TURN=$(curl -fsS "$API_URL/interviews/$SESS_ID" | jq -ec '.turns[0]')
T1_PROMPT=$(jq -er '.prompt' <<< "$T1_TURN")
T1_ANSWER=$(jq -er '.answer' <<< "$T1_TURN")

ERR_DRAFT=$(curl -fsS --json "$(jq -nc --arg prompt "$T1_PROMPT" --arg answer "$T1_ANSWER" \
  '{category:"technical",prompt:$prompt,answer:$answer,consent:true}')" "$API_URL/errors/suggest")
ERR_ID=$(jq -er '.error.id' <<< "$ERR_DRAFT")
ERR_ATTEMPTED=$(jq -er '.error.attempted' <<< "$ERR_DRAFT")

# Replace the offline heuristic placeholder with the reviewed Turn 1 correction while still in draft
curl -fsS -X PUT --json "$(jq -nc --arg attempted "$ERR_ATTEMPTED" '{
  attempted: $attempted,
  corrected: "An ALB 504 can mean the target failed to respond within the idle timeout; a passing health check does not prove that an individual request succeeded.",
  rationale: "[Technical remediation] Reviewed correction from Step 4 Turn 1 (ALB 504 vs passing health checks)."
}')" "$API_URL/errors/$ERR_ID"

# Approve the reviewed draft into a linked remediation card
curl -fsS --json "{\"deck_id\": $DECK_ID}" "$API_URL/errors/$ERR_ID/approve"

# Practice only remediation cards linked to error_logs
REM_CARD_ID=$(curl -fsS "$API_URL/study/next?deck_id=$DECK_ID&remediation_only=true" | jq -er '.card_id')
curl -fsS -X POST "$API_URL/study/$REM_CARD_ID/reveal"
curl -fsS --json '{"quality": 4}' "$API_URL/study/$REM_CARD_ID/grade"
curl -fsS "$API_URL/errors/export" | jq '{count, attempted: .items[0].attempted, corrected: .items[0].corrected, card_reps: .items[0].card.repetitions}'
```

### Step 6 — Inspect progress and personal-data controls

```bash
curl -fsS "$API_URL/analytics/learning"
curl -fsS "$API_URL/analytics/progress"
curl -fsS "$API_URL/personal-data/export" | jq '{format_version, counts: (.data | map_values(length))}'
```

---

## 2. Real feature-to-target-role mapping

Only features verified in `main` are mapped below. Planned or partially built work is marked explicitly.

| Target role | Verified feature in `main` | Concrete code / route evidence | Boundary / not claimed |
| --- | --- | --- | --- |
| **Cloud Support / Junior AWS Cloud Engineer** | Reproducible multi-service Docker Compose stack with one-shot migration ordering, non-root runtime user, and strict loopback port binding | `Dockerfile` (`appuser`), `compose.yaml` (`db` healthcheck -> `migrate` exit 0 -> `api` healthcheck; `127.0.0.1` ports) | Local runtime only; no live AWS deployment yet (`#26`–`#28`). |
| **Cloud Support / Junior AWS Cloud Engineer** | Disposable backup/restore & migration recovery drill | `scripts/verify_backup_restore.sh`, `docs/BACKUP_RESTORE.md` | Local Docker PostgreSQL 16 drill; RDS restore drill pending `#28`. |
| **Cloud Support / Junior AWS Cloud Engineer** | Opt-in AWS Polly listening & pronunciation architecture with hard cost/RAM/loopback guardrails | `app/listening.py` (20 req/hr, 1,000-char cap, 64-clip RAM cache), `app/pronunciation.py`, `POST /study/{id}/audio`, `POST /study/{id}/pronunciation/*` | Polly disabled by default; requires direct host loopback and AWS credentials; audio bucket deferred (`#24`, `#26`). |
| **Cloud Support / Junior AWS Cloud Engineer** | AWS security ADR and private RDS/VPC Terraform foundation slice | `docs/AWS_ARCHITECTURE.md`, `infra/aws/{network,database,variables,versions}.tf`, `infra/aws/README.md` | Proposed design + foundation HCL only; ECS/Fargate, API Gateway + Cognito, OIDC deploy, and CloudWatch alarms are open in `#26`–`#28`. |
| **Python Backend (FastAPI + PostgreSQL)** | 41-route FastAPI REST API with strict Pydantic v2 validation and clean error taxonomy (`403`/`404`/`409`/`413`/`415`/`422`/`429`/`503`) | `app/main.py`, `app/schemas.py`, `app/review_body.py`, `app/interviews.py`, `app/personal_data.py` | Single trusted local operator; no auth or multi-tenant isolation. |
| **Python Backend (FastAPI + PostgreSQL)** | Relational schema, 9 versioned Alembic migrations with data-safe downgrade guards, row locking, and advisory lock ordering | `app/models.py`, `app/db.py` (advisory lock `1626040207`), `migrations/versions/0001`–`0009`, `POST /reviews` (`SELECT ... FOR UPDATE`) | `POST /reviews` is intentionally non-idempotent; SQLite is for unit tests only. |
| **Python Backend (FastAPI + PostgreSQL)** | Pluggable `CardGenerator` protocol, HMAC-signed draft review tokens, and single-use approval receipts | `app/generator.py` (`MockGenerator`, opt-in `openai_compatible`), `app/generated_review.py`, `POST /cards/generate{,/evaluate,/approve}` | Default provider is deterministic offline mock; `/evaluate` recognizes a narrow fixture grammar. |
| **Python Backend (FastAPI + PostgreSQL)** | Automated test suite + GitHub Actions CI (ruff lint/format, SQLite + disposable PostgreSQL tests, migration round-trip, Docker build) | `tests/`, `.github/workflows/ci.yml`, `AGENTS.md` | Self-hosted VM runner (`#12`) is optional and open. |
| **Data / Analytics & Privacy** | Versioned learning event metrics with explicit numerators, denominators, timezone (`America/Cancun`), session clustering, and unmeasured fields | `app/learning.py` (`GET /analytics/learning`, `semantics_version: 1`), `docs/LEARNING_EVENTS.md` | `active_study_seconds` and `response_seconds` are explicitly `null`; no FSRS or CEFR inference. |
| **Data / Analytics & Privacy** | Progress breakdown by due load, card format, topic (deck), and exact-match recurring errors | `app/progress.py` (`GET /analytics/progress`, `Cache-Control: no-store`) | Backend API is live; `/ui/` progress views remain open in `#30`. |
| **Data / Analytics & Privacy** | Repeatable-read personal-data export, provenance-aware deletion, time-cutoff retention, and atomic `0600` file writer | `app/personal_data.py` (`/personal-data/{export,retention,{collection}/{id}}`), `scripts/save_private_export.py`, `docs/PERSONAL_DATA.md` | Unverified pre-`0007` historical provenance reconstruction stays open in `#31`. |
| **Supporting UI / Product Craft** | Zero-build vanilla ES-module training cockpit with recall-first Focus Mode, Kanban error board, command palette, and read-only Demo/Worst-case fixtures | `app/ui.py`, `app/static/ui/{index.html,styles.css,api.js,app.js,components.js,views.js,format.js,fixtures.js}` | Spanish-only chrome; does not yet cover Interviews, Pronunciation, Personal Data, `/analytics/progress`, or generated-card evaluate/approve. |

---

## 3. Known limits

- **Local-only / no authentication:** The API has no user accounts, login, or per-user isolation. Never expose it publicly without the edge authentication and private-network controls in [AWS ADR](AWS_ARCHITECTURE.md).
- **Deterministic offline mock & narrow generation evaluator:** `GENERATOR_PROVIDER=mock` uses a small fixed glossary and never understands arbitrary documents. `POST /cards/generate/evaluate` returns a non-null `evaluation_id` only for a small set of recognized statement forms (AWS VPC statefulness, the vacancy scripting fixture, and first-person migration counts/savings); other valid quotes return `evaluation_id: null` and must be created via `/sources/{id}/approve` or `POST /cards`.
- **Opt-in hosted AI is off by default:** `GENERATOR_PROVIDER=openai_compatible` requires explicit credentials and model configuration and never silently falls back to `mock`.
- **Offline interview rubric and error heuristic require human review:** `/interviews` only auto-corrects 3 exact technical claims (`app/interviews.py`), flags >40-word stretches without punctuation, and checks explicit `Situation:`/`Task:`/`Action:`/`Result:` headings. `/errors/suggest` uses deterministic regex/phrase rules and misses arbitrary grammar mistakes.
- **Audio & pronunciation loopback restriction under Docker Compose:** `POST /study/{id}/audio`, `/study/{id}/pronunciation/*`, and `GET /personal-data/export?include_recordings=true` require a direct loopback peer (`127.0.0.1` / `::1`) without trusting the Compose bridge gateway. Calling them through the published Docker Compose host port returns `403 Forbidden`; use host-side Uvicorn (`127.0.0.1`) for browser/host audio or pronunciation practice.
- **No live AWS deployment yet:** `infra/aws/` implements only the private VPC + Single-AZ RDS foundation slice. ECS/Fargate, API Gateway + Cognito, OIDC deployment, and CloudWatch alarms are open in `#26`–`#28`.
- **Unmeasured learning outcomes:** `active_study_seconds`, `response_seconds`, historical due load, and longitudinal retention/CEFR outcomes are not measured.
- **UI coverage and pagination caps:** `/ui/` covers decks, manual cards (7 of 8 kinds), templates, sources, focus study, errors, and `/analytics/learning`. It lacks Interviews, Pronunciation, Personal Data, `/analytics/progress` (`#30`), and the generated-draft evaluate/approve flow, and its client loader fetches up to 10 pages (1,000 rows) per collection.

---

## 4. Real observations from the live walkthrough

Walkthrough executed against an isolated stack launched from `d9147ba` via `.cursor/skills/verify-techcards-srs/scripts/control-techcards.sh launch --run-id issue32-hydrogen` (PostgreSQL 16 + FastAPI, Alembic `0009`, `doctor` **12/12 PASS**), followed by a headless Chrome DOM/Playwright inspection of `/ui/` and clean teardown:

### What worked end-to-end

- **Vacancy & source curation:** Creating deck `1` and synthetic vacancy source `1` succeeded (`201`). Re-submitting the normalized equivalent URL returned `409`. Approving source `1` atomically created card `1` (`interview_phrase`) with `source_label` and `due_date` set to UTC today.
- **Generated cards & replay protection:** `POST /cards/generate` returned 3 `needs_human_review` drafts without mutating `GET /decks/1/due`. Editing draft 1 to the supported vacancy fixture returned a non-null `evaluation_id` (`quote_verified: true`, `answer_in_quote: true`), `POST /cards/generate/approve` created card `2` (`201`), and replaying the approval returned `409`.
- **Templates & manual formats:** `GET /templates` returned all 6 templates; `POST /templates/net-vpc/cards` created card `3`; `POST /cards` created `cloze` card `4` (plus an extra `listening` card in the audio boundary check below).
- **Recall-first study & SM-2:** `GET /study/next` hid answer fields; grading card `1` with `quality: 4` scheduled `repetitions=1, interval_days=1, ease_factor=2.5` (an additional failing-grade probe with `quality: 2` on card `2` reset `repetitions=0, interval_days=1, ease_factor=2.18`).
- **Mock interview:** `POST /interviews` (`role: "cloud_support"`, `source_id: 1`) succeeded over the Compose port (`INTERVIEW_TRUST_COMPOSE_GATEWAY=true`) and appended the vacancy tie-in to turn 1. Turn 1 caught `"An ALB 504 means the target is healthy."` with the idle-timeout correction; a >40-word single-sentence probe on turn 2 triggered the run-on clarity warning; turn 3 flagged `Unlabeled STAR elements: result`; all three human `/review` calls and `/complete` persisted cleanly.
- **Corrected-error remediation & analytics:** Running the Section 1 blocks verbatim on a clean isolated stack transferred Step 4 Turn 1's exact prompt and answer (`"An ALB 504 means the target is healthy."`) into `POST /errors/suggest` (creating draft error `1`), replaced the heuristic placeholder via `PUT /errors/1` with the reviewed Turn 1 correction, approved it via `POST /errors/1/approve` into linked card `5` (`error_id: 1`, `source_label: "error:1"`), retrieved card `5` exclusively with `GET /study/next?deck_id=1&remediation_only=true`, and graded it `quality: 4`. `GET /analytics/learning` reported `recall: 2/2`, `sessions: 1`, and `error_correction.first_review_recall: 1/1`; `GET /analytics/progress` reported `due: 3/5` plus `by_format` and `by_topic` breakdowns; `GET /personal-data/export` exported `format_version: 1` across all 6 collections (`decks: 1, cards: 5, reviews: 2, error_logs: 1, sources: 1, interview_sessions: 1`). Read-only PostgreSQL `SELECT` queries (`techcards_ro`) confirmed `error_logs.attempted` exactly matched `interview_sessions.turns->0`, `cards.back` matched `error_logs.corrected`, and the graded review persisted.

### What failed, blocked, or is missing today

1. **Arbitrary sentences cannot pass `/cards/generate/evaluate`:** Evaluating `"What database engine does the role use?"` / `"PostgreSQL"` against `"This backend role uses PostgreSQL 16 and FastAPI."` returned `quote_verified: true` and `answer_in_quote: true`, **but `evaluation_id: null`** — confirming that `/cards/generate/approve` cannot save arbitrary vacancy cards outside the recognized fixture patterns.
2. **Audio & pronunciation return `403` over Docker Compose:** Clicking **Escuchar audio (opt-in)** in `/ui/` or calling `POST /study/5/audio` and `POST /study/1/pronunciation/compare` through the Compose published port returned `HTTP 403 Forbidden` (`"Listening audio requires a direct loopback connection"` / `"Pronunciation practice requires a direct loopback connection"`). Running those same calls directly on in-container `127.0.0.1:8000` returned `503` (Polly disabled) and `200` (pronunciation comparison in `microphone_denied_fallback` mode), respectively.
3. **`/ui/` Generate tab cannot complete the review flow:** Submitting text in `/ui/` (`Crear -> Generar desde texto`) hit `POST /cards/generate`, displayed the toast `"Se generaron propuestas sin guardar. Usa Tarjeta manual para crear una tarjeta."`, and left the right-hand preview panel empty (`Sin generación reciente`).
4. **No Interviews, Pronunciation, Personal Data, or `/analytics/progress` views in `/ui/`:** The sidebar/tabbar exposes only 5 views (`Cabina`, `Modo foco`, `Crear`, `Errores`, `Analítica`). `Analítica` queried only `/analytics/learning`. There is no UI or API shortcut to send an interview turn directly into `/errors/suggest`.
5. **Offline error heuristic scope & review order:** `POST /errors/suggest` checks only six fixed phrasing rules (`app/remediation.py`). On the transferred Step 4 Turn 1 answer (`"An ALB 504 means the target is healthy."`), it returned `"No mechanical phrasing issue detected; refine technical clarity."` with a placeholder `corrected` string (`"Refined technical explanation: ..."`), confirming that human editing (`PUT /errors/{id}` before approval, or passing `corrected`/`rationale` explicitly) is required so both `error_logs` (`GET /errors/export`, `recurring_errors`) and the approved card carry the reviewed correction.
6. **Intermittent Focus Mode exit timeout in `scripts/ui_smoke.py`:** One local run of `scripts/ui_smoke.py` against the isolated stack timed out on desktop line 189 waiting for `.focus-shell` to hide after pressing `Escape` immediately after exiting Demo mode via Command Palette; clean desktop and mobile runs passed in subsequent checks. Treat this as a non-deterministic Focus Mode exit observation that needs targeted reproduction before claiming a root cause.

---

## 5. Accessibility & usability findings (follow-up PR candidates)

The following verified issues are **out of scope for this docs-only PR** and are recorded as focused follow-up PR candidates:

| Priority | Route / screen | Verified finding (code & live DOM) | Suggested focused follow-up PR |
| --- | --- | --- | --- |
| High (a11y) | `/ui/` Create (`Tarjeta manual`, `Generar`, `Fuentes`), Analytics dates, and all modals | `<label class="field-label">` elements are siblings of inputs with no `for`/`id` association (7/7 unassociated in Manual Card tab; 2/2 in New Deck modal; `views.js`). | Associate every form label via explicit `id`/`for` (or wrapping) and add `aria-describedby` for hints/errors. |
| High (a11y) | `/ui/` all modals (`components.js:687-690`) | `panel.querySelector("input..., button...")` matches `#modal-close-btn` first in DOM order, so every form modal focuses the Close (`×`) button instead of the first input. | Query inside `#modal-body` first before falling back to `#modal-close-btn`. |
| High (a11y) | `/ui/` Dashboard & Analytics 12-week heatmap (`components.js:381-411`) | Uses `role="grid"` and `role="row"` with `<button>` cells lacking `role="gridcell"`, and places **84 consecutive tab stops** in Tab order before the Decks section. | Add `role="gridcell"` and roving `tabindex` with arrow-key navigation (or a simpler accessible summary list). |
| High (a11y) | `/ui/` Create tabs, Errors mobile tabs, Capture Error modal (`views.js`) | `role="tablist"` / `role="tab"` lack `role="tabpanel"`, `aria-controls`/`aria-labelledby`, roving `tabindex`, and Left/Right arrow navigation. | Complete WAI-ARIA Tabs pattern across all three tablists. |
| High (a11y) | `/ui/` Command Palette (`index.html:163-189`, `app.js:669-819`) | `#cmd-input` lacks `role="combobox"`, `aria-expanded`, and `aria-activedescendant`; `#cmd-results` options lack `id`s; backdrop lacks a Tab focus trap. | Implement ARIA combobox + active-descendant IDs and reuse the modal focus trap. |
| Medium (a11y) | `/ui/` Sidebar Demo variant toggle (`index.html:83-86`) | `#demo-variant-bar` has `role="radiogroup"` containing `<button aria-pressed>` children instead of `role="radio"` + `aria-checked` (or `role="group"`). | Change container role to `role="group"` (matching `#demo-banner`) or use proper `role="radio"` / `aria-checked`. |
| Medium (a11y) | `/ui/` Dashboard (`views.js:51-279`) & view transitions (`app.js:835-851`) | Dashboard landing page has **no `<h1>`** (`h1s: 0`); switching views neither moves focus to `#main-content` nor updates `document.title`; inline form errors lack `role="alert"`. | Add a proper `<h1>` on Dashboard, focus `#main-content` on navigation, update `document.title`, and add `role="alert"` to inline errors. |
| Medium (a11y / UX) | `/ui/` global shell (`index.html:2`, `views.js`) | Shell declares `<html lang="es">` with Spanish-only labels while study cards/templates are in English without `lang="en"` attributes for screen readers. | Add `lang="en"` on English card/prompt blocks and consider an English/Spanish UI copy toggle for portfolio demos. |
| High (UX) | `/ui/` `Crear -> Generar desde texto` (`views.js:797-969`, `app.js:1370-1387`) | Live API drafts are discarded with a toast instead of rendered for edit/evaluate/approve, and `pronunciation` is missing from `KIND_META` (`format.js:167-175`). | Render generated drafts with an explicit review/edit flow or link clearly to `/docs`, and add `pronunciation` to `KIND_META`. |
| Medium (UX) | `/ui/` Deck Inspector & Sources (`app.js:1278,1588`) | Deleting a card or source fires `DELETE` immediately with no confirmation dialog (unlike Deck and Error deletion). | Add a lightweight confirmation dialog consistent with Deck/Error deletion. |
| Low (UX / test stability) | `/ui/` Focus Mode exit (`scripts/ui_smoke.py:188-189`) | Intermittent desktop timeout waiting for `.focus-shell` to hide on `Escape` immediately after exiting Demo mode (passed on clean runs; failed once locally). | Investigate and add a deterministic regression check for exiting Demo mode while in Focus Mode. |
| Medium (UX) | `/ui/` missing journey views | No `/interviews` UI, no interview-to-error shortcut, no `/personal-data` export/retention UI, and no `/analytics/progress` panels. | Sequence as focused PRs; align `/analytics/progress` UI with `#30` and Interviews UI as a dedicated follow-up. |

### Open issue dependencies

This walkthrough documents the state of `main` without altering other issues' scopes:

- `#15`, `#16` (M2): content curation and remaining study-loop items.
- `#22`, `#23`, `#24` (M4): pronunciation/speaking UX, audio privacy, and operational limits (including the host-loopback vs Compose boundary).
- `#26`, `#27`, `#28` (M5): AWS Terraform provisioning, GitHub Actions OIDC deployment/rollback, and observability/recovery verification.
- `#30` (M6): UI progress views consuming `GET /analytics/progress` (API shipped in PR `#85`).
- `#31` (M6): unverified historical derivative provenance reconstruction.
- `#6`–`#11` (`good-first-for-angel`, M1): reserved exclusively for the repository owner.

---

## Readiness before May applications

Per [Personal English learning plan](PROJECT_PLAN.md#saturday-milestones), **M6 is polish, not a prerequisite to applying**. Do not delay May applications waiting for UI polish or live AWS provisioning.

### Ready to show recruiters and interviewers today

- **Reproducible engineering foundation:** One-command Docker Compose startup (`db` -> `migrate` -> `api`), 9 versioned Alembic migrations with downgrade safety, PostgreSQL row/advisory locking, 41 documented FastAPI routes, and green GitHub Actions CI across SQLite, disposable PostgreSQL, migration round-trips, and Docker image builds.
- **Complete domain loop over HTTP:** You can demo the entire vacancy -> source approval / card curation -> recall-first SM-2 review -> vacancy-linked mock interview -> error-log remediation -> honest progress & personal-data export loop live using the scripted commands in Section 1 (a quick walkthrough when scripted or paired with `/ui/` for Focus Mode and the Error board; allow extra time when pasting JSON payloads manually in `/docs`).
- **Strong security, privacy, and operational honesty:** Explicit loopback boundaries, `consent: true` gates, private PostgreSQL logging checks before interview writes, `scripts/verify_backup_restore.sh` recovery verification, `scripts/save_private_export.py` atomic `0600` exports, and clear documentation of what is proposed vs implemented (`docs/AWS_ARCHITECTURE.md`, `infra/aws/`, `docs/LEARNING_EVENTS.md`).

### Practical pre-application demo checklist (no code required)

1. Run the scripted walkthrough from Section 1 against a fresh disposable stack with synthetic data only (never expose personal interview notes or employer material), or budget extra time if stepping through payloads manually in `/docs`.
2. Lead with `/docs` for the full API story (especially `/cards/generate/*`, `/interviews`, `/analytics/progress`, and `/personal-data/export`), and show `/ui/` as the recall-first study cockpit and error-remediation board.
3. State boundaries proactively: local loopback-only single-user design, offline deterministic mock/rubrics by default, and AWS deployment intentionally scoped as an unprovisioned ADR + RDS/VPC Terraform foundation (`#26`–`#28`).
4. Keep weekly spoken rehearsal going (technical drills + truthful STAR stories + error log) using the existing loop rather than pausing study to build extra polish.

### Deferred work that should not block applications

- The `/ui/` accessibility and usability follow-ups listed in Section 5 (tackle in small, focused follow-up PRs).
- Wiring `/analytics/progress` (`#30`), `/interviews`, and generated-draft review into `/ui/`, plus an English UI copy option.
- Live AWS pilot provisioning, OIDC pipeline, and measured RPO/RTO drill (`#26`–`#28`) once the account, region, and budget ceiling are approved.
- Historical provenance reconstruction (`#31`) and host-side audio/pronunciation UX polish (`#22`–`#24`).
