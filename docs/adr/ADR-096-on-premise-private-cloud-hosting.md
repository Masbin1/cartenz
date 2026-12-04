# ADR-096: On-premise (private cloud) hosting — shared and dedicated instances on the Cartenz host, without Docker

- Status: Proposed
- Date: 4 December 2026
- Milestone: Private-cloud offering
- Builds on: ADR-012 (local runtime without Docker), ADR-014 (secrets provider), ADR-021 and
  ADR-060 (push safety and one approval per push), ADR-024 (project removal), ADR-039 and ADR-040
  (provisioned instance, HTTPS), ADR-041 (GitHub repository per project), ADR-043 and ADR-072
  (per-project access, email invitations), ADR-045, ADR-051 and ADR-056 (template databases,
  module selection), ADR-049 and ADR-057 (pull, restart), ADR-052 (ephemeral previews), ADR-054
  (per-client backups)

## Context

### The proposal

A proposal circulated by Pak Ferry positions Cartenz as "Odoo.sh convenience with on-premise
flexibility and control": a customer chooses a plan, pays an invoice, and receives a running Odoo
instance with DNS, SSL, deployment, staging, monitoring, backup and subscription management handled
by the platform. It lists two deployment models, a container per customer ("Docker mode") and a
shared Odoo instance with database isolation ("DBFilter mode").

The operator settled six questions on 4 December 2026:

| # | Question | Decision |
| --- | --- | --- |
| 1 | What is the offering called | "On-premise (private cloud)" |
| 2 | Docker | Deferred. No Docker, and no Docker scripts, for now |
| 3 | Shared mode | Yes, for the standard plan and for trials |
| 4 | Billing | In LinkedERP's own Odoo, which also handles the payment gateway; Cartenz only displays |
| 5 | DNS | Standard DNS (no DNS-provider API) |
| 6 | Backup location | On this host for now; an off-host copy (Google Drive or similar) later |

### What the host actually has (measured 3–4 December 2026)

| Item | Value |
| --- | --- |
| CPU | 4 vCPU |
| RAM | 3.8 GiB, about 1.8 GiB `available`; 2 GiB swap, about 200 MiB in use |
| Disk | 68 GB root filesystem, 62% used (52% the day before; see the gevent finding below) |
| Container runtime | None (`docker: command not found`) |
| Wildcard DNS | `*.masbintang.space` already resolves to this host |
| cgroup | v2 (`cgroup2fs`), so `MemoryMax=`/`CPUQuota=` on a unit are enforced |

Resident memory per unit (`systemctl show -p MemoryCurrent`):

| Unit | MiB | Unit | MiB |
| --- | --- | --- | --- |
| `cartenz-api` | 139 | `postgresql@14-main` | 97 |
| `cartenz-worker` | 130 | `postgresql@16-main` | 31 |
| `cartenz-portal` | 105 | `nginx` | 26 |
| `9router` | 254 | `redis-server` | 9 |
| `hermes-api` | 184 | **platform total** | **≈ 975** |
| `odoo-al3-i-d4ef3d17` | 217 | `odoo-bulktest-ai-project` | 152 |

An idle dedicated instance costs 150–220 MiB because `create_project` writes `workers = 2` and
`max_cron_threads = 1`: a prefork master, two HTTP workers, one cron worker and one evented
(`odoo-bin gevent`) child per project. The same script writes `limit_memory_soft = 2147483648`
and `limit_memory_hard = 2684354560` (2 GiB and 2.5 GiB per worker) into `odoo.conf`
(`infrastructure/provisioning/host/create_project:558-559`) and no `MemoryMax=` into the unit
(`:600-635`). One instance is therefore allowed, by its own configuration, to consume the whole
host. The platform units run at `OOMScoreAdjust=0`, so under pressure the kernel may kill
`cartenz-api` instead of the instance that caused it.

### What already exists

