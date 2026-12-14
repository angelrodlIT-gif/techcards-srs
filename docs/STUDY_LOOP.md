# Study Loop, Templates, and Error Log

## Recall-safe study loop (`/study/*`)

- `GET /study/next?deck_id=` returns the next due card (`due_date <= today(UTC)`, ordered by `due_date, id`) **without** `back`, `accepted_answers`, or `explanation`, or `204` when nothing is due (`404` if the deck is missing). Includes `error_id` (`null` for non-remediation cards) and supports optional filters `kind` (e.g., `behavioral`, `interview_phrase`) and `remediation_only=true` (only cards linked to an `error_logs` entry) to practice corrected explanations and STAR responses in later sessions.
- `POST /study/{card_id}/reveal` returns `back`, `accepted_answers`, and `explanation` (`404` if missing). Reveal is optional before grading.
- `POST /study/{card_id}/grade` accepts `{"quality": 0..5}` and applies the same atomic SM-2 path as `POST /reviews`.
- Existing `GET /decks/{deck_id}/due` (returns full `CardOut`) and `POST /reviews` remain unchanged.

## Review generated cards

1. Call `POST /cards/generate` with `deck_id`, `text`, and optionally
   `max_cards`. The response contains editable drafts with `draft_id`,
   `draft_token`, and status `needs_human_review`. Keep the source text
   and the draft token until review is complete.
2. Edit the prompt and answer, then call `POST /cards/generate/evaluate`
   with the edited draft, original `source_text`, and a complete sentence as
   the selected `quote`. The response shows whether the quote matches the source
   and contains the answer. It reports the original indices of nonblank
   `accepted_answers`. All drafts remain in `needs_human_review`.
3. Review the English usefulness, technical accuracy, ambiguity and grounding.
   An `evaluation_id` means the server recognized the question and evidence.
   A null ID means approval is unavailable for that draft. Edit the draft and
   evaluate again, or discard it.
4. Send the same evaluated draft, source, quote, and `evaluation_id` to
   `POST /cards/generate/approve` with
   `"confirmation": {"english_usefulness":true,"technical_accuracy":true,"unambiguous":true,"source_grounding":true}`.
   After any edit, run evaluation again. Approval writes the card and its
   approval receipt in one transaction.

The server recognizes a limited set of complete question and source forms
for AWS VPC statefulness, the vacancy fixture, and first-person migration
counts and dollar savings. Unknown statements, multiple counts for the same actor and provider, optional
explanations and nonblank alternative answers are ineligible for approval.
Evidence must match the original UTF-8 text. NFKC, case folding and decimal
digit normalization are used only for comparing supported statement forms.

Approval returns `422` for missing confirmation or an invalid evaluation ID,
`404` for a draft that no longer matches its deck, and `409` for replay.
Both review routes reject bodies over 2 MiB with `413`. Evaluation IDs are
process-local. Use a single API worker and re-evaluate after a restart.
Draft tokens have no time limit because approval always requires a current
evaluation and a live matching deck. Each approved draft is consumed once.

Use the offline mock and local PostgreSQL for private interview material.
Generation and evaluation store no input text. Approval stores the edited
card and an approval receipt. Manual card creation and the separate source
and error approval flows are outside generated-card review.

### Migration 0008

For a database at revision 0007, generate the upgrade with
`uv run alembic upgrade 0007:0008 --sql`. The script assigns an identity
to every existing deck when it runs. Generate the reverse migration with
`uv run alembic downgrade 0008:0007 --sql`. The database rejects the downgrade
if any approval receipts exist.

Set `DATABASE_URL` to select SQLite or PostgreSQL when generating SQL. Run the
complete script in a dedicated connection that stops on the first error
(`sqlite3 -bail` or `psql -v ON_ERROR_STOP=1`).

### Observations from the reviewed fixtures

- **Synthetic vacancy.** “Python scripting” directly answers which scripting
  skill the vacancy requires. The complete mock-generated definition is
  useful practice but may require editing to match the vacancy excerpt.
