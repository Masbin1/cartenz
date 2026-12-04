# Guide: On-premise (private cloud) operations

ADR-096. How the private-cloud estate on the Cartenz host is run: what an
instance costs, how to keep the host healthy, and which steps are root.

Status of each part is stated where it is described. Nothing marked
**planned** exists yet; do not tell a customer it does.

---

## 1. The model in one table

| Plan | Placement | Repository | Custom modules | Custom domain | Status |
| --- | --- | --- | --- | --- | --- |
| Trial | Shared pool | No | No | No | planned (ADR-096 §3.1, §11) |
| Standard | Shared pool | No | No | No (first cut) | planned (ADR-096 §3.1) |
| Custom | Dedicated instance | Yes (ADR-041) | Yes | Yes (CNAME) | instance: live; domain: planned |

A dedicated instance is the existing `create_project` path: its own
`odoo-<name>.service`, its own Nginx site, its own database, its own GitHub
repository. A pool is one Odoo process per version and edition serving many
client databases, one per subdomain.

There is no Docker on this host, by decision (ADR-012, ADR-096 §2). Isolation
is a systemd unit per instance with cgroup limits.

---

## 2. Host health first: the gevent loop (do this before anything else)

**Symptom.**
- Load average around 2 or more with no users.
- `/var/log/syslog` grows by megabytes a minute.
- Odoo's live features (chat, notifications, the bus) do not update.
- `systemctl status odoo-<name>` still says `active`, with no restarts.

**Cause.**
- Every instance with `workers > 0` runs an `odoo-bin gevent` child that serves `/websocket`.
- If the venv has no `gevent`, that child dies on import and Odoo respawns it about every two
  seconds. systemd never sees this, because the respawn is Odoo's own.

**Check (no root needed):**

```bash
# The age, in seconds, of every gevent child. Small numbers that change on
# every run are the loop; a steady, growing age is healthy.
ps -o etimes=,pid=,args= -u odoo | grep 'odoo-bin gevent'
/opt/odoo/venv/bin/python -c 'import gevent.monkey, gevent.events' && echo gevent OK
```

**Fix (root).** The script installs four pinned wheels with `--no-deps`, so
nothing else in the shared venv moves:

```bash
DRY_RUN=1 /opt/cartenz/infrastructure/scripts/repair-odoo-gevent.sh   # preview
/opt/cartenz/infrastructure/scripts/repair-odoo-gevent.sh             # apply
```

Expected last line: `RESULT: gevent in place; N instance(s) checked.` No
restart is needed: the next respawn picks the package up.

Do **not** run `pip install gevent` or `pip install -r requirements.txt` in
`/opt/odoo/venv` instead. Unpinned installs upgrade `cryptography` and break
every instance (see `docs/guides/odoo-version-templates.md` §7).

---

## 3. Keep the logs from filling the disk (root, once)

The root filesystem holds the Odoo estate, the databases, the backups and
`/var/log`. Two writers have grown without limit here:

- rsyslog, rotated weekly with no size cap;
- journald, with no `SystemMaxUse`.

Free the space after the gevent fix, not before, or it refills. **This deletes
the current log contents permanently:**

```bash
truncate -s 0 /var/log/syslog          # rm would not free a file rsyslog holds open
rm -f /var/log/syslog.[2-9].gz
journalctl --vacuum-size=500M
```

Then cap both, so it does not come back:

```bash
mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=1G\n' > /etc/systemd/journald.conf.d/cartenz.conf
systemctl restart systemd-journald

# In /etc/logrotate.d/rsyslog, in the block that lists /var/log/syslog:
#   weekly    ->  daily
#   add       maxsize 500M
logrotate -d /etc/logrotate.d/rsyslog   # dry run; must print no error
```

The per-instance Odoo log rotation (`/etc/logrotate.d/odoo-projects`) is part of
ADR-096 Phase 1 and is **planned**.

Verify (no root): `df -h /` and `ls -la /var/log/syslog*`.

---

## 4. What an instance costs, and the host budget

Measured on this host (3.8 GiB RAM, 4 vCPU) on 4 December 2026:

| Consumer | Resident memory |
| --- | --- |
| Platform (api, worker, portal, 9router, hermes-api, PostgreSQL ×2, Redis, Nginx) | ≈ 1 GiB |
| One dedicated instance as `create_project` writes it today (`workers = 2`) | 150–220 MiB idle, **no upper bound** |

Today's dedicated config allows 2 GiB soft / 2.5 GiB hard **per worker** and the
unit has no `MemoryMax`, so a single busy instance can take the host down with
it. ADR-096 §4 replaces that with resource profiles. Until it ships, check
capacity before creating an instance:

```bash
free -h                     # read the "available" column, not "free"
systemctl show 'odoo-*' -p Id -p MemoryCurrent -p MemoryMax --no-pager
df -h /
```

**Planned** (ADR-096 §4):
- profiles `pool`, `dedicated` and `light`, written as a systemd drop-in
  `odoo-<name>.service.d/10-resources.conf`;
