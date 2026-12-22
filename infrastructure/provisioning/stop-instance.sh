#!/usr/bin/env bash
set -Eeuo pipefail

# ============================================================
# LinkedERP — stop a named Odoo instance
# ============================================================
#
# Runs as root via the narrow sudoers rule in
# infrastructure/provisioning/99-linkederp-provisioning.
#
# Usage:
#   stop-instance.sh <instance_name>
#
# Example:
#   stop-instance.sh acme-staging
#
# Exit code 0 — unit reached inactive/dead state.
# Exit code 1 — unit not found, failed to stop, or timed out.
# ============================================================

usage() {
  echo "Usage: $(basename "$0") <instance_name>"
  exit 1
}

[[ $# -eq 1 ]] || usage

INSTANCE_NAME="$1"
UNIT="odoo-${INSTANCE_NAME}.service"

if ! [[ "$INSTANCE_NAME" =~ ^[a-z0-9][a-z0-9_-]{1,62}$ ]]; then
  echo "ERROR: invalid instance name: ${INSTANCE_NAME}" >&2
  exit 1
fi

if ! systemctl cat "$UNIT" &>/dev/null; then
  echo "ERROR: unit ${UNIT} does not exist on this host" >&2
  exit 1
fi

echo "Stopping ${UNIT}..."
systemctl stop "$UNIT"

for i in $(seq 1 30); do
  STATE="$(systemctl is-active "$UNIT" 2>/dev/null || true)"
  if [[ "$STATE" == "inactive" || "$STATE" == "dead" || "$STATE" == "failed" ]]; then
    echo "OK: ${UNIT} is ${STATE}"
    exit 0
  fi
  sleep 1
done

STATE="$(systemctl is-active "$UNIT" 2>/dev/null || true)"
echo "ERROR: ${UNIT} did not stop within 30 s (state: ${STATE})" >&2
exit 1
