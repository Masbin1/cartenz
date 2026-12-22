#!/usr/bin/env bash
set -Eeuo pipefail

# ============================================================
# LinkedERP - rename ONE Odoo instance (unit, database, directory,
# filestore, Nginx site, certificate) and apply the per-instance dbfilter.
# ============================================================
#
# Operator-run, as root. Not in sudoers: the platform never renames on its
# own. Written for the move from `<project>-i-<id>` names to
# `<project>-<branch>` names (dbfilter `^<instance>(_.*)?$`), so an instance
# can hold more than one database (`al3-main`, `al3-main_staging`, ...).
#
# Usage:
#   rename-instance.sh <old_name> <new_name> [<old_db>:<new_db> ...]
#
# Example:
#   rename-instance.sh al3-i-d4ef3d17 al3-main al3-staging:al3-main_staging
#
# The main database is renamed <old_name> -> <new_name> (read from db_name in
# odoo.conf). Each extra <old_db>:<new_db> pair is renamed as well, filestore
# included, and must end up matching ^<new_name>_ to stay visible.
#
# Steps: stop unit -> rename databases + filestores -> move directory ->
# rewrite odoo.conf/unit/Nginx -> start -> new certificate -> drop old one.
# Not reversible by itself; run backup-project.sh <old_name> first if the
# data matters. Exit 0 means the instance answers under the new name.
# ============================================================

BASE_DOMAIN="${BASE_DOMAIN:-masbintang.space}"
HTTPS_EMAIL="${HTTPS_EMAIL:-}"
SYSTEMD_DIR="/etc/systemd/system"
NGINX_AVAILABLE="/etc/nginx/sites-available"
NGINX_ENABLED="/etc/nginx/sites-enabled"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log()  { printf '\n== %s ==\n' "$*"; }
info() { printf '   %s\n' "$*"; }
fail() { echo "ERROR: $*" >&2; exit 1; }

