# Audio privacy, accessibility and operational limits

This page covers issue
[#24](https://github.com/angelrodlIT-gif/techcards-srs/issues/24). It lists
what the code does today with voice data and its derivatives, with a code
reference for each behaviour, followed by the known limits. The API has no
user accounts. Details live in [Spoken drills](SPOKEN_DRILLS.md),
[Personal data controls](PERSONAL_DATA.md) and
[Study loop](STUDY_LOOP.md#listening-cards).

## Audio features

| Feature | Default | Code |
| --- | --- | --- |
| Reference audio (Amazon Polly) for listening and pronunciation cards | Off. Needs `POLLY_ENABLED=true`, `POLLY_REGION`, `POLLY_VOICE_ID`, AWS credentials and the `Polly-Opt-In: true` header | `app/listening.py:ListeningAudio.get`, `app/main.py:reference_audio` |
| Learner recordings (pronunciation and spoken drill clips) | On, for requests that pass the loopback check. Each upload needs `Recording-Consent: true` | `app/main.py:receive_recording`, `app/pronunciation.py:RecordingStore` |
| Transcription of spoken drill clips | Off. No transcriber ships with the repository | `app/spoken.py:get_transcriber` returns `None` |

## Data inventory

| Data | What the code does today | Known limits |
| --- | --- | --- |
| Pronunciation and spoken drill clips | Kept in the memory of the worker that received the upload, in two stores of at most 32 clips each (`app/pronunciation.py:recordings`, `spoken_recordings`). Each clip has a 1-hour timer (`TTL`); at capacity the least recently used clip is evicted; the shutdown hook clears both stores (`app/main.py:lifespan`). The code writes no clip to the database, so database backups hold none | Per worker; see [Several workers and replaced takes](#several-workers-and-replaced-takes). Process memory can be paged to swap by the operating system |
| Clip export | `GET /personal-data/export?include_recordings=true` returns format version 2 with base64 clips (`app/personal_data.py:RecordingExport`) | Contains only clips held by the worker that serves it |
| Clip deletion | `DELETE /study/{card_id}/pronunciation/recording` and `.../spoken/recording` rotate one revision (`app/main.py:discard_recording`); `DELETE /personal-data/recordings/{card_id}` rotates both (`app/personal_data.py:erase_personal_row`). `PUT /cards/{id}` rotates the pronunciation revision only when the deck, kind or back changes, and the spoken revision only when one of those or the front changes (`app/main.py:update_card`); see [Card edits](#card-edits). `DELETE /cards/{id}`, `DELETE /decks/{id}` and the personal-data, retention and `?delete_card=true` erases that remove cards go through `app/personal_data.py:delete_rows`. Each drops the serving worker's copy of every clip whose revision it rotates or whose card it removes when it succeeds | Other workers keep their bytes until expiry, eviction or restart. The [residual window](#residual-window) applies. `DELETE /sources/{id}` keeps the cards and their clips |
| Spoken clip `ETag` | SHA-256 of the clip, computed for upload and replay responses (`app/main.py:clip_etag`) | Not stored |
| Machine transcript | Returned by `POST /study/{card_id}/spoken/transcribe` with `Cache-Control: no-store`; not stored by the API (`app/main.py:transcribe_spoken_recording`) | A transcriber that a deployment adds receives the clip and may keep a copy under its own terms |
| Reviewed transcript sent to feedback | Returned with `Cache-Control: no-store` (`app/main.py:spoken_drill_feedback`); stored only with `save_error_draft` and `consent` (next row) | |
| Error draft saved from feedback | A row in `error_logs`: `attempted` holds `Prompt: <card front>` and `Answer: <transcript>`, `corrected` a rewritten copy (`app/remediation.py:build_remediation_draft`). Saved only when `app/db.py:uses_local_postgres` is true; otherwise `403` (`app/main.py:create_error_suggestion`). Deleted by `DELETE /errors/{id}`, `DELETE /personal-data/error_logs/{id}` or `POST /personal-data/retention` | Readable without any request check; see [Who can read a saved transcript](#who-can-read-a-saved-transcript). It is part of later database backups and of `/errors/export` and `/personal-data/export` files. Discarding the draft keeps its text |
| Card approved from that draft | With default values, `POST /errors/{id}/approve` sets the front to `Correct: <attempted>` and the back to `corrected` (`app/main.py:approve_error`) | Plain `DELETE /errors/{id}` keeps the card. `DELETE /errors/{id}?delete_card=true`, `DELETE /personal-data/error_logs/{id}` and retention remove it (`app/personal_data.py:delete_rows`) |
| Polly cache | Worker memory, key = region, voice and SHA-256 of the text; 24 hours, 64 clips (`app/listening.py:CACHE_TTL_SECONDS`, `CACHE_ENTRIES`). Expired entries are dropped during a later `ListeningAudio.get` call that passes the enabled check | Not cleared by card deletion or by the personal-data erase; no code path clears it before expiry, eviction or restart. Any card with the same text, region and voice reuses an entry |
| Text sent to Polly | The card `back`, on cache misses (`app/listening.py:synthesize`) | Handled by AWS under its terms |
| Reference audio in the browser | The UI keeps the last clip as an object URL in `state.study.audioUrl` and revokes it in `clearStudyAudio` (`app/static/ui/app.js`), which runs when a new card starts loading (`loadNextStudyCard`) and when `navigate` leaves the study view | A Polly response that arrives after leaving the study view passes the checks in `loadListeningAudio` (same request sequence and study state) and creates a new object URL. `startStudy` replaces the study state without revoking it, so it can stay allocated until the tab is closed or reloaded. Changing this needs a UI change |

## Several workers and replaced takes

The `Dockerfile` command passes no `--workers` option, so Uvicorn starts one
worker unless `WEB_CONCURRENCY` is set. Every check that
serves a clip (replay, transcription, export) rereads the card row and
compares the revision (`app/spoken.py:current_spoken_clip`,
`app/pronunciation.py:current_pronunciation_clip`). It does not compare the
clip bytes with the store. An upload keeps the revision
(`app/main.py:receive_recording`). That leads to these limits:

- **Export with several workers.** It reads one worker's memory and can omit
  current clips held by another worker.
- **Deletion with several workers.** Rotating the revision or deleting the
  card row makes later checks in every worker refuse the old clip, but the bytes stay in other workers'
  memory until expiry (1 hour), eviction or restart.
- **Older take in another worker.** If worker A holds take 1 and worker B
  receives take 2 for the same card, requests that reach A can replay and
  export take 1, and transcribe it if it is a spoken clip (with take 1's `ETag`) until it expires, is
  evicted or A restarts.
- **Older take in one worker.** `POST /transcribe` captures the clip before
  calling the transcriber, and its `before_send` callback checks the card row
  for that captured clip (`app/main.py:transcribe_spoken_recording`). If take
  2 is uploaded after the capture and before `before_send`, the provider can
  receive take 1 and the API can return its transcript. Replay and export
  have the same gap between capturing a clip and rereading the row.
- **Mitigation.** Deleting the recording before recording a new take
  rotates the revision, so later checks in every worker refuse the earlier
  take, apart from the [residual window](#residual-window).

### Card edits

`PUT /cards/{id}` compares the stored card with the new payload
(`app/main.py:update_card`):

| Fields changed | Pronunciation clip | Spoken clip |
| --- | --- | --- |
| `deck_id`, `kind` or `back` | Revision rotated: refused | Revision rotated: refused |
| `front` only | Kept | Revision rotated: refused |
| None of the above (for example only `explanation`, `accepted_answers` or `source_label`) | Kept | Kept |

A rotated revision makes later checks in every worker refuse the old clip, as
a deletion does. An edit that rotates nothing leaves both clips available for
replay, transcription and export, in every worker, even after it commits.
`tests/test_audio_limits.py::test_card_edit_invalidates_only_the_clips_whose_revision_it_rotates`
pins this table. Delete the recordings to discard them without changing the
card's front, back, kind or deck.

## Access controls

Each route falls in one of these groups. The recording export with interview
sessions present runs both checks.

| Check | Routes |
| --- | --- |
| Loopback check (`app/pronunciation.py:require_loopback`, no gateway exception) | `POST /study/{card_id}/audio`; `/study/{card_id}/pronunciation/*` (`audio`, `recording` POST/GET/DELETE, `compare`); `/study/{card_id}/spoken/*` (`recording` POST/GET/DELETE, `transcribe`, `feedback`); `GET /personal-data/export?include_recordings=true`; `DELETE /personal-data/recordings/{card_id}` |
| Interview check (`app/interviews.py:require_interview_request`: the loopback check plus the Compose gateway exception and an `Origin` check that runs only when the header is present: a request without `Origin` passes it, and one with `Origin` must equal the request's own base URL) | Every `/interviews` route; `DELETE /personal-data/interview_sessions/{session_id}`; `GET /personal-data/export`, with or without recordings, when at least one interview session exists (with recordings, after the plain loopback check). `GET /analytics/progress` runs the same checks (`app/main.py:private_progress`) |
| None | Every other route, including `/cards*`, `/decks*`, `/study/next`, `/study/{card_id}/reveal` and `/grade`, every `/errors*` route, `/sources*`, `/templates*`, `/reviews`, `/analytics/learning`, `/cards/generate*`, `DELETE /personal-data/{collection}/{id}` for other collections, `POST /personal-data/retention`, and `GET /personal-data/export` without recordings while no interview session exists |

`tests/test_audio_limits.py::test_route_checks_match_the_documented_groups`
exercises a sample of each group. Routes without a check can also delete
cards, and with them the serving worker's clips (for example
`DELETE /cards/{id}`).

- **What the loopback check sees.** It returns `403` unless the TCP peer is
  `127.0.0.1` or `::1` (or the gateway, where allowed), the URL host is
  `127.0.0.1`, `::1` or `localhost`, and no `Forwarded`, `Via`,
  `X-Forwarded-*` or known client-IP header is present.
- **Known limit: loopback is not verifiable by the API.** A local reverse
  proxy or port forwarder that connects over loopback, sends
  `Host: localhost` and strips forwarding headers passes the check, and so
  do its clients. Any local user or process that can connect over loopback
  passes it too. Keep these routes off proxies; see
  [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings)
  and [AWS architecture](AWS_ARCHITECTURE.md#data-and-audio).
- **Docker Compose.** `compose.yaml` sets
  `INTERVIEW_TRUST_COMPOSE_GATEWAY: "true"` for `api`. When the container has
  one default gateway, `app/interviews.py:compose_gateway` returns it, and
  routes with the interview check accept that gateway as the peer. A
  connection through the published port can arrive from the gateway, so
  those routes can answer from the host. Routes with the plain
  loopback check, including all audio routes and the recording export, do
  not have this exception. With Docker's default bridge networking the peer
  seen in the container is not a loopback address, so they return `403`, as
  recorded in [Portfolio walkthrough](PORTFOLIO_WALKTHROUGH.md). Run audio requests inside the
  `api` container, as in
  [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).

### Who can read a saved transcript

`POST /study/{card_id}/spoken/feedback` runs the loopback check, but the
routes that read what it saves do not. Any client that can reach the API can
read a saved transcript through `GET /errors`, `GET /errors/{id}` and
`GET /errors/export` (`attempted` and `corrected`), through
`GET /personal-data/export` when no interview session exists, and, after
approval with defaults, through `GET /cards/{id}` and the other card routes.
`tests/test_audio_limits.py::test_saved_transcript_is_readable_without_the_loopback_check`
pins this. Save a transcript only if you would keep it as card text.

### Residual window

Replay and export reread the card row as the last step before sending, and
transcription does so in `before_send`. A deletion, or an edit that rotates
the clip's revision ([Card edits](#card-edits)), committed between that reread
and the first byte written is not seen, so that response can
still carry the clip. For transcription the provider can then receive the
audio; the API rechecks after the call and discards the transcript with
`409`. See
[Residual window](SPOKEN_DRILLS.md#residual-window) and
[Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).

### Logging and caching headers

- The application code logs one message, `Database operation failed`,
  without request data (`app/main.py:database_failure`), and does not log
  request or response bodies. Uvicorn's access log, on by default and not
  disabled by the `Dockerfile` command, can record client addresses and paths, which contain card IDs.
- Replay, reference audio, transcripts, spoken feedback and both
  personal-data export versions send `Cache-Control: no-store`. A client can
  still save the response. `GET /errors/export` and the card routes do not
  set it. Save exports with
  [`scripts/save_private_export.py`](PERSONAL_DATA.md#save-an-export-on-the-host).

## Operational limits

Limits are per worker process; a restart resets the stores, the Polly cache
and the synthesis budget.

| Limit | Value | When exceeded | Code |
| --- | --- | --- | --- |
| Recording size | 512 KiB | `413` | `app/pronunciation.py:MAX_BYTES` |
| Recording media types | `audio/webm`, `audio/ogg`, `audio/wav`, `audio/x-wav`, `audio/mpeg`, `audio/mp4` | `415` | `MEDIA_TYPES` |
| Empty recording or missing `Recording-Consent: true` | | `422` | `app/main.py:receive_recording`, endpoint headers |
| Clips kept | 32 per kind | Least recently used evicted | `MAX_CLIPS` |
| Clip lifetime | 1 hour | Replay `404` | `TTL` |
| Polly text | 1 to 1,000 characters | `409` (`422` when creating or editing such a listening or pronunciation card) | `app/schemas.py:MAX_LISTENING_CHARS` |
| Polly attempts | 20 per rolling hour, failures included; cache hits free; listening and pronunciation share it | `429` | `app/listening.py:SYNTHESIS_ATTEMPTS_PER_HOUR` |
| Concurrent Polly cache misses | 1 | `503` for a second miss while one is in flight | `ListeningAudio._synthesizing` |
| Polly call | Connect timeout 3 s, read timeout 5 s, one attempt, `audio/mpeg` of 1 byte to 512 KiB | `503`, not cached | `app/listening.py:synthesize` |
| Transcript | 1 to 5,000 characters after trimming, valid text | `503` | `app/interviews.py:PrivateText` |

**Cost.** In this repository, Polly is the only audio feature that can cost
money, and only when enabled. The budget bounds each worker to 20 calls of up
to 1,000 characters per rolling hour; multiply by workers and restarts and
check current Polly pricing. Grant only `polly:SynthesizeSpeech` and set an AWS Budgets alert
before enabling it outside a workstation. A transcriber added by a deployment
needs its own timeout and provider-side quota.

## Failure behaviour

| Condition | Status | Text fallback |
| --- | --- | --- |
| Polly disabled or not configured | `503` | Reveal the card for the transcript |
| Polly credential, throttling, timeout, connection or invalid-response error | `503` (counts towards the budget, not cached) | Same |
| Synthesis budget exhausted | `429` | Same, or wait |
| Transcription disabled, failed, empty, too long or not text | `503` | Type the transcript |
| Card changed during transcription | `409` | Record again |
| `If-Match` differs from the serving worker's clip `ETag` | `412` | Replay and retry |
| Loopback check fails | `403` | Use the text path |

`tests/test_audio_limits.py` exercises these cases, together with
`tests/test_listening.py`, `tests/test_pronunciation.py` and
`tests/test_spoken.py`.

## Learning without audio or cloud credentials

The defaults need no credentials (`GENERATOR_PROVIDER=mock`,
`POLLY_ENABLED=false`, no transcriber).
`tests/test_audio_limits.py::test_text_learning_works_without_audio_or_cloud_credentials`
runs decks, manual, template and generated cards, listening reveal after a
`503`, a spoken drill with no uploaded clip (transcription returns `503`
before it looks for a clip, and typed feedback still answers), pronunciation
comparison without a microphone, the SM-2 loop, an interview answer and the
personal-data export, with `.env` ignored, cloud variables cleared, AWS
clients disallowed and non-loopback connections refused.

## Accessibility

**API.** Listening cards return their transcript from
`POST /study/{card_id}/reveal`. Spoken feedback accepts a typed transcript;
machine transcripts carry `needs_review` and `check_terms`
(`app/spoken.py:SpokenTranscriptOut`). Pronunciation comparison accepts a
typed transcript and reports `recording_status`
(`app/pronunciation.py:comparison`). Uploads return `size_bytes` and
`expires_in_seconds`.

**UI (`/ui/`).** Audit of the current cockpit, without UI changes (they need
Angel's approval):

| Area | Status | Evidence (`app/static/ui/`) |
| --- | --- | --- |
| Transcript for listening audio | Available | Reveal button and `Space`; the answer panel has `aria-live="polite"` (`views.js`) |
| Study keyboard controls | Available | `Space`, `0`–`5`, `Esc`, `Ctrl`/`⌘`+`K`, paused while a field has focus (`app.js`, `keydown` handler) |
| Reference audio playback | Available | Native `<button>` and `<audio controls>` (`views.js`) |
| Audio errors | Available | Rendered with `role="alert"` (`views.js`) |
| Audio loading state | Partial | Button disabled with label "Sintetizando audio…"; no live-region announcement |
| Recording controls and recording status | Missing | No file in `app/static/ui/` calls the recording, replay, comparison, spoken drill or transcription routes |

Pending UI work for #24 criterion 2: a recording indicator with a live
region, keyboard-operable record, stop, replay and delete controls, a consent
step before the first upload, an announced loading state for reference audio
and a transcript field next to the drill.
