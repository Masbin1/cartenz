#!/usr/bin/env bash
# ============================================================
# LinkedERP - apply a resource profile to an existing instance (ADR-096 §4)
# ============================================================
#
# Instances created before ADR-096 run with workers = 2, 2 GiB / 2.5 GiB memory
# limits per worker and no MemoryMax on the unit: one busy instance may take the
# whole host. This script brings one instance onto a profile:
#
#   1. odoo.conf: workers, max_cron_threads, limit_memory_soft/hard rewritten in
#      place (a timestamped copy is kept beside it)
#   2. /etc/systemd/system/odoo-<name>.service.d/10-resources.conf written
#   3. Nginx: /websocket follows the profile (the gevent port with workers > 0,
#      the HTTP port with workers = 0, where Odoo serves it threaded)
#   4. daemon-reload, `nginx -t`, restart the unit, wait for it to answer
#
# An operator's tool, run directly as root. It restarts the instance, so it is
# deliberately NOT in the platform's sudoers allow-list.
#
# Usage:
#   apply-resource-profile.sh <project_name> <pool|dedicated|light>
#   DRY_RUN=1 apply-resource-profile.sh <project_name> <profile>   # show, change nothing
#   NO_RESTART=1 apply-resource-profile.sh ...   # write files; restart later by hand
#
# Any failure after a file was changed restores the previous odoo.conf, drop-in
# and Nginx site and restarts the unit on them.
set -Eeuo pipefail

BASE_DIRS=("/opt/odoo" "/opt/odoo20")
SYSTEMD_DIR="/etc/systemd/system"
NGINX_AVAILABLE="/etc/nginx/sites-available"
DRY_RUN="${DRY_RUN:-0}"
NO_RESTART="${NO_RESTART:-0}"

info() { echo "[INFO] $*"; }
ok()   { echo "[OK]   $*"; }
fail() { echo "[ERROR] $*" >&2; exit 1; }