[[ "$EUID" -eq 0 ]] || fail "Run as root."
[[ $# -ge 2 ]] || fail "Usage: $(basename "$0") <old_name> <new_name> [<old_db>:<new_db> ...]"

OLD="$1"; NEW="$2"; shift 2
NAME_RE='^[a-z0-9][a-z0-9-]{1,30}$'
[[ "$OLD" =~ ^[a-z0-9][a-z0-9_-]{1,30}$ ]] || fail "Invalid old name '${OLD}'."
[[ "$NEW" =~ $NAME_RE ]] || fail "Invalid new name '${NEW}' (a-z, 0-9, '-', max 31; no '_')."
[[ "$OLD" != "$NEW" ]] || fail "Old and new name are the same."

if [[ -z "$HTTPS_EMAIL" && -f /opt/cartenz/.env ]]; then
    HTTPS_EMAIL="$(sed -nE 's/^PROJECT_HTTPS_EMAIL=["]?([^"]*)["]?$/\1/p' /opt/cartenz/.env | head -1)"
fi
[[ -n "$HTTPS_EMAIL" ]] || fail "HTTPS_EMAIL not set and PROJECT_HTTPS_EMAIL not found in /opt/cartenz/.env."

OLD_DIR=""; BASE_DIR=""
for base in /opt/odoo /opt/odoo20; do
    if [[ -d "${base}/projects/${OLD}" ]]; then OLD_DIR="${base}/projects/${OLD}"; BASE_DIR="$base"; break; fi
done
[[ -n "$OLD_DIR" ]] || fail "No instance directory for '${OLD}' under /opt/odoo or /opt/odoo20."
NEW_DIR="${BASE_DIR}/projects/${NEW}"
[[ ! -e "$NEW_DIR" ]] || fail "${NEW_DIR} already exists."
[[ ! -e "${SYSTEMD_DIR}/odoo-${NEW}.service" ]] || fail "odoo-${NEW}.service already exists."
[[ ! -e "${NGINX_AVAILABLE}/${NEW}" ]] || fail "Nginx site ${NEW} already exists."

CONF="${OLD_DIR}/config/odoo.conf"
[[ -f "$CONF" ]] || fail "No ${CONF}."
PG_PORT="$(sed -nE 's/^[[:space:]]*db_port[[:space:]]*=[[:space:]]*([0-9]+).*/\1/p' "$CONF" | head -1)"
PG_PORT="${PG_PORT:-5432}"
OLD_DB="$(sed -nE 's/^[[:space:]]*db_name[[:space:]]*=[[:space:]]*([A-Za-z0-9_-]+).*/\1/p' "$CONF" | head -1)"
[[ -n "$OLD_DB" ]] || fail "No db_name in ${CONF}."
DATA_DIR="$(sed -nE 's/^[[:space:]]*data_dir[[:space:]]*=[[:space:]]*(.+)$/\1/p' "$CONF" | head -1 | tr -d '[:space:]')"
DATA_DIR="${DATA_DIR:-${OLD_DIR}/data}"

psql_q() { sudo -u postgres psql -p "$PG_PORT" -v ON_ERROR_STOP=1 -tAc "$1"; }
db_exists() { [[ "$(psql_q "select 1 from pg_database where datname = '$1'")" == "1" ]]; }

# Pairs: main database first, then the extras.
PAIRS=("${OLD_DB}:${NEW}")
for pair in "$@"; do
    [[ "$pair" =~ ^[A-Za-z0-9_-]+:[a-z0-9][a-z0-9_-]*$ ]] || fail "Bad pair '${pair}' (old_db:new_db)."
    [[ "${pair#*:}" == "${NEW}_"* ]] || fail "'${pair#*:}' must start with '${NEW}_' to pass the dbfilter."
    PAIRS+=("$pair")
done
for pair in "${PAIRS[@]}"; do
    db_exists "${pair%%:*}" || fail "Database '${pair%%:*}' does not exist on port ${PG_PORT}."
    ! db_exists "${pair#*:}" || fail "Database '${pair#*:}' already exists on port ${PG_PORT}."
done

OLD_DOMAIN="${OLD}.${BASE_DOMAIN}"
NEW_DOMAIN="${NEW}.${BASE_DOMAIN}"
info "instance:  ${OLD} -> ${NEW}"
info "directory: ${OLD_DIR} -> ${NEW_DIR}"
for pair in "${PAIRS[@]}"; do info "database:  ${pair%%:*} -> ${pair#*:}"; done
info "domain:    ${OLD_DOMAIN} -> ${NEW_DOMAIN}"

log "1/7  Stopping odoo-${OLD}.service"
systemctl stop "odoo-${OLD}.service" || true
systemctl disable "odoo-${OLD}.service" >/dev/null 2>&1 || true

log "2/7  Renaming databases and filestores"
for pair in "${PAIRS[@]}"; do
    from="${pair%%:*}"; to="${pair#*:}"
    psql_q "select pg_terminate_backend(pid) from pg_stat_activity where datname = '${from}' and pid <> pg_backend_pid()" >/dev/null
    psql_q "alter database \"${from}\" rename to \"${to}\"" >/dev/null
    info "database ${from} -> ${to}"
    if [[ -d "${DATA_DIR}/filestore/${from}" ]]; then
        mv "${DATA_DIR}/filestore/${from}" "${DATA_DIR}/filestore/${to}"
        info "filestore ${from} -> ${to}"
    fi
    # web.base.url points at the old host; Odoo would keep emailing old links.
    sudo -u postgres psql -p "$PG_PORT" -d "$to" -tAc \
        "update ir_config_parameter set value = 'https://${NEW_DOMAIN}' where key = 'web.base.url'" >/dev/null 2>&1 || true
done

log "3/7  Moving the instance directory"
mv "$OLD_DIR" "$NEW_DIR"
info "${NEW_DIR}"

log "4/7  Rewriting odoo.conf, systemd unit and Nginx site"
NEW_CONF="${NEW_DIR}/config/odoo.conf"
sed -i -E \
    -e "s#${OLD_DIR}#${NEW_DIR}#g" \
    -e "s#^([[:space:]]*db_name[[:space:]]*=).*#\1 ${NEW}#" \
    -e "s#^([[:space:]]*dbfilter[[:space:]]*=).*#\1 ^${NEW}(_.*)?\$#" \
    "$NEW_CONF"
grep -qE '^[[:space:]]*dbfilter[[:space:]]*=' "$NEW_CONF" || \
    sed -i -E "s#^([[:space:]]*db_name[[:space:]]*=.*)#\1\ndbfilter = ^${NEW}(_.*)?\$#" "$NEW_CONF"
info "$(grep -E '^[[:space:]]*(db_name|dbfilter)' "$NEW_CONF" | tr '\n' ' ')"

sed -e "s#${OLD_DIR}#${NEW_DIR}#g" -e "s#- ${OLD}\$#- ${NEW}#" \
    "${SYSTEMD_DIR}/odoo-${OLD}.service" > "${SYSTEMD_DIR}/odoo-${NEW}.service"
chmod 644 "${SYSTEMD_DIR}/odoo-${NEW}.service"
rm -f "${SYSTEMD_DIR}/odoo-${OLD}.service"
if [[ -d "${SYSTEMD_DIR}/odoo-${OLD}.service.d" ]]; then
    mv "${SYSTEMD_DIR}/odoo-${OLD}.service.d" "${SYSTEMD_DIR}/odoo-${NEW}.service.d"
fi
systemctl daemon-reload
info "odoo-${NEW}.service"

# A plain HTTP site from the old one: certbot's own SSL block and redirect are
# dropped and re-issued for the new domain in step 6.
OLD_SITE="${NGINX_AVAILABLE}/${OLD}"
NEW_SITE="${NGINX_AVAILABLE}/${NEW}"
HTTP_PORT="$(sed -nE 's/^[[:space:]]*http_port[[:space:]]*=[[:space:]]*([0-9]+).*/\1/p' "$NEW_CONF" | head -1)"
WS_PORT="$(grep -A1 "upstream odoo_${OLD}_gevent" "$OLD_SITE" | sed -nE 's/.*127\.0\.0\.1:([0-9]+).*/\1/p')"
WS_PORT="${WS_PORT:-$((HTTP_PORT + 1))}"
cat > "$NEW_SITE" <<EOF
upstream odoo_${NEW} {
    server 127.0.0.1:${HTTP_PORT};
}

upstream odoo_${NEW}_gevent {
    server 127.0.0.1:${WS_PORT};
}

server {

    listen 80;
    server_name ${NEW_DOMAIN};

    proxy_read_timeout 720s;
    proxy_connect_timeout 720s;
    proxy_send_timeout 720s;

    client_max_body_size 200m;

    access_log /var/log/nginx/odoo-${NEW}.access.log;
    error_log /var/log/nginx/odoo-${NEW}.error.log;

    location /websocket {
        proxy_pass http://odoo_${NEW}_gevent;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_set_header X-Forwarded-Host \$http_host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_redirect off;
    }

    location / {
        proxy_pass http://odoo_${NEW};
        proxy_set_header X-Forwarded-Host \$http_host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_redirect off;
    }
}
EOF
ln -sf "$NEW_SITE" "${NGINX_ENABLED}/${NEW}"
rm -f "${NGINX_ENABLED}/${OLD}" "$OLD_SITE"
nginx -t
systemctl reload nginx
info "Nginx site ${NEW} (HTTP), old site removed"

log "5/7  Starting odoo-${NEW}.service"
systemctl enable --now "odoo-${NEW}.service" >/dev/null 2>&1
for _ in $(seq 1 60); do
    if curl -fsS -o /dev/null "http://127.0.0.1:${HTTP_PORT}/web/login"; then break; fi
    sleep 2
done
systemctl is-active --quiet "odoo-${NEW}.service" || fail "odoo-${NEW}.service did not start; see journalctl -u odoo-${NEW}."
info "active"

log "6/7  Certificate for ${NEW_DOMAIN}"
"${SCRIPT_DIR}/setup-project-https.sh" "$NEW" "$NEW_DOMAIN" "$HTTPS_EMAIL"

log "7/7  Removing the old certificate"
if [[ -d "/etc/letsencrypt/live/${OLD_DOMAIN}" ]]; then
    certbot delete --cert-name "$OLD_DOMAIN" --non-interactive >/dev/null 2>&1 \
        && info "deleted ${OLD_DOMAIN}" || info "could not delete ${OLD_DOMAIN} (harmless; expires on its own)"
else
    info "none"
fi

echo
echo "OK: ${OLD} is now ${NEW} at https://${NEW_DOMAIN} (dbfilter ^${NEW}(_.*)?\$)."
echo "NEW_NAME=${NEW}"
echo "NEW_URL=https://${NEW_DOMAIN}"
