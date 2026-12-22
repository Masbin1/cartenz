#!/usr/bin/env bash
# shellcheck shell=bash
#
# LinkedERP - Odoo instance resource profiles (ADR-096 §4).
#
# One table, sourced by every root script that writes an instance's odoo.conf
# or its systemd resource drop-in: create_project, create_project_enterprise
# and apply-resource-profile.sh. Installed root-owned beside the create
# scripts, at /opt/odoo/scripts/resource-profiles.sh, because a root script
# must not source a file the platform user can write.
#
#   resource_profile <pool|dedicated|light>
#
# sets, or returns 1 for an unknown profile:
#
#   PROFILE_WORKERS            odoo.conf workers (0 = threaded, no gevent child)
#   PROFILE_MAX_CRON           odoo.conf max_cron_threads
#   PROFILE_LIMIT_SOFT         odoo.conf limit_memory_soft, bytes, per worker
#   PROFILE_LIMIT_HARD         odoo.conf limit_memory_hard, bytes, per worker
#                              (an address-space limit, RLIMIT_AS; idle workers
#                              measure ~230 MiB of it on this host)
#   PROFILE_MEMORY_HIGH        systemd MemoryHigh= for the whole unit
#   PROFILE_MEMORY_MAX         systemd MemoryMax= for the whole unit
#   PROFILE_MEMORY_MAX_BYTES   the same, in bytes, for budget arithmetic
#   PROFILE_CPU_QUOTA          systemd CPUQuota= for the whole unit
#
# Measured idle cost on the Cartenz host (4 December 2026): a prefork instance
# (master + 1 worker + cron + gevent) is ~350 MiB resident; a threaded one
# (workers = 0) is ~85 MiB resident, ~216 MiB of address space.

resource_profile() {
    case "${1:-}" in
        pool)
            PROFILE_WORKERS=2
            PROFILE_MAX_CRON=1
            PROFILE_LIMIT_SOFT=671088640       # 640 MiB
            PROFILE_LIMIT_HARD=1342177280      # 1.25 GiB
            PROFILE_MEMORY_HIGH="1200M"
            PROFILE_MEMORY_MAX="1536M"
            PROFILE_CPU_QUOTA="150%"
            ;;
        dedicated)
            PROFILE_WORKERS=1
            PROFILE_MAX_CRON=1
            PROFILE_LIMIT_SOFT=536870912       # 512 MiB
            PROFILE_LIMIT_HARD=1073741824      # 1 GiB
            PROFILE_MEMORY_HIGH="700M"
            PROFILE_MEMORY_MAX="900M"
            PROFILE_CPU_QUOTA="100%"
            ;;
        light)
            PROFILE_WORKERS=0
            PROFILE_MAX_CRON=1
            # Below MemoryMax (600M) so Odoo recycles itself before systemd
            # OOM-kills it. limit_memory_hard stays 1 GiB: it is RLIMIT_AS
            # (virtual size, thread stacks included), not resident memory.
            PROFILE_LIMIT_SOFT=440401920       # 420 MiB
            PROFILE_LIMIT_HARD=1073741824      # 1 GiB
            PROFILE_MEMORY_HIGH="450M"
            PROFILE_MEMORY_MAX="600M"
            PROFILE_CPU_QUOTA="50%"
            ;;
        *)
            return 1
            ;;
    esac
    PROFILE_NAME="$1"
    PROFILE_MEMORY_MAX_BYTES=$(( ${PROFILE_MEMORY_MAX%M} * 1024 * 1024 ))
    export PROFILE_NAME PROFILE_WORKERS PROFILE_MAX_CRON PROFILE_LIMIT_SOFT PROFILE_LIMIT_HARD \
        PROFILE_MEMORY_HIGH PROFILE_MEMORY_MAX PROFILE_MEMORY_MAX_BYTES PROFILE_CPU_QUOTA
    return 0
}

# The systemd drop-in for a profile, on stdout. Written by the create scripts
# and by apply-resource-profile.sh to
#   /etc/systemd/system/odoo-<name>.service.d/10-resources.conf
resource_profile_dropin() {
    cat <<EOF
# Written by the Cartenz provisioning scripts (ADR-096 §4); profile: ${PROFILE_NAME}.
# Change it with apply-resource-profile.sh, not by hand: odoo.conf carries the
# matching workers / limit_memory_* values and the two must agree.
[Service]
MemoryAccounting=yes
CPUAccounting=yes
MemoryHigh=${PROFILE_MEMORY_HIGH}
MemoryMax=${PROFILE_MEMORY_MAX}
CPUQuota=${PROFILE_CPU_QUOTA}
# A prefork master respawns a worker the kernel killed; stopping the whole unit
# for that (systemd's default, OOMPolicy=stop) would take every user offline.
OOMPolicy=continue
EOF
}