| Proposal item | Existing mechanism | Gap |
| --- | --- | --- |
| Automatic provisioning | ADR-039/045/056: template clone, module selection, async queue | Not triggered by a payment |
| Subdomain and SSL | Wildcard DNS; ADR-040 `setup-project-https.sh` (certbot HTTP-01) | Custom domains |
| Repository per project | ADR-041, with staging and development branches (ADR-038) | — |
| Deploy | ADR-049 pull, ADR-057 restart (pull, `-u all`, rollback on failure) | Manual; no webhook |
| Staging for review | ADR-052 ephemeral preview | No permanent staging per client, by design |
| Backup | ADR-054: on demand and before a staging/main push, newest 14 kept | No schedule, no tiers, no off-host copy |
| Restore | ADR-054 §3: operator-only | Deliberately not a portal action |
| Team access | ADR-043 per-project access, ADR-072 invitations | — |
| Monitoring | `infrastructure/scripts/estate-monitor.sh` (read-only, OK/WARN/FAIL) | No metrics, no dashboard, no alerts |
| Shared instance | `dbfilter` is already set, but one process per project | No shared process |

### A live defect found while measuring: the gevent respawn loop

`/opt/odoo/venv` (Python 3.10) has no `gevent`. The Odoo 19 checkout's `requirements.txt` pins
`gevent==21.8.0` for Python 3.10, which has no cp310 wheel and whose source build fails here, and
that pin was removed locally (`git diff` in `/opt/odoo/odoo-server`) so the rest of the file would
install. Every instance with `workers > 0` forks `odoo-bin gevent`, which dies on
`import gevent.monkey` and is respawned by the prefork master about every two seconds.

Measured: about 0.9 CPU core per instance in respawns (child CPU ticks of each master over 30 s),
a load average of about 2.3 on 4 vCPU with no traffic, no websocket for any user, and
`/var/log/syslog` growing by about 2.3 MB a minute (753 MB on 3 December, 3.9 GB a day later).
`systemctl` sees none of it: the unit stays `active` with `NRestarts=0`, because the child is
respawned by Odoo, not by systemd.

The fix was verified on this host with a throwaway `odoo-bin gevent` run against an isolated
`PYTHONPATH` (`Evented Service (longpolling) running`, `/web/health` 200) and is committed as
`infrastructure/scripts/repair-odoo-gevent.sh` (commit `592b092`). Installing it is a root step.

### What Odoo's own webhook does

LinkedERP's Odoo can notify Cartenz through a server action of type `webhook`
(`odoo/addons/base/models/ir_actions.py:1040-1080`): after commit, it POSTs the record's `_id`,
`_model` and chosen fields as JSON, with a **one-second timeout**, **no signature** and **no
retry** ("send and forget"). It is therefore a doorbell, not a message that can be trusted or relied
on to arrive.

## Decision

### 1. The offering is "On-premise (private cloud)", and the claims match the build

The instance runs on a server LinkedERP operates for the estate, not on the customer's hardware.
Customer-facing material calls it "On-premise (private cloud)". The existing `on_premise` project
type keeps its meaning (a folder on this server, or a repository the customer's own server pulls,
ADR-049/050).

The Create-with-AI hosting tile `on_host` (`frontend/app/projects/new/page.tsx`, `ChoiceTile`
titled "On this server") is relabelled "On-premise (private cloud)". The value `on_host` and every
enum stay as they are.

Proposal claims that do not hold, and what is said instead:

| Proposal says | Cartenz says |
| --- | --- |
| Dedicated Docker container per customer | Dedicated systemd service with its own memory and CPU limits (§3, §4) |
| Shell access, browser VS Code | Not offered. Customers work through their GitHub repository; the platform deploys (§9) |
| Webhook deployment | To staging and development only; production stays behind an approval (§9) |
| Restore from the portal | Restore is performed by LinkedERP on request (ADR-054 §3) |
| Multiple staging environments | One ephemeral preview at a time per project (ADR-052) |

### 2. Docker is deferred, and isolation comes from systemd and cgroup v2

