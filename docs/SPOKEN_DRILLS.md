# Spoken technical drills and STAR answers

Practice explaining VPC, subnetting, DNS and the TCP handshake aloud, and
telling STAR stories. Drills run on `interview_phrase` and `behavioral` cards.
Create them from the built-in templates (`net-vpc`, `net-subnetting`,
`net-dns`, `net-tcp-handshake`, `star-troubleshooting`, `star-collaboration`)
with `POST /templates/{template_id}/cards`.

All routes live under `/study/{card_id}/spoken` and run the loopback check
(like pronunciation practice; see [Audio privacy](AUDIO_PRIVACY.md) for the
proxy limit). They return `409` for other card kinds.

1. **Record and replay.** With the learner's consent, send the audio bytes to
   `POST /recording` with `Recording-Consent: true` and an audio content type
   (WebM, Ogg, WAV, MPEG, or MP4, up to 512 KiB). Use `GET /recording` to
   replay and `DELETE /recording` to discard it. Upload and replay responses
   include an `ETag`, the SHA-256 of the clip bytes only: two takes with
   identical bytes share it, whatever their media type. Recordings are kept
   in memory for up to one hour, as described in
   [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).
2. **Transcribe (optional).** Replay the clip first. Then send
   `POST /transcribe` with the header `Transcription-Opt-In: true` and
   `If-Match` set to the `ETag` from that replay (or from the upload). The
   opt-in applies only to that request. Without the opt-in header, the API
   returns `422`. With the default configuration (no transcriber), the route
   returns `503` before looking up any clip
   (`tests/test_audio_limits.py:test_text_learning_works_without_audio_or_cloud_credentials`).
   Once a transcriber is configured, if the serving worker holds no current
   clip, it returns `404`; otherwise, without `If-Match`, it returns `428`. If
   the take that the serving worker holds when the API compares `If-Match` has
   other bytes (for example, another tab uploaded a new take to it), it returns
   `412`; replay the new clip and try again. A new take with identical bytes
   passes the comparison and is sent with its own media type. In all of these
   `4xx` cases no audio is sent anywhere. The comparison uses only that
   worker's take at that moment, so an older take can still be sent when the
   new one went to another worker or arrived after the comparison. Only the
   spoken clip is ever sent, never the card's pronunciation clip. The response
   contains the machine `transcript` and `check_terms`. These are reference
   acronyms or STAR parts missing from the transcript. Speech recognition often
   mishears them. The transcript is not stored.
3. **Correct the text.** Edit the transcript, or type it from scratch if you
   skipped recording or transcription, or if transcription failed (`503`).
4. **Get feedback.** Send `POST /feedback` with the corrected `transcript` and
   `"transcript_reviewed": true`. Without it, the API returns `422`. The API
   applies the offline [interview rubric](INTERVIEWS.md) to that text only. It
   calls no remote service and, without step 5, stores nothing.
