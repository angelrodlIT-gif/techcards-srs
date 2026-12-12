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
   skipped recording or transcription.
4. **Get feedback.** Send `POST /feedback` with the corrected `transcript` and
   `"transcript_reviewed": true`. Without it, the API returns `422`. The API
   applies the offline [interview rubric](INTERVIEWS.md) to that text only. It
   stores nothing.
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
- Spoken clips are bound to the card's spoken revision, which is stored in the
  database. Editing the card's front, back, kind or deck rotates that revision
  in the same transaction as the edit. Other edits, such as the explanation,
  keep the current clip.
- Replay and transcription lock the card row, recheck its spoken revision
  in the database, and only then read the clip. The lock is held until the
  replay response is built, or until the transcriber returns. On PostgreSQL
  this is `SELECT ... FOR SHARE` on the card row. On SQLite, which has no row
  locks, it is `BEGIN IMMEDIATE`, the database write lock. This gives two
  cases, even when the change comes from another worker:
  - **The change commits first.** This covers a card edit, a clip deletion,
    a personal-data erase, or deleting the card (or its deck, source or error
    log). The recheck fails and the API returns `404`. Nothing is replayed
    and nothing is sent to the transcriber.
  - **The change starts after the recheck.** The change waits until the clip
    is no longer in use. A deleted or edited card's audio is therefore never
    replayed or sent after the change commits.

  A copy another worker still holds in memory is never served and expires on
  its own.
- Locks have time limits. If a writer already holds the card, replay and
  transcription wait up to 5 seconds and then return `503`; retry. On SQLite
  the limit is the driver's busy timeout, 5 seconds by default. While a
  transcription runs, edits and deletions of that card wait for it. On
  SQLite, all writes wait, and give up after their own busy timeout. A
  provider must therefore time out its own calls (see below).
- An upload that started before such an edit is rejected with `409`; record
  again. The edit's cleanup only removes the previous revision's clip, so an
  upload accepted after the edit is never deleted.
- `DELETE /recording` also rotates the spoken revision, so the deletion takes
  effect on every worker. It never changes the pronunciation revision.

## Transcription providers

Transcription is disabled by default. `POST /transcribe` returns `503` until a
deployment provides a transcriber, so local and text-only study needs no
credentials. No hosted provider ships with this repository. To add one,
implement the `app.spoken.Transcriber` protocol (`name` and
`transcribe(media_type, audio) -> str`). Then register it by overriding the
`app.spoken.get_transcriber` dependency. Raise
`app.spoken.TranscriptionUnavailable` on failure. The API then returns `503`
and the learner types the transcript instead.

The API keeps the card row locked while it calls the transcriber, as
described above. A provider must bound each network call with a timeout of 30
seconds or less and raise `TranscriptionUnavailable` when it expires. A remote
provider receives the recording bytes, so use it only for audio you may send to
that service. Feedback stays offline in every case.

## Schema

Alembic revision `0010` adds the `cards.spoken_revision` column. Run
`uv run alembic upgrade head` before starting the API. The column is
`NOT NULL`, and every card gets its own random revision:

- the migration backfills existing cards;
- the application sets one on every card it creates;
- the database sets one on every row inserted without a value, including raw
  SQL that reuses the ID of a deleted card. On PostgreSQL this is a volatile
  column default. On SQLite, which cannot add a column with such a default, the
  placeholder default `0` is replaced by a trigger in the same statement.

Clips are cached under the card ID and that revision. A deleted card has no
row, so it never matches. A card re-created with the same ID has a different
revision, so it never matches the old card's clip either.
