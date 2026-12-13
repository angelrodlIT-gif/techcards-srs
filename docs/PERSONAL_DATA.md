# Personal data controls

Use these endpoints on the local API with a trusted client. An export contains
private text. Store it with the same access controls as a database backup.

- `GET /personal-data/export` downloads a consistent JSON snapshot of decks,
  cards, reviews, error logs and sources. It excludes audio, credentials and
  service configuration. Use a database backup for restoration.
- `DELETE /personal-data/{collection}/{id}` accepts a row ID from the snapshot.
  A deck removes its linked cards. A source or error log removes cards with
  verified approval provenance. Removing a card removes its reviews and the
  serving worker's current recordings (rechecks starting after the commit
  refuse copies on other workers). A missing row returns 404.
- `POST /personal-data/retention` deletes matching rows immediately. Send
  `collection` as `reviews` or `error_logs` and `before` as an ISO 8601
  timestamp with a timezone. The cutoff is exclusive. Error logs without a
  known creation date require individual deletion. Retention uses the same
  derivative deletion rules as individual personal-data deletion.

## Save an export on the host

Run from the repository root. This command works with a host API and through
the default Compose port for the JSON export without audio.

```bash
python3 scripts/save_private_export.py --format-version 1 techcards-personal-data-v1.json \
  curl --fail --silent --show-error http://127.0.0.1:8000/personal-data/export
```

Save exports in a directory you own where group and other users cannot
write, such as a directory created with `mkdir -m 700`. If the repository
directory does not meet this requirement, give the helper an output path
in a directory that does.

The helper writes to a private temporary file beside the destination. It
checks the requested JSON format, then atomically publishes a mode `0600`
file. A failed download or invalid response leaves the previous export in
place.

## SQLite upgrade and restoration

Take a database backup before upgrading to 0007. Stop old application processes
during the upgrade. SQLite allocates IDs above the highest known ID or
historical foreign-key reference. PostgreSQL already uses sequences. Saved IDs
are safe within the database history that produced them. Discard saved selectors
from before 0007 and after a point-in-time restore or database replacement.

Pre-0007 SQLite could reuse an ID and leave an orphaned or misattributed
relationship. Migration 0007 preserves all rows, keeps the original references
in the exported `legacy_deck_id` and `legacy_card_id` fields, and clears the
unverified active links. A deck or card deletion cannot cascade along those
historical references. Review the references manually. Use the card update
endpoint to assign a deck once you verify the association.

## Downgrade

Downgrade to 0006 is rejected before schema changes if it would discard source
provenance, error creation dates or historical references. It also rejects
cards or reviews without their required parent. On SQLite, it rejects any
cards, reviews or error-to-card links because upgrading again would detach
their relationships. To return to 0006 in those cases, restore the pre-0007
backup. Keep a backup of the current database if you need its newer data.

### Offline migration SQL

Generate SQL for the target engine by setting `DATABASE_URL` and running
`uv run alembic upgrade 0006:0007 --sql` or
`uv run alembic downgrade 0007:0006 --sql`. Run the full script in a dedicated
connection with no open transaction, using a client that stops on the first
SQL error. The script runs the downgrade checks against the target data before
changing any application tables. If a check fails, close the connection and
follow the pre-0007 backup instructions above.

## Lock order

PostgreSQL takes transaction advisory lock 1626040207 before reading or
locking rows for related writes. SQLite uses BEGIN IMMEDIATE at the same
boundary. Deck, card, draft mutations, personal deletion and retention share that order. A
PostgreSQL review or recording write locks one card and acquires no deck or
error-log locks. Export uses a read
snapshot across all included collections. Generation releases its connection
for the outbound call, then checks that the deck still has the same identity
without taking a write lock. Approval takes the write lock before inserting
the receipt and checking that the draft still matches the deck.

## Temporary pronunciation recordings

A card can hold one current pronunciation clip and, separately, one current
[spoken drill](SPOKEN_DRILLS.md) clip. The two kinds use separate in-memory
stores, each with its own 32-clip limit per worker, so recording, replaying,
deleting or evicting one never touches the other. The controls below cover
both.

For a JSON export with audio, call
`GET /personal-data/export?include_recordings=true` directly over loopback.
The response uses format version 2 and adds `data.recordings`. Each entry
contains the card ID, media type and base64-encoded audio bytes. Spoken drill
clips also carry `"kind": "spoken"`; pronunciation entries have no `kind`
field. Card revisions themselves are not exported. The regular version 1
export keeps its existing coverage. Successful (`200`) audio exports use
`Cache-Control: no-store`; error responses can lack it.

