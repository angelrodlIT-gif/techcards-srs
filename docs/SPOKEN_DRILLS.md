# Spoken technical drills and STAR answers

Practice explaining VPC, subnetting, DNS and the TCP handshake aloud, and
telling STAR stories. Drills run on `interview_phrase` and `behavioral` cards.
Create them from the built-in templates (`net-vpc`, `net-subnetting`,
`net-dns`, `net-tcp-handshake`, `star-troubleshooting`, `star-collaboration`)
with `POST /templates/{template_id}/cards`.

All routes live under `/study/{card_id}/spoken` and run the loopback check,
like pronunciation practice (see its
[limits](AUDIO_PRIVACY.md#access-controls)). They return `409` for other card
kinds.

1. **Record and replay.** With the learner's consent, send the audio bytes to
   `POST /recording` with `Recording-Consent: true` and an audio content type
   (WebM, Ogg, WAV, MPEG, or MP4, up to 512 KiB). Use `GET /recording` to
   replay and `DELETE /recording` to discard it. Upload and replay responses
   include an `ETag`, the SHA-256 of the exact clip bytes. Recordings are kept
   in memory for up to one hour, as described in
   [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).
2. **Transcribe (optional).** Replaying the clip first is recommended; the
   server does not check that it happened. Send `POST /transcribe` with the
   header `Transcription-Opt-In: true` and `If-Match` set to the `ETag` from
   a replay or from the upload. The opt-in applies only to that request and
   to the clip whose `ETag` matches in the serving worker. Without the opt-in
   header, the API returns `422`. Without `If-Match`, it returns `428`. If the
   clip was replaced since (for example, from another tab), it returns `412`;
   replay the new clip and try again. In all of these cases no audio is sent
   anywhere. Only the spoken clip is ever sent, never the card's pronunciation
   clip. The response contains the machine `transcript` and `check_terms`.
   These are reference acronyms or STAR parts missing from the transcript.
   Speech recognition often mishears them. The transcript is not stored.
3. **Correct the text.** Edit the transcript, or type it from scratch if you
   skipped recording or transcription, or if transcription failed (`503`).
4. **Get feedback.** Send `POST /feedback` with the corrected `transcript` and
   `"transcript_reviewed": true`. Without it, the API returns `422`. The API
   applies the offline [interview rubric](INTERVIEWS.md) to that text only. It
   stores nothing and calls no remote service.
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
  which is stored in the database. `PUT /cards/{id}` rotates that revision,
  in the same transaction as the edit, only when it changes the card's front,
  back, kind or deck. An edit that changes none of them (for example only
  `explanation`, `accepted_answers` or `source_label`) keeps the current clip
  available for replay, transcription and export. The pronunciation revision
  rotates only on a change to the back, kind or deck, so a change to the front
  alone keeps the pronunciation clip (see
  [Card edits](AUDIO_PRIVACY.md#card-edits)). `DELETE /recording` and
  `DELETE /personal-data/recordings/{card_id}` also rotate it. Deleting the
  card removes the row.
- An upload that started before such a change is rejected with `409`; record
  again. The edit's cleanup removes only the previous revision's clip, so an
  upload accepted after the edit is never deleted.

## Consistency model

The API never holds a database transaction or lock while a clip is replayed,
exported or sent to a transcriber, on SQLite or on PostgreSQL. Instead, every
use of a clip rereads the card row in its own short transaction (a *recheck*)
and uses the clip only if the row still exists with the same spoken revision.
A missing row returns `404 Card not found`; a changed revision returns
`404 Recording not found`. Because the recheck reads the database, it sees changes
committed by any worker process and by writes that bypass the API (raw SQL),
even when that writer could not remove this worker's cached copy.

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
  shows the copied bytes were cached under the current revision. An upload
  keeps the revision, so a take replaced after the copy is not detected (see
  [Audio privacy and limits](AUDIO_PRIVACY.md#several-workers-and-replaced-takes)).
  A deletion, or an edit that rotates the clip's revision (see
  [above](#spoken-clips-pronunciation-clips-and-card-edits)), committed before
  the recheck, in any worker, makes the replay return `404` without the bytes
  (a request that arrives after a kind change that makes the card ineligible
  gets `409`). That includes a change committed after the clip was copied.
- **Transcription.** The API checks `If-Match` against the cached clip and
  passes a `before_send` callback to the transcriber. The adapter builds its
  request, then calls `before_send` right before it writes the first byte of
  audio. The callback rechecks the card row for the clip captured before
  the `If-Match` check; it does not reread the store, so a new take uploaded
  in between is not detected and the earlier take can be sent. A revision
  rotation or deletion committed before that recheck returns `404`, and
  nothing is sent. A call that has started cannot be recalled. If such an edit
  or a deletion commits while the transcriber runs,
  the provider may already have received the audio. When the call returns,
  the API rechecks again, discards the transcript and returns `409`; the text
  is never returned or stored. The API also discards the result (`503`) of an
  adapter that never calls `before_send`.
- **Personal-data export.** With `include_recordings=true`, the tables come
  from a snapshot, but clips are captured only when the response is sent.
  Each clip is then rechecked against a fresh read of its card row, and a
  clip whose revision was rotated or whose card was deleted after the
  snapshot, in any worker, is left out. See [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).
- **Erase.** `DELETE /recording` and `DELETE /personal-data/recordings/{card_id}`
  serve no audio. They rotate the spoken revision, so every later recheck in
  any worker fails for copies cached under the old revision. The personal-data
  erase rotates it even when the serving worker holds no clip.
- **Paths that never send audio.** Feedback uses only the reviewed text.
  Eviction and expiry only drop clips. Card edits rotate a revision only
  when they change the fields listed
  [above](#spoken-clips-pronunciation-clips-and-card-edits), card deletions
  remove the row, each in its own transaction, and source deletion
  only sets `cards.source_id` to `NULL`, which keeps the drill and its clip.
- **Writes never wait for a clip in use.** Since no lock is held while a clip
  is used, an edit or deletion of the card being transcribed commits at once.
  So do writes to other cards and writes that cascade to card rows, such as
  deleting a source, whose foreign key sets `cards.source_id` to `NULL`. A
  slow provider can never make a write wait behind SQLite's database-wide
  write lock or PostgreSQL's personal-data write lock, hit SQLite's busy
  timeout or need a bounded wait.

This is a deliberate trade-off. Locking the card for the whole provider call
would close the window in which a deletion can commit while audio is in
flight, but writes would then wait on a remote service. Instead, the window is
limited to a call that already started, and its result is discarded.

### Residual window

Without a lock, a short window remains between the final recheck and the
first byte written. A change that commits inside it is not seen:

- **Replay.** The window runs from the end of the recheck to the moment the
  server writes the response. Only the event loop's own scheduling sits in
  between, with no database or network work. The replay is then ordered
  before the change, as for any read that finished before a write.
- **Transcription.** The window runs from the end of `before_send` to the
  adapter's first socket write, which should be the next step. The provider
  may receive the audio. The API still discards the transcript and returns
  `409`.
- **Personal-data export.** The window runs from the end of each clip's
  recheck to the moment the server writes the response. The rechecks of the
  remaining clips and a join of the already-encoded entries run in it, with
  no network work. The export is then ordered before the change.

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
  worker still holds is refused by every recheck that starts after the
  revision changes, but its bytes stay in that worker's memory until they
  expire (one hour), are evicted or the process stops.
- An upload keeps the revision and replaces the clip only in the worker that
  received it. Another worker that holds an earlier take keeps serving it
  (with its own `ETag`); see
  [Audio privacy and limits](AUDIO_PRIVACY.md#several-workers-and-replaced-takes).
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
service. Feedback stays offline in every case. See
[Audio privacy and limits](AUDIO_PRIVACY.md) for retention, access checks,
quotas and who can read a transcript saved with `save_error_draft`.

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
