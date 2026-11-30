#!/usr/bin/env bash
set -euo pipefail

# Isolated verification harness for TechCards SRS.
# Manages dedicated Docker Compose projects (db + migrate + api) on free loopback
# ports with per-run random nonces and ownership labels so verification never
# interferes with a running local dev stack or another verification run (even
# under a different XDG_STATE_HOME), drives real HTTP endpoints with curl,
# inspects PostgreSQL side effects via Python/psycopg using a dedicated read-only
# role (no psql client meta-commands), captures proof artifacts (including failed
# transport attempts), and tears down only resources verified to belong to this run.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
VERIFY_STATE_ROOT="${VERIFY_STATE_ROOT:-${XDG_STATE_HOME:-$HOME/.local/state}/verify-techcards-srs}"
INSTANCES_ROOT="$VERIFY_STATE_ROOT/instances"
DEFAULT_EVIDENCE_ROOT="$VERIFY_STATE_ROOT/evidence"

# Fixed verification-only Compose settings (never inherited from caller's exported env).
VERIFY_POSTGRES_USER="techcards"
VERIFY_POSTGRES_PASSWORD="local-development-only"
VERIFY_POSTGRES_DB="techcards"
VERIFY_DB_RO_USER="techcards_ro"
VERIFY_GENERATOR_PROVIDER="mock"

# Pre-commit reservation state rolled back by EXIT trap if launch fails before
# instance.json is written.
_LAUNCH_RESERVATION_ACTIVE=0
_LAUNCH_RESERVED_INSTANCE_DIR=""
_LAUNCH_RESERVED_EVIDENCE_DIR=""

usage() {
  cat <<'EOF'
Usage: control-techcards.sh <command> [args...]

Commands:
  launch [--run-id ID] [--api-port PORT] [--db-port PORT] [--evidence-dir DIR]
      Start an isolated Docker Compose stack (fresh Postgres volume -> migrate -> api),
      provision a read-only DB inspection role, and wait until DB, migrations, and API
      are fully usable.
      Run IDs must match ^[a-z0-9][a-z0-9_-]*$; each launch adds a random run nonce
      (verify-techcards-<run-id>-<nonce>) and ownership labels so runs cannot collide
      even across different XDG_STATE_HOME directories.
      Evidence directories must be fresh (not already existing) and outside scratch state.

  doctor <run-id> [--save]
      Read-only health, ownership, build-freshness, port-ownership, DB, and migration check.
      Pass --save to also record the report to <evidence-dir>/doctor.txt.

  req <run-id> <step-name> <METHOD> <PATH> [JSON_BODY] [--body-only]
      Send a real HTTP request via curl and save request + status + headers + body
      (or transport error details if curl fails) under
      <evidence-dir>/steps/<step-name>.http.txt and .body.json.
      Pass --body-only to print only the response body to stdout.

  db-query <run-id> <label> <SQL>
      Run a read-only SQL query against the isolated Postgres database over
      Python/psycopg using the dedicated non-superuser SELECT-only role (techcards_ro)
      with default_transaction_read_only=on (no psql meta-commands), save the query
      and output to <evidence-dir>/db/<label>.txt, and print to stdout.

  logs <run-id> [service...]
      Capture Docker Compose logs (default: db migrate api) to
      <evidence-dir>/logs/compose.log.

  env <run-id>
      Print key paths and connection values for an active run (no credentials).

  cleanup <run-id>
      Verify resource ownership labels, then tear down ONLY the Compose project,
      containers, network, volume, and scratch state for <run-id>. Preserves
      <evidence-dir> untouched.
EOF
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required command not found: $1"
}

resolve_repo_root() {
  if git -C "$DEFAULT_REPO_ROOT" rev-parse --show-toplevel >/dev/null 2>&1; then
    git -C "$DEFAULT_REPO_ROOT" rev-parse --show-toplevel
  else
    echo "$DEFAULT_REPO_ROOT"
  fi
}

canonical_path() {
  python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"
}