ADR-012 stands. No container runtime is installed and no Docker scripts are added to the
repository. A container per customer would add a daemon and a 1–2 GB image per Odoo version, while
each instance still needs the same RAM; on a 3.8 GiB host it buys filesystem and user isolation at
a cost the host cannot carry.

Isolation per instance is provided by what the host already enforces: one systemd unit per instance,
`MemoryHigh=`/`MemoryMax=`/`CPUQuota=` on that unit (§4), `ProtectSystem=full`, `PrivateTmp=true`,
`NoNewPrivileges=true` and `ReadWritePaths=` limited to the project directory (already written by
`create_project`).

Retirement condition: revisit when the estate moves to a host with at least 16 GiB of RAM, or to
more than one node.

### 3. Two instance modes, chosen by plan

#### 3.1 Shared (standard plan, trials)

- One Odoo process — a **pool** — per Odoo version and edition, e.g. unit `odoo-pool-19-com`,
  directory `/opt/odoo/pool/19-com/`. Each client is one database, named after its subdomain.
- `odoo.conf` of the pool: `dbfilter = ^%d$`, `list_db = False`, no `db_name`. Odoo resolves the
  database from the first label of the `Host` header (`odoo/http.py:389-420`), so
  `acme.masbintang.space` serves database `acme` and nothing else.
- **The pool connects as its own PostgreSQL role, `odoo_pool`, which owns only pool databases.**
  The cron threads iterate `list_dbs(True)` (`odoo/service/server.py:99-100`), which returns every
  non-template database owned by the connecting role (`odoo/service/db.py:439-458`). Under the
  shared `odoo` role that would include `al3-staging`, `cartenz_tplbuild_*` and every dedicated
  client. A new pool database is cloned from the ADR-045/051 template as today and then handed over
  with `REASSIGN OWNED BY odoo TO odoo_pool` inside it, run as `postgres`.
- One Nginx site per client, generated like today's, pointing at the pool's ports, so
  `setup-project-https.sh` issues its certificate unchanged. `/web/database/` is denied at Nginx
  as well as by `list_db = False`.
- A client gets modules from the catalogue only (ADR-056). The pool has one `addons_path` and no
  per-client repository.
- Costs accepted: every client on a pool upgrades together; a crash of the pool affects every
  client on it; crons run one database at a time (`max_cron_threads = 1`).
- New root scripts, same shape and guards as the provisioning family: `create-pool-client.sh
  <pool> <name> [region] [modules_csv]`, `suspend-pool-client.sh <name>`,
  `remove-pool-client.sh <name>`. They join the sudoers allow-list and `assertProvisioningInvocation`.

#### 3.2 Dedicated (custom plan)

The existing `create_project` path, unchanged except for its resource profile (§4). A client who
needs custom modules is on a dedicated instance with its own repository (ADR-041).

Moving from shared to dedicated is a dump of the pool database and filestore restored into a new
dedicated instance under the same subdomain, with downtime of minutes. Moving from dedicated back to
shared is not offered once custom modules are installed.

### 4. Every instance has a resource profile, and the host has a budget

`create_project` writes the profile's values into `odoo.conf` and a drop-in
`/etc/systemd/system/odoo-<name>.service.d/10-resources.conf`, so the main unit heredoc stays as it
is. Existing instances receive the drop-in once, from a root script.

Initial values (to be corrected after measuring under load, see Verification):

| Profile | Used for | `workers` | `max_cron_threads` | `limit_memory_soft` / `hard` per worker | `MemoryHigh` / `MemoryMax` | `CPUQuota` |
| --- | --- | --- | --- | --- | --- | --- |
| `pool` | shared pool | 2 | 1 | 640 MiB / 1.25 GiB | 1.2 GiB / 1.5 GiB | 150% |
| `dedicated` | custom plan, production | 1 | 1 | 512 MiB / 1 GiB | 700 MiB / 900 MiB | 100% |
| `light` | development, demo, test | 0 | 1 | 512 MiB / 1 GiB | 450 MiB / 600 MiB | 50% |

