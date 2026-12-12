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
   include an `ETag` for the exact clip bytes. Recordings are kept in memory
   for up to one hour, as described in
   [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings).
   Each card holds one current spoken clip, separate from its pronunciation
   clip. On an `interview_phrase` card, recording, replaying or deleting a
   spoken clip never reads, replaces or deletes the pronunciation clip, and
   vice versa.
2. **Transcribe (optional).** Replay the clip first. Then send
   `POST /transcribe` with the header `Transcription-Opt-In: true` and
   `If-Match` set to the `ETag` from that replay (or from the upload). The
   opt-in applies only to that clip. Without the opt-in header, the API returns
   `422`. Without `If-Match`, it returns `428`. If the clip was replaced since
   (for example, from another tab), it returns `412`; replay the new clip and
   try again. In all of these cases no audio is sent anywhere. Only the spoken
   clip is ever sent, never the card's pronunciation clip. The response contains the machine
   `transcript` and `check_terms`. These are reference acronyms or STAR parts
   missing from the transcript. Speech recognition often mishears them. The
   transcript is not stored.
3. **Correct the text.** Edit the transcript, or type it from scratch if you
   skipped recording or transcription.
4. **Get feedback.** Send `POST /feedback` with the corrected `transcript` and
   `"transcript_reviewed": true`. The API applies the offline
   [interview rubric](INTERVIEWS.md) to that text only. It stores nothing.
5. **Log a mistake (optional).** Add `"save_error_draft": true` and
   `"consent": true` to also create a draft error log, as
   `POST /errors/suggest` does. The response includes `error_suggestion`.
   Review and approve it with `POST /errors/{id}/approve`. See the
   [error log](STUDY_LOOP.md#error-log--interview-remediation-loop-errors).
   The draft has the same local PostgreSQL requirement as `/errors/suggest`.
6. Grade the card with `POST /study/{card_id}/grade`.

## Transcription providers

Transcription is disabled by default. `POST /transcribe` returns `503` until a
deployment provides a transcriber, so local and text-only study needs no
credentials. No hosted provider ships with this repository. To add one,
implement the `app.spoken.Transcriber` protocol (`name` and
`transcribe(media_type, audio) -> str`). Then register it by overriding the
`app.spoken.get_transcriber` dependency. Raise
`app.spoken.TranscriptionUnavailable` on failure. The API then returns `503`
and the learner types the transcript instead.

The API releases its database connection before calling the transcriber. A
remote provider receives the recording bytes, so use it only for audio you
may send to that service. Feedback stays offline in every case.