5. **Log a mistake (optional).** Add `"save_error_draft": true` and
   `"consent": true` to also create a draft error log, as
   `POST /errors/suggest` does. The response includes `error_suggestion`.
   Review and approve it with `POST /errors/{id}/approve`. See the
   [error log](STUDY_LOOP.md#error-log--interview-remediation-loop-errors).
   The draft has the same local PostgreSQL requirement as `/errors/suggest`.
6. Grade the card with `POST /study/{card_id}/grade`.

## Spoken clips, pronunciation clips and card edits

- Each card holds at most one current spoken clip, separate from its
  pronunciation clip. The two kinds live in separate stores with independent
  32-clip limits per worker. Recording, replaying, deleting or evicting a
  spoken clip never reads, replaces, deletes or evicts a pronunciation clip,
  and vice versa.
- Spoken clips are cached under the card ID and the card's spoken revision,
  which is stored in the database. Editing the card's front, back, kind or
  deck rotates that revision in the same transaction as the edit. Other edits,
  such as the explanation, keep the current clip. `DELETE /recording` and
  `DELETE /personal-data/recordings/{card_id}` also rotate it. Endpoints that
  delete the card (`DELETE /cards/{id}`, `DELETE /decks/{id}`,
  `DELETE /errors/{id}?delete_card=true`,
  `DELETE /personal-data/{cards,decks,sources,error_logs}/{id}`, and
  `POST /personal-data/retention` for `error_logs`) remove the row and the
  serving worker's clips, while `DELETE /sources/{id}` and plain
  `DELETE /errors/{id}` keep the card and its clips.
- A valid upload is rejected with `409` when a change that rotates the spoken
  revision commits after the upload first reads the card and before it stores
  the clip; record again. The edit's cleanup removes only the previous
  revision's clip, so an upload accepted after the edit is never deleted.

## Consistency model

The API never holds a database transaction or lock while a clip is replayed,
exported or sent to a transcriber, on SQLite or on PostgreSQL. Instead, every
use of a clip rereads the card row in its own short transaction (a *recheck*)
and uses the clip only if the row still exists with the same spoken revision.
For replay and `before_send`, a missing row returns `404 Card not found` and
a changed revision `404 Recording not found`; the export leaves the clip out,
and the recheck after the provider returns answers `409`. Because the recheck
reads the database, it sees changes committed by any worker process and by
writes that bypass the API (raw SQL), even when that writer could not remove
this worker's cached copy.

- **One check for every path.** Replay, transcription (before the first
  byte and after the provider returns) and the personal-data export all run
  the same recheck, `app.spoken.current_spoken_clip`. Each runs it as the last
  step before the audio leaves the process. Pronunciation replay and the
  export of pronunciation clips follow the same pattern with
  `app.pronunciation.current_pronunciation_clip`, which compares the
  pronunciation revision. A `NULL` revision never matches (`same_revision`),
  and both revision columns are `NOT NULL`.
- **Replay** (spoken and pronunciation). Nothing is read when the endpoint returns. When the response
  is sent, the API first copies the clip from memory and then rechecks the
  card row, as the last step before the first byte goes out. Clips are cached
  under the revision, so a revision that is still current after the copy
  proves the copied bytes belong to the current revision, not that they are
  the newest take. A deletion, or an edit that rotates the clip's revision,
  that commits in any worker after the route reads the card and before the
  recheck makes the replay return `404` without the bytes, including a change
  committed after the clip was copied.
- **Transcription.** The API checks `If-Match` against the cached clip and
  passes a `before_send` callback to the transcriber. The adapter builds its
  request, then calls `before_send` right before it writes the first byte of
  audio. The callback rechecks the card row for the clip captured before the
  `If-Match` comparison; it does not reread the store. A deletion, or an edit
  that rotates the spoken revision, that commits after the route reads the
  card and before that recheck returns `404`, and nothing is sent. A call that
  has started cannot be recalled. If such a change commits after
  `before_send`, the provider may already have received the audio. If it
  commits before the recheck that runs after the provider returns a valid
  transcript, the API discards the transcript and returns `409` without
  returning or storing it; a provider failure or invalid text returns `503`
  before that recheck. A change that commits after that recheck, or an edit
  that keeps the revision, does not prevent a `200` with the transcript. The
  API also discards the result (`503`) of an adapter that never calls
  `before_send`.
- **Personal-data export.** With `include_recordings=true`, the tables come
  from a snapshot, but clips are captured only when the response is sent.
  Each clip is then rechecked against a fresh read of its card row, and a
  clip whose card was deleted, or whose revision was rotated, after the
  snapshot and before that clip's recheck, in any worker, is left out. See
  [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).
- **Erase.** `DELETE /recording` and `DELETE /personal-data/recordings/{card_id}`
  serve no audio. They rotate the spoken revision (the personal-data endpoint
  also rotates the pronunciation revision), remove the serving worker's copy,
  and cause every recheck that starts after the commit in any worker to refuse
  copies cached under the old revision (other workers keep their bytes until
  expiry, eviction or restart). When the card exists and the serving worker
  holds neither clip, `DELETE /personal-data/recordings/{card_id}` still
  rotates both revisions and returns `404`.
- **Paths that never send audio.** Feedback uses only the reviewed text.
  Eviction and expiry only drop clips. Card edits that rotate the revision and
  endpoints that delete cards (`DELETE /cards/{id}`, `DELETE /decks/{id}`,
  `DELETE /errors/{id}?delete_card=true`,
  `DELETE /personal-data/{cards,decks,sources,error_logs}/{id}`, and
  `POST /personal-data/retention` for `error_logs`) commit in their own
  transaction, remove the deleted cards' clips on the serving worker, and cause
  rechecks starting after the commit in any worker to refuse copies on other
  workers (other card edits leave the revisions unchanged). By contrast,
  `DELETE /sources/{id}` only sets `cards.source_id` to `NULL`, and plain
  `DELETE /errors/{id}` (without `delete_card=true`) removes only the error
  log; both keep the drill and its clips on every worker that holds them
  (`tests/test_audio_limits.py:test_deletion_endpoints_handle_linked_cards_and_clips_per_endpoint`).
- **Writes never wait for a clip in use.** Since no lock is held while a clip
  is used, an edit or deletion of the card being transcribed commits at once.
  So do writes to other cards and writes that cascade to card rows, such as
  `DELETE /sources/{id}` (whose foreign key sets `cards.source_id` to `NULL`)
  or `DELETE /personal-data/sources/{id}` (which deletes linked cards). A
  slow provider can never make a write wait behind SQLite's database-wide
  write lock or PostgreSQL's personal-data write lock, hit SQLite's busy
  timeout or need a bounded wait.

This is a deliberate trade-off. Locking the card for the whole provider call
would close the window in which a deletion can commit while audio is in
flight, but writes would then wait on a remote service. Instead, the window is
limited to a call that already started. After a deletion or a rotating edit,
its result is discarded if the change commits before the recheck that runs
after the provider returns; a change that commits after that recheck and
before the response is sent still lets the API return the transcript (`200`).

### Residual window

Without a lock, a short window remains between the final recheck and the
first byte written. A change that commits inside it is not seen:

- **Replay.** The window runs from the end of the recheck to the moment the
  server writes the response. Only the event loop's own scheduling sits in
  between, with no database or network work. The replay is then ordered
  before the change, as for any read that finished before a write.
- **Transcription.** The window runs from the end of `before_send` to the
  adapter's first socket write, which should be the next step. The provider
  may receive the audio. For a deletion or a rotating edit, the recheck after
  the provider returns still discards a valid transcript and returns `409`; a
  provider failure or invalid text returns `503` first.
- **Personal-data export.** The window runs from the end of each clip's
  recheck to the moment the server writes the response. The rechecks of the
  remaining clips and a join of the already-encoded entries run in it, with
  no network work. Each clip already rechecked is then ordered before the
  change. Rechecks run per clip, so if a change that rotates both revisions of
  a card commits between the rechecks of its two clips, the export can include
  the pronunciation clip and omit the spoken one.

The window is the same on SQLite and PostgreSQL and with one or many
workers. Each recheck is a new read that sees every change committed before
it starts, in any process: PostgreSQL runs it at `READ COMMITTED`, and SQLite
starts a fresh read transaction for it. Closing the window would mean
holding a lock on the card row from the recheck until the bytes are written,
from a `SELECT ... FOR SHARE` on PostgreSQL to a shared lock that blocks
every SQLite writer. A write could then wait on a client or a remote
connection, so the API does not do this.

Limits:

- Recordings live in the memory of the worker that received them, so replay
  across requests needs requests to reach that worker. A copy that another
  worker still holds is refused by rechecks that start after the revision
  changes, and stays in that worker's memory until it expires (one hour), is
  evicted or the process stops.
- The rechecks compare revisions only. A raw SQL write that changes a drill's
  text without rotating `spoken_revision` is not detected; edit cards through
  the API.

## Transcription providers

Transcription is disabled by default. `POST /transcribe` returns `503` until a
deployment provides a transcriber, so local and text-only study needs no
credentials. No hosted provider ships with this repository. To add one,
implement the `app.spoken.Transcriber` protocol (`name` and
`transcribe(media_type, audio, before_send) -> str`). Build the request and
open the connection first. Then call `before_send()` immediately before
writing the audio, and send nothing if it raises; let its exception
propagate. Then register it by overriding the
`app.spoken.get_transcriber` dependency. Raise
`app.spoken.TranscriptionUnavailable` on failure. The API then returns `503`
and the learner types the transcript instead. Empty or invalid text from the
provider is treated the same way.

A provider should bound each network call with a timeout. A remote provider
receives the recording bytes, so use it only for audio you may send to that
service. Feedback stays offline in every case.

## Schema

Alembic revision `0010` adds the `cards.spoken_revision` column and makes
the existing `cards.pronunciation_revision` column `NOT NULL` with the same
per-row random default. Run `uv run alembic upgrade head` before starting the
API. Both columns are `NOT NULL`, and every card gets its own random revisions:

- the migration backfills existing cards, one random value per row (a stored
  pronunciation revision is kept; a legacy `NULL` one is replaced);
- the application sets one on every card it creates;
- the database sets one on every row inserted without a value, including raw
  SQL that reuses the ID of a deleted card. On PostgreSQL this is a volatile
  column default. On SQLite, which cannot add a column with such a default, the
  placeholder default `0` is replaced by a trigger in the same statement, and
  the `NOT NULL` pronunciation column is rebuilt next to the old one and
  renamed over it.

A deleted card has no row, so it never matches a cached clip. A card
re-created with the same ID has different revisions, so it never matches the
old card's clips either, in replay, transcription or export. No revision is
ever `NULL`, so two cards can never match through a shared `NULL`. Downgrading
`0010` keeps the stored pronunciation revisions and makes the column nullable
again.
