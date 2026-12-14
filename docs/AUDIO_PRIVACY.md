# Audio privacy, accessibility and operational limits

Scope of issue [#24](https://github.com/angelrodlIT-gif/techcards-srs/issues/24):
what the code does with voice data and its derivatives. The API has no user
accounts. `TAL` is `tests/test_audio_limits.py`; a row without a test name was
read from the code.

## Audio data and derivatives

| Data | Where and for how long | Read or exported by | Deleted by |
| --- | --- | --- | --- |
| Learner clips (pronunciation and spoken) | RAM of the worker that received the upload, never the database or its backups. Up to 32 per kind, least recently used evicted (`app/pronunciation.py:MAX_CLIPS`). A 1-hour timer per upload removes the entry from the store (`TTL`); a request that captured the clip earlier can still send it, for example a transcription whose timer fires before `before_send` (TAL `test_recordings_expire_after_their_ttl`, `test_clip_captured_before_expiry_still_reaches_the_transcriber`). Shutdown clears both stores (`app/main.py:lifespan`) | Replay and `GET /personal-data/export?include_recordings=true` (base64, format 2), both behind the loopback check. A configured transcriber receives spoken clips; none ships (`app/spoken.py:get_transcriber`) | Per-kind `DELETE .../recording`, `DELETE /personal-data/recordings/{card_id}` (both kinds), card-deleting endpoints (`DELETE /cards/{id}`, `DELETE /decks/{id}`, `DELETE /errors/{id}?delete_card=true`, `DELETE /personal-data/{cards,decks,sources,error_logs}/{id}`, `POST /personal-data/retention` for `error_logs`; whereas `DELETE /sources/{id}` and plain `DELETE /errors/{id}` keep linked cards and clips; TAL `test_deletion_endpoints_handle_linked_cards_and_clips_per_endpoint`), and `PUT /cards/{id}`: `deck_id`, `kind` or `back` rotates both revisions, `front` alone only spoken, and `explanation`, `accepted_answers` or `source_label` neither (`app/main.py:update_card`; TAL `test_card_edit_rotates_only_the_documented_revisions`). These free only the serving worker's copy; see [Concurrency](#concurrency-and-multi-worker-limits) |
| Machine transcript | Not stored by the API (`app/main.py:transcribe_spoken_recording`) | The caller of the loopback-checked `POST /study/{id}/spoken/transcribe` | Nothing to delete |
| Transcript saved from feedback | With `save_error_draft` and `consent`, `POST /study/{id}/spoken/feedback` stores it in `error_logs.attempted` (`Prompt: <front>` and `Answer: <transcript>`) and a rewritten `corrected`, only on local PostgreSQL (`app/main.py:create_error_suggestion`). Kept until deleted, so later database backups contain it | `GET /errors`, `GET /errors/{id}` and `GET /errors/export`, which run no loopback check, and the personal-data exports. Approval with defaults copies `attempted` to a card front (`Correct: <attempted>`) and `corrected` to its back, readable through `GET /cards/{id}`; for a default `interview_phrase` card (<= 1,000 chars), `POST /study/{id}/pronunciation/audio` with Polly enabled and configured and `Polly-Opt-In: true` sends that `back` to AWS on a cache miss (TAL `test_saved_transcript_is_readable_without_the_loopback_check`) | `DELETE /errors/{id}` (keeps any approved card and its clips), or `DELETE /errors/{id}?delete_card=true`, `DELETE /personal-data/error_logs/{id}` and `POST /personal-data/retention` (`error_logs`), which also delete the approved card and the serving worker's clips (same test; TAL `test_deletion_endpoints_handle_linked_cards_and_clips_per_endpoint`) |
| Polly reference audio | The card `back` goes to AWS on a cache miss (`app/listening.py:synthesize`). A request that already read the card uses that text: on a cache miss it sends it to AWS, and it returns the audio even if the card is deleted or its `back` changes in the meantime (TAL `test_polly_request_in_flight_completes_with_the_text_it_read`). Cache: RAM per worker, keyed by region, voice and SHA-256 of the text, up to 64 entries, least recently used evicted (`CACHE_ENTRIES`). After 24 hours an entry is never served again, but its bytes stay in the cache until the next `ListeningAudio.get` call on that worker with Polly enabled and a region and voice set, or until the process ends (TAL `test_expired_polly_entry_is_never_served_and_is_purged_only_by_a_later_lookup`) | Loopback-checked `POST /study/{id}/audio` and `POST /study/{id}/pronunciation/audio` with `Polly-Opt-In: true`. Any card with the same text, region and voice reuses an entry | Not removed by card, deck or personal-data deletion (TAL `test_polly_cache_is_bounded_and_outlives_card_deletion`); only by eviction, that purge or the process ending |
| Reference audio in the browser | Object URL in `state.study.audioUrl` (`app/static/ui/app.js`) | The tab | A Polly response that arrives after the learner leaves study can still create a new object URL (`loadListeningAudio` does not check the view). Fixing it is UI work |
| Logs | The application's only log call writes the fixed text `Database operation failed`, without the exception or its message (`app/main.py:database_failure`; TAL `test_database_failure_log_omits_the_exception_text`). Successful upload, replay, feedback and export log neither the clip nor the transcript (TAL `test_application_logs_carry_no_audio_or_transcript`). Uvicorn's access log, on by default, can record client addresses and paths with card IDs | Whoever reads the process output | Outside the API |

`Cache-Control: no-store` is set on the `200` responses of Polly audio, replay,
transcription, feedback and both personal-data exports, and on the replay `404`
from its send-time recheck. Other error responses can lack it: a loopback
`403`, a Polly `503` and a validation `422` carry no `Cache-Control`, and the
`422` for a feedback `transcript` over 5,000 characters repeats the rejected
text in `detail[].input` (TAL `test_no_store_covers_successes_but_not_errors`).

**Access.** `/study/{id}/audio`, `/study/{id}/pronunciation/*`,
`/study/{id}/spoken/*`, the export with recordings and the recordings erase call
`app/pronunciation.py:require_loopback` with no Compose gateway exception (TAL
`test_audio_routes_refuse_a_non_loopback_peer`). The API cannot verify a direct
connection: a local proxy that connects over loopback, sends a loopback `Host`
and strips forwarding headers passes the check. Keep these routes off proxies.

## Operational limits and cost

| Limit | Value (code) | When exceeded (test) |
| --- | --- | --- |
| Recording size and type | 512 KiB; WebM, Ogg, WAV, MPEG or MP4 (`app/pronunciation.py:MAX_BYTES`, `MEDIA_TYPES`) | `413` / `415` (TAL `test_spoken_upload_limits`) |
| Recording consent and body | `Recording-Consent: true`, non-empty body (`app/main.py:upload_spoken_recording`, `receive_recording`) | `422` (same test) |
| Polly attempts | 20 per worker per rolling hour (reset by a restart), failures included, cache hits free, shared by listening and pronunciation (`app/listening.py:SYNTHESIS_ATTEMPTS_PER_HOUR`) | `429` (TAL `test_hourly_budget_is_shared_and_cache_hits_are_free`, `test_failed_synthesis_counts_against_the_budget`) |
| Polly call | 3 s connect, 5 s read, one attempt, `audio/mpeg` of 1 byte to 512 KiB (`app/listening.py:synthesize`) | `503`, nothing cached (TAL `test_failed_synthesis_falls_back_to_the_transcript`) |
| Polly text | 1 to 1,000 characters (`app/schemas.py:MAX_LISTENING_CHARS`) | No synthesis: the card is not eligible |
| Machine transcript | 1 to 5,000 characters of valid text (`app/interviews.py:PrivateText`) | `503` (TAL `test_transcription_failure_falls_back_to_typed_text`) |

**Cost.** Polly is the only audio feature here that can incur charges: at most
20 calls of up to 1,000 characters per worker per rolling hour, times workers
and restarts. AWS credentials are used only on a cache miss; a cache hit creates
no AWS client (TAL `test_polly_cache_is_bounded_and_outlives_card_deletion`).
Grant only `polly:SynthesizeSpeech`, set an AWS Budgets alert, and give any
transcriber you add its own timeout and quota.

## Failures and the text-only path

Defaults need no cloud credentials: `GENERATOR_PROVIDER=mock`, `POLLY_ENABLED=false`
(`app/config.py:Settings`) and no transcriber (`app/spoken.py:get_transcriber`).
After a Polly `503` or `429`, `POST /study/{id}/reveal` returns the transcript;
after a transcription `503`, type it for `POST /study/{id}/spoken/feedback`;
without a microphone, send `"microphone_available": false` to `.../pronunciation/compare`.
TAL `test_text_learning_works_without_audio_or_cloud_credentials` uploads no clip.

## Concurrency and multi-worker limits

- Replay, export and transcription use only the serving worker's copy of a clip.
- A clip deletion, recordings erase, rotating edit or card-deleting endpoint removes affected clips only on the worker that runs it. Other workers keep their copies in RAM until expiry, eviction or restart, but every recheck starting after the commit refuses them (TAL `test_change_in_another_worker_leaves_its_bytes`, `test_deletion_endpoints_handle_linked_cards_and_clips_per_endpoint`, `test_card_edit_rotates_only_the_documented_revisions`). For operations already in progress, see the [consistency model](SPOKEN_DRILLS.md#consistency-model).
- A new take rotates no revision and replaces the clip only on the worker that receives it. Another worker holding the previous take can keep replaying, exporting and transcribing it with that take's `ETag` (TAL `test_worker_with_an_older_take_keeps_serving_it`).
- An `ETag` covers only the clip bytes, not the media type: `If-Match` with an earlier take's `ETag` authorizes sending a later take with identical bytes, whatever its media type (TAL `test_etag_covers_only_the_clip_bytes`).
- Run a single worker for the private demo.

## Accessibility

API text alternatives: `POST /study/{id}/reveal` for listening transcripts,
typed text for feedback and compare, machine transcripts marked `needs_review`
with `check_terms`. UI audit (`app/static/ui/`), no UI changes:

| Area | Status | Evidence |
| --- | --- | --- |
| Listening transcript | Available | Reveal button and `Space`; answer panel with `aria-live="polite"` (`views.js`) |
| Study shortcuts | Available | `Space`, `0`–`5` and `Esc` are ignored while a field has focus; `Ctrl`/`Cmd`+`K` stays active (`app.js`, `keydown`) |
| Reference audio | Available | Native `<button>` and `<audio controls>`; errors with `role="alert"` (`views.js`) |
| Audio loading state | Partial | Disabled button labelled "Sintetizando audio…"; no live-region announcement |
| Recording controls, status and transcripts | Missing | `api.js` calls no recording, compare, spoken or transcription route |

Pending UI work for #24 criterion 2 (needs Angel's approval): recording indicator
with a live region, keyboard record/stop/replay/delete, consent step, announced
loading state and a transcript field per drill.
