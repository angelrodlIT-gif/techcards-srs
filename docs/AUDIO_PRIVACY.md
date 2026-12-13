# Audio privacy, accessibility and operational limits

Covers issue [#24](https://github.com/angelrodlIT-gif/techcards-srs/issues/24):
what the code does today with voice data and its derivatives, and the known
limits. The API has no user accounts. Three qualifiers apply to every row:

- **Worker.** Clips, the Polly cache and the synthesis budget live in the RAM
  of one Uvicorn worker process. The *holding* worker received the upload; the
  *serving* worker handles the request. The `Dockerfile` command passes no
  `--workers`, so Uvicorn starts one worker unless `WEB_CONCURRENCY` is set.
- **Rotating edit.** A `PUT /cards/{id}` that rotates the revision of the clip
  in question ([Card edits](#card-edits)). Other edits are *non-rotating*.
- **Expiry.** *Logical* expiry means an entry is no longer served; *physical*
  removal means its bytes leave the store. The rows say when each happens.

Polly reference audio is off unless `POLLY_ENABLED=true`, `POLLY_REGION`,
`POLLY_VOICE_ID`, AWS credentials and a `Polly-Opt-In: true` header are present
(`app/listening.py:ListeningAudio.get`). Learner clips need the loopback check
and `Recording-Consent: true` (`app/main.py:receive_recording`). No transcriber
ships (`app/spoken.py:get_transcriber` returns `None`). `TAL` is
`tests/test_audio_limits.py`, `TS` is `tests/test_spoken.py` and `TL` is
`tests/test_listening.py`; *not tested* means read from code only.

## What the code does today

| Data | Behaviour | Known limits |
| --- | --- | --- |
| Learner clips | Kept in the holding worker's RAM, in two stores of up to 32 clips each, least recently used evicted, each upload with a 1-hour timer that removes the clip from the store when it fires, so expiry is logical and physical at once (`app/pronunciation.py:RecordingStore`, `MAX_CLIPS`, `TTL`); the shutdown hook clears both (`app/main.py:lifespan`). No clip is written to the database, so database backups hold none. TAL `test_spoken_upload_limits`, `test_recordings_expire_after_their_ttl` | Other workers do not see them. The OS can page process memory to swap |
| Clip export | `GET /personal-data/export?include_recordings=true` (format 2, base64) includes, for cards in its snapshot, the serving worker's clips that pass the replay recheck while the body is built (`app/personal_data.py:RecordingExport`) | Clips held only by other workers are omitted (TAL `test_non_rotating_edit_keeps_clips_only_on_the_worker_that_holds_them`). An older take in the serving worker is exported even if another worker holds a newer one (TAL `test_worker_with_an_older_take_still_serves_exports_and_transcribes_it`) |
| Clip deletion | `DELETE .../pronunciation/recording` and `.../spoken/recording` rotate that revision (`app/main.py:discard_recording`); `DELETE /personal-data/recordings/{card_id}` rotates both (`app/personal_data.py:erase_personal_row`). Rotating edits (`app/main.py:update_card`) and card removals (`app/personal_data.py:delete_rows`: card, deck, `?delete_card=true`, personal-data erases and retention that remove cards) have the same effect on clips. After the commit, the serving worker drops only its own copy. The recording erase returns `404` when the serving worker held neither clip, after rotating both revisions | Another worker's copy is refused by rechecks that start after the commit (apart from the [residual window](#several-workers-and-replaced-takes)), but its bytes stay in that worker's RAM until expiry, eviction or restart (TAL `test_change_in_another_worker_refuses_the_clip_but_leaves_its_bytes`, including the erase's `404`). `DELETE /sources/{id}` keeps the cards, revisions and clips (`app/main.py:delete_source`; TS `test_slow_transcription_never_blocks_other_writes`) |
| Machine transcript | Returned only in a `200`, which carries `Cache-Control: no-store`; error responses (`409`, `503` and the others) carry no transcript. The API does not store it unless the learner later saves it (next row) (`app/main.py:transcribe_spoken_recording`; TAL `test_change_in_another_worker_around_before_send`) | A deployment's transcriber receives the clip under its own terms |
| Transcript saved from feedback | With `save_error_draft` and `consent`, an `error_logs` row: `attempted` = `Prompt: <front>` + `Answer: <transcript>`, `corrected` = rewritten copy (`app/remediation.py:build_remediation_draft`). Saved only if `app/db.py:uses_local_postgres`, else `403` (TS `test_error_draft_requires_consent_and_local_storage`). Deleted by `DELETE /errors/{id}`, `DELETE /personal-data/error_logs/{id}` or retention | Readable without a check ([access controls](#access-controls)); in later database backups and exports. Discarding the draft keeps its text (`app/main.py:discard_error`). Approval with defaults copies it to a card front, `Correct: <attempted>` (`app/main.py:approve_error`); plain `DELETE /errors/{id}` keeps that card, `?delete_card=true` removes it (`app/main.py:delete_error`; TAL `test_saved_transcript_is_readable_without_the_loopback_check`) |
| Polly cache | Per worker RAM, key = region, voice and SHA-256 of the text; up to 64 entries, least recently used evicted. 24 h is a logical expiry: an expired entry is never served, because each lookup removes expired entries before it reads the cache (`app/listening.py:ListeningAudio.get`, `CACHE_TTL_SECONDS`, `CACHE_ENTRIES`; TAL `test_expired_polly_entry_is_never_served_and_is_purged_only_by_a_later_lookup`) | Physical removal of expired bytes waits for the next request that reaches that lookup (an opted-in loopback request for an eligible card with Polly enabled and a region and voice set) or for the process to end; an idle or disabled worker keeps them (same test). Not cleared by card or deck deletion, including the personal-data erase; a card with the same text, region and voice reuses it (TAL `test_polly_cache_is_bounded_and_outlives_card_deletion`) |
| Text sent to Polly | The card `back`, on cache misses (`app/listening.py:synthesize`; TL `test_cache_expires_and_ignores_old_transcript_after_edit`) | Handled by AWS under its terms |
| Reference audio in the browser | Object URL in `state.study.audioUrl`, revoked by `clearStudyAudio` when a card loads and when `navigate` leaves study (`app/static/ui/app.js`); not tested | A Polly response that arrives after leaving study passes the checks in `loadListeningAudio` and creates a new object URL; `startStudy` replaces the state without revoking it, so it can stay allocated until the tab closes. Fixing it is a UI change |
| Logs | The app logs only `Database operation failed`, without request data (`app/main.py:database_failure`); TAL `test_application_logs_carry_no_audio_or_transcript` | Uvicorn's access log (on by default, not disabled by the `Dockerfile` command) can record client addresses and paths with card IDs; not tested |
| Caching headers | `no-store` on `200` responses of Polly audio, replay, transcription, feedback and both personal-data exports, and on replay's `404` from its final recheck (TAL `test_audio_responses_send_no_store`, `test_no_store_is_only_on_the_documented_responses`). Not on `/errors/export` or card routes | Error responses raised before those points (`403`, `404`, `409`, `412`, `422`, `428`, `429`, `503`) carry no `Cache-Control` (tested for `403`, `404`, `409`, `422` and `503`, the others read from code; same tests and TAL `test_change_in_another_worker_around_before_send`). A validation `422`, for example a feedback `transcript` over 5,000 characters, echoes the rejected text in `detail[].input` without `no-store` (`app/main.py:handle_request_validation_error`; TAL `test_no_store_is_only_on_the_documented_responses`). A client can still save any response; see [save an export](PERSONAL_DATA.md#save-an-export-on-the-host) |

## Card edits

Code: `app/main.py:update_card`. Test: TAL
`test_card_edit_invalidates_only_the_clips_whose_revision_it_rotates`.

| Fields changed | Pronunciation revision | Spoken revision |
| --- | --- | --- |
| `deck_id`, `kind` or `back` | Rotated | Rotated |
| `front` only | Kept | Rotated |
| Others only (`explanation`, `accepted_answers`, `source_label`) | Kept | Kept |

A kept revision leaves the clip available on the worker that holds it; other
workers still answer `404` and omit it from exports (TAL
`test_non_rotating_edit_keeps_clips_only_on_the_worker_that_holds_them`). To
discard clips without a rotating edit, delete the recordings.

## Several workers and replaced takes

Rechecks reread the card row and compare its revision and kind
(`app/spoken.py:current_spoken_clip`, `app/pronunciation.py:current_pronunciation_clip`),
not the bytes in any store, and an upload keeps the revision.

| Situation | Result | Test |
| --- | --- | --- |
| Worker A holds take 1, worker B receives take 2 | Requests served by A replay and export take 1 and transcribe it with take 1's `ETag` (`200`); take 2's `ETag` gets `412` from A | TAL `test_worker_with_an_older_take_still_serves_exports_and_transcribes_it` |
| Same worker; take 2 arrives before transcription captures the clip; request sends take 1's `ETag` | `412`, nothing sent | TS `test_transcription_rejects_a_clip_replaced_after_replay` |
| Same worker; take 2 arrives after the capture and before `before_send` | The provider receives take 1 and the API returns its transcript (`200`) | TAL `test_transcription_can_send_a_take_replaced_after_capture` |
| Serving worker holds no current clip, transcriber configured | Replay `404`; transcription `404`, also without `If-Match` (no `428`); export omits it | TAL `test_worker_with_an_older_take_still_serves_exports_and_transcribes_it` |
| Replay or export; deletion or rotating edit, by any worker, commits before the final recheck | Replay `404` without the bytes; export omits the clip. A replay that starts after a kind change made the card ineligible gets `409` from the route | TAL `test_change_in_another_worker_refuses_the_clip_but_leaves_its_bytes`, `test_card_edit_invalidates_only_the_clips_whose_revision_it_rotates` (`kind`); TS `test_change_committed_after_replay_clip_is_captured_is_never_sent` |
| Replay or export; the change commits after the final recheck, before the first byte (residual window) | Replay and export can still carry the clip (`app/main.py:CurrentClip`, `app/personal_data.py:RecordingExport`) | Not tested |
| Transcription; deletion or rotating edit, by any worker, commits before the request reads the card | `404` (card gone, or no clip under the new revision), or `409` when a kind change made the card ineligible; nothing sent | TAL `test_change_in_another_worker_around_before_send` (`404`); `409` not tested for transcription |
| Transcription; the change commits after the API captured the clip and before `before_send` | `before_send` raises `404`; nothing sent | TAL `test_change_in_another_worker_around_before_send`; TS `test_change_committed_right_before_dispatch_never_sends_audio` |
| Transcription; the change commits after `before_send` and before the final recheck (this includes the gap before the first byte) | The provider may have received the audio. Valid transcript: `409`, transcript discarded. Provider failure or invalid text: `503` (checked first) | TAL `test_change_in_another_worker_around_before_send`, `test_edit_while_the_transcriber_runs`; TS `test_delete_between_dispatch_recheck_and_send_discards_transcript` |
| Transcription; the change commits after the final recheck | `200` with the transcript | Not tested |
| Non-rotating edit at any point, by any worker | The worker that holds the clip keeps serving and transcribing it (`200`) | TAL `test_edit_while_the_transcriber_runs`, `test_non_rotating_edit_keeps_clips_only_on_the_worker_that_holds_them` |

Deleting the recording before recording a new take rotates the revision, so
rechecks that start after that deletion refuse the earlier take on any worker.
Running one worker removes the cross-worker rows, not the same-worker ones.

## Access controls

| Check | Routes |
| --- | --- |
| Loopback check (`app/pronunciation.py:require_loopback`, no gateway exception) | `POST /study/{id}/audio`; `/study/{id}/pronunciation/*` (`audio`, `recording` POST/GET/DELETE, `compare`); `/study/{id}/spoken/*` (`recording` POST/GET/DELETE, `transcribe`, `feedback`); `GET /personal-data/export?include_recordings=true`; `DELETE /personal-data/recordings/{card_id}` |
| Interview check (`app/interviews.py:require_interview_request`; `app/main.py:private_progress` is equivalent): loopback check with the Compose gateway exception, plus an `Origin` comparison only when that header is present | `/interviews*`; `GET /analytics/progress`; `DELETE /personal-data/interview_sessions/{id}`; `GET /personal-data/export` while an interview session exists (with recordings, after the loopback check) |
| None | Every other route, including `/cards*`, `/decks*`, `/errors*`, `/study/{id}/reveal`, `/study/{id}/grade`, `POST /personal-data/retention`, other personal-data deletions, and the export without recordings while no interview session exists |

TAL `test_route_checks_match_the_documented_groups` samples each group from a
non-loopback peer with the same allowed `Host`. Routes without a check can
delete cards or rotate their revisions (`PUT /cards/{id}`), which makes their
clips unavailable on every worker for rechecks that start afterwards.

- The loopback check returns `403` unless the peer is `127.0.0.1` or `::1`
  (or the gateway, where allowed), the URL host is `127.0.0.1`, `::1` or
  `localhost`, and no forwarding or known client-IP header is present.
- **Loopback is not verifiable by the API.** A local proxy that connects over
  loopback, sends `Host: localhost` and strips forwarding headers passes it,
  and so do its clients and local processes that connect over loopback. Keep
  these routes off proxies.
- **Docker Compose** sets `INTERVIEW_TRUST_COMPOSE_GATEWAY: "true"`: when
  `app/interviews.py:compose_gateway` finds one default gateway, interview
  check routes accept it as the peer and can answer through the published
  port. Plain loopback routes have no such exception (TAL test above); the
  [walkthrough](PORTFOLIO_WALKTHROUGH.md) records `403` from the host for
  audio and pronunciation routes.

**Who can read a saved transcript.** Feedback runs the loopback check; the
routes that read what it saves do not. A client that can reach the API reads
it through `GET /errors`, `GET /errors/{id}`, `GET /errors/export`,
`GET /personal-data/export` while no interview session exists and, after
approval with defaults, `GET /cards/{id}` (TAL
`test_saved_transcript_is_readable_without_the_loopback_check`).

## Operational limits and cost

Per worker; a restart resets clips, the Polly cache and the budget.

| Limit | Value | When exceeded | Code; test |
| --- | --- | --- | --- |
| Recording size / type | 512 KiB; WebM, Ogg, WAV, MPEG, MP4 | `413` / `415` | `app/pronunciation.py:MAX_BYTES`, `MEDIA_TYPES`; TAL `test_spoken_upload_limits` |
| Empty upload or no `Recording-Consent: true` | | `422` | `app/main.py:receive_recording`; same test |
| Clips / lifetime | 32 per kind / 1 h | LRU eviction / replay `404` | `MAX_CLIPS`, `TTL`; TS `test_pronunciation_uploads_never_evict_spoken_clips`, TAL `test_recordings_expire_after_their_ttl` |
| Polly text | 1–1,000 characters | `409` (`422` when saving a listening or pronunciation card over it) | `app/main.py:study_audio`, `pronunciation_card`, `app/schemas.py:MAX_LISTENING_CHARS`; TL `test_audio_requires_opt_in_local_host_and_eligible_card` |
| Polly attempts | 20 per rolling hour, failures included, cache hits free, shared by listening and pronunciation | `429` | `app/listening.py:SYNTHESIS_ATTEMPTS_PER_HOUR`; TAL `test_hourly_budget_is_shared_and_cache_hits_are_free` |
| Polly call | 3 s connect, 5 s read, one attempt, `audio/mpeg` of 1 byte–512 KiB | `503`, not cached | `app/listening.py:synthesize`; TAL `test_failed_synthesis_falls_back_to_the_transcript` |
| Concurrent Polly misses | 1 | second miss unavailable (`503`) | `ListeningAudio.get`, `app/main.py:reference_audio`; TL `test_cached_audio_is_available_while_a_cache_miss_is_in_flight` |
| Transcript | 1–5,000 characters, valid text | Provider transcript: `503`. Feedback `transcript`: `422` that echoes the text | `app/interviews.py:PrivateText`; TAL `test_transcription_failure_falls_back_to_typed_text`, `test_no_store_is_only_on_the_documented_responses` |

**Cost.** In this repository Polly is the only audio feature that can cost
money, and only when enabled: up to 20 calls of up to 1,000 characters per
worker per rolling hour, times workers and restarts. Grant only `polly:SynthesizeSpeech`, set an
AWS Budgets alert, and give a deployment's transcriber its own timeout and quota.

## Learning without audio or cloud credentials

Defaults need no credentials (`GENERATOR_PROVIDER=mock`, `POLLY_ENABLED=false`,
no transcriber). After a Polly `503` or `429`, reveal the transcript; after a
transcription `503`, type it. TAL
`test_text_learning_works_without_audio_or_cloud_credentials` uploads no clip
and checks card creation, listening reveal after `503`, replay `404`,
transcription `503` (before any clip lookup), typed feedback `200`, compare
without a microphone, SM-2 grading, an interview answer and exports without
recordings. TAL fixtures ignore `.env`, clear cloud variables, refuse
non-loopback connections and always use in-memory SQLite.

## Accessibility

**API.** Listening transcripts come from `POST /study/{id}/reveal`. Feedback
and pronunciation compare accept typed text; machine transcripts carry
`needs_review` and `check_terms` (`app/spoken.py:SpokenTranscriptOut`).

**UI (`/ui/`) audit, no UI changes** (they need Angel's approval):

| Area | Status | Evidence (`app/static/ui/`) |
| --- | --- | --- |
| Listening transcript | Available | Reveal button and `Space`; answer panel `aria-live="polite"` (`views.js`) |
| Study shortcuts | Available | `Space`, `0`–`5`, `Esc` paused while a field has focus; `Ctrl`/`Cmd`+`K` stays active with a field focused (`app.js`, `keydown`) |
| Reference audio | Available | Native `<button>`, `<audio controls>`; errors with `role="alert"` (`views.js`) |
| Audio loading state | Partial | Disabled button labelled "Sintetizando audio…"; no live-region announcement |
| Recording controls and status | Missing | No UI file calls the recording, replay, compare, spoken or transcription routes |

Pending UI work for #24 criterion 2: a recording indicator with a live region,
keyboard record/stop/replay/delete, a consent step, an announced loading state
and a transcript field next to the drill.
