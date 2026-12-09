#!/usr/bin/env bash
# ============================================================
# LinkedERP - install the ADR-096 Phase 1 host pieces, as root, once
# ============================================================
#
# Everything Phase 1 needs on the host that the platform user cannot do. Each
# step is idempotent, checks before it changes, and says what it did. Run with
# DRY_RUN=1 first to see the plan.
#
#   1. gevent in the Odoo 19 venv         (repair-odoo-gevent.sh)
#   2. resource-profiles.sh + create scripts into /opt/odoo/scripts
#   3. sudoers rule (adds project-logs.sh), validated with visudo first
#   4. /etc/cartenz/backup.conf (tiers 7/4/3), cartenz-backup.{service,timer}
#   5. /etc/logrotate.d/odoo-projects, journald cap, rsyslog daily + maxsize
#   6. OOMScoreAdjust=-500 drop-ins for the platform units
#   7. swap in the staged builds the platform user made beforehand
#      (backend/dist.new -> dist, frontend/.next.new -> .next; previous kept as
#      *.prev) and restart cartenz-api, cartenz-worker, cartenz-portal. The swap
#      happens here, not earlier, because replacing .next under a running
#      portal breaks the chunks it is still serving.
#
# It does NOT apply a resource profile to existing instances: that restarts a
# customer's Odoo, so it is a separate, deliberate step per instance:
#   DRY_RUN=1 apply-resource-profile.sh <name> dedicated
#   apply-resource-profile.sh <name> dedicated
#
# Usage:
#   DRY_RUN=1 /opt/cartenz/infrastructure/scripts/install-private-cloud-phase1.sh
#   /opt/cartenz/infrastructure/scripts/install-private-cloud-phase1.sh
set -Eeuo pipefail

REPO="/opt/cartenz"
PROV="${REPO}/infrastructure/provisioning"
DRY_RUN="${DRY_RUN:-0}"
SKIP_RESTART="${SKIP_RESTART:-0}"

step() { printf '\n== %s\n' "$*"; }
ok()   { printf '   OK    %s\n' "$*"; }
skip() { printf '   -     %s\n' "$*"; }
warn() { printf '   WARN  %s\n' "$*"; }
run()  {
    if [[ "$DRY_RUN" == "1" ]]; then
        printf '   would: %s\n' "$*"
    else
        "$@"
    fi
}
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

[[ "$EUID" -eq 0 ]] || fail "Run as root."
[[ -d "$REPO/.git" ]] || fail "No repository at ${REPO}."

# Installs <src> to <dest> with <mode>, only when the content differs.
install_if_changed() {
    local src="$1" dest="$2" mode="$3"
    if [[ -f "$dest" ]] && cmp -s "$src" "$dest"; then
        skip "${dest} already current"
        return
    fi
    run install -D -m "$mode" -o root -g root "$src" "$dest"
    ok "${dest} installed"
}

# --- 1. gevent ------------------------------------------------------------------
step "1/7 gevent in /opt/odoo/venv"
if runuser -u odoo -- /opt/odoo/venv/bin/python -W ignore -c 'import gevent.monkey, gevent.events' 2>/dev/null; then
    skip "gevent already imports"
else
    run env DRY_RUN="$DRY_RUN" "${REPO}/infrastructure/scripts/repair-odoo-gevent.sh" /opt/odoo/venv
fi

# --- 2. provisioning scripts ----------------------------------------------------
step "2/7 resource profiles and create scripts in /opt/odoo/scripts"
for file in resource-profiles.sh create_project create_project_enterprise; do
    if [[ "$file" == "resource-profiles.sh" ]]; then mode=644; else mode=755; fi
    dest="/opt/odoo/scripts/${file}"
    if [[ -f "$dest" && "$file" != "resource-profiles.sh" ]] && ! cmp -s "${PROV}/host/${file}" "$dest"; then
        run cp -a "$dest" "${dest}.bak-$(date +%Y%m%d-%H%M%S)"
    fi
    install_if_changed "${PROV}/host/${file}" "$dest" "$mode"
done