`workers = 0` runs Odoo threaded: one process, websocket served in-process, no gevent child.
`limit_memory_hard` is an address-space limit (`RLIMIT_AS`, `odoo/service/server.py:78-89`), which
is why it sits above the soft value; idle workers measure about 230 MiB of address space here.

Admission control: the platform sums `MemoryMax` over the `odoo-*` units (readable without root,
`systemctl show -p MemoryMax`) and refuses a new dedicated instance when that sum plus the new
profile exceeds `ESTATE_MEMORY_BUDGET_MB` (new `.env` key, default 2560 on this host: 3.8 GiB less
about 1 GiB for the platform and headroom for page cache). On this host that is one pool plus one
dedicated instance, or three `light` instances.

The platform units get `OOMScoreAdjust=-500`, so under memory pressure the kernel prefers an Odoo
instance over the platform.

### 5. Backups run on a schedule, in tiers, on this host for now

- A root systemd timer, `cartenz-backup.timer`, runs `backup-all-projects.sh` daily at 01:30 WIB.
  The script calls `backup-project.sh` for every dedicated project and every pool client under
  `nice -n 19 ionice -c3`. It is started by systemd as root, so it is not added to the sudoers
  allow-list.
- Retention changes from "newest 14" (ADR-054) to tiers: 7 daily, 4 weekly (Sunday), 3 monthly
  (first of the month), configured by `BACKUP_KEEP_DAILY`, `BACKUP_KEEP_WEEKLY` and
  `BACKUP_KEEP_MONTHLY`. Pre-push and manual backups count as dailies.
- `backup-project.sh` gains a pool-client mode: database from the pool's cluster, filestore from
  `<pool>/data/filestore/<db>`, no addons bundle.
- The run is skipped, and an alert raised (§6), when the root filesystem has less than 15% free.
- Location: `/opt/odoo/backups`, on the same disk. **This protects against mistakes and bad
  deployments, not against losing the host.** The off-host copy is a second timer added later
  (`rclone` to Google Drive or S3-compatible storage). Because `manifest.json` is written last
  (ADR-054), that copy will only ever carry complete runs.
- Restore stays an operator action (ADR-054 §3). The portal shows the schedule, the next run and the
  list it already shows.

### 6. Monitoring without a monitoring stack

- A collector in `cartenz-worker` runs every 60 seconds and reads, without root:
  `systemctl show odoo-* -p ActiveState -p MemoryCurrent -p MemoryMax -p CPUUsageNSec -p NRestarts`,
  `df` for `/`, and `pg_database_size()` per client database.
- Each sample is kept for 24 hours, and 5-minute averages for 7 days, in a new table
  `instance_metrics`. Nothing is installed on the host.
- Alerts are sent by email through the existing mail settings (ADR-072) to the deployment's
  administrators:
  - an instance not `active`;
  - memory above 90% of `MemoryMax` for 10 minutes;
  - `NRestarts` increasing;
  - disk above 85% (warn) or 92% (fail), as in `estate-monitor.sh`;
  - a backup missed or failed.
- **The gevent loop is checked explicitly**: an `odoo-bin gevent` child younger than 60 seconds in
  two samples a minute apart is a failure. Neither systemd nor the unit state shows that loop. The
  same check is added to `estate-monitor.sh`.
- The portal gains an estate page for administrators and a "Usage" panel per project (wireframe
  below).

### 7. Logs are viewable; a shell is not offered

- A new root script, `project-logs.sh <name> [lines]`, returns at most the last 2,000 lines of the
  instance's `logs/odoo.log`. For a pool client it filters the pool's log by database name; Odoo's
  log format carries `%(dbname)s` (`odoo/netsvc.py:247`). The script joins the sudoers allow-list.
- The portal shows the result with a refresh action. Streaming over `/ws` is a later step.
- Shell access is not offered. Without container isolation, a shell on a shared host reaches other
  customers' files.