- an `ESTATE_MEMORY_BUDGET_MB` check that refuses a new instance which would not fit.

---

## 5. Creating a client

### 5.1 Dedicated (custom plan): live

Through the portal (Create with AI → "On this server", relabelled
"On-premise (private cloud)" by ADR-096 §1), or by hand as before
(`docs/guides/creating-and-running-projects.md`). The subdomain resolves
through the existing `*.masbintang.space` record, and HTTPS is issued per
subdomain by `setup-project-https.sh` (ADR-040).

Let's Encrypt allows 50 new certificates per registered domain per 7 days.
That is the weekly ceiling on new clients under `masbintang.space`; renewals do
not count against it.

### 5.2 Shared pool (standard, trial): planned

Planned by ADR-096 §3.1 (`create-pool-client.sh`). Until it exists, a standard or
trial customer is a dedicated instance with the `light` settings applied by hand
in `odoo.conf`:

```
workers = 0
max_cron_threads = 1
limit_memory_soft = 536870912
limit_memory_hard = 1073741824
```

Then, as root, restart only that unit: `systemctl restart odoo-<name>`.

---

## 6. Backups

**Live (ADR-054):**
- `backup-project.sh <name>` writes the database dump, the filestore and an addons git bundle to
  `/opt/odoo/backups/<name>/<UTC-id>/`, with `manifest.json` written last.
- The newest 14 runs are kept.
- A backup runs automatically before a push to staging or main.
- The portal's Backups panel takes and lists them.
- Restore is an operator step: `restore-project.sh`, as root.

**Planned (ADR-096 §5):**
- a nightly `cartenz-backup.timer` at 01:30 WIB, running at low CPU and I/O priority;
- tiered retention: 7 daily, 4 weekly, 3 monthly;
- skip and alert below 15% free disk.

**Location.** The backups are on the same disk as the instances. They cover a bad deployment or a
deleted record, **not** the loss of the host. Until the off-host copy exists (Google Drive or
S3-compatible storage through `rclone`, a later phase), copy important backups off the host by hand:

```bash
# from your laptop, as a user that can read /opt/odoo/backups on the host
rsync -a <host>:/opt/odoo/backups/<name>/<id>/ ./cartenz-backups/<name>/<id>/
```

---

## 7. Deployments

**Live:**
- Pull (ADR-049) and restart (ADR-057) from the portal. Restart is pull, `-u all`, then start;
  on failure it rolls back to the previous commit.
- Production goes through "Ship to production", with its approval.

**Planned (ADR-096 §9):**
- a GitHub webhook per project that deploys `staging` and `development` branches automatically;
- a syntax pre-check before the instance is stopped;
- `main` and production are never deployed by a webhook.

---

## 8. Monitoring

**Live:** `infrastructure/scripts/estate-monitor.sh` checks:
- platform units;
- `odoo-*` units;
- disk;
- the certbot timer;
- log volume.

No root is needed. Exit code 1 means something failed.

```bash
/opt/cartenz/infrastructure/scripts/estate-monitor.sh
```

It does not yet detect the gevent loop (§2); use the `ps` check there.

**Planned (ADR-096 §6):**
- a 60-second collector in `cartenz-worker` reading cgroup memory/CPU, restarts, disk and database
  sizes;
- email alerts;
- an administrators' estate page;
- a per-project "Plan & usage" panel.

---

## 9. Billing

LinkedERP's own Odoo is the system of record (ADR-096 §10):
- subscriptions, invoices and the payment provider live there;
- Cartenz never stores prices or card data.

The link is a subdomain field on the subscription and a webhook. Cartenz treats that webhook as a
prompt to read the subscription back through Odoo's API, never as an instruction. This whole flow is
**planned** (Phase 3).

---

## 10. What is not offered, and what to say instead

| Asked for | Answer |
| --- | --- |
| A Docker container per customer | Dedicated systemd service with its own memory/CPU limits (ADR-096 §2) |
| Shell or browser VS Code | Not offered on a shared host; work through the GitHub repository |
| Restore from the portal | LinkedERP restores on request (ADR-054 §3) |
| Several permanent staging copies | One preview at a time (ADR-052) |
| Install on the customer's own server | That is a connected `on_premise` project; Cartenz does not operate that host |

---

## 11. Root steps, in one place

| When | Command | Verify (no root) |
| --- | --- | --- |
| Now | `infrastructure/scripts/repair-odoo-gevent.sh` | §2 `ps` check: steady ages |
| Now, after the above | §3 truncate + vacuum + caps | `df -h /` |
| ADR-096 Phase 1 | Install drop-ins, backup timer, logrotate file; add `project-logs.sh` to sudoers; restart Odoo units once | `systemctl show odoo-<name> -p MemoryMax` |
| ADR-096 Phase 2 | Create role `odoo_pool` and the pool unit; add pool scripts to sudoers | §5 checks in ADR-096 Verification |
| ADR-096 Phase 3 | Add `add-project-domain.sh` to sudoers; fields and automation rule in LinkedERP's Odoo | ADR-096 Verification 7 |