# --- 3. sudoers -----------------------------------------------------------------
step "3/7 sudoers rule (project-logs.sh)"
SUDOERS_SRC="${PROV}/99-linkederp-provisioning"
SUDOERS_DEST="/etc/sudoers.d/99-linkederp-provisioning"
visudo -cf "$SUDOERS_SRC" >/dev/null || fail "visudo rejects ${SUDOERS_SRC}; nothing installed."
if [[ -f "$SUDOERS_DEST" ]] && cmp -s "$SUDOERS_SRC" "$SUDOERS_DEST"; then
    skip "sudoers already current"
else
    if [[ -f "$SUDOERS_DEST" ]]; then
        run cp -a "$SUDOERS_DEST" "/root/99-linkederp-provisioning.bak-$(date +%Y%m%d-%H%M%S)"
    fi
    run install -m 0440 -o root -g root "$SUDOERS_SRC" "$SUDOERS_DEST"
    ok "sudoers installed (previous copy kept in /root)"
fi
run chmod 755 "${PROV}/project-logs.sh" "${PROV}/backup-all-projects.sh" "${PROV}/apply-resource-profile.sh"

# --- 4. backups -----------------------------------------------------------------
step "4/7 nightly backup"
if [[ -f /etc/cartenz/backup.conf ]]; then
    skip "/etc/cartenz/backup.conf exists; left as it is"
else
    run install -d -m 755 -o root -g root /etc/cartenz
    run install -m 644 -o root -g root "${PROV}/etc/backup.conf.example" /etc/cartenz/backup.conf
    ok "/etc/cartenz/backup.conf (7 daily, 4 weekly, 3 monthly)"
fi
install_if_changed "${REPO}/infrastructure/systemd/estate/cartenz-backup.service" \
    /etc/systemd/system/cartenz-backup.service 644
install_if_changed "${REPO}/infrastructure/systemd/estate/cartenz-backup.timer" \
    /etc/systemd/system/cartenz-backup.timer 644
run systemctl daemon-reload
run systemctl enable --now cartenz-backup.timer
ok "cartenz-backup.timer enabled"

# --- 5. logs --------------------------------------------------------------------
step "5/7 log limits"
install_if_changed "${REPO}/infrastructure/logrotate/odoo-projects" /etc/logrotate.d/odoo-projects 644
if [[ "$DRY_RUN" != "1" ]]; then
    logrotate -d /etc/logrotate.d/odoo-projects >/dev/null 2>&1 || warn "logrotate -d reports a problem with odoo-projects"
fi

JOURNAL_CAP=/etc/systemd/journald.conf.d/cartenz.conf
if [[ -f "$JOURNAL_CAP" ]]; then
    skip "journald cap present"
else
    run install -d -m 755 /etc/systemd/journald.conf.d
    if [[ "$DRY_RUN" == "1" ]]; then
        printf '   would: write %s (SystemMaxUse=1G)\n' "$JOURNAL_CAP"
    else
        printf '[Journal]\nSystemMaxUse=1G\n' > "$JOURNAL_CAP"
    fi
    run systemctl restart systemd-journald
    ok "journald capped at 1G"
fi

RSYSLOG_ROTATE=/etc/logrotate.d/rsyslog
if grep -qE '^[[:space:]]*maxsize[[:space:]]+500M' "$RSYSLOG_ROTATE" 2>/dev/null; then
    skip "rsyslog rotation already capped"
else
    RSYSLOG_BACKUP="/root/logrotate-rsyslog.bak-$(date +%Y%m%d-%H%M%S)"
    if [[ "$DRY_RUN" == "1" ]]; then
        printf '   would: in %s first block: weekly -> daily, add maxsize 500M\n' "$RSYSLOG_ROTATE"
    else
        cp -a "$RSYSLOG_ROTATE" "$RSYSLOG_BACKUP"
        # Only the first block (the one listing /var/log/syslog) is changed.
        # Edited in place and checked against the WHOLE configuration: checked
        # on its own the file has no `su` directive (that lives in
        # /etc/logrotate.conf), so logrotate refuses /var/log as group-writable
        # and the edit was rejected although it is fine.
        awk 'BEGIN{done=0}
             /\{/ && !done {print; print "\tmaxsize 500M"; inblock=1; next}
             inblock && /^[[:space:]]*weekly[[:space:]]*$/ && !done {sub(/weekly/,"daily")}
             inblock && /\}/ && !done {done=1; inblock=0}
             {print}' "$RSYSLOG_BACKUP" > "$RSYSLOG_ROTATE"
        if logrotate -d /etc/logrotate.conf >/dev/null 2>&1; then
            ok "rsyslog: daily, maxsize 500M (previous kept as ${RSYSLOG_BACKUP})"
        else
            cp -a "$RSYSLOG_BACKUP" "$RSYSLOG_ROTATE"
            warn "logrotate -d /etc/logrotate.conf rejected the edit; ${RSYSLOG_ROTATE} restored"
        fi
    fi
