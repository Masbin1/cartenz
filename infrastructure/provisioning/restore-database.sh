#!/usr/bin/env bash
set -Eeuo pipefail

# ============================================================
# LinkedERP - restore an Odoo backup zip as an EXTRA database of an
# existing instance
# ============================================================
#
# The portal's "Restore database" action on a branch instance. An admin
# uploads an Odoo backup zip (odoo.sh or /web/database/manager: dump.sql +
# filestore/ + manifest.json) through the portal; the API writes it in chunks
# to UPLOAD_DIR/<upload_id>.zip and the worker runs this script, which loads
# it into a NEW database "<instance>_<label>" of that instance:
#
#   - the name always matches the instance's dbfilter ^<instance>(_.*)?$, so
#     the database shows up in the instance's own database list straight away;
#   - an existing database is never overwritten (the name must be free);
#   - `odoo-bin db load --neutralize` with the instance's own odoo.conf, so the
#     filestore lands in the instance's data_dir and outgoing mail, crons and
#     webhooks are off before anything can run against the copy;
#   - the uploaded zip is deleted when the script ends, success or failure.
#
# With --replace the backup REPLACES the instance's main database instead
# (db_name in odoo.conf, else the instance name). Destructive by design:
#   1. the backup is loaded into a temporary "<db>_replacing" first, so a bad
#      zip fails here with the old database untouched;
#   2. only then the instance is stopped, the old database and its filestore
#      are dropped, and the temporary one is renamed into place;
#   3. the instance is started again if it was running before.
# The label is ignored in this mode (pass "main").
#
# The zip is never accepted as a path: only an upload id, looked up inside
# UPLOAD_DIR, so no argument can make this script read a file elsewhere.
#
# Usage:
#   restore-database.sh <instance_name> <label> <upload_id> [--replace]
#
# Example:
#   restore-database.sh omnisurge-staging nofl 3f2a...-uuid
#   -> database omnisurge-staging_nofl
# ============================================================

PROJECTS_DIR="/opt/odoo/projects"
UPLOAD_DIR="/opt/cartenz/.runtime/db-uploads"
ODOO_USER="odoo"
ODOO_BASE_PATH="/opt/odoo/odoo-server"
ODOO_PYTHON="/opt/odoo/venv/bin/python"

usage() {
    echo
    echo "Usage:"
    echo "  restore-database.sh <instance_name> <label> <upload_id> [--replace]"
    echo
    exit 1
}

fail() { echo "ERROR: $*" >&2; exit 1; }

