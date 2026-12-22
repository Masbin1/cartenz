#!/usr/bin/env bash
set -Eeuo pipefail

# ============================================================
# LinkedERP - set an existing instance's dbfilter to ^<db_name>(_.*)?$
# and restart it.
# ============================================================
#
# Operator-run, as root. New instances get this filter from create_project;
# this brings an older instance in line without renaming anything.
#
# Usage:
#   apply-dbfilter.sh <instance_name>
# ============================================================

[[ "$EUID" -eq 0 ]] || { echo "ERROR: Run as root." >&2; exit 1; }
[[ $# -eq 1 ]] || { echo "Usage: $(basename "$0") <instance_name>" >&2; exit 1; }
NAME="$1"
[[ "$NAME" =~ ^[a-z0-9][a-z0-9_-]{1,30}$ ]] || { echo "ERROR: Invalid name '${NAME}'." >&2; exit 1; }

CONF=""
for base in /opt/odoo /opt/odoo20; do
    [[ -f "${base}/projects/${NAME}/config/odoo.conf" ]] && CONF="${base}/projects/${NAME}/config/odoo.conf" && break
done
[[ -n "$CONF" ]] || { echo "ERROR: No odoo.conf for '${NAME}'." >&2; exit 1; }

DB_NAME="$(sed -nE 's/^[[:space:]]*db_name[[:space:]]*=[[:space:]]*([A-Za-z0-9_-]+).*/\1/p' "$CONF" | head -1)"
[[ -n "$DB_NAME" ]] || { echo "ERROR: No db_name in ${CONF}." >&2; exit 1; }

if grep -qE '^[[:space:]]*dbfilter[[:space:]]*=' "$CONF"; then
    sed -i -E "s#^([[:space:]]*dbfilter[[:space:]]*=).*#\1 ^${DB_NAME}(_.*)?\$#" "$CONF"
else
    sed -i -E "s#^([[:space:]]*db_name[[:space:]]*=.*)#\1\ndbfilter = ^${DB_NAME}(_.*)?\$#" "$CONF"
fi
grep -E '^[[:space:]]*(db_name|dbfilter)' "$CONF"

systemctl restart "odoo-${NAME}.service"
sleep 3
systemctl is-active "odoo-${NAME}.service"
echo "OK: ${NAME} dbfilter is ^${DB_NAME}(_.*)?\$"
