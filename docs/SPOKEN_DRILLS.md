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
- A clip is *in use* from the moment replay or transcription rechecks it
  until its bytes have been handed off: for replay, until the response body
  has been passed to the server; for transcription, until the transcriber
  returns. The recheck runs when the replay is actually sent, not when the
  endpoint returns, and replays use `Cache-Control: no-store`. Each request
  first takes the card's lock, then rechecks the card row and its spoken
  revision in the database, and only then reads the clip. A missing card
  returns `404 Card not found`; a changed revision returns
  `404 Recording not found`.
- Writes that delete a card (the card itself, its deck, a personal-data erase,
  retention, or an error log deleted with its card) or rotate its spoken
  revision (an edit, `DELETE /recording`, `DELETE /personal-data/recordings`)
  take the same lock of every affected card before they commit.
- The card lock is an in-process lock. On a SQLite file database it is also a
  POSIX record lock on the card's byte in a lock file next to the database
  (`<database file>.card-locks`, created on first use), so it is shared by
  every worker process on the host. On PostgreSQL, worker processes are
  ordered by the card row instead: replay and transcription hold
  `SELECT ... FOR SHARE` on it while the clip is in use, and a write locks the
  rows of its cards `FOR UPDATE`.
- No write ever waits for a card in use while holding the database write lock
  (SQLite's write transaction, PostgreSQL's personal-data write lock). If a
  card is in use (or, on PostgreSQL, its row is locked by another worker), the
  write rolls back, waits for that card with no database lock held, and starts
  over. Replay and transcription hold no database write lock either. A slow
  transcriber therefore never makes writes to other cards wait or hit
  SQLite's busy timeout.

What this guarantees for a change committed through the API while a clip is
in use:

| Where the change comes from | PostgreSQL | SQLite file database |
| --- | --- | --- |
| Same worker process | Waits until the clip is no longer in use | Waits until the clip is no longer in use |
| Another worker process | Waits: the card row is held `FOR SHARE` | Waits: the card's record lock is held |

In every case, a change that commits before the recheck makes the request
return `404`: nothing is replayed and nothing is sent to the transcriber. A
change that is ordered after the recheck commits only once the bytes are out,
so a deleted or edited card's audio is never replayed or transcribed after
that change commits. "Out" means handed to the ASGI server or returned by the
transcriber: the server may still be writing an already handed-off body to the
client's socket when the change commits.

Limits of these guarantees:

- On SQLite, the lock file orders worker processes on one host that open the
  database through the same path on a local file system, as SQLite itself
  requires for safe locking. Processes on other hosts or network file systems
  are not ordered; do not share a SQLite database that way.
- On SQLite, a write that bypasses the API (raw SQL, another tool) takes no
  card lock, so it is not ordered with a clip already in use. A transcription
  in flight cannot be recalled: if the revision changed when the transcriber
  returns, the API discards the transcript and returns `409`. On PostgreSQL,
  such a write still waits for the row lock.
- Recordings live in the memory of the worker that received them, so replay
  across requests needs requests to reach that worker. The locks only make
  sure no worker serves a superseded clip.

- Waits have time limits. Replay and transcription wait up to 35 seconds for
  the card's lock, which covers a running transcription of the same card. On
  PostgreSQL they also wait up to 5 seconds for the card row. After either
  limit they return `503`; retry. Edits and deletions of a card wait up to
  35 seconds for a replay or transcription of that card, in any worker, to
  finish, then return `503`. On PostgreSQL, each lock such a write then waits
  for under the personal-data write lock (its card rows, for example) is also
  limited to 35 seconds (`lock_timeout`), after which it returns `503`. Other
  writes to that same card row, such as grading it, also wait for the
  transcription on PostgreSQL. Writes to other cards never wait for it. A
  provider must therefore time out its own calls (see below). A copy another
  worker still holds in memory is never served and expires on its own.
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

The card stays in use while the API calls the transcriber, as described
above. A provider must bound each network call with a timeout of 30 seconds or
less and raise `TranscriptionUnavailable` when it expires. A remote provider
receives the recording bytes, so use it only for audio you may send to that
service. Feedback stays offline in every case.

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