- Host log limits, applied once by root:
  - journald `SystemMaxUse=1G`;
  - the rsyslog logrotate entry changed from weekly to daily with `maxsize 500M`;
  - `/etc/logrotate.d/odoo-projects` for `/opt/odoo/projects/*/logs/*.log` and the pool logs,
    daily, `rotate 7`, `copytruncate`.

### 8. Capacity of the first cut

| Placement | Approximate cost | On this host |
| --- | --- | --- |
| Platform units | ≈ 1 GiB | fixed |
| One pool (standard + trials) | ≤ 1.5 GiB cap, ≈ 15 MiB per active client registry | dozens of light clients (not yet load-tested) |
| One `dedicated` instance | ≤ 900 MiB cap | one, beside the pool |

More dedicated customers need a larger host. The budget in §4 makes that a refused provisioning, not
an outage.

### 9. GitHub webhook deploys staging and development, never production

- Endpoint: `POST /api/v1/webhooks/github/:projectId`. The handler:
  - verifies `X-Hub-Signature-256` (HMAC-SHA256) against a per-project secret sealed through the
    secrets provider (ADR-014), with a constant-time comparison;
  - accepts only the `push` event;
  - rejects a bad signature with 401 and ignores every other event with 202.
- A push deploys only when the pushed branch is the branch the instance runs **and** that branch is
  a `project_environments` row of kind `staging` or `development`. Otherwise it is recorded and
  ignored.
- `main` and any `production` environment are never deployed by a webhook. They stay on ADR-057's
  "Ship to production" with its approval (ADR-021/060).
- The deploy is the existing ADR-057 restart job (pull, `-u all`, start, roll back to the previous
  commit on failure, `restart-project.sh:291`). It is queued with a per-project job id, so a burst
  of pushes produces one deploy.
- Before the unit is stopped, `restart-project.sh` gains a pre-check of the fetched tree:
  `python -m py_compile` over changed `.py` files and an XML parse over changed `.xml` files. A
  failure leaves the running instance untouched.

### 10. Billing lives in LinkedERP's Odoo; Cartenz reads it and displays it

- LinkedERP's own Odoo is the system of record: `sale_subscription` (Enterprise) for plans and
  recurring invoices, and the payment provider it chooses (for example `payment_xendit`, present in
  the Community addons). Cartenz:
  - stores no prices and no card data;
  - issues no invoices;
  - builds no pricing page (the LinkedERP website sells the plans).
- The link is two fields on the subscription (`sale.order`) in LinkedERP's Odoo:
  - `x_cartenz_subdomain`;
  - the plan, taken from the product's internal reference (`CARTENZ-STANDARD`, `CARTENZ-TRIAL`,
    `CARTENZ-CUSTOM`).
- An automation rule in LinkedERP's Odoo fires a `webhook` server action on a change of
  `subscription_state`. It POSTs to `https://cartenz.masbintang.space/api/v1/billing/odoo/<token>`,
  where `<token>` is a long random value held in `.env` and rotatable.
- **Cartenz never acts on the body.** The POST only says "look at subscription `_id`". Cartenz then
  reads that subscription back through Odoo's external API as a dedicated, read-only LinkedERP user
  with an API key (the `OdooOnlineClient` read path), and acts on what it read.
- Each (subscription, state) pair is handled once.
- Because the webhook has a one-second timeout and no retry, a reconciliation job reads every
  subscription changed since the last sync (`write_date`) every 15 minutes.
- What each state triggers:

  | `subscription_state` | Cartenz action |
  | --- | --- |
  | `3_progress`, no instance yet | Provision: pool client for standard/trial, dedicated for custom |
  | `3_progress`, plan changed | Shared → dedicated move (§3.2); dedicated → shared is refused and flagged |
  | `4_paused` | Suspend: Nginx serves a maintenance page; the database and files are kept |
  | `6_churn` | Suspend now; final backup and teardown (`teardown-project.sh`, ADR-024) after 30 days |