[[ "$EUID" -eq 0 ]] || fail "Run as root."
[[ $# -eq 2 ]] || fail "Usage: $0 <project_name> <pool|dedicated|light>"

PROJECT_NAME="$1"
PROFILE="$2"

[[ "$PROJECT_NAME" =~ ^[a-z0-9][a-z0-9_-]{1,30}$ ]] || fail "Invalid project name '${PROJECT_NAME}'."

# The profile table is the one the create scripts use. Prefer the installed,
# root-owned copy; fall back to the repository copy beside this script.
PROFILES_FILE=""
for candidate in /opt/odoo/scripts/resource-profiles.sh \
    "$(dirname "$(readlink -f "$0")")/host/resource-profiles.sh"; do
    if [[ -f "$candidate" ]]; then PROFILES_FILE="$candidate"; break; fi
done
[[ -n "$PROFILES_FILE" ]] || fail "resource-profiles.sh not found."
# shellcheck source=host/resource-profiles.sh
source "$PROFILES_FILE"
resource_profile "$PROFILE" || fail "Unknown profile '${PROFILE}' (pool, dedicated or light)."

PROJECT_DIR=""
for base in "${BASE_DIRS[@]}"; do
    if [[ -f "${base}/projects/${PROJECT_NAME}/config/odoo.conf" ]]; then
        PROJECT_DIR="${base}/projects/${PROJECT_NAME}"
        break
    fi
done
[[ -n "$PROJECT_DIR" ]] || fail "No odoo.conf for '${PROJECT_NAME}' under ${BASE_DIRS[*]}."

CONFIG_FILE="${PROJECT_DIR}/config/odoo.conf"
SERVICE_NAME="odoo-${PROJECT_NAME}"
DROPIN_DIR="${SYSTEMD_DIR}/${SERVICE_NAME}.service.d"
DROPIN_FILE="${DROPIN_DIR}/10-resources.conf"
NGINX_FILE="${NGINX_AVAILABLE}/${PROJECT_NAME}"

systemctl cat "${SERVICE_NAME}.service" >/dev/null 2>&1 || fail "No unit ${SERVICE_NAME}.service."

conf_value() {
    sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*([^[:space:];]+).*/\\1/p" "$CONFIG_FILE" | head -1
}

HTTP_PORT="$(conf_value http_port)"
GEVENT_PORT="$(conf_value gevent_port)"
[[ "$HTTP_PORT" =~ ^[0-9]+$ ]] || fail "No http_port in ${CONFIG_FILE}."
[[ -n "$GEVENT_PORT" ]] || GEVENT_PORT=$((HTTP_PORT + 1))
if (( PROFILE_WORKERS == 0 )); then WEBSOCKET_PORT="$HTTP_PORT"; else WEBSOCKET_PORT="$GEVENT_PORT"; fi

echo "Project ${PROJECT_NAME}: ${CONFIG_FILE}"
echo "  now:  workers=$(conf_value workers) max_cron_threads=$(conf_value max_cron_threads)" \
    "limit_memory_soft=$(conf_value limit_memory_soft) limit_memory_hard=$(conf_value limit_memory_hard)" \
    "MemoryMax=$(systemctl show "$SERVICE_NAME" -p MemoryMax --value)"
echo "  new:  workers=${PROFILE_WORKERS} max_cron_threads=${PROFILE_MAX_CRON}" \
    "limit_memory_soft=${PROFILE_LIMIT_SOFT} limit_memory_hard=${PROFILE_LIMIT_HARD}" \
    "MemoryHigh=${PROFILE_MEMORY_HIGH} MemoryMax=${PROFILE_MEMORY_MAX} CPUQuota=${PROFILE_CPU_QUOTA}" \
    "websocket->:${WEBSOCKET_PORT}"

if [[ "$DRY_RUN" == "1" ]]; then
    echo "DRY_RUN=1: nothing changed."
    exit 0
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="$(mktemp -d "/var/tmp/cartenz-profile-${PROJECT_NAME}-XXXXXX")"
cp -a "$CONFIG_FILE" "${BACKUP_DIR}/odoo.conf"
[[ -f "$DROPIN_FILE" ]] && cp -a "$DROPIN_FILE" "${BACKUP_DIR}/10-resources.conf"
[[ -f "$NGINX_FILE" ]] && cp -a "$NGINX_FILE" "${BACKUP_DIR}/nginx-site"
cp -a "$CONFIG_FILE" "${CONFIG_FILE}.bak-${STAMP}"

# shellcheck disable=SC2317  # invoked through the EXIT trap
rollback() {
    local code=$?
    (( code == 0 )) && return
    echo "[ERROR] Failed; restoring the previous configuration from ${BACKUP_DIR}." >&2
    cp -a "${BACKUP_DIR}/odoo.conf" "$CONFIG_FILE"
    if [[ -f "${BACKUP_DIR}/10-resources.conf" ]]; then
        cp -a "${BACKUP_DIR}/10-resources.conf" "$DROPIN_FILE"
    else
        rm -f "$DROPIN_FILE"
    fi
    [[ -f "${BACKUP_DIR}/nginx-site" ]] && cp -a "${BACKUP_DIR}/nginx-site" "$NGINX_FILE"
    systemctl daemon-reload || true
    if nginx -t >/dev/null 2>&1; then systemctl reload nginx || true; fi
    [[ "$NO_RESTART" == "1" ]] || systemctl restart "$SERVICE_NAME" || true
    exit "$code"
}
trap rollback EXIT

# --- 1. odoo.conf --------------------------------------------------------------
set_conf() {
    local key="$1" value="$2"
    if grep -qE "^[[:space:]]*${key}[[:space:]]*=" "$CONFIG_FILE"; then
        sed -i -E "s|^[[:space:]]*${key}[[:space:]]*=.*|${key} = ${value}|" "$CONFIG_FILE"
    else
        printf '%s = %s\n' "$key" "$value" >> "$CONFIG_FILE"
    fi
}
set_conf workers "$PROFILE_WORKERS"
set_conf max_cron_threads "$PROFILE_MAX_CRON"
set_conf limit_memory_soft "$PROFILE_LIMIT_SOFT"
set_conf limit_memory_hard "$PROFILE_LIMIT_HARD"
ok "odoo.conf updated (previous copy: ${CONFIG_FILE}.bak-${STAMP})"

# --- 2. systemd drop-in --------------------------------------------------------
mkdir -p "$DROPIN_DIR"
resource_profile_dropin > "$DROPIN_FILE"
chmod 644 "$DROPIN_FILE"
systemctl daemon-reload
ok "drop-in written: ${DROPIN_FILE}"

# --- 3. Nginx /websocket upstream ----------------------------------------------
if [[ -f "$NGINX_FILE" ]]; then
    # Only the server line inside the `_gevent` upstream block is touched.
    sed -i -E "/^upstream odoo_${PROJECT_NAME}_gevent[[:space:]]*\\{/,/\\}/ s|server 127\\.0\\.0\\.1:[0-9]+;|server 127.0.0.1:${WEBSOCKET_PORT};|" "$NGINX_FILE"
    nginx -t >/dev/null 2>&1 || fail "nginx -t failed after editing ${NGINX_FILE}."
    systemctl reload nginx
    ok "Nginx /websocket -> 127.0.0.1:${WEBSOCKET_PORT}"
else
    info "no Nginx site at ${NGINX_FILE}; skipped"
fi

# --- 4. restart and wait -------------------------------------------------------
if [[ "$NO_RESTART" == "1" ]]; then
    trap - EXIT
    info "NO_RESTART=1: run 'systemctl restart ${SERVICE_NAME}' to apply."
    exit 0
fi

systemctl restart "$SERVICE_NAME"
for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:${HTTP_PORT}/web/health"; then
        trap - EXIT
        ok "${SERVICE_NAME} answers /web/health on :${HTTP_PORT}"
        echo "  MemoryMax now: $(systemctl show "$SERVICE_NAME" -p MemoryMax --value)" \
            " MemoryCurrent: $(systemctl show "$SERVICE_NAME" -p MemoryCurrent --value)"
        rm -rf "$BACKUP_DIR"
        exit 0
    fi
    sleep 2
done
fail "${SERVICE_NAME} did not answer /web/health within 60 s."
