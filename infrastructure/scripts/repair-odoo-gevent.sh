#!/usr/bin/env bash
#
# LinkedERP - give an Odoo venv a working gevent (ADR-096, section 1).
#
# Every Odoo instance with `workers > 0` forks one evented child,
# `odoo-bin gevent`, which serves /websocket (live chat, notifications, the bus).
# When the venv has no gevent, that child dies on import and the prefork master
# respawns it about every two seconds, forever. Measured on the Cartenz host on
# 3 December 2026: about 0.9 CPU core burnt per instance, no websocket for any
# user, and a syslog growing by roughly 2.3 MB a minute.
#
# The cause on this host: the Odoo 19 checkout's requirements.txt pins
# gevent==21.8.0 for Python 3.10, which ships no cp310 wheel and whose sdist
# fails to build here, and the pin was removed locally to let
# `pip install -r requirements.txt` finish. Odoo then ran without gevent.
#
# What this installs, and why exactly these versions (all verified on this host
# with pip --dry-run and a throwaway `odoo-bin gevent` run before being written
# down here):
#
#   gevent==21.12.0        first gevent with a manylinux cp310 wheel that still
#                          accepts the venv's greenlet==1.1.2
#   zope.event==4.5.0      gevent dependency
#   zope.interface==5.5.2  gevent dependency; the oldest cp310 wheel on PyPI
#   setuptools==80.9.0     gevent 21.12 imports pkg_resources at start-up, which
#                          setuptools 81+ no longer ships (the venv had 84.0.0)
#
# They are installed with --no-deps and --only-binary=:all:, so nothing else in
# the venv moves. That matters: an unpinned install here upgrades cryptography
# breaks every project's provisioning (see the google-auth row in the
# troubleshooting table of docs/guides/odoo-version-templates.md).
#
# Nothing is restarted. The running prefork masters respawn the gevent child on
# their own, and the next respawn imports the newly installed gevent.
#
# Usage (as root):
#   DRY_RUN=1 infrastructure/scripts/repair-odoo-gevent.sh            # preview
#   infrastructure/scripts/repair-odoo-gevent.sh                      # /opt/odoo/venv
#   infrastructure/scripts/repair-odoo-gevent.sh /opt/odoo/venv       # explicit venv
#
# Rollback (as root), if ever needed:
#   /opt/odoo/venv/bin/python -m pip uninstall -y gevent zope.event zope.interface
#   /opt/odoo/venv/bin/python -m pip install --no-deps setuptools==<previous version>
# The previous setuptools version is printed before anything changes.
#
# Exit code: 0 when gevent imports afterwards and no instance on this venv is
# still respawning its gevent child; 1 otherwise.
set -Eeuo pipefail

VENV_DIR="${1:-/opt/odoo/venv}"
PYTHON_BIN="${VENV_DIR}/bin/python"
ODOO_USER="${ODOO_USER:-odoo}"
DRY_RUN="${DRY_RUN:-0}"

