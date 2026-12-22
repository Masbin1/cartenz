#!/usr/bin/env bash
set -Eeuo pipefail

# ============================================================
# LinkedERP — start a named Odoo instance
# ============================================================
#
# Runs as root via the narrow sudoers rule in
# infrastructure/provisioning/99-linkederp-provisioning.
#
# Usage:
#   start-instance.sh <instance_name>
#
# Example:
#   start-instance.sh acme-staging
#
# The instance_name is the base name without the "odoo-" prefix.
# The script starts odoo-<instance_name>.service and waits up to 30 s
# for it to become active.
#
# Exit code 0 — unit reached active state.
# Exit code 1 — unit not found, failed to start, or timed out.
# ============================================================

ODOO_USER="odoo"
PLATFORM_GROUP="cartenz"

usage() {
  echo "Usage: $(basename "$0") <instance_name>"
  exit 1
}

[[ $# -eq 1 ]] || usage

INSTANCE_NAME="$1"
UNIT="odoo-${INSTANCE_NAME}.service"

# Validate name: same rules as create_project
if ! [[ "$INSTANCE_NAME" =~ ^[a-z0-9][a-z0-9_-]{1,62}$ ]]; then
  echo "ERROR: invalid instance name: ${INSTANCE_NAME}" >&2
  exit 1
fi

# Check the unit exists
if ! systemctl cat "$UNIT" &>/dev/null; then
  echo "ERROR: unit ${UNIT} does not exist on this host" >&2
  exit 1
fi

echo "Starting ${UNIT}..."
systemctl start "$UNIT"

# Wait up to 30 s for active
for i in $(seq 1 30); do
  STATE="$(systemctl is-active "$UNIT" 2>/dev/null || true)"
  if [[ "$STATE" == "active" ]]; then
    echo "OK: ${UNIT} is active"
    exit 0
  fi
  sleep 1
done

STATE="$(systemctl is-active "$UNIT" 2>/dev/null || true)"
echo "ERROR: ${UNIT} did not become active within 30 s (state: ${STATE})" >&2
exit 1