[[ "${EUID}" -eq 0 ]] || fail "This script must be run as root."
[[ $# -eq 3 || ( $# -eq 4 && "$4" == "--replace" ) ]] || usage

INSTANCE_NAME="$1"
LABEL="$2"
UPLOAD_ID="$3"
REPLACE=false
[[ "${4:-}" == "--replace" ]] && REPLACE=true

[[ "$INSTANCE_NAME" =~ ^[a-z0-9][a-z0-9_-]{1,30}$ ]] || fail "Invalid instance name: '${INSTANCE_NAME}'."
[[ "$LABEL" =~ ^[a-z0-9][a-z0-9_]{0,19}$ ]] \
    || fail "Invalid label '${LABEL}': lowercase letters, digits and '_', 1 to 20 characters."
[[ "$UPLOAD_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] \
    || fail "Invalid upload id: '${UPLOAD_ID}'."

ZIP_PATH="${UPLOAD_DIR}/${UPLOAD_ID}.zip"
WORK_DIR=""
DB_CREATED_BY_US=false
DB_NAME="${INSTANCE_NAME}_${LABEL}"
DATA_DIR=""
PG_PORT=""

cleanup() {
    local exit_code=$?
    [[ -n "$WORK_DIR" ]] && rm -rf "$WORK_DIR"
    # The upload is single-use: removed whatever the outcome, so a 2 GB zip
    # never lingers on a small disk.
    rm -f "$ZIP_PATH" "${UPLOAD_DIR}/${UPLOAD_ID}.json"
    if (( exit_code != 0 )) && [[ "$DB_CREATED_BY_US" == true ]]; then
        echo "ERROR: restore failed; removing the partial database '${DB_NAME}'." >&2
        sudo -u postgres dropdb ${PG_PORT:+-p "$PG_PORT"} --if-exists "$DB_NAME" 2>/dev/null || true
        [[ -n "$DATA_DIR" ]] && rm -rf "${DATA_DIR}/filestore/${DB_NAME}"
    fi
    exit "$exit_code"
}
trap cleanup EXIT

[[ -f "$ZIP_PATH" && ! -L "$ZIP_PATH" ]] || fail "No uploaded backup for id ${UPLOAD_ID}."

CONFIG_FILE="${PROJECTS_DIR}/${INSTANCE_NAME}/config/odoo.conf"
[[ -f "$CONFIG_FILE" ]] || fail "Instance '${INSTANCE_NAME}' not found (${CONFIG_FILE})."

conf_value() {
    sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\1/p" "$CONFIG_FILE" | tail -1
}
DATA_DIR="$(conf_value data_dir)"
PG_PORT="$(conf_value db_port)"
[[ "$PG_PORT" =~ ^[0-9]+$ ]] || PG_PORT=""
[[ -n "$DATA_DIR" ]] || fail "No data_dir in ${CONFIG_FILE}."

TARGET_DB=""
if [[ "$REPLACE" == true ]]; then
    TARGET_DB="$(conf_value db_name)"
    [[ -n "$TARGET_DB" && "$TARGET_DB" != "False" ]] || TARGET_DB="$INSTANCE_NAME"
    [[ "$TARGET_DB" =~ ^[a-z0-9][a-z0-9_-]{1,50}$ ]] || fail "Unexpected main database name '${TARGET_DB}'."
    # Loaded under a temporary name; swapped in only once the load succeeded.
    DB_NAME="${TARGET_DB}_replacing"
    sudo -u postgres dropdb ${PG_PORT:+-p "$PG_PORT"} --if-exists "$DB_NAME" 2>/dev/null || true
    rm -rf "${DATA_DIR}/filestore/${DB_NAME}"
fi

(( ${#DB_NAME} <= 63 )) || fail "Database name '${DB_NAME}' is longer than 63 characters."
if sudo -u postgres psql ${PG_PORT:+-p "$PG_PORT"} -tAc \
    "SELECT 1 FROM pg_database WHERE datname = '${DB_NAME}'" | grep -q 1; then
    fail "Database '${DB_NAME}' already exists. Choose another label, or delete it first."
fi

# --- the zip is an Odoo backup for this host's Odoo series ------------------
unzip -tqq "$ZIP_PATH" >/dev/null 2>&1 || fail "The uploaded file is not a readable zip file."
unzip -l "$ZIP_PATH" dump.sql >/dev/null 2>&1 \
    || fail "The zip has no dump.sql. Upload an Odoo backup made with 'zip (includes filestore)'."

HOST_SERIES="$(sed -nE 's/^version_info = \(([0-9]+), ([0-9]+).*/\1.\2/p' "${ODOO_BASE_PATH}/odoo/release.py" | head -1)"
DUMP_SERIES="$(unzip -p "$ZIP_PATH" manifest.json 2>/dev/null \
    | python3 -c 'import json,sys
try:
    m = json.load(sys.stdin)
except Exception:
    sys.exit(0)
print(m.get("major_version") or ".".join(str(v) for v in (m.get("version_info") or [])[:2]))' \
    || true)"
DUMP_SERIES="${DUMP_SERIES##*~}"
if [[ -n "$DUMP_SERIES" && -n "$HOST_SERIES" && "$DUMP_SERIES" != "$HOST_SERIES" ]]; then
    fail "The backup is Odoo ${DUMP_SERIES}, but this instance runs Odoo ${HOST_SERIES}."
fi
[[ -z "$DUMP_SERIES" ]] && echo "WARN: the zip has no readable manifest.json; the Odoo version was not checked." >&2

# The odoo user cannot read UPLOAD_DIR; hand it a private copy.
WORK_DIR="$(mktemp -d /var/tmp/cartenz-dbrestore-XXXXXX)"
chown "$ODOO_USER" "$WORK_DIR"
chmod 700 "$WORK_DIR"
install -o "$ODOO_USER" -m 0600 "$ZIP_PATH" "${WORK_DIR}/backup.zip"
rm -f "$ZIP_PATH"

# `odoo-bin db` takes no --logfile, so it gets a private copy of the
# instance's config without one: the loader's output then comes back here
# instead of into the running instance's odoo.log.
RUN_CONFIG="${WORK_DIR}/odoo.conf"
grep -vE '^[[:space:]]*logfile[[:space:]]*=' "$CONFIG_FILE" > "$RUN_CONFIG"
chown "$ODOO_USER" "$RUN_CONFIG"
chmod 600 "$RUN_CONFIG"

echo "Loading the backup into '${DB_NAME}' and neutralizing (this can take a while)..."
LOAD_LOG="${WORK_DIR}/load.log"
DB_CREATED_BY_US=true
set +e
sudo -u "$ODOO_USER" -H env TMPDIR="$WORK_DIR" "$ODOO_PYTHON" "${ODOO_BASE_PATH}/odoo-bin" \
    db -c "$RUN_CONFIG" \
    load --neutralize "$DB_NAME" "${WORK_DIR}/backup.zip" \
    > "$LOAD_LOG" 2>&1
LOAD_EXIT=$?
set -e
if (( LOAD_EXIT != 0 )); then
    echo "ERROR: loading the backup failed (exit ${LOAD_EXIT}). Last lines:" >&2
    tail -n 30 "$LOAD_LOG" >&2 || true
    exit "$LOAD_EXIT"
fi

NEUTRALIZED="$(sudo -u postgres psql ${PG_PORT:+-p "$PG_PORT"} -tAq -d "$DB_NAME" \
    -c "SELECT value FROM ir_config_parameter WHERE key = 'database.is_neutralized'" | tr -d '[:space:]')"
[[ "$NEUTRALIZED" == "True" || "$NEUTRALIZED" == "true" ]] \
    || fail "The restored database is not marked neutralized; removing it."

if [[ "$REPLACE" != true ]]; then
    echo "OK: database '${DB_NAME}' restored and neutralized for instance '${INSTANCE_NAME}'."
    exit 0
fi

# --- swap the loaded copy in as the main database ---------------------------
SERVICE="odoo-${INSTANCE_NAME}.service"
WAS_ACTIVE=false
systemctl is-active --quiet "$SERVICE" && WAS_ACTIVE=true
echo "Stopping ${SERVICE} and replacing database '${TARGET_DB}'..."
systemctl stop "$SERVICE" 2>/dev/null || true

# The loaded copy is kept from here on whatever happens: once the old
# database is dropped, it is the only one left.
DB_CREATED_BY_US=false
PSQL=(sudo -u postgres psql ${PG_PORT:+-p "$PG_PORT"} -v ON_ERROR_STOP=1 -tAq -d postgres)
"${PSQL[@]}" -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('${TARGET_DB}', '${DB_NAME}') AND pid <> pg_backend_pid()" >/dev/null
sudo -u postgres dropdb ${PG_PORT:+-p "$PG_PORT"} --if-exists "$TARGET_DB" \
    || fail "Could not drop the old database '${TARGET_DB}'."
rm -rf "${DATA_DIR}/filestore/${TARGET_DB}"
"${PSQL[@]}" -c "ALTER DATABASE \"${DB_NAME}\" RENAME TO \"${TARGET_DB}\"" \
    || fail "Could not rename '${DB_NAME}' to '${TARGET_DB}'."
if [[ -d "${DATA_DIR}/filestore/${DB_NAME}" ]]; then
    mv "${DATA_DIR}/filestore/${DB_NAME}" "${DATA_DIR}/filestore/${TARGET_DB}"
fi

if [[ "$WAS_ACTIVE" == true ]]; then
    systemctl start "$SERVICE" || fail "Database replaced, but ${SERVICE} did not start again."
fi
echo "OK: main database '${TARGET_DB}' of instance '${INSTANCE_NAME}' replaced from the backup and neutralized."