The tables come from one consistent snapshot. Clips are not read with it.
When the response is sent, the API copies each candidate clip from the serving
process's memory and encodes it, then rereads every card row in a fresh, short
read and keeps a clip only if its card still exists with the same revision.
Each clip uses the same check as its replay: `current_pronunciation_clip` for
pronunciation clips and `current_spoken_clip` (also used by transcription) for
spoken clips. Revisions are never `NULL` and never reused, so a card deleted
and re-created with the same ID, even by raw SQL, never matches a clip cached
for the deleted card. A clip whose
card was deleted, or whose revision was rotated, after the snapshot and before
that clip's recheck, in any worker, is left out, even though the card itself
can still appear in the snapshot's `cards` table. The
snapshot transaction ends before the response is sent, and no lock is held
while the body is built. A short window remains between those rereads and the
first byte: only the remaining rereads and a join of the already-encoded
entries run in it. A change that commits inside it is not reflected in the
clips already rechecked. Rechecks run per clip, so if a change that rotates
both revisions of a card commits between the rechecks of its two clips, the
export can include the pronunciation clip and omit the spoken one.

Delete the current clips with `DELETE /personal-data/recordings/{card_id}`
over loopback. This rotates both card revisions and removes the serving
worker's pronunciation and spoken drill clips of that card. Rechecks that start
after the commit, in any worker, refuse copies held by other workers, but those
copies stay in memory until expiry, eviction or restart (see
[Audio privacy](AUDIO_PRIVACY.md#concurrency-and-multi-worker-limits)). The
card and its reviews are preserved. If the card exists and the serving worker
holds neither clip, the API still rotates both revisions and then returns 404
(a missing card also returns 404). Deleting the card or its linked rows via
`DELETE /cards/{id}`, `DELETE /decks/{id}`,
`DELETE /personal-data/{cards,decks,sources,error_logs}/{id}`,
`DELETE /errors/{id}?delete_card=true`, or `POST /personal-data/retention`
(`error_logs`) removes the card row and the serving worker's clips, so rechecks
that start after the commit in any worker match neither clip (other workers
keep their copies until expiry, eviction or restart). By contrast,
`DELETE /sources/{id}` only sets `cards.source_id` to `NULL` and plain
`DELETE /errors/{id}` removes only the error log; both keep the card and its
clips. Changing the card's pronunciation reference, deck or kind rotates both
revisions; changing only its front rotates the spoken one; other edits rotate
neither.

With Docker Compose, run these commands from the project directory. The
published host port forwards connections into the container, where the API
sees a non-loopback peer and returns 403. Run the request from inside the
`api` service to reach its loopback interface. The export file is written
on the host.

```bash
python3 scripts/save_private_export.py --format-version 2 techcards-personal-data-v2.json \
  docker compose exec -T api python -c '
import sys
from urllib.request import urlopen

with urlopen("http://127.0.0.1:8000/personal-data/export?include_recordings=true") as response:
    sys.stdout.buffer.write(response.read())
'
```

For an API running directly on the host, request the audio export over
loopback with the same helper.

```bash
python3 scripts/save_private_export.py --format-version 2 techcards-personal-data-v2.json \
  curl --fail --silent --show-error \
  'http://127.0.0.1:8000/personal-data/export?include_recordings=true'
```

Set `card_id` to the entry's `card_id` from `data.recordings`. The command
prints 204 on success.

```bash
card_id=1
docker compose exec -T api python -c '
import sys
from urllib.request import Request, urlopen

card_id = int(sys.argv[1])
url = f"http://127.0.0.1:8000/personal-data/recordings/{card_id}"
with urlopen(Request(url, method="DELETE")) as response:
    print(response.status)
' "$card_id"
```

The loopback check rejects forwarding headers, including `Forwarded`,
`X-Forwarded-*`, `Via`, and known client-IP headers. A local proxy that
connects over loopback, sends a loopback `Host` and strips all such headers is
indistinguishable from a direct local client.
Keep these routes off reverse proxies.

The in-memory store expires clips after one hour, evicts older clips at
capacity, and clears them on process shutdown. Backups restore the database
only. Save the audio export before expiry if you need a portable copy. Decode
`audio_base64` to recover the original bytes.

## Historical derivatives

Reconstructing unverified historical provenance remains open in issue #31.
Treat `source_label` and detached `legacy_card_id` values as clues for manual
review. They can match labels or numeric IDs reused by unrelated records.
Automatic deletion follows the verified `source_id` and active error-log
`card_id` links. If you can confirm a historical derivative from an independent
record, delete the card by its current exported ID (`DELETE /cards/{id}` or
`DELETE /personal-data/cards/{id}`) to remove its linked reviews and the
serving worker's recordings (rechecks starting after the commit refuse copies
on other workers). Use the exported review IDs for independently verified
detached reviews.