fi

# --- 6. platform OOM priority ---------------------------------------------------
step "6/7 platform units preferred over Odoo under memory pressure"
for unit in cartenz-api cartenz-worker cartenz-portal 9router hermes-api; do
    systemctl cat "${unit}.service" >/dev/null 2>&1 || { skip "${unit} not installed"; continue; }
    install_if_changed "${REPO}/infrastructure/systemd/estate/platform-oom/60-oom-score.conf" \
        "/etc/systemd/system/${unit}.service.d/60-oom-score.conf" 644
done
run systemctl daemon-reload

# --- 7. restart the platform ----------------------------------------------------
step "7/7 swap staged builds, restart cartenz-api, cartenz-worker, cartenz-portal"
# Moves <dir>.new over <dir>, keeping the previous one as <dir>.prev.
swap_staged() {
    local dir="$1" marker="$2"
    if [[ ! -d "${dir}.new" ]]; then
        skip "no staged ${dir##*/}.new; keeping the current ${dir##*/}"
        return
    fi
    [[ -f "${dir}.new/${marker}" ]] || fail "${dir}.new has no ${marker}; not swapping."
    run rm -rf "${dir}.prev"
    run mv "$dir" "${dir}.prev"
    run mv "${dir}.new" "$dir"
    ok "${dir##*/}.new swapped in (previous kept as ${dir##*/}.prev)"
}
if [[ "$SKIP_RESTART" != "1" ]]; then
    [[ ! -d "${REPO}/backend/dist.new" || -f "${REPO}/backend/dist.new/worker.js" ]] \
        || fail "backend/dist.new has no worker.js; not swapping."
    swap_staged "${REPO}/backend/dist" main.js
    swap_staged "${REPO}/frontend/.next" BUILD_ID
fi
if [[ "$DRY_RUN" != "1" ]]; then
    [[ -f "${REPO}/backend/dist/main.js" && -f "${REPO}/backend/dist/worker.js" ]] \
        || fail "backend/dist is incomplete (main.js/worker.js missing); not restarting."
    [[ -f "${REPO}/frontend/.next/BUILD_ID" ]] || fail "frontend/.next has no BUILD_ID; not restarting."
fi
if [[ "$SKIP_RESTART" == "1" ]]; then
    skip "SKIP_RESTART=1"
else
    run systemctl restart cartenz-api cartenz-worker cartenz-portal
    if [[ "$DRY_RUN" != "1" ]]; then
        sleep 8
        for unit in cartenz-api cartenz-worker cartenz-portal; do
            printf '   %-16s %s\n' "$unit" "$(systemctl is-active "$unit")"
        done
        if ! curl -fsS -o /dev/null -w '   API health: %{http_code}\n' http://127.0.0.1:4000/api/v1/health; then
            warn "API health check failed. To go back to the previous build:"
            printf '     cd %s && mv backend/dist backend/dist.bad && mv backend/dist.prev backend/dist\n' "$REPO"
            printf '     mv frontend/.next frontend/.next.bad && mv frontend/.next.prev frontend/.next\n'
            printf '     systemctl restart cartenz-api cartenz-worker cartenz-portal\n'
        fi
    fi
fi

printf '\nDone%s.\n' "$([[ "$DRY_RUN" == "1" ]] && echo ' (dry run: nothing changed)')"
printf 'Next, per instance, when convenient (restarts that instance):\n'
printf '  DRY_RUN=1 %s/apply-resource-profile.sh <name> dedicated\n' "$PROV"
