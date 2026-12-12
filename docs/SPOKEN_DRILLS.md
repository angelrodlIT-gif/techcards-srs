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
   replay and `DELETE /recording` to discard it. Recordings use the temporary
   pronunciation store described in
   [Personal data controls](PERSONAL_DATA.md#temporary-pronunciation-recordings):
   one current clip per card, kept in memory for up to one hour. A spoken
   recording replaces the card's pronunciation clip, and vice versa.
2. **Transcribe (optional).** Send `POST /transcribe` with the header
   `Transcription-Opt-In: true` on every request. Without it, the API returns
   `422` and sends no audio anywhere. The response contains the machine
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