- The portal shows the plan, the state, the next invoice date and a link to the customer's
  subscription page in LinkedERP's Odoo (`/my/subscriptions`). All of it is read-only.
- A customer administrator is a Cartenz user with access to their own project(s) only (ADR-043),
  invited by email (ADR-072). Several administrators per subscription is several grants.

### 11. Trials

- A trial is a subscription on the `CARTENZ-TRIAL` product, so it arrives through the same pipe
  (§10). LinkedERP staff can also start one from the portal.
- A trial is always a pool client. The project gains `trial_ends_at`.
- A daily job:
  - emails the customer three days before expiry;
  - suspends the instance at expiry;
  - takes a final backup and tears it down 14 days later unless the subscription is converted.
- One active trial per contact email.

### 12. Domains and certificates with standard DNS

- Every client gets `<name>.masbintang.space` through the existing wildcard record and a certificate
  through HTTP-01 per subdomain (ADR-040, unchanged). Let's Encrypt allows 50 new certificates per
  registered domain every 7 days, which is the ceiling on new clients per week. Renewals are not the
  constraint. A wildcard certificate would need a DNS-provider API (DNS-01), which decision 5
  excludes.
- Custom domain, **dedicated instances first**:
  1. The customer creates `CNAME erp.example.co.id → <name>.masbintang.space`.
  2. Cartenz verifies that the name resolves to this host's address (`node:dns`).
  3. A new root script, `add-project-domain.sh <name> <domain>`, adds the name to the site's
     `server_name`, validates with `nginx -t`, reloads and calls certbot for it. The script joins
     the sudoers allow-list.
- Custom domains on the **pool** are not offered in the first cut. `dbfilter = ^%d$` takes the first
  label of the host, so `erp.example.co.id` would select database `erp`. The `X-Odoo-Database`
  header (`odoo/http.py:1828-1838`) makes a session stateless, which breaks browser login. A
  host-to-database mapping for the pool (candidate: OCA `dbfilter_from_header`, to be confirmed for
  19.0) is a later decision.

### 13. Portal surfaces

- The hosting tile is relabelled (§1).
- On the project page, a "Plan & usage" panel (`frontend/app/projects/[projectId]/page.tsx`, beside
  `BackupsPanel`):

```
┌ Plan & usage ───────────────────────────────────────────────┐
│ Plan        Standard (shared)          State   In progress   │
│ Next invoice 1 Jan 2027                [View in LinkedERP ↗] │
│ Memory      310 MiB of 1.5 GiB pool ▕████░░░░░░░░▏           │
│ Database    142 MiB    Files 38 MiB    Backups 7·4·3, 01:30  │
│ Logs        [Show last 500 lines]                            │
└─────────────────────────────────────────────────────────────┘
```

- An administrators' estate page (`frontend/app/estate/page.tsx`, new): one row per instance or
  pool, with state, memory against cap, CPU, disk, last backup and open alerts. The host's budget
  (§4) is shown at the top.
- The HTML mockups ship with the Phase 1 implementation, from the portal palette
  (`frontend/tailwind.config.ts`, `app/globals.css`).

### 14. Not offered

- Docker containers and Docker scripts (§2).
- Customer shell access and browser IDEs (§7).
- Permanent staging instances per client (ADR-052 previews instead).
- Restore from the portal (ADR-054 §3).
- Installation on customer hardware: that is the existing connected `on_premise` type, where Cartenz
  holds no execution path to the host.

### 15. Phasing

Effort is focused work in this repository plus the root steps named. It is not calendar time spent
waiting.