validate_run_id() {
  local run_id="$1"
  if [[ ! "$run_id" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    die "Invalid run-id '$run_id' (must match ^[a-z0-9][a-z0-9_-]*$; lowercase letters, digits, _, - only)"
  fi
}

validate_run_nonce() {
  local run_nonce="$1"
  if [[ ! "$run_nonce" =~ ^[0-9a-f]{12}$ ]]; then
    die "Invalid run_nonce '$run_nonce' (expected 12 lowercase hex characters)"
  fi
}

assert_disjoint_paths() {
  local scratch_path="$1"
  local evidence_path="$2"
  python3 - "$scratch_path" "$evidence_path" <<'PY'
import os
import pathlib
import sys

scratch = pathlib.Path(os.path.realpath(sys.argv[1]))
evidence = pathlib.Path(os.path.realpath(sys.argv[2]))

if evidence == scratch or scratch in evidence.parents or evidence in scratch.parents:
    print(
        f"ERROR: evidence directory '{evidence}' overlaps scratch directory '{scratch}'. "
        "Choose an evidence directory outside the scratch state tree.",
        file=sys.stderr,
    )
    sys.exit(1)
PY
}

compute_source_hash() {
  local repo_root="$1"
  python3 - "$repo_root" <<'PY'
import hashlib
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
targets = [
    root / "Dockerfile",
    root / "alembic.ini",
    root / "compose.yaml",
    root / "pyproject.toml",
    root / "uv.lock",
]
for directory in ("app", "migrations"):
    base = root / directory
    if base.is_dir():
        for path in sorted(base.rglob("*")):
            if path.is_file() and "__pycache__" not in path.parts and path.suffix != ".pyc":
                targets.append(path)

hasher = hashlib.sha256()
for path in sorted(set(targets)):
    if path.is_file():
        rel = path.relative_to(root).as_posix()
        hasher.update(rel.encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(path.read_bytes())
        hasher.update(b"\0")
print(hasher.hexdigest()[:16])
PY
}

pick_free_port() {
  local exclude="${1:-0}"
  python3 - "$exclude" <<'PY'
import socket
import sys

exclude = int(sys.argv[1])
for _ in range(50):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        if port != exclude:
            print(port)
            sys.exit(0)
sys.exit(1)
PY
}

port_is_free() {
  local port="$1"
  python3 - "$port" <<'PY'
import socket
import sys

port = int(sys.argv[1])
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
    try:
        sock.bind(("127.0.0.1", port))
    except OSError:
        sys.exit(1)
sys.exit(0)
PY
}

rollback_launch_reservation() {
  if (( _LAUNCH_RESERVATION_ACTIVE == 1 )); then
    if [[ -n "$_LAUNCH_RESERVED_EVIDENCE_DIR" ]]; then
      rm -rf "$_LAUNCH_RESERVED_EVIDENCE_DIR" 2>/dev/null || true
      _LAUNCH_RESERVED_EVIDENCE_DIR=""
    fi
    if [[ -n "$_LAUNCH_RESERVED_INSTANCE_DIR" ]]; then
      rm -rf "$_LAUNCH_RESERVED_INSTANCE_DIR" 2>/dev/null || true
      _LAUNCH_RESERVED_INSTANCE_DIR=""
    fi
    _LAUNCH_RESERVATION_ACTIVE=0
  fi
}

load_instance() {
  local run_id="$1"
  validate_run_id "$run_id"
  local expected_dir="$INSTANCES_ROOT/$run_id"
  local meta_file="$expected_dir/instance.json"
  [[ -f "$meta_file" ]] || die "No active verification instance found for run-id '$run_id' (missing $meta_file)"

  local fields=()
  while IFS= read -r -d '' field; do
    fields+=("$field")
  done < <(python3 - "$meta_file" <<'PY'
import json
import pathlib
import sys

data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
keys = [
    "run_id",
    "run_nonce",
    "compose_project",
    "repo_root",
    "instance_dir",
    "evidence_dir",
    "api_port",
    "db_port",
    "base_url",
    "git_sha",
    "source_hash",
    "postgres_user",
    "postgres_db",
    "db_ro_user",
    "generator_provider",
    "created_at_utc",
]
for key in keys:
    if key not in data:
        print(f"Missing key '{key}' in {sys.argv[1]}", file=sys.stderr)
        sys.exit(1)
    sys.stdout.write(str(data[key]))
    sys.stdout.write("\0")
PY
  )

  [[ ${#fields[@]} -eq 16 ]] || die "Corrupt instance metadata in $meta_file"

  RUN_ID="${fields[0]}"
  RUN_NONCE="${fields[1]}"
  COMPOSE_PROJECT="${fields[2]}"
  REPO_ROOT="${fields[3]}"
  INSTANCE_DIR="${fields[4]}"
  EVIDENCE_DIR="${fields[5]}"
  API_PORT="${fields[6]}"
  DB_PORT="${fields[7]}"
  BASE_URL="${fields[8]}"
  GIT_SHA="${fields[9]}"
  SOURCE_HASH="${fields[10]}"
  POSTGRES_USER="${fields[11]}"
  POSTGRES_DB="${fields[12]}"
  DB_RO_USER="${fields[13]}"
  GENERATOR_PROVIDER="${fields[14]}"
  CREATED_AT="${fields[15]}"

  [[ "$RUN_ID" == "$run_id" ]] || die "Instance metadata run_id mismatch: expected '$run_id', got '$RUN_ID'"
  validate_run_nonce "$RUN_NONCE"
  [[ "$COMPOSE_PROJECT" == "verify-techcards-${RUN_ID}-${RUN_NONCE}" ]] || die "Refusing to operate on unexpected Compose project: $COMPOSE_PROJECT"

  local resolved_expected_dir resolved_instance_dir
  resolved_expected_dir="$(canonical_path "$expected_dir")"
  resolved_instance_dir="$(canonical_path "$INSTANCE_DIR")"
  [[ "$resolved_expected_dir" == "$resolved_instance_dir" ]] || die "Instance directory mismatch: metadata claims '$resolved_instance_dir', loaded from '$resolved_expected_dir'"
  INSTANCE_DIR="$resolved_instance_dir"
}

compose_cmd() {
  # Explicitly unset/override exported Compose variables so caller's shell env
  # cannot hijack POSTGRES_*, GENERATOR_PROVIDER, DATABASE_URL, or COMPOSE_PROFILES
  # (e.g. COMPOSE_PROFILES=test activating the SQLite test service).
  # Use the launch-time snapshot of compose.yaml (when present) so mid-run edits
  # to the working tree's compose.yaml cannot redirect teardown resources.
  local compose_base="$INSTANCE_DIR/compose.base.yaml"
  [[ -f "$compose_base" ]] || compose_base="$REPO_ROOT/compose.yaml"

  env \
    -u DATABASE_URL \
    -u COMPOSE_PROFILES \
    -u COMPOSE_FILE \
    -u COMPOSE_PROJECT_NAME \
    -u COMPOSE_PATH_SEPARATOR \
    COMPOSE_ANSI=never \
    BUILDKIT_PROGRESS=plain \
    POSTGRES_USER="$POSTGRES_USER" \
    POSTGRES_PASSWORD="$VERIFY_POSTGRES_PASSWORD" \
    POSTGRES_DB="$POSTGRES_DB" \
    POSTGRES_HOST_PORT="$DB_PORT" \
    GENERATOR_PROVIDER="$GENERATOR_PROVIDER" \
    docker compose \
    --progress=plain \
    --project-directory "$REPO_ROOT" \
    -p "$COMPOSE_PROJECT" \
    --env-file "$INSTANCE_DIR/verify.env" \
    -f "$compose_base" \
    -f "$INSTANCE_DIR/compose.override.yaml" \
    "$@"
}

assert_project_unused() {
  local project="$1"
  local existing_containers existing_volumes existing_networks existing_named_vol existing_named_net
  existing_containers="$(docker ps -a --filter "label=com.docker.compose.project=${project}" -q)"
  existing_volumes="$(docker volume ls --filter "label=com.docker.compose.project=${project}" -q)"
  existing_networks="$(docker network ls --filter "label=com.docker.compose.project=${project}" -q)"
  existing_named_vol=""
  if docker volume inspect "${project}_postgres_data" >/dev/null 2>&1; then
    existing_named_vol="${project}_postgres_data"
  fi
  existing_named_net=""
  if docker network inspect "${project}_default" >/dev/null 2>&1; then
    existing_named_net="${project}_default"
  fi

  if [[ -n "$existing_containers" || -n "$existing_volumes" || -n "$existing_networks" || -n "$existing_named_vol" || -n "$existing_named_net" ]]; then
    die "Compose project '$project' already has resources on this Docker daemon; refusing to reuse an existing project"
  fi
}

verify_project_ownership() {
  local require_present="${1:-0}"
  local output_mode="${2:-summary}"
  python3 - "$COMPOSE_PROJECT" "$RUN_ID" "$RUN_NONCE" "$INSTANCE_DIR" "$require_present" "$output_mode" <<'PY'
import hashlib
import json
import os
import subprocess
import sys

project, run_id, run_nonce, instance_dir, require_present_raw, output_mode = sys.argv[1:]
require_present = require_present_raw == "1"
instance_dir_sha256 = hashlib.sha256(os.fsencode(instance_dir)).hexdigest()

expected = {
    "com.docker.compose.project": project,
    "techcards.verify.run_id": run_id,
    "techcards.verify.run_nonce": run_nonce,
    "techcards.verify.instance_dir_sha256": instance_dir_sha256,
}


def run_lines(cmd):
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        print(f"ERROR: {' '.join(cmd)} failed: {proc.stderr.strip()}", file=sys.stderr)
        sys.exit(1)
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def inspect_json(cmd):
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        print(f"ERROR: {' '.join(cmd)} failed: {proc.stderr.strip()}", file=sys.stderr)
        sys.exit(1)
    return json.loads(proc.stdout)


containers = run_lines(["docker", "ps", "-a", "--no-trunc", "--filter", f"label=com.docker.compose.project={project}", "-q"])
volumes = run_lines(["docker", "volume", "ls", "--filter", f"label=com.docker.compose.project={project}", "-q"])
networks = run_lines(["docker", "network", "ls", "--no-trunc", "--filter", f"label=com.docker.compose.project={project}", "-q"])

# Also check the default Compose volume and network names even if they lack Compose labels.
expected_vol_name = f"{project}_postgres_data"
if expected_vol_name not in volumes:
    probe = subprocess.run(["docker", "volume", "inspect", expected_vol_name], capture_output=True, text=True, check=False)
    if probe.returncode == 0:
        volumes.append(expected_vol_name)

expected_net_name = f"{project}_default"
if expected_net_name not in networks:
    probe = subprocess.run(["docker", "network", "inspect", expected_net_name], capture_output=True, text=True, check=False)
    if probe.returncode == 0:
        net_items = json.loads(probe.stdout)
        if net_items and net_items[0].get("Id") not in networks:
            networks.append(net_items[0]["Id"])

errors = []


def check_labels(kind, ident, labels):
    labels = labels or {}
    mismatches = []
    for key, want in expected.items():
        got = labels.get(key)
        if got != want:
            mismatches.append(f"{key}: expected {want!r}, got {got!r}")
    if mismatches:
        errors.append(f"{kind} {ident}: " + "; ".join(mismatches))


if containers:
    for item in inspect_json(["docker", "inspect", *containers]):
        cid = item.get("Id", "")[:12]
        name = item.get("Name", "").lstrip("/")
        labels = (item.get("Config") or {}).get("Labels") or {}
        check_labels("container", f"{name}({cid})", labels)
        for mount in item.get("Mounts") or []:
            if mount.get("Type") == "volume" and mount.get("Name"):
                vol_name = mount["Name"]
                if vol_name not in volumes:
                    volumes.append(vol_name)

if require_present and (not containers or not volumes):
    print(
        f"Expected owned containers and volume for project '{project}', "
        f"found containers={len(containers)} volumes={len(volumes)} networks={len(networks)}",
        file=sys.stderr,
    )
    sys.exit(1)

verified_volumes = []
if volumes:
    for item in inspect_json(["docker", "volume", "inspect", *volumes]):
        name = item.get("Name", "")
        labels = item.get("Labels") or {}
        before_err_count = len(errors)
        check_labels("volume", name, labels)
        if len(errors) == before_err_count and name:
            verified_volumes.append(name)

if networks:
    for item in inspect_json(["docker", "network", "inspect", *networks]):
        name = item.get("Name", "")
        nid = item.get("Id", "")[:12]
        labels = item.get("Labels") or {}
        check_labels("network", f"{name}({nid})", labels)

if errors:
    print(
        f"Ownership verification failed for Compose project '{project}' (refusing to operate):",
        file=sys.stderr,
    )
    for err in errors:
        print(f"  - {err}", file=sys.stderr)
    sys.exit(1)

if output_mode == "volumes":
    for vol_name in verified_volumes:
        print(vol_name)
else:
    print(f"verified containers={len(containers)} volumes={len(volumes)} networks={len(networks)}")
PY
}

remove_verified_volumes() {
  python3 - "$COMPOSE_PROJECT" "$RUN_ID" "$RUN_NONCE" "$INSTANCE_DIR" "$@" <<'PY'
import hashlib
import json
import os
import subprocess
import sys

project, run_id, run_nonce, instance_dir, *volume_names = sys.argv[1:]
if not volume_names:
    sys.exit(0)

instance_dir_sha256 = hashlib.sha256(os.fsencode(instance_dir)).hexdigest()
expected = {
    "com.docker.compose.project": project,
    "techcards.verify.run_id": run_id,
    "techcards.verify.run_nonce": run_nonce,
    "techcards.verify.instance_dir_sha256": instance_dir_sha256,
}

for vol_name in volume_names:
    probe = subprocess.run(["docker", "volume", "inspect", vol_name], capture_output=True, text=True, check=False)
    if probe.returncode != 0:
        continue
    items = json.loads(probe.stdout)
    if not items:
        continue
    labels = items[0].get("Labels") or {}
    mismatches = [
        f"{key}: expected {want!r}, got {labels.get(key)!r}"
        for key, want in expected.items()
        if labels.get(key) != want
    ]
    if mismatches:
        print(
            f"ERROR: Refusing to delete volume '{vol_name}' because ownership labels changed or did not match: "
            + "; ".join(mismatches),
            file=sys.stderr,
        )
        sys.exit(1)
    rm = subprocess.run(["docker", "volume", "rm", "--", vol_name], capture_output=True, text=True, check=False)
    if rm.returncode != 0:
        print(f"ERROR: Failed to remove verified volume '{vol_name}': {rm.stderr.strip()}", file=sys.stderr)
        sys.exit(1)
PY
}

read_ro_password() {
  local secret_file="$INSTANCE_DIR/db-ro.secret"
  [[ -f "$secret_file" ]] || die "Missing read-only role secret file: $secret_file"
  tr -d '\r\n' <"$secret_file"
}

provision_readonly_role() {
  local ro_password
  ro_password="$(read_ro_password)"

  python3 - "$POSTGRES_USER" "$VERIFY_POSTGRES_PASSWORD" "$POSTGRES_DB" "$DB_RO_USER" "$ro_password" <<'PY' | \
    compose_cmd exec -T api python -c '
import json
import sys
import psycopg
from psycopg import sql

cfg = json.load(sys.stdin)
pg_user = cfg["pg_user"]
pg_pass = cfg["pg_pass"]
pg_db = cfg["pg_db"]
ro_user = cfg["ro_user"]
ro_pass = cfg["ro_pass"]

with psycopg.connect(
    host="db",
    port=5432,
    dbname=pg_db,
    user=pg_user,
    password=pg_pass,
    autocommit=True,
) as conn:
    with conn.cursor() as cur:
        cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (ro_user,))
        if cur.fetchone() is None:
            cur.execute(
                sql.SQL("CREATE ROLE {} LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT").format(
                    sql.Identifier(ro_user),
                    sql.Literal(ro_pass),
                )
            )
        else:
            cur.execute(
                sql.SQL("ALTER ROLE {} WITH LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT").format(
                    sql.Identifier(ro_user),
                    sql.Literal(ro_pass),
                )
            )
        cur.execute(sql.SQL("REVOKE CREATE ON SCHEMA public FROM PUBLIC"))
        cur.execute(sql.SQL("REVOKE ALL ON DATABASE {} FROM {}").format(sql.Identifier(pg_db), sql.Identifier(ro_user)))
        cur.execute(sql.SQL("GRANT CONNECT ON DATABASE {} TO {}").format(sql.Identifier(pg_db), sql.Identifier(ro_user)))
        cur.execute(sql.SQL("REVOKE ALL ON SCHEMA public FROM {}").format(sql.Identifier(ro_user)))
        cur.execute(sql.SQL("GRANT USAGE ON SCHEMA public TO {}").format(sql.Identifier(ro_user)))
        cur.execute(sql.SQL("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM {}").format(sql.Identifier(ro_user)))
        cur.execute(sql.SQL("GRANT SELECT ON ALL TABLES IN SCHEMA public TO {}").format(sql.Identifier(ro_user)))
        cur.execute(
            sql.SQL("ALTER DEFAULT PRIVILEGES FOR ROLE {} IN SCHEMA public GRANT SELECT ON TABLES TO {}").format(
                sql.Identifier(pg_user),
                sql.Identifier(ro_user),
            )
        )
'
import json
import sys

pg_user, pg_pass, pg_db, ro_user, ro_pass = sys.argv[1:]
json.dump(
    {
        "pg_user": pg_user,
        "pg_pass": pg_pass,
        "pg_db": pg_db,
        "ro_user": ro_user,
        "ro_pass": ro_pass,
    },
    sys.stdout,
)
PY
}

run_ro_sql() {
  local sql_text="$1"
  local mode="${2:-table}"
  local ro_password
  ro_password="$(read_ro_password)"

  python3 - "$POSTGRES_DB" "$DB_RO_USER" "$ro_password" "$sql_text" "$mode" <<'PY' | \
    compose_cmd exec -T api python -c '
import json
import sys
import psycopg

cfg = json.load(sys.stdin)
mode = cfg["mode"]


def format_table(headers, rows):
    str_rows = [["" if v is None else str(v) for v in row] for row in rows]
    widths = [len(h) for h in headers]
    for row in str_rows:
        for idx, cell in enumerate(row):
            if len(cell) > widths[idx]:
                widths[idx] = len(cell)
    header_line = " | ".join(h.center(widths[idx]) for idx, h in enumerate(headers))
    sep_line = "-+-".join("-" * w for w in widths)
    lines = [" " + header_line, "-" + sep_line + "-"]
    for row in str_rows:
        line = " | ".join(cell.ljust(widths[idx]) for idx, cell in enumerate(row))
        lines.append(" " + line)
    row_count = len(str_rows)
    suffix = "row" if row_count == 1 else "rows"
    lines.append(f"({row_count} {suffix})")
    return "\n".join(lines)


try:
    with psycopg.connect(
        host="db",
        port=5432,
        dbname=cfg["pg_db"],
        user=cfg["ro_user"],
        password=cfg["ro_pass"],
        options="-c default_transaction_read_only=on",
        autocommit=False,
    ) as conn:
        conn.read_only = True
        try:
            with conn.cursor() as cur:
                cur.execute(cfg["sql"])
                if mode == "tsv":
                    rows = cur.fetchall() if cur.description is not None else []
                    for row in rows:
                        print("\t".join("" if v is None else str(v) for v in row))
                else:
                    tables = []
                    while True:
                        if cur.description is not None:
                            headers = [col.name for col in cur.description]
                            rows = cur.fetchall()
                            tables.append(format_table(headers, rows))
                        if not cur.nextset():
                            break
                    if tables:
                        print("\n\n".join(tables))
                    else:
                        print("(no rows returned)")
        finally:
            conn.rollback()
except psycopg.Error as exc:
    msg = str(exc).strip() or exc.__class__.__name__
    print(f"SQL ERROR: {msg}", file=sys.stderr)
    sys.exit(1)
'
import json
import sys

pg_db, ro_user, ro_pass, sql_text, mode = sys.argv[1:]
json.dump(
    {
        "pg_db": pg_db,
        "ro_user": ro_user,
        "ro_pass": ro_pass,
        "sql": sql_text,
        "mode": mode,
    },
    sys.stdout,
)
PY
}

cmd_launch() {
  require_cmd docker
  require_cmd curl
  require_cmd python3

  local run_id=""
  local api_port="${VERIFY_API_PORT:-}"
  local db_port="${VERIFY_DB_PORT:-}"
  local evidence_dir="${VERIFY_EVIDENCE_DIR:-}"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --run-id)
        [[ $# -ge 2 ]] || die "--run-id requires a value"
        run_id="$2"
        shift 2
        ;;
      --api-port)
        [[ $# -ge 2 ]] || die "--api-port requires a value"
        api_port="$2"
        shift 2
        ;;
      --db-port)
        [[ $# -ge 2 ]] || die "--db-port requires a value"
        db_port="$2"
        shift 2
        ;;
      --evidence-dir)
        [[ $# -ge 2 ]] || die "--evidence-dir requires a value"
        evidence_dir="$2"
        shift 2
        ;;
      *)
        die "Unknown launch option: $1"
        ;;
    esac
  done

  if [[ -z "$run_id" ]]; then
    local suffix
    suffix="$(python3 -c 'import secrets; print(secrets.token_hex(2))')"
    run_id="v-$(date -u +%Y%m%d-%H%M%S)-$suffix"
  fi
  validate_run_id "$run_id"

  if [[ -z "$evidence_dir" ]]; then
    evidence_dir="$DEFAULT_EVIDENCE_ROOT/$run_id"
  fi

  mkdir -p "$INSTANCES_ROOT"
  local instance_dir="$INSTANCES_ROOT/$run_id"

  # Reject any evidence path overlapping the scratch state tree before reserving directories.
  assert_disjoint_paths "$INSTANCES_ROOT" "$evidence_dir"
  assert_disjoint_paths "$instance_dir" "$evidence_dir"

  if [[ -z "$api_port" ]]; then
    api_port="$(pick_free_port 0)"
  else
    port_is_free "$api_port" || die "Requested API port 127.0.0.1:$api_port is already in use"
  fi

  if [[ -z "$db_port" ]]; then
    db_port="$(pick_free_port "$api_port")"
  else
    [[ "$db_port" != "$api_port" ]] || die "API port and DB port must differ"
    port_is_free "$db_port" || die "Requested DB port 127.0.0.1:$db_port is already in use"
  fi

  # Guard the pre-instance.json reservation phase so any failure (such as an
  # unwritable or regular-file evidence parent) rolls back the scratch reservation
  # instead of stranding the run-id.
  _LAUNCH_RESERVATION_ACTIVE=0
  _LAUNCH_RESERVED_INSTANCE_DIR=""
  _LAUNCH_RESERVED_EVIDENCE_DIR=""
  trap 'rollback_launch_reservation' EXIT

  # Atomically reserve both the scratch instance directory and a fresh evidence directory
  # so concurrent launches with the same run-id or reused evidence paths cannot collide.
  if ! mkdir "$instance_dir" 2>/dev/null; then
    die "Instance '$run_id' already exists or is currently launching ($instance_dir)"
  fi
  instance_dir="$(canonical_path "$instance_dir")"
  _LAUNCH_RESERVED_INSTANCE_DIR="$instance_dir"
  _LAUNCH_RESERVATION_ACTIVE=1

  local evidence_parent
  evidence_parent="$(dirname "$evidence_dir")"
  if ! mkdir -p "$evidence_parent" 2>/dev/null; then
    die "Failed to create evidence parent directory '$evidence_parent' (check permissions and that no path component is a regular file)"
  fi
  if ! mkdir -m 700 "$evidence_dir" 2>/dev/null; then
    if [[ -e "$evidence_dir" ]]; then
      die "Evidence directory already exists ($evidence_dir). Use a fresh --run-id or --evidence-dir so runs are never mixed."
    else
      die "Failed to create evidence directory '$evidence_dir' (check permissions)"
    fi
  fi
  evidence_dir="$(canonical_path "$evidence_dir")"

  # Re-verify canonicalized disjointness now that both directories exist on disk.
  if ! assert_disjoint_paths "$INSTANCES_ROOT" "$evidence_dir"; then
    rmdir "$evidence_dir" 2>/dev/null || true
    exit 1
  fi
  _LAUNCH_RESERVED_EVIDENCE_DIR="$evidence_dir"

  local repo_root git_sha source_hash run_nonce compose_project base_url created_at ro_password
  repo_root="$(resolve_repo_root)"
  git_sha="$(git -C "$repo_root" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  source_hash="$(compute_source_hash "$repo_root")"
  run_nonce="$(python3 -c 'import secrets; print(secrets.token_hex(6))')"
  validate_run_nonce "$run_nonce"
  compose_project="verify-techcards-${run_id}-${run_nonce}"
  base_url="http://127.0.0.1:${api_port}"
  created_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  ro_password="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"

  assert_project_unused "$compose_project"

  mkdir -m 700 "$evidence_dir/steps"
  mkdir -p "$evidence_dir/db" "$evidence_dir/logs"

  cat >"$instance_dir/verify.env" <<EOF
POSTGRES_USER=${VERIFY_POSTGRES_USER}
POSTGRES_PASSWORD=${VERIFY_POSTGRES_PASSWORD}
POSTGRES_DB=${VERIFY_POSTGRES_DB}
POSTGRES_HOST_PORT=${db_port}
GENERATOR_PROVIDER=${VERIFY_GENERATOR_PROVIDER}
EOF

  (
    umask 077
    printf '%s\n' "$ro_password" >"$instance_dir/db-ro.secret"
  )

  cp "$repo_root/compose.yaml" "$instance_dir/compose.base.yaml"

  python3 - \
    "$instance_dir/compose.override.yaml" \
    "$compose_project" \
    "$db_port" \
    "$api_port" \
    "$run_id" \
    "$run_nonce" \
    "$instance_dir" \
    "$git_sha" \
    "$source_hash" <<'PY'
import hashlib
import json
import os
import pathlib
import sys

out_path, compose_project, db_port, api_port, run_id, run_nonce, instance_dir, git_sha, source_hash = sys.argv[1:]
instance_dir_sha256 = hashlib.sha256(os.fsencode(instance_dir)).hexdigest()


def q_safe_ascii(val):
    text = str(val)
    if "$" in text or not text.isascii():
        raise ValueError(f"Unsafe Compose YAML label/scalar value: {text!r}")
    return json.dumps(text, ensure_ascii=True)


content = f"""services:
  db:
    ports: !override
      - {q_safe_ascii(f"127.0.0.1:{db_port}:5432")}
    labels:
      techcards.verify.run_id: {q_safe_ascii(run_id)}
      techcards.verify.run_nonce: {q_safe_ascii(run_nonce)}
      techcards.verify.instance_dir_sha256: {q_safe_ascii(instance_dir_sha256)}
      techcards.verify.git_sha: {q_safe_ascii(git_sha)}
      techcards.verify.source_hash: {q_safe_ascii(source_hash)}
  migrate:
    labels:
      techcards.verify.run_id: {q_safe_ascii(run_id)}
      techcards.verify.run_nonce: {q_safe_ascii(run_nonce)}
      techcards.verify.instance_dir_sha256: {q_safe_ascii(instance_dir_sha256)}
      techcards.verify.git_sha: {q_safe_ascii(git_sha)}
      techcards.verify.source_hash: {q_safe_ascii(source_hash)}
  api:
    ports: !override
      - {q_safe_ascii(f"127.0.0.1:{api_port}:8000")}
    labels:
      techcards.verify.run_id: {q_safe_ascii(run_id)}
      techcards.verify.run_nonce: {q_safe_ascii(run_nonce)}
      techcards.verify.instance_dir_sha256: {q_safe_ascii(instance_dir_sha256)}
      techcards.verify.git_sha: {q_safe_ascii(git_sha)}
      techcards.verify.source_hash: {q_safe_ascii(source_hash)}
volumes:
  postgres_data:
    name: {q_safe_ascii(f"{compose_project}_postgres_data")}
    labels:
      techcards.verify.run_id: {q_safe_ascii(run_id)}
      techcards.verify.run_nonce: {q_safe_ascii(run_nonce)}
      techcards.verify.instance_dir_sha256: {q_safe_ascii(instance_dir_sha256)}
  postgres_socket:
    name: {q_safe_ascii(f"{compose_project}_postgres_socket")}
    labels:
      techcards.verify.run_id: {q_safe_ascii(run_id)}
      techcards.verify.run_nonce: {q_safe_ascii(run_nonce)}
      techcards.verify.instance_dir_sha256: {q_safe_ascii(instance_dir_sha256)}
networks:
  default:
    name: {q_safe_ascii(f"{compose_project}_default")}
    labels:
      techcards.verify.run_id: {q_safe_ascii(run_id)}
      techcards.verify.run_nonce: {q_safe_ascii(run_nonce)}
      techcards.verify.instance_dir_sha256: {q_safe_ascii(instance_dir_sha256)}
"""
pathlib.Path(out_path).write_text(content, encoding="utf-8")
PY

  python3 - \
    "$instance_dir/instance.json" \
    "$evidence_dir/run-meta.json" \
    "$run_id" \
    "$run_nonce" \
    "$compose_project" \
    "$repo_root" \
    "$instance_dir" \
    "$evidence_dir" \
    "$api_port" \
    "$db_port" \
    "$base_url" \
    "$git_sha" \
    "$source_hash" \
    "$VERIFY_POSTGRES_USER" \
    "$VERIFY_POSTGRES_DB" \
    "$VERIFY_DB_RO_USER" \
    "$VERIFY_GENERATOR_PROVIDER" \
    "$created_at" <<'PY'
import json
import pathlib
import sys

(
    instance_json,
    evidence_json,
    run_id,
    run_nonce,
    compose_project,
    repo_root,
    instance_dir,
    evidence_dir,
    api_port,
    db_port,
    base_url,
    git_sha,
    source_hash,
    pg_user,
    pg_db,
    db_ro_user,
    gen_provider,
    created_at,
) = sys.argv[1:]

instance_meta = {
    "run_id": run_id,
    "run_nonce": run_nonce,
    "compose_project": compose_project,
    "repo_root": repo_root,
    "instance_dir": instance_dir,
    "evidence_dir": evidence_dir,
    "api_port": int(api_port),
    "db_port": int(db_port),
    "base_url": base_url,
    "git_sha": git_sha,
    "source_hash": source_hash,
    "postgres_user": pg_user,
    "postgres_db": pg_db,
    "db_ro_user": db_ro_user,
    "generator_provider": gen_provider,
    "created_at_utc": created_at,
}
pathlib.Path(instance_json).write_text(json.dumps(instance_meta, indent=2) + "\n", encoding="utf-8")

evidence_meta = {
    "run_id": run_id,
    "run_nonce": run_nonce,
    "compose_project": compose_project,
    "repo_root": repo_root,
    "base_url": base_url,
    "api_port": int(api_port),
    "db_port": int(db_port),
    "git_sha": git_sha,
    "source_hash": source_hash,
    "postgres_user": pg_user,
    "postgres_db": pg_db,
    "db_ro_user": db_ro_user,
    "generator_provider": gen_provider,
    "created_at_utc": created_at,
}
pathlib.Path(evidence_json).write_text(json.dumps(evidence_meta, indent=2) + "\n", encoding="utf-8")
PY

  load_instance "$run_id"

  # Validate the saved Compose model while reservation rollback is still active
  # so a syntax or model error in compose.yaml rolls back the reservation cleanly
  # instead of stranding the run-id.
  if ! compose_cmd config -q; then
    die "Compose configuration validation failed for '$COMPOSE_PROJECT' (rolled back reservation for '$run_id')"
  fi

  # Reservation is now committed (valid Compose model + instance.json exist and
  # cleanup <run-id> can tear down any resources created from this point on).
  _LAUNCH_RESERVATION_ACTIVE=0
  _LAUNCH_RESERVED_INSTANCE_DIR=""
  _LAUNCH_RESERVED_EVIDENCE_DIR=""
  trap - EXIT

  echo "Launching isolated TechCards SRS stack ($COMPOSE_PROJECT) on $BASE_URL (db 127.0.0.1:$DB_PORT)..."
  if ! compose_cmd up --build -d; then
    echo "Launch failed; capturing diagnostic logs to $EVIDENCE_DIR/logs/launch-failure.log" >&2
    compose_cmd ps -a >"$EVIDENCE_DIR/logs/launch-failure.log" 2>&1 || true
    compose_cmd logs --no-color >>"$EVIDENCE_DIR/logs/launch-failure.log" 2>&1 || true
    die "docker compose up failed. Run: $0 cleanup $run_id"
  fi

  local deadline=$((SECONDS + 90))
  local ready=0
  while (( SECONDS < deadline )); do
    local db_cid api_cid migrate_cid db_health api_health migrate_status migrate_exit
    db_cid="$(compose_cmd ps -q db 2>/dev/null || true)"
    api_cid="$(compose_cmd ps -q api 2>/dev/null || true)"
    migrate_cid="$(compose_cmd ps -a -q migrate 2>/dev/null || true)"

    db_health="$([[ -n "$db_cid" ]] && docker inspect -f '{{.State.Health.Status}}' "$db_cid" 2>/dev/null || echo missing)"
    api_health="$([[ -n "$api_cid" ]] && docker inspect -f '{{.State.Health.Status}}' "$api_cid" 2>/dev/null || echo missing)"
    migrate_status="$([[ -n "$migrate_cid" ]] && docker inspect -f '{{.State.Status}}' "$migrate_cid" 2>/dev/null || echo missing)"
    migrate_exit="$([[ -n "$migrate_cid" ]] && docker inspect -f '{{.State.ExitCode}}' "$migrate_cid" 2>/dev/null || echo -1)"

    if [[ "$db_health" == "healthy" && "$migrate_status" == "exited" && "$migrate_exit" == "0" && "$api_health" == "healthy" ]]; then
      local health_code decks_code
      health_code="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/health" 2>/dev/null || echo 000)"
      decks_code="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/decks" 2>/dev/null || echo 000)"
      if [[ "$health_code" == "200" && "$decks_code" == "200" ]]; then
        ready=1
        break
      fi
    fi
    sleep 1
  done

  if (( ready == 0 )); then
    compose_cmd ps -a >"$EVIDENCE_DIR/logs/launch-timeout.log" 2>&1 || true
    compose_cmd logs --no-color >>"$EVIDENCE_DIR/logs/launch-timeout.log" 2>&1 || true
    die "Timed out waiting for stack readiness (see $EVIDENCE_DIR/logs/launch-timeout.log). Run: $0 cleanup $run_id"
  fi

  if ! provision_readonly_role; then
    compose_cmd logs --no-color >"$EVIDENCE_DIR/logs/launch-role-failure.log" 2>&1 || true
    die "Failed to provision read-only DB role '$DB_RO_USER'. Run: $0 cleanup $run_id"
  fi

  echo "READY"
  echo "RUN_ID=$RUN_ID"
  echo "RUN_NONCE=$RUN_NONCE"
  echo "COMPOSE_PROJECT=$COMPOSE_PROJECT"
  echo "BASE_URL=$BASE_URL"
  echo "DB_PORT=$DB_PORT"
  echo "EVIDENCE_DIR=$EVIDENCE_DIR"
}

cmd_doctor() {
  require_cmd docker
  require_cmd curl
  require_cmd python3

  local run_id=""
  local save_report=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --save)
        save_report=1
        shift
        ;;
      -*)
        die "Unknown doctor option: $1"
        ;;
      *)
        if [[ -z "$run_id" ]]; then
          run_id="$1"
          shift
        else
          die "Unexpected argument: $1"
        fi
        ;;
    esac
  done
  [[ -n "$run_id" ]] || die "Usage: control-techcards.sh doctor <run-id> [--save]"

  load_instance "$run_id"

  local report=""
  local failures=0

  record() {
    local status="$1"
    local name="$2"
    local detail="$3"
    local line
    line="$(printf '[%s] %-20s %s' "$status" "$name" "$detail")"
    report+="${line}"$'\n'
    if [[ "$status" == "FAIL" ]]; then
      failures=$((failures + 1))
    fi
  }

  local ownership_info
  if ownership_info="$(verify_project_ownership 1 2>&1)"; then
    record "PASS" "instance_state" "run_id=$RUN_ID nonce=$RUN_NONCE project=$COMPOSE_PROJECT ($ownership_info)"
  else
    record "FAIL" "instance_state" "ownership check failed for project=$COMPOSE_PROJECT: ${ownership_info//$'\n'/; }"
  fi

  local db_cid migrate_cid api_cid
  db_cid="$(compose_cmd ps -q db 2>/dev/null || true)"
  migrate_cid="$(compose_cmd ps -a -q migrate 2>/dev/null || true)"
  api_cid="$(compose_cmd ps -q api 2>/dev/null || true)"

  local db_health="missing"
  if [[ -n "$db_cid" ]]; then
    db_health="$(docker inspect -f '{{.State.Health.Status}}' "$db_cid" 2>/dev/null || echo unknown)"
  fi
  if [[ "$db_health" == "healthy" ]]; then
    record "PASS" "db_container" "id=${db_cid:0:12} health=$db_health"
  else
    record "FAIL" "db_container" "id=${db_cid:-none} health=$db_health"
  fi

  local migrate_status="missing" migrate_exit="-1"
  if [[ -n "$migrate_cid" ]]; then
    migrate_status="$(docker inspect -f '{{.State.Status}}' "$migrate_cid" 2>/dev/null || echo unknown)"
    migrate_exit="$(docker inspect -f '{{.State.ExitCode}}' "$migrate_cid" 2>/dev/null || echo -1)"
  fi
  if [[ "$migrate_status" == "exited" && "$migrate_exit" == "0" ]]; then
    record "PASS" "migrate_container" "id=${migrate_cid:0:12} status=$migrate_status exit_code=$migrate_exit"
  else
    record "FAIL" "migrate_container" "id=${migrate_cid:-none} status=$migrate_status exit_code=$migrate_exit"
  fi

  local api_status="missing" api_health="missing"
  if [[ -n "$api_cid" ]]; then
    api_status="$(docker inspect -f '{{.State.Status}}' "$api_cid" 2>/dev/null || echo unknown)"
    api_health="$(docker inspect -f '{{.State.Health.Status}}' "$api_cid" 2>/dev/null || echo unknown)"
  fi
  if [[ "$api_status" == "running" && "$api_health" == "healthy" ]]; then
    record "PASS" "api_container" "id=${api_cid:0:12} status=$api_status health=$api_health"
  else
    record "FAIL" "api_container" "id=${api_cid:-none} status=$api_status health=$api_health"
  fi

  local mapped_api mapped_db
  mapped_api="$(compose_cmd port api 8000 2>/dev/null || true)"
  mapped_db="$(compose_cmd port db 5432 2>/dev/null || true)"
  if [[ "$mapped_api" == "127.0.0.1:${API_PORT}" && "$mapped_db" == "127.0.0.1:${DB_PORT}" ]]; then
    record "PASS" "port_ownership" "api=$mapped_api db=$mapped_db"
  else
    record "FAIL" "port_ownership" "expected api=127.0.0.1:${API_PORT} db=127.0.0.1:${DB_PORT}; got api=${mapped_api:-none} db=${mapped_db:-none}"
  fi

  if [[ "$mapped_api" == 127.0.0.1:* && "$mapped_db" == 127.0.0.1:* ]]; then
    record "PASS" "auth_surface" "no auth configured (loopback-only MVP; ports bound strictly to 127.0.0.1)"
  else
    record "FAIL" "auth_surface" "ports not bound exclusively to 127.0.0.1"
  fi

  local running_hash current_hash
  running_hash="$([[ -n "$api_cid" ]] && docker inspect -f '{{index .Config.Labels "techcards.verify.source_hash"}}' "$api_cid" 2>/dev/null || echo missing)"
  current_hash="$(compute_source_hash "$REPO_ROOT")"
  if [[ "$running_hash" == "$current_hash" ]]; then
    record "PASS" "build_freshness" "source_hash=$running_hash git_sha=$GIT_SHA"
  else
    record "FAIL" "build_freshness" "stale build (running=$running_hash checkout=$current_hash); cleanup and relaunch"
  fi

  local health_tmp openapi_tmp decks_tmp
  health_tmp="$(mktemp)"
  openapi_tmp="$(mktemp)"
  decks_tmp="$(mktemp)"

  local health_code
  health_code="$(curl -sS -o "$health_tmp" -w '%{http_code}' "$BASE_URL/health" 2>/dev/null || echo 000)"
  if [[ "$health_code" == "200" ]] && python3 - "$health_tmp" <<'PY'
import json, pathlib, sys
data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
sys.exit(0 if data == {"status": "ok"} else 1)
PY
  then
    record "PASS" "health_endpoint" "GET /health -> 200 {\"status\":\"ok\"}"
  else
    record "FAIL" "health_endpoint" "GET /health -> HTTP $health_code"
  fi

  local openapi_code openapi_info
  openapi_code="$(curl -sS -o "$openapi_tmp" -w '%{http_code}' "$BASE_URL/openapi.json" 2>/dev/null || echo 000)"
  if [[ "$openapi_code" == "200" ]] && openapi_info="$(python3 - "$openapi_tmp" <<'PY'
import json, pathlib, sys
doc = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
info = doc.get("info", {})
paths = set(doc.get("paths", {}).keys())
required = {"/health", "/decks", "/decks/{deck_id}", "/decks/{deck_id}/due", "/cards", "/cards/{card_id}", "/cards/generate", "/cards/generate/evaluate", "/cards/generate/approve", "/reviews"}
if info.get("title") != "TechCards SRS" or not required.issubset(paths):
    sys.exit(1)
print(f"title={info.get('title')!r} version={info.get('version')!r} routes={len(paths)}")
PY
  )"; then
    record "PASS" "openapi_identity" "$openapi_info"
  else
    record "FAIL" "openapi_identity" "GET /openapi.json -> HTTP $openapi_code or unexpected schema"
  fi

  local decks_code decks_count
  decks_code="$(curl -sS -o "$decks_tmp" -w '%{http_code}' "$BASE_URL/decks" 2>/dev/null || echo 000)"
  if [[ "$decks_code" == "200" ]] && decks_count="$(python3 - "$decks_tmp" <<'PY'
import json, pathlib, sys
data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
if not isinstance(data, list):
    sys.exit(1)
print(len(data))
PY
  )"; then
    record "PASS" "db_connectivity" "GET /decks -> 200 (decks=$decks_count)"
  else
    record "FAIL" "db_connectivity" "GET /decks -> HTTP $decks_code"
  fi

  rm -f "$health_tmp" "$openapi_tmp" "$decks_tmp"

  local alembic_current alembic_head
  alembic_current="$(compose_cmd exec -T api alembic current 2>/dev/null | awk 'NF {print $1; exit}' || true)"
  alembic_head="$(compose_cmd exec -T api alembic heads 2>/dev/null | awk 'NF {print $1; exit}' || true)"
  if [[ -n "$alembic_current" && "$alembic_current" == "$alembic_head" ]]; then
    record "PASS" "migrations_head" "alembic_current=$alembic_current matches head=$alembic_head"
  else
    record "FAIL" "migrations_head" "alembic_current=${alembic_current:-none} head=${alembic_head:-none}"
  fi

  local ro_check
  ro_check="$(run_ro_sql "SELECT current_user, current_setting('transaction_read_only');" tsv 2>/dev/null || true)"
  if [[ "$ro_check" == "${DB_RO_USER}"$'\t'"on" ]]; then
    record "PASS" "db_readonly_role" "role=$DB_RO_USER transaction_read_only=on via psycopg to db=$POSTGRES_DB"
  else
    record "FAIL" "db_readonly_role" "failed to connect read-only via psycopg as '$DB_RO_USER'"
  fi

  printf '%s' "$report"
  if (( failures == 0 )); then
    echo "DOCTOR: HEALTHY (12/12 checks passed)"
  else
    echo "DOCTOR: UNHEALTHY ($failures check(s) failed)"
  fi

  if (( save_report == 1 )); then
    mkdir -p "$EVIDENCE_DIR"
    {
      echo "# Doctor report ($RUN_ID) at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
      printf '%s' "$report"
      if (( failures == 0 )); then
        echo "DOCTOR: HEALTHY (12/12 checks passed)"
      else
        echo "DOCTOR: UNHEALTHY ($failures check(s) failed)"
      fi
    } >"$EVIDENCE_DIR/doctor.txt"
  fi

  return $(( failures == 0 ? 0 : 1 ))
}

cmd_req() {
  require_cmd curl
  require_cmd python3

  local body_only=0
  local positional=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --body-only)
        body_only=1
        shift
        ;;
      *)
        positional+=("$1")
        shift
        ;;
    esac
  done

  [[ ${#positional[@]} -ge 4 && ${#positional[@]} -le 5 ]] || die "Usage: control-techcards.sh req <run-id> <step-name> <METHOD> <PATH> [JSON_BODY] [--body-only]"

  local run_id="${positional[0]}"
  local step_name="${positional[1]}"
  local method="${positional[2]}"
  local path="${positional[3]}"
  local json_body="${positional[4]:-}"

  if [[ ! "$step_name" =~ ^[a-zA-Z0-9._-]+$ ]]; then
    die "Invalid step-name '$step_name' (allowed: letters, digits, ., _, -)"
  fi

  load_instance "$run_id"
  mkdir -p -m 700 "$EVIDENCE_DIR/steps"

  local url="${BASE_URL}${path}"
  local hdr_tmp body_tmp err_tmp
  hdr_tmp="$(mktemp)"
  body_tmp="$(mktemp)"
  err_tmp="$(mktemp)"

  local curl_args=(-sS -D "$hdr_tmp" -o "$body_tmp" -X "$method")
  if [[ -n "$json_body" ]]; then
    curl_args+=(-H "Content-Type: application/json" --data-raw "$json_body")
  fi

  local http_code="000"
  local curl_rc=0
  http_code="$(curl "${curl_args[@]}" -w '%{http_code}' "$url" 2>"$err_tmp")" || curl_rc=$?

  local save_private="$REPO_ROOT/scripts/save_private_export.py"
  local transcript="$EVIDENCE_DIR/steps/${step_name}.http.txt"
  local body_file="$EVIDENCE_DIR/steps/${step_name}.body.json"
  local timestamp
  timestamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  {
    echo "=== REQUEST (${timestamp}) ==="
    echo "${method} ${url}"
    if [[ -n "$json_body" ]]; then
      echo "Content-Type: application/json"
      echo ""
      echo "$json_body"
    fi
    echo ""
    if (( curl_rc != 0 )); then
      echo "=== TRANSPORT ERROR (curl exit ${curl_rc}, HTTP ${http_code}) ==="
      if [[ -s "$err_tmp" ]]; then
        cat "$err_tmp"
      else
        echo "<no stderr output>"
      fi
      if [[ -s "$hdr_tmp" ]]; then
        echo ""
        echo "=== PARTIAL HEADERS ==="
        tr -d '\r' <"$hdr_tmp"
      fi
    else
      echo "=== RESPONSE (HTTP ${http_code}) ==="
      tr -d '\r' <"$hdr_tmp"
    fi
    if [[ -s "$body_tmp" ]]; then
      python3 - "$body_tmp" <<'PY'
import json, pathlib, sys
raw = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
try:
    print(json.dumps(json.loads(raw), indent=2))
except Exception:
    print(raw)
PY
    else
      echo "<empty body>"
    fi
  } | python3 "$save_private" "$transcript" cat

  python3 "$save_private" "$body_file" python3 - "$body_tmp" <<'PY'
import json, pathlib, sys
raw = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
try:
    print(json.dumps(json.loads(raw), indent=2))
except json.JSONDecodeError:
    sys.stdout.write(raw)
PY

  local err_msg=""
  if [[ -s "$err_tmp" ]]; then
    err_msg="$(cat "$err_tmp")"
  fi
  rm -f "$hdr_tmp" "$body_tmp" "$err_tmp"

  if (( curl_rc != 0 )); then
    echo "ERROR: curl transport failed (exit $curl_rc, HTTP $http_code) for $method $path -> recorded $transcript" >&2
    if [[ -n "$err_msg" ]]; then
      echo "$err_msg" >&2
    fi
    return "$curl_rc"
  fi

  if (( body_only == 1 )); then
    cat "$body_file"
  else
    echo "HTTP $http_code ($method $path) -> saved $transcript"
    if [[ -s "$body_file" ]]; then
      cat "$body_file"
    else
      echo "<empty body>"
    fi
  fi
}

cmd_db_query() {
  require_cmd docker
  require_cmd python3
  [[ $# -eq 3 ]] || die "Usage: control-techcards.sh db-query <run-id> <label> <SQL>"

  local run_id="$1"
  local label="$2"
  local sql="$3"

  if [[ ! "$label" =~ ^[a-zA-Z0-9._-]+$ ]]; then
    die "Invalid label '$label' (allowed: letters, digits, ., _, -)"
  fi

  load_instance "$run_id"
  mkdir -p "$EVIDENCE_DIR/db"

  local out_file="$EVIDENCE_DIR/db/${label}.txt"
  local timestamp
  timestamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  local result
  result="$(run_ro_sql "$sql" table)"

  {
    echo "=== DB QUERY (${timestamp}, role=${DB_RO_USER}, driver=psycopg) ==="
    echo "$sql"
    echo ""
    echo "=== RESULT ==="
    printf '%s\n' "$result"
  } >"$out_file"

  printf '%s\n' "$result"
}

cmd_logs() {
  require_cmd docker
  [[ $# -ge 1 ]] || die "Usage: control-techcards.sh logs <run-id> [service...]"
  local run_id="$1"
  shift

  load_instance "$run_id"
  mkdir -p "$EVIDENCE_DIR/logs"

  local out_file="$EVIDENCE_DIR/logs/compose.log"
  if [[ $# -eq 0 ]]; then
    compose_cmd logs --no-color db migrate api >"$out_file" 2>&1
  else
    compose_cmd logs --no-color "$@" >"$out_file" 2>&1
  fi

  local lines
  lines="$(wc -l <"$out_file" | tr -d ' ')"
  echo "Saved $lines log lines to $out_file"
}

cmd_env() {
  [[ $# -eq 1 ]] || die "Usage: control-techcards.sh env <run-id>"
  load_instance "$1"
  cat <<EOF
RUN_ID=$RUN_ID
RUN_NONCE=$RUN_NONCE
COMPOSE_PROJECT=$COMPOSE_PROJECT
BASE_URL=$BASE_URL
API_PORT=$API_PORT
DB_PORT=$DB_PORT
EVIDENCE_DIR=$EVIDENCE_DIR
REPO_ROOT=$REPO_ROOT
GIT_SHA=$GIT_SHA
SOURCE_HASH=$SOURCE_HASH
POSTGRES_USER=$POSTGRES_USER
POSTGRES_DB=$POSTGRES_DB
DB_RO_USER=$DB_RO_USER
GENERATOR_PROVIDER=$GENERATOR_PROVIDER
EOF
}

cmd_cleanup() {
  require_cmd docker
  require_cmd python3
  [[ $# -eq 1 ]] || die "Usage: control-techcards.sh cleanup <run-id>"
  local run_id="$1"

  load_instance "$run_id"

  # Defensive guard: never delete scratch if evidence overlaps it.
  assert_disjoint_paths "$INSTANCE_DIR" "$EVIDENCE_DIR"

  # Verify every existing container, volume (including mounted volumes), and network
  # for this Compose project carries this exact run's ownership labels, and capture
  # the exact list of verified volumes to delete after containers stop.
  local verified_volumes=()
  local verified_volumes_raw
  if ! verified_volumes_raw="$(verify_project_ownership 0 volumes)"; then
    die "Refusing to tear down '$COMPOSE_PROJECT' because ownership verification failed"
  fi
  while IFS= read -r vol; do
    [[ -n "$vol" ]] && verified_volumes+=("$vol")
  done <<<"$verified_volumes_raw"

  echo "Tearing down isolated Compose project '$COMPOSE_PROJECT'..."
  # Never pass --volumes to compose down: volume deletion is bound exclusively to
  # the exact volumes whose ownership labels were verified above.
  if compose_cmd config -q 2>/dev/null; then
    compose_cmd down --remove-orphans --rmi local
  else
    # If the saved Compose snapshot is invalid, still allow releasing the reservation
    # ONLY when zero containers, volumes, networks, or project-scoped images exist.
    local live_containers live_networks live_images
    live_containers="$(docker ps -a --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" -q)"
    live_networks="$(docker network ls --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" -q)"
    live_images="$(docker images -q --filter "reference=${COMPOSE_PROJECT}-*")"
    if [[ -n "$live_containers" || -n "$live_networks" || -n "$live_images" || ${#verified_volumes[@]} -gt 0 ]]; then
      die "Saved Compose snapshot for '$COMPOSE_PROJECT' is invalid while resources still exist; cannot safely run compose down"
    fi
    echo "Warning: saved Compose snapshot for '$COMPOSE_PROJECT' is invalid, but no Docker resources exist; releasing scratch state." >&2
  fi

  if [[ ${#verified_volumes[@]} -gt 0 ]]; then
    remove_verified_volumes "${verified_volumes[@]}"
  fi

  local remaining_containers remaining_volumes remaining_networks
  remaining_containers="$(docker ps -a --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" -q)"
  remaining_volumes="$(docker volume ls --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" -q)"
  remaining_networks="$(docker network ls --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" -q)"
  if [[ -z "$remaining_volumes" ]] && docker volume inspect "${COMPOSE_PROJECT}_postgres_data" >/dev/null 2>&1; then
    remaining_volumes="${COMPOSE_PROJECT}_postgres_data"
  fi
  if [[ -z "$remaining_networks" ]] && docker network inspect "${COMPOSE_PROJECT}_default" >/dev/null 2>&1; then
    remaining_networks="${COMPOSE_PROJECT}_default"
  fi
  if [[ -n "$remaining_containers" || -n "$remaining_volumes" || -n "$remaining_networks" ]]; then
    die "Cleanup incomplete: remaining resources for $COMPOSE_PROJECT (containers='${remaining_containers}' volumes='${remaining_volumes}' networks='${remaining_networks}')"
  fi

  rm -rf "$INSTANCE_DIR"

  if [[ -d "$EVIDENCE_DIR" ]]; then
    local artifact_count
    artifact_count="$(find "$EVIDENCE_DIR" -type f | wc -l | tr -d ' ')"
    echo "CLEANUP COMPLETE"
    echo "SCRATCH_REMOVED=$INSTANCE_DIR"
    echo "EVIDENCE_PRESERVED=$EVIDENCE_DIR ($artifact_count file(s))"
  else
    echo "CLEANUP COMPLETE (no evidence directory was created at $EVIDENCE_DIR)"
  fi
}

main() {
  [[ $# -ge 1 ]] || { usage; exit 1; }
  local cmd="$1"
  shift
  case "$cmd" in
    launch)   cmd_launch "$@" ;;
    doctor)   cmd_doctor "$@" ;;
    req)      cmd_req "$@" ;;
    db-query) cmd_db_query "$@" ;;
    logs)     cmd_logs "$@" ;;
    env)      cmd_env "$@" ;;
    cleanup)  cmd_cleanup "$@" ;;
    -h|--help|help) usage ;;
    *) die "Unknown command: $cmd (run with --help)" ;;
  esac
}

main "$@"
