# Text-mode mock interviews

Use the local API at `/docs`. Create a session with `POST /interviews` and
choose `cloud_support`, `junior_aws`, or `python_backend`. Optionally pass an
existing, non-discarded `source_id` for a vacancy. Use that vacancy when
answering the role's technical question. Deleting the source clears the link.

1. Submit each answer in order to
   `POST /interviews/{session_id}/turns/{turn_id}/answer` with `answer` and
   `consent: true`. Session and turn IDs are UUIDs.
2. Read the feedback for English clarity, technical accuracy, and STAR
   structure. The offline rubric quotes and corrects a small set of recognized
   claims. A reviewer should check other claims and any unverified outcomes.
   The rubric makes no hiring or CEFR predictions.
3. Record a human decision via the turn's `/review` endpoint with
   `decision` set to `accepted`, `edited`, or `dismissed`. Include `notes`
   for an edit. Review remains available after completion.
4. Call `POST /interviews/{session_id}/complete` after answering all three
   turns. Use `GET /interviews` or `GET /interviews/{session_id}` to resume or
   inspect a session.

The local personal-data export includes sessions, answers, and review notes.
Delete a whole session using `DELETE /interviews/{session_id}` or
`DELETE /personal-data/interview_sessions/{session_id}`. Prior backups retain
their contents. Alembic refuses to downgrade revision `0009` while sessions
exist.

Interview requests require a loopback host and reject forwarded or cross-origin
requests. The shipped Compose file allows the container's default IPv4 bridge
gateway as the peer because the API port is published on host loopback. Keep
that port bound to loopback and the Compose network limited to trusted services.
Outside that topology, leave `INTERVIEW_TRUST_COMPOSE_GATEWAY` disabled.

Interview writes support local SQLite and local psycopg PostgreSQL. PostgreSQL
must use the private logging settings in `compose.yaml`. The API checks them
before persisting interview text.
