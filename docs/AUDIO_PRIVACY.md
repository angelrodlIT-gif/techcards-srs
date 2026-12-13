# Audio privacy, accessibility and operational limits

This page collects the audio rules for issue
[#24](https://github.com/angelrodlIT-gif/techcards-srs/issues/24): where voice
data and its derivatives live, how long they stay, who can reach them, how to
export and delete them, what limits and costs apply, and how learning keeps
working without audio. It describes what the code does today and the known
limits of each control. Details live in [Spoken drills](SPOKEN_DRILLS.md),
[Personal data controls](PERSONAL_DATA.md),
[Study loop](STUDY_LOOP.md#listening-cards) and
[AWS architecture](AWS_ARCHITECTURE.md#data-and-audio).

The API has no user accounts or authentication. The only access controls
are the peer-address checks listed in
[Routes and their checks](#routes-and-their-checks): the loopback check on
audio routes and the interview check, and both have the limits described in
[Storage access](#storage-access). Many routes run no check at all.

The repository has three audio features. All of them are optional:

| Feature | Data in | Data out | Default |
| --- | --- | --- | --- |
| Reference audio (listening and pronunciation cards) | The card's `back` text | MP3 from Amazon Polly | Off. Needs `POLLY_ENABLED=true`, `POLLY_REGION`, `POLLY_VOICE_ID`, AWS credentials and `Polly-Opt-In: true` on each request |
| Learner recordings (pronunciation and spoken drill clips) | Learner voice | Replay or export of the same bytes | Available on routes that pass the loopback check. Needs `Recording-Consent: true` on each upload |
| Transcription of spoken drill clips | One spoken drill clip | Machine transcript | Off. `app.spoken.get_transcriber` returns `None` and no provider ships with the repository |

## Data inventory

| Data | Where it lives | Retention | Export | Deletion |
| --- | --- | --- | --- | --- |
| Pronunciation clip (learner voice) | Memory of the worker process that received the upload (`app/pronunciation.py`). Workers do not share clips. The code never writes clips to the database or to a file, so database backups do not contain them. The operating system can still page process memory to swap | One hour (a timer per clip), or earlier when evicted (32 clips per worker, least recently used first) or when the process shuts down | `GET /personal-data/export?include_recordings=true` (format version 2). The export reads only the memory of the worker that serves it, so with several workers it can leave out a current clip held by another worker. See [Several workers](#several-workers) | `DELETE /study/{card_id}/pronunciation/recording`, `DELETE /personal-data/recordings/{card_id}`, deleting the card or its deck, or editing the card's `back`, deck or kind. Other workers keep their copy of the bytes until it expires; see [Several workers](#several-workers) |
| Spoken drill clip (learner voice) | Same as above, in a separate store with its own 32-clip limit | Same as above | Same export, with the same per-worker limit. Entries carry `"kind": "spoken"` | `DELETE /study/{card_id}/spoken/recording`, `DELETE /personal-data/recordings/{card_id}`, deleting the card or its deck, or editing the card's front, back, kind or deck. Same per-worker limit |
| Clip `ETag` (SHA-256 of a spoken clip) | Response headers of upload and replay only; recomputed from the clip | Not stored | Not exported | Nothing to delete |
| Machine transcript | Response body of `POST /study/{card_id}/spoken/transcribe`, sent with `Cache-Control: no-store` | Not stored by the API | Not exported | Nothing to delete in the API. A transcriber a deployment adds receives the clip and may keep its own copy under its own terms |
| Reviewed transcript and spoken feedback | Response body of `POST /study/{card_id}/spoken/feedback`, sent with `Cache-Control: no-store` | Not stored, unless the request sets `save_error_draft` and `consent` (next row) | Not exported unless stored | Nothing to delete unless stored |
| Error draft from spoken feedback (`save_error_draft: true` and `consent: true`) | A row in `error_logs`. `attempted` holds `Prompt: <card front>` and `Answer: <reviewed transcript>`; `corrected` holds a rewritten copy of the transcript; `rationale` holds generated notes. It is saved only when the database is PostgreSQL reached over loopback or a Unix socket (`app.db.uses_local_postgres`); otherwise the request returns `403` and nothing is stored. The row is in every database backup taken after it was saved ([Backup and restore](BACKUP_RESTORE.md)) | Until deleted. Discarding the draft keeps its text. Copies in existing backups stay until those backups are deleted | `GET /errors`, `GET /errors/{id}`, `GET /errors/export` and `GET /personal-data/export` (`error_logs`). The `/errors` routes never run an access check; the personal-data export runs one only in the cases listed in [Routes and their checks](#routes-and-their-checks). See [Who can read a saved transcript](#who-can-read-a-saved-transcript) | `DELETE /errors/{id}`, `DELETE /personal-data/error_logs/{id}` or `POST /personal-data/retention` with `"collection": "error_logs"`, none of which runs an access check. None of them touches existing backups |
| Card approved from that draft | A row in `cards`. With default values, `POST /errors/{id}/approve` sets the front to `Correct: <attempted>`, which contains the transcript, and the back to `corrected` | Until deleted, plus existing backups | Card routes and exports, including `/cards`, `/cards/{id}`, `/decks/{id}/due`, `/study/next`, `/errors/export` and `/personal-data/export` | `DELETE /errors/{id}?delete_card=true`, `DELETE /personal-data/error_logs/{id}` and retention delete the draft and its card. Plain `DELETE /errors/{id}` keeps the card; delete it with `DELETE /cards/{id}` |
| Synthesized reference audio (Polly cache) | Memory of the worker, keyed by region, voice and SHA-256 of the text (`app/listening.py`) | 24 hours, at most 64 clips per worker. Expired clips are dropped on the next reference audio request while Polly is enabled and configured. Lost when the process stops | Not exported. It contains synthesized speech of card text, not learner voice | Not removed by card deletion or the personal-data erase. It expires, is evicted or is lost on restart. Because the key is the text, a card whose text changed no longer reaches the old clip, and any card with the same text, region and voice reuses it |
| Text sent to Polly | Amazon Polly in `POLLY_REGION`, on cache misses only | Governed by AWS terms | Not applicable | Not applicable. Every eligible card's `back` can be sent, including a card approved from an error draft (a technical draft is approved as `interview_phrase` by default, which is eligible for pronunciation audio). Enable Polly only for text you may send to AWS |
| Audio in the browser | The cockpit UI keeps the last reference clip as a tab-local object URL and revokes it when it loads another clip, moves to the next card or leaves the study view | Until then, or until the tab closes | Not applicable | Close the tab |

The code sends learner recordings out of the API process in three ways:
replay, the audio export and a transcriber. The repository ships no
transcriber, and the pronunciation clip is never sent to one. A transcriber
that a deployment adds receives a spoken clip only when that request carries
`Transcription-Opt-In: true` and an `If-Match` equal to the `ETag` (SHA-256)
of the clip held by the worker that serves it. The upload response already
returns that `ETag`, so a client can send a clip for transcription right
after uploading it: the server does not check that the clip was replayed
first. Replaying before transcribing is a client-side practice, not a
server control. Replay, transcription and the audio export go to whichever
client passes the loopback check, which is not necessarily a direct local
client.

### Several workers

Clips live only in the memory of the worker process that received them, and
every limit on this page is per worker. The default `uvicorn` command
(`Dockerfile`) runs one worker.

- **Export.** An audio export contains only the clips held by the worker
  that serves it. With several workers it can leave out current clips that
  another worker holds. Run one worker if an export must contain every
  current clip.
- **A new take does not reach other workers.** An upload keeps the card's
  revision and replaces only the clip held by the worker that received it.
  If worker A holds a clip and worker B then receives a new take for the
  same card, A keeps the earlier take under the same revision. Every check
  compares only the card revision, which is valid for both takes, so
  requests that reach A can still replay and export the earlier take, and
  transcribe it with that take's `ETag`, until it expires (one hour), is
  evicted or A stops. Delete the recording (which rotates the revision)
  before recording again if the earlier take must stop being served, or run
  one worker.
- **Deletion.** A deletion, or an edit that discards a clip, commits a new
  revision for the card in the database (or removes the card row) and drops
  the copy held by the worker that handled the request. The bytes of a copy
  held by another worker are not erased: they stay in that worker's memory
  until they expire (one hour), are evicted or the process stops.
- **Serving after a deletion.** Replay, transcription and export reread the
  card row as their last step and refuse a clip whose revision no longer
  matches, in any worker. They do not detect a replaced take, as described
  above, because a new take keeps the revision. A short window remains between that reread and
  the first byte written; a change committed inside it is not seen. See
  [Residual window](#residual-window).

### Who can read a saved transcript

The spoken drill routes, including `POST /study/{card_id}/spoken/feedback`,
run the loopback check. The `/errors` and card routes that read a saved
draft or the card approved from it run no check. Once a reviewed transcript
is saved as an error draft, any client that can reach the API can read it:

- `GET /errors`, `GET /errors/{id}` and `GET /errors/export` return
  `attempted` (with the transcript) and `corrected` (a rewritten copy).
- `GET /personal-data/export` returns the same `error_logs` columns. It runs
  an access check only for `include_recordings=true` or when the database
  holds an interview session (see
  [Routes and their checks](#routes-and-their-checks)).
- After `POST /errors/{id}/approve` with default values, the transcript is
  in the card's front, so `GET /cards`, `GET /cards/{id}`,
  `GET /decks/{id}/due` and `GET /study/next` return it.

`tests/test_audio_limits.py::test_saved_transcript_is_readable_without_the_loopback_check`
pins this behaviour. Treat a saved draft like any other card text: keep the
API off shared networks, and do not save transcripts you would not keep in a
card. The API does not apply the private PostgreSQL logging check that
interview storage uses (`app.interviews.require_private_storage`), so a
server configured to log statements with parameters can record the draft.

## Storage access

- **The loopback check.** `require_loopback` (`app/pronunciation.py`)
  returns `403` unless the TCP peer is `127.0.0.1` or `::1`, the request URL
  host is `127.0.0.1`, `::1` or `localhost`, and the request carries no
  `Forwarded`, `Via`, `X-Forwarded-*` or known client-IP header. Which
  routes call it is listed in [Routes and their checks](#routes-and-their-checks).
- **Known limit: it cannot prove a direct connection.** The check sees only
  the peer address, the host and the headers that arrive. A process on the
  same host that connects over loopback, such as a local reverse proxy or a
  port forwarder, passes the check when it sends `Host: localhost` and
  strips forwarding headers. Its own clients can then upload, replay,
  delete and export recordings. Any local user or process that can open a
  loopback connection passes too. Keeping these routes private is therefore
  a deployment duty: run without a reverse proxy, keep Uvicorn proxy header
  processing disabled, and keep these routes off the public ALB surface in
  [AWS architecture](AWS_ARCHITECTURE.md#data-and-audio). The same limit is
  described in [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).
- **Docker Compose.** The published port is bound to `127.0.0.1` on the host
  and forwards into the container, where, with Docker's default networking,
  the API sees a non-loopback peer and returns `403` for every route that
  runs the loopback check. Run audio requests from inside the
  `api` container, as shown in
  [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).
- **Caching headers.** Replay, the reference audio, transcripts, spoken
  feedback and the audio export use `Cache-Control: no-store`. That asks
  clients and caches not to store the response; it does not stop a client
  from saving it.
- **Logging.** The application code itself logs one message, `Database operation
  failed`, without request data. It does not log request or response bodies.
  Uvicorn's access log records the client address, method, path and status;
  paths contain card IDs. Treat an audio export like a database backup and
  save it with
  [`scripts/save_private_export.py`](PERSONAL_DATA.md#save-an-export-on-the-host),
  which writes a mode `0600` file.

### Routes and their checks

Every route falls in one of these groups (the audio export with interview
sessions present is in the first two):

- **Loopback check** (`require_loopback`, no exception):
  `POST /study/{card_id}/audio`; under `/study/{card_id}/pronunciation`,
  `POST /audio`, `POST`, `GET` and `DELETE /recording` and `POST /compare`;
  under `/study/{card_id}/spoken`, `POST`, `GET` and `DELETE /recording`,
  `POST /transcribe` and `POST /feedback`;
  `GET /personal-data/export?include_recordings=true`; and
  `DELETE /personal-data/recordings/{card_id}`.
- **Interview check** (`app.interviews.require_interview_request`): the
  loopback check, which also accepts the Docker Compose gateway as the peer
  when `INTERVIEW_TRUST_COMPOSE_GATEWAY=true` and the container has exactly
  one default gateway, plus a same-origin `Origin` header when one is sent.
  It applies to every `/interviews` route, to
  `DELETE /personal-data/interview_sessions/{session_id}`, and to
  `GET /personal-data/export`, with or without `include_recordings`,
  whenever the database holds at least one interview session. With
  `include_recordings=true` the export runs the loopback check first, so the
  gateway exception does not help there. `GET /analytics/progress` runs an
  equivalent check.
- **No check.** Everything else, including: decks, cards (`GET /cards`,
  `GET`, `PUT` and `DELETE /cards/{id}`), `/decks/{id}/due`, templates,
  sources, `/reviews`, `/analytics/learning`, card generation,
  `/study/next`, `POST /study/{card_id}/reveal` and
  `POST /study/{card_id}/grade`; every `/errors` route, including
  `GET /errors/{id}`, `GET /errors/export`, approve and `DELETE /errors/{id}`;
  `GET /personal-data/export` without `include_recordings` while the
  database holds no interview session; `DELETE /personal-data/{collection}/{id}`
  for `decks`, `cards`, `reviews`, `error_logs` and `sources`; and
  `POST /personal-data/retention`.

So text derived from audio, such as a
[saved transcript](#who-can-read-a-saved-transcript), is reachable through
routes without a check. Deleting a card or deck through them also discards
that card's clips in the serving worker, without a check.

### Residual window

The API holds no lock while a clip is sent. Replay and export reread the
card row as their last step before sending and refuse a clip whose revision
changed, even when another worker made the change. A short window remains
between that reread and the first byte written: a deletion or edit committed
inside it is not seen, and that replay or export still delivers the clip,
ordered before the change. For replay, only event-loop scheduling runs in
the window; for an export, the rereads of the remaining clips and the join of
the encoded entries also run in it. Transcription has the same window
between its last recheck and the adapter's first socket write, and the API
then discards the transcript with `409`, although the provider may already
have the audio. So a clip can still be served after a revision change
commits. What the code does is refuse a clip whose revision changed in
every request whose final reread starts after the change commits, in any
worker. A replaced take keeps the revision and is not refused; see
[Several workers](#several-workers). See
[Residual window](SPOKEN_DRILLS.md#residual-window) and
[Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).

## Operational limits

All limits are per worker process. Restarting a worker clears its clips,
its Polly cache and its synthesis budget. Run one worker for a single shared
limit.

| Limit | Value | Response when exceeded |
| --- | --- | --- |
| Recording size | 512 KiB per clip | `413` |
| Recording media types | `audio/webm`, `audio/ogg`, `audio/wav`, `audio/x-wav`, `audio/mpeg`, `audio/mp4` | `415` |
| Empty recording | Rejected | `422` |
| Recording consent | `Recording-Consent: true` on every upload | `422` |
| Clips kept | 32 pronunciation clips and 32 spoken clips | The least recently used clip of that kind is evicted |
| Clip lifetime | 1 hour (`expires_in_seconds` in the upload response) | Replay returns `404` |
| Reference text for Polly | 1 to 1,000 characters | Creating a listening or pronunciation card with a longer `back` returns `422`; other cards outside the limit return `409` for audio |
| Polly synthesis attempts | 20 per rolling hour, failures included. Cache hits do not count. Listening and pronunciation audio share the budget | `429 Synthesis budget exhausted. Reveal for the transcript.` |
| Concurrent Polly calls | 1 cache miss in flight; cached clips stay available | `503` for a second cache miss |
| Polly network | Connect timeout 3 s, read timeout 5 s, one attempt (no SDK retries), configured endpoint URLs ignored, Standard engine, MP3 | `503` |
| Polly response | `audio/mpeg`, 1 byte to 512 KiB | `503` for anything else |
| Polly cache | 64 clips, 24 hours | Least recently used clip is evicted |
| Transcript length | 1 to 5,000 characters of valid text | `503`, type the transcript instead |

### Cost controls

Among the audio features, only Amazon Polly can cost money, and only when a
deployment enables it. Each worker sends at most 20 requests of at most
1,000 characters per rolling hour: 20,000 characters per hour, or 480,000 per
day. Multiply by the number of workers, add restarts (each one resets the
budget), and check current Amazon Polly Standard voice pricing for the
region. Failed calls count towards the budget, so a broken provider or
missing credentials still means at most 20 calls per hour per worker. Cache hits make no call.
Grant only `polly:SynthesizeSpeech`, and add an AWS Budgets alert before
enabling Polly anywhere other than a local workstation.

The optional OpenAI-compatible card generator is a text feature that can also
cost money; it has its own settings and is off by default
(`GENERATOR_PROVIDER=mock`). Transcription
has no provider in this repository, so it has no cost here. A deployment
that adds one should bound each call with a timeout and set its own
provider-side quota. The API sends at most one clip of up to 512 KiB per
request.

## Failure behaviour

Each failure below has a text fallback. The API returns fixed error
messages for them, without provider details.

| Condition | Status | What the learner does |
| --- | --- | --- |
| Polly disabled or region or voice missing | `503` | Reveal the card to read the transcript |
| Missing credentials, access denied, throttling, timeout, connection failure | `503` | Same. The attempt counts towards the budget and is not cached, so a later request tries again |
| Invalid Polly response (no stream, wrong content type, empty or oversized audio) | `503` | Same |
| Synthesis budget exhausted | `429` | Same, or wait for the rolling hour |
| Transcription disabled | `503` | Type the transcript |
| Transcription error, timeout, empty, too long or non-text result | `503` | Type the transcript |
| Card edited or deleted during transcription | `409` | Record again. The transcript was discarded |
| `If-Match` differs from the `ETag` of the clip the serving worker holds (for example, the clip was replaced from another tab) | `412` | Replay the current clip and try again with its `ETag` |
| Request fails the loopback check | `403` | Send the request from the same host without a proxy, or use the text path |

These cases are exercised in `tests/test_listening.py`,
`tests/test_spoken.py`, `tests/test_pronunciation.py` and
`tests/test_audio_limits.py`. The tests in `tests/test_audio_limits.py`
ignore any local `.env` file, settings variables (matched without regard to
case) and cloud variables, refuse non-loopback connections from Python
before any fixture runs, and fall back to in-memory SQLite when
`TEST_DATABASE_URL` points at a non-local host, so they run the same on
every checkout without network or credentials.

## Learning without audio or cloud credentials

The default configuration needs no credentials:
`GENERATOR_PROVIDER=mock`, `POLLY_ENABLED=false` and no transcriber. With no
AWS or generator variables set, no `.env` file read and outbound network
blocked except loopback,
`tests/test_audio_limits.py::test_text_learning_works_without_audio_or_cloud_credentials`
checks that:

- decks, manual cards, template cards and offline card generation work;
- listening audio returns `503` and the reveal returns the transcript;
- spoken drills accept a typed transcript for feedback after transcription
  returns `503`;
- pronunciation comparison works with a typed transcript and no microphone
  (`recording_status: microphone_denied_fallback`);
- the SM-2 study loop (next, reveal, grade) and interview answers work;
- the personal-data export works;
- no AWS client is created and no non-loopback connection is attempted
  during those calls.

## Accessibility

### API

- **Transcripts.** Listening cards return their transcript from
  `POST /study/{card_id}/reveal`. Spoken drills always accept a typed
  transcript, and machine transcripts are flagged with `needs_review` and
  `check_terms`. Pronunciation comparison accepts a typed transcript instead
  of a recording.
- **Recording status.** Uploads return `size_bytes` and
  `expires_in_seconds`. Pronunciation comparison returns `has_recording` and
  `recording_status` (`recorded`, `transcript_only` or
  `microphone_denied_fallback`). Replay returns `404` once a clip is gone.

### UI (`/ui/`) audit

Status of the cockpit UI as of this document. UI changes need Angel's
explicit approval, so this document records the gaps without changing the
UI.

| Area | Status | Evidence |
| --- | --- | --- |
| Transcript for listening audio | Available | The reveal button and `Space` show the answer, which is the transcript; the answer panel uses `aria-live="polite"` (`app/static/ui/views.js`) |
| Keyboard controls for study | Available | `Space` reveals, `0`–`5` grade, `Esc` leaves, `Ctrl`/`⌘`+`K` opens commands. Shortcuts pause while a field has focus (`app/static/ui/app.js`). A shortcut bar lists them |
| Reference audio playback | Available | A native `<button>` requests audio and a native `<audio controls>` element plays it, both keyboard operable |
| Audio errors | Available | Errors render with `role="alert"`. The `503` message points to the reveal; other errors show the API message (`app/static/ui/app.js`) |
| Audio loading state | Partial | The button is disabled and its label changes to "Sintetizando audio…", but no live region announces it |
| Recording controls and recording status | Missing | The UI calls no recording, replay, pronunciation comparison, spoken drill or transcription route, so there is no record or stop control, no keyboard shortcut for them and no recording indicator |

The missing items are pending UI work for #24: an explicit recording
indicator with a live region, keyboard-operable record, stop, replay and
delete controls, a consent step before the first upload, the clip's
remaining lifetime, an announced loading state for reference audio, and an
editable transcript field next to the drill.
