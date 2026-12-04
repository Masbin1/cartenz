#!/usr/bin/env bash
# ============================================================
# LinkedERP - nightly backup of every provisioned project (ADR-096 §5)
# ============================================================
#
# Started by cartenz-backup.service (a oneshot unit fired by
# cartenz-backup.timer, 01:30 WIB) as root. Not in the platform's sudoers
# allow-list: systemd starts it, the platform never does.
#
# For every project directory holding config/odoo.conf under /opt/odoo/projects
# and /opt/odoo20/projects, it runs backup-project.sh <name> at the lowest CPU
# and I/O priority. Retention is backup-project.sh's own: the tiers in
# /etc/cartenz/backup.conf (BACKUP_KEEP_DAILY/WEEKLY/MONTHLY).
#
# Guards:
#   - refuses to start when the root filesystem has less than
#     BACKUP_MIN_FREE_PERCENT free (default 15): a backup that fills the disk
#     takes every instance down with it
#   - one project failing does not stop the others; the exit code is non-zero
#     when any failed, so the unit shows `failed` and the platform's monitor
#     reports it
#
# Writes a one-line JSON summary per run to /var/log/cartenz/backup-runs.jsonl,
# readable by the platform user, so the portal can show the last run without
# root.
#
# Usage (root):
#   backup-all-projects.sh            # every project
#   DRY_RUN=1 backup-all-projects.sh  # list what would be backed up
set -uo pipefail

PROJECT_ROOTS=("/opt/odoo/projects" "/opt/odoo20/projects")
BACKUP_SCRIPT="${BACKUP_SCRIPT:-$(dirname "$(readlink -f "$0")")/backup-project.sh}"
SUMMARY_LOG="${SUMMARY_LOG:-/var/log/cartenz/backup-runs.jsonl}"
DRY_RUN="${DRY_RUN:-0}"

BACKUP_MIN_FREE_PERCENT=15
if [[ -f /etc/cartenz/backup.conf ]]; then
    value="$(sed -nE 's/^[[:space:]]*BACKUP_MIN_FREE_PERCENT=([0-9]+).*/\1/p' /etc/cartenz/backup.conf | tail -1)"
    [[ -n "$value" ]] && BACKUP_MIN_FREE_PERCENT="$value"
fi

[[ "$EUID" -eq 0 ]] || { echo "Run as root." >&2; exit 1; }
[[ -x "$BACKUP_SCRIPT" ]] || { echo "backup-project.sh not found at ${BACKUP_SCRIPT}." >&2; exit 1; }

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
START_S="$(date +%s)"

write_summary() {
    local status="$1" ok="$2" failed="$3" failed_names="$4" note="$5"
    [[ "$DRY_RUN" == "1" ]] && return 0
    mkdir -p "$(dirname "$SUMMARY_LOG")"
    printf '{"started_at":"%s","finished_at":"%s","duration_s":%d,"status":"%s","ok":%d,"failed":%d,"failed_projects":[%s],"note":"%s"}\n' \
        "$STARTED_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(( $(date +%s) - START_S ))" \
        "$status" "$ok" "$failed" "$failed_names" "$note" >> "$SUMMARY_LOG"
    chmod 644 "$SUMMARY_LOG" 2>/dev/null || true
}

used_pct="$(df --output=pcent / | tail -1 | tr -dc '0-9')"
free_pct=$(( 100 - used_pct ))
if (( free_pct < BACKUP_MIN_FREE_PERCENT )); then
    echo "Refusing to back up: / has ${free_pct}% free, below BACKUP_MIN_FREE_PERCENT=${BACKUP_MIN_FREE_PERCENT}." >&2
    write_summary "skipped_low_disk" 0 0 "" "root filesystem ${free_pct}% free"
    exit 1
fi

# "<base-dir> <project-name>" per line. backup-project.sh resolves a project
# under ${BASE_DIR}/projects, and Odoo 20.0 projects live under /opt/odoo20, so
# the base directory travels with the name.
mapfile -t PROJECTS < <(
    for root in "${PROJECT_ROOTS[@]}"; do
        [[ -d "$root" ]] || continue
        for conf in "$root"/*/config/odoo.conf; do
            [[ -f "$conf" ]] || continue
            name="$(basename "$(dirname "$(dirname "$conf")")")"
            [[ "$name" =~ ^[a-z0-9][a-z0-9_-]{1,30}$ ]] || continue
            echo "${root%/projects} ${name}"
        done
    done
)

echo "Nightly backup: ${#PROJECTS[@]} project(s); / has ${free_pct}% free."

OK=0
FAILED=0
FAILED_NAMES=""
for entry in "${PROJECTS[@]}"; do
    base="${entry%% *}"
    name="${entry##* }"
    if [[ "$DRY_RUN" == "1" ]]; then
        echo "  would back up: ${name} (${base})"
        continue
    fi
    echo "--- ${name} (${base}) ---"
    if BASE_DIR="$base" nice -n 19 ionice -c3 "$BACKUP_SCRIPT" "$name"; then
        OK=$((OK + 1))
    else
        FAILED=$((FAILED + 1))
        FAILED_NAMES="${FAILED_NAMES:+${FAILED_NAMES},}\"${name}\""
        echo "FAILED: ${name}" >&2
    fi
done

if (( FAILED > 0 )); then
    write_summary "failed" "$OK" "$FAILED" "$FAILED_NAMES" ""
    echo "RESULT: ${OK} ok, ${FAILED} failed."
    exit 1
fi
write_summary "ok" "$OK" 0 "" ""
echo "RESULT: ${OK} ok."
exit 0
