#!/usr/bin/env bash
# ============================================================
# LinkedERP - read the tail of a project's Odoo log (ADR-096 §7)
# ============================================================
#
# Runs as root via the narrow sudoers rule in
# infrastructure/provisioning/99-linkederp-provisioning, called by the platform
# (backend/src/modules/projects/project-logs.service.ts) when someone with
# access to the project opens its log in the portal. The log is
# `<project>/logs/odoo.log`, owned odoo:odoo mode 640 inside a 750 directory,
# which the platform user cannot read.
#
# Read-only. Prints at most the last <lines> lines (default 500, capped at
# 2000) of the current log file and nothing else. It never follows symlinks out
# of the project directory and never reads a rotated file.
#
# Usage:
#   project-logs.sh <project_name> [lines]
set -Eeuo pipefail

BASE_DIRS=("/opt/odoo" "/opt/odoo20")
MAX_LINES=2000

fail() { echo "ERROR: $*" >&2; exit 1; }

[[ "$EUID" -eq 0 ]] || fail "This script must be run as root."
[[ $# -ge 1 && $# -le 2 ]] || fail "Usage: project-logs.sh <project_name> [lines]"

PROJECT_NAME="$1"
LINES="${2:-500}"

[[ "$PROJECT_NAME" =~ ^[a-z0-9][a-z0-9_-]{1,30}$ ]] \
    || fail "Invalid project name '${PROJECT_NAME}'."
if ! [[ "$LINES" =~ ^[0-9]{1,4}$ ]] || (( LINES < 1 || LINES > MAX_LINES )); then
    fail "Lines must be a number from 1 to ${MAX_LINES}."
fi

LOG_FILE=""
for base in "${BASE_DIRS[@]}"; do
    projects_dir="${base}/projects"
    candidate="${projects_dir}/${PROJECT_NAME}/logs/odoo.log"
    [[ -e "$candidate" ]] || continue
    # Anchored to the projects root: a symlinked logs/ or odoo.log that resolves
    # elsewhere is refused rather than read as root.
    resolved="$(realpath -e "$candidate")"
    [[ "$resolved" == "${projects_dir}/${PROJECT_NAME}/logs/odoo.log" ]] \
        || fail "Refusing ${candidate}: it resolves outside the project (${resolved})."
    [[ -f "$resolved" ]] || fail "${candidate} is not a regular file."
    LOG_FILE="$resolved"
    break
done

[[ -n "$LOG_FILE" ]] || fail "No log for '${PROJECT_NAME}' (no logs/odoo.log under ${BASE_DIRS[*]})."

echo "LOG_FILE=${LOG_FILE}"
echo "LOG_SIZE_BYTES=$(stat -c %s "$LOG_FILE")"
echo "LOG_MODIFIED_AT=$(date -u -d "@$(stat -c %Y "$LOG_FILE")" +%Y-%m-%dT%H:%M:%SZ)"
echo "---"
tail -n "$LINES" -- "$LOG_FILE"