| Phase | Platform work | Root steps |
| --- | --- | --- |
| 0 — now | Gevent repair script (done, `592b092`); gevent check in `estate-monitor.sh` | Run `repair-odoo-gevent.sh`; cap journald and syslog; free `/var/log` |
| 1 — harden | Resource profiles in `create_project` and drop-ins (§4); budget check; `OOMScoreAdjust`; tiered retention and `backup-all-projects.sh` (§5); metrics collector, alerts, estate page (§6); `project-logs.sh` and viewer (§7); GitHub webhook (§9); tile relabel | Install drop-ins, timer, logrotate file; add 1 script to sudoers; restart Odoo units once |
| 2 — shared | Pool unit and config, `odoo_pool` role, pool-client scripts (§3.1); trials (§11) | Create role and pool unit; add 3 scripts to sudoers |
| 3 — billing and domains | LinkedERP Odoo link, reconciliation, suspend/teardown flow (§10); custom domains on dedicated (§12) | Add 1 script to sudoers; fields and automation rule in LinkedERP's Odoo |
| Later | Off-host backup copy; pool custom domains; log streaming | `rclone` remote |

## Consequences

- One host serves many small clients through the pool, and a dedicated instance can no longer exhaust
  the host. The cost is a shared failure domain for every pool client and a hard ceiling, expressed
  as refused provisioning, on dedicated instances.
- The platform's sudoers allow-list grows by five scripts across the phases:
  - `project-logs.sh` and `add-project-domain.sh`;
  - three pool-client scripts.

  Each follows the existing shape: fixed arguments, name regex, path anchoring.
- Backups on the same disk are a restore point, not disaster recovery, until the off-host copy
  exists. The tiers keep 14 restore points, as today, spread over three months instead of two weeks.
- Billing logic is in LinkedERP's Odoo. Cartenz depends on it being reachable for provisioning, but
  never for an instance that already runs.
- The unsigned Odoo webhook is harmless by construction: it can only make Cartenz read.
- Odoo `requirements.txt` pins that a Python 3.10 host cannot satisfy become a reviewed script
  (`repair-odoo-gevent.sh`), not a silent local edit.

## Retirement condition

§2 is revisited when the estate runs on a host with at least 16 GiB of RAM or on more than one node.
§12's pool restriction is retired when a host-to-database mapping for the pool is chosen and
verified.

## Verification

1. Gevent (Phase 0):
   - `ps -o etimes=,args= -u odoo | grep 'odoo-bin gevent'` shows an age above 60 seconds for every
     instance, on two samples a minute apart;
   - `/proc/loadavg` falls from about 2.3;
   - `stat -c %s /var/log/syslog` grows by less than 100 KB a minute.
2. Resource profile:
   - `systemctl show odoo-<name> -p MemoryMax` is not `infinity`;
   - `cat /sys/fs/cgroup/system.slice/odoo-<name>.service/memory.max` matches the profile;
   - `odoo.conf` shows the profile's `workers` and `limit_memory_*`.
3. Budget: a unit test proves provisioning is refused when the summed `MemoryMax` plus the profile
   exceeds `ESTATE_MEMORY_BUDGET_MB`. A host dry run with a temporarily low budget returns the
   refusal and leaves no database, directory or unit behind.
4. Backups:
   - `systemctl list-timers cartenz-backup.timer` shows the next run;
   - after eight runs, each project holds at most 7 daily directories;
   - every directory holds a `manifest.json`.
5. Pool isolation:
   - `curl -H 'Host: a.masbintang.space' http://127.0.0.1:<pool>/web/login` serves database `a`;
     the same with `Host: b...` serves `b`;
   - `/web/database/manager` through Nginx returns 403;
   - `select datname from pg_database where datdba = 'odoo_pool'::regrole` lists only pool clients.
6. Webhook:
   - a request with a wrong signature returns 401;
   - a push to `main` returns 202 and enqueues nothing;
   - two pushes to `staging` within ten seconds enqueue one restart job;
   - a commit with a Python syntax error leaves the instance on the previous commit.
7. Billing:
   - a forged POST naming a subscription that is not `3_progress` provisions nothing (the read-back
     decides);
   - a subscription confirmed while Cartenz was down is provisioned by the next reconciliation.
8. Trial: an expired trial serves the maintenance page, and its database still exists until the
   teardown date.
