# Spoken technical drills and STAR answers

Practice explaining VPC, subnetting, DNS and the TCP handshake aloud, and
telling STAR stories. Drills run on `interview_phrase` and `behavioral` cards.
Create them from the built-in templates (`net-vpc`, `net-subnetting`,
`net-dns`, `net-tcp-handshake`, `star-troubleshooting`, `star-collaboration`)
with `POST /templates/{template_id}/cards`.

All routes live under `/study/{card_id}/spoken` and require a direct loopback
connection, like pronunciation practice. They return `409` for other card
kinds.

1. **Record and replay.** With the learner's consent, send the audio bytes to
   `POST /recording` with `Recording-Consent: true` and an audio content type
   (WebM, Ogg, WAV, MPEG, or MP4, up to 512 KiB). Use `GET /recording` to
   replay and `DELETE /recording` to discard it. Upload and replay responses
   include an `ETag`, the SHA-256 of the exact clip bytes. Recordings are kept
   in memory for up to one hour, as described in
   [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).
2. **Transcribe (optional).** Replay the clip first. Then send
   `POST /transcribe` with the header `Transcription-Opt-In: true` and
   `If-Match` set to the `ETag` from that replay (or from the upload). The
   opt-in applies only to that request and that clip. Without the opt-in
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
  which is stored in the database. Editing the card's front, back, kind or
  deck rotates that revision in the same transaction as the edit. Other edits,
  such as the explanation, keep the current clip. `DELETE /recording` and
  `DELETE /personal-data/recordings/{card_id}` also rotate it. Deleting the
  card removes the row.
- An upload that started before such a change is rejected with `409`; record
  again. The edit's cleanup removes only the previous revision's clip, so an
  upload accepted after the edit is never deleted.

## Consistency model

The API never holds a database transaction or lock while a clip is replayed
or sent to a transcriber, on SQLite or on PostgreSQL. Instead, every use of a
clip rereads the card row in its own short transaction (a *recheck*) and uses
the clip only if the row still exists with the same spoken revision. A missing
row returns `404 Card not found`; a changed revision returns
`404 Recording not found`. Because the recheck reads the database, it sees
changes committed by any worker process and by writes that bypass the API
(raw SQL), even when that writer could not remove this worker's cached copy.

- **Replay.** The recheck runs when the response is sent, not when the
  endpoint returns, and the clip is read from memory only after it. An edit
  or deletion committed before the recheck makes the replay return `404`.
  The body is handed to the server right after the recheck, with no further
  database work in between. A change that commits after the recheck is
  ordered after the replay, as for any read that finished before a write.
- **Transcription.** The API checks `If-Match` against the cached clip, then
  rechecks the card row as the last step before it hands the bytes to the
  transcriber. A change committed before that recheck returns `404`, and
  nothing is sent. A call that has started cannot be recalled. If the card is
  edited or deleted while the transcriber runs, the provider may already have
  received the audio. When the call returns, the API rechecks again, discards
  the transcript and returns `409`; the text is never returned or stored.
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

Limits:

- Recordings live in the memory of the worker that received them, so replay
  across requests needs requests to reach that worker. A copy that another
  worker still holds is never served after the revision changes and expires
  on its own (one hour) or is evicted.
- The rechecks compare revisions only. A raw SQL write that changes a drill's
  text without rotating `spoken_revision` is not detected; edit cards through
  the API.

## Transcription providers

Transcription is disabled by default. `POST /transcribe` returns `503` until a
deployment provides a transcriber, so local and text-only study needs no
credentials. No hosted provider ships with this repository. To add one,
implement the `app.spoken.Transcriber` protocol (`name` and
`transcribe(media_type, audio) -> str`). Then register it by overriding the
`app.spoken.get_transcriber` dependency. Raise
`app.spoken.TranscriptionUnavailable` on failure. The API then returns `503`
and the learner types the transcript instead. Empty or invalid text from the
provider is treated the same way.

A provider should bound each network call with a timeout. A remote provider
receives the recording bytes, so use it only for audio you may send to that
service. Feedback stays offline in every case.

## Schema

Alembic revision `0010` adds the `cards.spoken_revision` column. Run
`uv run alembic upgrade head` before starting the API. The column is
`NOT NULL`, and every card gets its own random revision:

- the migration backfills existing cards, one random value per row;
- the application sets one on every card it creates;
- the database sets one on every row inserted without a value, including raw
  SQL that reuses the ID of a deleted card. On PostgreSQL this is a volatile
  column default. On SQLite, which cannot add a column with such a default, the
  placeholder default `0` is replaced by a trigger in the same statement.

A deleted card has no row, so it never matches a cached clip. A card
re-created with the same ID has a different revision, so it never matches the
old card's clip either.