info() { printf '  %s\n' "$*"; }
ok()   { printf '  OK    %s\n' "$*"; }
warn() { printf '  WARN  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*" >&2; exit 1; }

if [[ "$EUID" -ne 0 ]]; then
    fail "Run as root: sudo $0 ${VENV_DIR}"
fi

[[ -x "$PYTHON_BIN" ]] || fail "No Python at ${PYTHON_BIN}; pass the venv directory as the first argument."

PY_VERSION="$("$PYTHON_BIN" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"

# A venv that already imports gevent and its start-up dependency is left alone.
gevent_imports() {
    runuser -u "$ODOO_USER" -- "$PYTHON_BIN" -W ignore -c \
        'import gevent, gevent.monkey, gevent.events; print(gevent.__version__)' 2>/dev/null
}

echo "Odoo venv gevent repair - ${VENV_DIR} (Python ${PY_VERSION})"

if version="$(gevent_imports)"; then
    ok "gevent ${version} already imports in ${VENV_DIR}; nothing to do."
    NEEDS_INSTALL=0
else
    NEEDS_INSTALL=1
fi

if [[ "$NEEDS_INSTALL" -eq 1 ]]; then
    case "$PY_VERSION" in
        3.10)
            PINS=("gevent==21.12.0" "zope.event==4.5.0" "zope.interface==5.5.2" "setuptools==80.9.0")
            ;;
        *)
            fail "Only Python 3.10 (the Odoo 19 venv on Ubuntu 22.04) is covered. For ${PY_VERSION}, install the gevent pin from that Odoo checkout's requirements.txt (the Odoo 20 venv on 3.12 already has gevent 24.2.1)."
            ;;
    esac

    PREVIOUS_SETUPTOOLS="$("$PYTHON_BIN" -m pip show setuptools 2>/dev/null | sed -n 's/^Version: //p')"
    info "setuptools before this run: ${PREVIOUS_SETUPTOOLS:-not installed}"
    info "installing (no dependencies, wheels only): ${PINS[*]}"

    # The dry run is always shown, so the operator sees exactly what moves.
    "$PYTHON_BIN" -m pip install --disable-pip-version-check --dry-run --no-deps \
        --only-binary=:all: "${PINS[@]}" 2>&1 | grep -E '^(Would install|ERROR)' || true

    if [[ "$DRY_RUN" == "1" ]]; then
        info "DRY_RUN=1: nothing installed."
        exit 0
    fi

    "$PYTHON_BIN" -m pip install --disable-pip-version-check --quiet --no-deps \
        --only-binary=:all: "${PINS[@]}"

    if version="$(gevent_imports)"; then
        ok "gevent ${version} now imports as ${ODOO_USER}."
    else
        fail "gevent still does not import as ${ODOO_USER}; nothing else was changed. Run: runuser -u ${ODOO_USER} -- ${PYTHON_BIN} -c 'import gevent.monkey, gevent.events'"
    fi
fi

# --- Confirm the running instances on this venv stopped respawning -----------
#
# Judged per unit on three samples two seconds apart: a prefork master whose
# gevent child is never older than 10 seconds is still respawning. A sample can
# fall between a child's death and its respawn, so "no child seen" alone is not
# read as healthy; a master with no children at all is threaded (workers = 0).
gevent_age() {
    ps -o etimes=,args= --ppid "$1" 2>/dev/null | awk '/odoo-bin gevent/ {print $1; exit}'
}

mapfile -t UNITS < <(systemctl list-units --type=service --all --no-legend --plain 2>/dev/null \
    | awk '{print $1}' | grep -E '^odoo-.+\.service$' || true)

STILL_LOOPING=0
CHECKED=0
if [[ "$DRY_RUN" != "1" ]]; then
    # Let a respawn that was already in flight pick up the new package.
    sleep 12
fi
for unit in "${UNITS[@]}"; do
    main_pid="$(systemctl show "$unit" -p MainPID --value 2>/dev/null || echo 0)"
    [[ "$main_pid" =~ ^[1-9][0-9]*$ ]] || continue
    # Only instances running from this venv.
    tr '\0' ' ' < "/proc/${main_pid}/cmdline" 2>/dev/null | grep -q "^${PYTHON_BIN} " || continue
    if [[ "$(ps -o pid= --ppid "$main_pid" 2>/dev/null | wc -l)" -eq 0 ]]; then
        info "${unit}: threaded (workers = 0), no gevent child."
        continue
    fi
    CHECKED=$((CHECKED + 1))
    oldest=-1
    for _ in 1 2 3; do
        age="$(gevent_age "$main_pid")"
        if [[ -n "$age" ]] && (( age > oldest )); then oldest="$age"; fi
        sleep 2
    done
    if (( oldest >= 10 )); then
        ok "${unit}: gevent child up ${oldest}s."
    else
        warn "${unit}: gevent child still respawning (never older than ${oldest/#-1/0}s)."
        STILL_LOOPING=$((STILL_LOOPING + 1))
    fi
done

if [[ "$CHECKED" -eq 0 ]]; then
    info "no running odoo-* unit uses ${PYTHON_BIN}."
fi

if [[ "$STILL_LOOPING" -gt 0 ]]; then
    echo "RESULT: ${STILL_LOOPING} instance(s) still respawning. Check the project's logs/odoo.log for the import error."
    exit 1
fi
echo "RESULT: gevent in place; ${CHECKED} instance(s) checked."
exit 0
