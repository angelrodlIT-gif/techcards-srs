# Audio privacy, accessibility and operational limits

This page collects the audio rules for issue
[#24](https://github.com/angelrodlIT-gif/techcards-srs/issues/24): where voice
data and its derivatives live, how long they stay, who can reach them, how to
export and delete them, what limits and costs apply, and how learning keeps
working without audio. Details live in
[Spoken drills](SPOKEN_DRILLS.md), [Personal data controls](PERSONAL_DATA.md),
[Study loop](STUDY_LOOP.md#listening-cards) and
[AWS architecture](AWS_ARCHITECTURE.md#data-and-audio).

The repository has three audio features. All of them are optional:

| Feature | Data in | Data out | Default |
| --- | --- | --- | --- |
| Reference audio (listening and pronunciation cards) | Card reference text | MP3 from Amazon Polly | Off. Needs `POLLY_ENABLED=true`, `POLLY_REGION`, `POLLY_VOICE_ID`, AWS credentials and `Polly-Opt-In: true` on each request |
| Learner recordings (pronunciation and spoken drill clips) | Learner voice | Replay or export of the same bytes | Local only. Needs `Recording-Consent: true` on each upload |
| Transcription of spoken drill clips | One spoken drill clip | Machine transcript | Off. No provider ships with the repository |

## Data inventory

| Data | Where it lives | Retention | Export | Deletion |
| --- | --- | --- | --- | --- |
| Pronunciation clip (learner voice) | RAM of the worker that received it. Never written to the database, disk or backups | One hour, or earlier when evicted (32 clips per worker, least recently used first) or when the process stops | `GET /personal-data/export?include_recordings=true` (format version 2) | `DELETE /study/{card_id}/pronunciation/recording`, `DELETE /personal-data/recordings/{card_id}`, deleting the card or its deck, or editing the card's reference, deck or kind |
| Spoken drill clip (learner voice) | Same as above, in a separate store with its own 32-clip limit | Same as above | Same export, entries carry `"kind": "spoken"` | `DELETE /study/{card_id}/spoken/recording`, `DELETE /personal-data/recordings/{card_id}`, deleting the card or its deck, or editing the card's front, back, kind or deck |
| Clip `ETag` (SHA-256 of the clip) | Response header only; recomputed from the clip | Not stored | Not exported | Disappears with the clip |
| Machine transcript | Response body only, sent with `Cache-Control: no-store` | Not stored by the API | Not exported | Nothing to delete in the API. A configured provider may keep its own copy under its own terms |
| Reviewed transcript and spoken feedback | Response body only | Not stored | Not exported | Nothing to delete |
| Error draft from spoken feedback (`save_error_draft` and `consent`) | `error_logs` table in the database, and therefore in database backups | Until deleted | `GET /personal-data/export` and `GET /errors/export` | `DELETE /errors/{id}`, `DELETE /personal-data/error_logs/{id}`, `POST /personal-data/retention` |
| Synthesized reference audio (Polly cache) | RAM of the worker, keyed by region, voice and SHA-256 of the text | 24 hours, at most 64 clips per worker. Expired clips are purged on the next request while Polly is enabled. Lost when the process stops | Not exported: it is regenerated from card text and contains no learner voice | Not removed by card deletion or the personal-data erase. It expires, is evicted or is lost on restart. An edited or deleted card no longer reaches its old clip |
| Text sent to Polly | Amazon Polly in `POLLY_REGION`, on cache misses only | Governed by AWS terms | Not applicable | Not applicable. Send only reference text you are permitted to send to AWS |
| Audio in the browser | The UI keeps the last reference clip as a tab-local object URL and revokes it when it loads another one | Until the tab closes or loads a new clip | Not applicable | Close the tab |

Learner recordings are never sent anywhere except to a transcriber that a
deployment configures, and only after an explicit, per-request
`Transcription-Opt-In: true` bound to the replayed clip with `If-Match`. The
pronunciation clip is never transcribed. See the
[consistency model](SPOKEN_DRILLS.md#consistency-model) for how edits and
deletions stop audio that has not left the process yet.

## Storage access

- Every recording, replay, transcription, reference audio and audio export
  route requires a direct loopback connection. Requests with forwarding
  headers (`Forwarded`, `X-Forwarded-*`, `Via` and known client-IP headers)
  return `403`. Keep these routes off reverse proxies and off the public ALB
  surface described in [AWS architecture](AWS_ARCHITECTURE.md#data-and-audio).
- Replay, transcripts and audio exports use `Cache-Control: no-store`.
- Clips are kept per worker. A worker never serves a clip after its card's
  revision changes, even when another worker made the change.
- The application does not log request bodies. Treat an audio export like a
  database backup: save it with
  [`scripts/save_private_export.py`](PERSONAL_DATA.md#save-an-export-on-the-host),
  which writes a mode `0600` file.

## Operational limits

All limits are per worker process. Restarting a worker clears its clips,
its Polly cache and its synthesis budget. Run one worker for a single shared
limit.

| Limit | Value | Response when exceeded |
| --- | --- | --- |
| Recording size | 512 KiB per clip | `413` |
| Recording media types | WebM, Ogg, WAV, MPEG, MP4 audio | `415` |
| Empty recording | Rejected | `422` |
| Recording consent | `Recording-Consent: true` on every upload | `422` |
| Clips kept | 32 pronunciation clips and 32 spoken clips | The least recently used clip of that kind is evicted |
| Clip lifetime | 1 hour (`expires_in_seconds` in the upload response) | Replay returns `404` |
| Reference text for Polly | 1 to 1,000 characters | Card creation returns `422`; ineligible cards return `409` |
| Polly synthesis attempts | 20 per rolling hour, failures included. Cache hits are free. Listening and pronunciation audio share the budget | `429 Synthesis budget exhausted. Reveal for the transcript.` |
| Concurrent Polly calls | 1 cache miss in flight; cached clips stay available | `503` for the second cache miss |
| Polly network | Connect timeout 3 s, read timeout 5 s, one attempt (no SDK retries), Standard engine, MP3 | `503` |
| Polly response | `audio/mpeg`, 1 byte to 512 KiB | `503` for anything else |
| Polly cache | 64 clips, 24 hours | Least recently used clip is evicted |
| Transcript length | 1 to 5,000 characters of valid text | `503`, type the transcript instead |

### Cost controls

Only Amazon Polly can cost money, and only when a deployment enables it.
Each worker sends at most 20 requests of at most 1,000 characters per hour:
20,000 characters per hour, or 480,000 per day. Multiply by the number of
workers and check current Amazon Polly Standard voice pricing for the region.
Failed calls count towards the budget, so a broken provider or missing
credentials cannot cause a retry storm. Cached clips cost nothing. Grant only
`polly:SynthesizeSpeech`, and add an AWS Budgets alert before enabling Polly
anywhere other than a local workstation.

Transcription has no provider in this repository, so it has no cost. A
deployment that adds one should bound each call with a timeout and set its
own provider-side quota. The API sends at most one clip of 512 KiB per
request.

## Failure behaviour

Every audio failure has a text fallback. Error messages never include
provider details.

| Condition | Status | What the learner does |
| --- | --- | --- |
| Polly disabled or region or voice missing | `503` | Reveal the card to read the transcript |
| Missing credentials, access denied, throttling, timeout, connection failure | `503` | Same. The attempt counts towards the budget and is not cached, so a later request retries |
| Invalid Polly response (no stream, wrong content type, empty or oversized audio) | `503` | Same |
| Synthesis budget exhausted | `429` | Same, or wait for the rolling hour |
| Transcription disabled | `503` | Type the transcript |
| Transcription error, timeout, empty, too long or non-text result | `503` | Type the transcript |
| Card edited or deleted during transcription | `409` | Record again. The transcript was discarded |
| Clip replaced since replay | `412` | Replay the new clip and try again |
| Remote client or proxy headers | `403` | Use the API directly on loopback |

These cases are exercised in `tests/test_listening.py`,
`tests/test_spoken.py`, `tests/test_pronunciation.py` and
`tests/test_audio_limits.py`.

## Learning without audio or cloud credentials

The default configuration needs no credentials and makes no outbound calls:
`GENERATOR_PROVIDER=mock`, `POLLY_ENABLED=false` and no transcriber. With no
AWS or generator variables set and outbound network blocked,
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
- no AWS client is created and no non-loopback connection is attempted.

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
explicit approval, so this document records the gaps without changing the UI.

| Area | Status | Evidence |
| --- | --- | --- |
| Transcript for listening audio | Available | The reveal button and `Space` show the transcript; the answer panel uses `aria-live="polite"` (`app/static/ui/views.js`) |
| Keyboard controls for study | Available | `Space` reveals, `0`–`5` grade, `Esc` leaves, `Ctrl`/`⌘`+`K` opens commands; shortcuts pause while typing (`app/static/ui/app.js`). A shortcut bar lists them |
| Reference audio playback | Available | A native `<button>` requests audio and a native `<audio controls>` element plays it, both keyboard operable |
| Audio errors | Available | Errors render with `role="alert"` and point to the transcript |
| Audio loading state | Partial | The button label changes to "Sintetizando audio…", but no live region announces it |
| Recording controls and recording status | Missing | The UI has no recording, replay, pronunciation comparison, spoken drill or transcription screens, so there is no record or stop control, no keyboard shortcut for them and no recording indicator |

The missing items are pending UI work for #24: an explicit recording
indicator with a live region, keyboard-operable record, stop, replay and
delete controls, a consent step before the first upload, the clip's
remaining lifetime, and an editable transcript field next to the drill.