- **AWS VPC documentation.** “Security groups” answers which control is
  stateful. A literal quote about stateless ACLs does not answer that question.
  See [AWS infrastructure security](https://docs.aws.amazon.com/vpc/latest/userguide/infrastructure-security.html).
- **Synthetic interview.** “I migrated 10 AWS services” keeps the candidate
  and the counted services together. The colleague’s GCP count is irrelevant,
  even when AWS is the destination. An exact savings metric can be approved
  after explicit review.

These fixtures exercise the approval gate. They do not estimate the accuracy
of a hosted model or measure learning outcomes.

## Listening cards

Create a card with `kind: "listening"`, a cue in `front` (e.g. “What does DNS
cache?”), and the English transcript in `back`. Use the study endpoints to keep
the transcript hidden until the learner chooses to reveal it.

1. Call `GET /study/next?deck_id=…` to get the cue and card ID.
2. When the learner chooses to listen, send `POST /study/{card_id}/audio`
   with the header `Polly-Opt-In: true`. Play the returned `audio/mpeg` bytes.
   Replay the same bytes locally or repeat the request to use the server cache.
3. Call `POST /study/{card_id}/reveal` to read the transcript in `back`.
   For text-only study, skip audio or reveal immediately when audio returns
   `429` (budget exhausted) or `503` (disabled, busy, or unavailable).
4. Grade with `POST /study/{card_id}/grade`.

Audio is off by default. To enable it, set `POLLY_ENABLED=true`,
`POLLY_REGION` to a Polly region such as `us-east-1`, and `POLLY_VOICE_ID`
to a Standard US English voice such as `Joanna`. For AWS profile or role
credentials, run the API on the host with
`uv run uvicorn app.main:app --host 127.0.0.1 --workers 1 --no-proxy-headers`.
Connect directly on loopback and keep the audio endpoint off reverse proxies.
Use the
[AWS SDK credential chain](https://docs.aws.amazon.com/boto3/latest/guide/credentials.html)
with `polly:SynthesizeSpeech` permission. The default Compose setup stays
offline for audio. On a cache miss, Polly receives the transcript as plain
text. Use transcripts you are permitted to send to AWS.

Each worker allows at most 20 synthesis attempts per rolling hour (including
failures), at most 1,000 characters per attempt, and zero SDK synthesis retries.
The Standard engine synthesizes MP3. Each worker keeps up to 64 successful
clips in RAM, capped at 512 KiB each. Clips are reused by transcript, region
and voice. After 24 hours a clip is never served again, but its bytes stay
in the cache until the next lookup on that worker with Polly enabled and a region
and voice set, or until restart. Least recently used clips are evicted at
capacity. Restarting the worker clears both the cache and budget. Use one
worker for a single shared limit. Requests that start after a card is deleted
or its transcript (`back`) changes no longer get the old clip. A request that
already read the card keeps the old transcript: on a cache miss it sends that
text to Polly, even after the change commits, and returns its audio. The old
clip's bytes may remain in the cache until that purge, eviction, or restart,
and another card with the same transcript reuses them.

## Read-only template catalog (`/templates`)

- Built-in generic catalog served from `app/templates.py` (never auto-creates cards on list, get, startup, or migration):
  - **STAR scaffolds** (`kind="behavioral"`): `star-troubleshooting`, `star-collaboration` — truthful prompts requiring real experiences without invented achievements.
  - **Networking explain prompts** (`kind="interview_phrase"`): `net-vpc`, `net-subnetting`, `net-dns`, `net-tcp-handshake` — generic technical prompts with follow-up questions.
- `GET /templates` and `GET /templates/{template_id}` read the catalog; `POST /templates/{template_id}/cards` with `{"deck_id": ...}` explicitly creates one card (`201`) with `source_label="template:<id>"` and default SM-2 schedule (`due_date=today(UTC)`).

## Error log & interview remediation loop (`/errors`)

- Follows the `/sources` lifecycle (`draft` -> `approved` or `discarded`), empty by default with no seed rows.
- `POST /errors/suggest` (`201`) turns a submitted interview `answer` (with optional `prompt`, `category` = `"technical"` or `"star"`, optional `corrected`/`rationale` overrides, and strict boolean `consent: true`) into a `draft` `error_logs` entry plus a `suggested_card` preview (`front`, `back`, `kind`, `explanation`) using deterministic offline heuristics (no network calls, never invents STAR achievements or metrics). It **never** creates a card until the learner approves it. Combined `attempted` text must be `<= 4991` chars (`422` otherwise, and `422` if `consent` is not strictly `true`).
- `POST /errors`, `GET /errors` (optional `status`, `offset`, `limit`), `GET/PUT/DELETE /errors/{id}`, `POST /errors/{id}/discard`, `POST /errors/{id}/approve`.
- `POST /errors/{id}/approve` (`201`, `409` if not `draft`) atomically marks the error `approved`, creates a card (`kind` defaults to `behavioral` when omitted on `[STAR remediation]` entries and `interview_phrase` otherwise; explicit `kind`, `front`, `back`, `explanation` overrides are honored), and links them (`error_logs.card_id` FK `ON DELETE SET NULL`, exposed as `error.card_id` and `card.error_id`).
- `GET /errors/export` (optional `status`, `offset`, `limit` `1..1000`) returns a UTC-timestamped JSON snapshot (`exported_at`, `count`, `items`) preserving each original `attempted` answer alongside its linked `card` schedule snapshot (or `null`).
- **Consent, privacy, and retention:** `POST /errors/suggest` (and `POST /study/{id}/spoken/feedback` with `save_error_draft: true`) require explicit `consent: true` (`422` otherwise), make no network calls, and store drafts only in PostgreSQL over a local Unix socket (the default in Compose) or loopback (`127.0.0.1` or `::1`), returning `403` on SQLite or non-loopback PostgreSQL before saving (`app/main.py:create_error_suggestion`, `app/db.py:uses_local_postgres`). By contrast, `POST /errors` writes directly to `error_logs` on any configured database (including SQLite) without a `consent` flag, and mock interviews (`POST /interviews`, `POST /interviews/{id}/turns/{turn_id}/answer`) allow SQLite as well as local PostgreSQL with private logging (`app/interviews.py:require_private_storage`), saving turn answers with `consent: true`. The `/errors/*` routes make no outbound calls, but downstream opt-in features can send derived text or audio to third parties: approving a technical draft with defaults copies `corrected` to `card.back` on an `interview_phrase` card (`app/main.py:approve_error`, `app/pronunciation.py:PRONUNCIATION_KINDS`), which `POST /study/{id}/pronunciation/audio` (or `POST /study/{id}/audio` for a `listening` card) sends to AWS Polly on a cache miss when Polly is enabled and configured, `1 <= len(back) <= 1,000`, and `Polly-Opt-In: true` is sent (`app/listening.py:synthesize`; `tests/test_audio_limits.py:test_saved_transcript_is_readable_without_the_loopback_check`); the API's other outbound paths are a configured transcriber on `POST /study/{id}/spoken/transcribe` (per-request `Transcription-Opt-In: true` and `If-Match`) and `POST /cards/generate` when `GENERATOR_PROVIDER=http`. Do **not** submit employer-confidential, client, PII, or NDA material. Entries stay in the configured database until deleted (`GET /errors/export` is a read-only snapshot and does not delete stored rows): `DELETE /errors/{id}` (`204`) removes only the error log (keeping the card with `error_id: null` and its clips), while `DELETE /errors/{id}?delete_card=true` (`204`), `DELETE /personal-data/error_logs/{id}` (`204`), and `POST /personal-data/retention` (`error_logs`, `200`) atomically hard-delete both the error log and its linked card (cascading that card's reviews) and then remove the serving worker's clips for that card (rechecks starting after the commit in any worker refuse copies on other workers).

## Pronunciation practice

For pronunciation, vocabulary, sentence, interview phrase, and listening cards
with references up to 1,000 characters, use `/study/{card_id}/pronunciation`:

- **Listen and shadow.** Send `POST /audio` with `Polly-Opt-In: true` to hear
  the reference when Polly is configured. Repeat along with the clip, or read
  the reference aloud if audio is unavailable.
- **Record and replay.** With the learner's consent, send the audio bytes to
  `POST /recording` with `Recording-Consent: true` and an audio content type
  (WebM, Ogg, WAV, MPEG, or MP4). The limit is 512 KiB. Use `GET /recording`
  to replay and `DELETE /recording` to discard the active attempt.
- **Compare.** Send `POST /compare` with your `spoken_transcript` and optional
  `learner_notes`. If the microphone is unavailable, send
  `{"microphone_available": false}` to practice without a recording. Term
  feedback compares the supplied text. Listen to the recording to assess your
  speech, then use the study grade endpoint to self-grade.

These endpoints run the loopback check: requests with forwarding headers or
arriving through the Docker bridge are rejected (see
[Audio privacy](AUDIO_PRIVACY.md) for the local-proxy limit). For local clients
on the host, run the API directly on loopback. Recording bytes stay in the serving worker's memory for up to one
hour, with a limit of 32 pronunciation clips per worker. Spoken drill clips
have their own separate limit, so they never evict pronunciation clips. Use
one worker if you need to replay across requests. Changing the reference, deck,
or kind, or removing the card (via `DELETE /cards/{id}`, `DELETE /decks/{id}`,
`DELETE /errors/{id}?delete_card=true`,
`DELETE /personal-data/{cards,decks,sources,error_logs}/{id}`, or `error_logs`
retention), removes the serving worker's clip and makes prior clips on any
worker inaccessible to rechecks that start afterwards (other workers keep their
copies until expiry, eviction, or restart; `DELETE /sources/{id}` and plain
`DELETE /errors/{id}` keep the card and its clips). Restarting the worker
clears its recordings.

Clips are cached under the card's `pronunciation_revision`, which is never
`NULL` and is random per row (also for rows inserted by raw SQL, so a card
re-created with a deleted card's ID never matches its clip). `GET /recording`
uses the same send-time check as spoken replay
([consistency model](SPOKEN_DRILLS.md#consistency-model)): the clip is copied
first and the card row is reread right before the first byte goes out, so a
change to the reference, deck or kind, a card deletion or an erase that commits
in any worker after the route reads the card and by then returns `404` with no
audio; other edits keep the clip on the worker that holds it. `POST /compare`
serves no audio; it only reports whether a clip is cached.

## Spoken drills

To record spoken explanations and STAR stories, get feedback on a corrected
transcript, and log mistakes, see [Spoken drills](SPOKEN_DRILLS.md).
