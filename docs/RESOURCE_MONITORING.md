# Resource monitoring

**Status: built.** Stages 0-5 below are implemented on both backends. Two things changed
during the build and are corrected in place: the plan's "fold the stats query into the ping"
idea turned out to be worth less than it cost (§6, Stage 3), and the Neon storage bug it
predicted was real and is fixed (§2).

Keepstack's README promises answers to three questions. This feature adds a fourth, and it is
the mirror image of the one the product already answers:

> **"Is anything about to die?"** — today this means *death by idleness*. A project nobody
> touched for seven days gets paused.
>
> **"Is anything about to break?"** — death by *success*. A project someone used too much
> blows a free-tier quota, and the provider suspends the compute, throttles the writes, or
> starts charging.

Both kill a hobby project. Keepstack already has most of the machinery for the second one —
`usage_snapshots`, `daysOfHeadroom`, the meter component, the `watch` strategy — but it is
wired up as a side panel on two of four providers, with no rollup, no dedicated surface, and
no shared definition of "critical". This document is the plan for closing that.

---

## 1. What exists today

| Piece | Where | State |
| --- | --- | --- |
| Append-only readings, one per project/metric/UTC day | `usage_snapshots` (migration `0007`), `UsageSnapshotDoc` | Working, both backends |
| Capture + daily upsert | `lib/usage.ts` → `captureUsage`, `backend-node/src/jobs/usage.ts` | Working |
| Sweep routing by strategy | `lib/ping.ts` → `sweepOne` | Working; already handles "ping **and** watch" (Upstash) |
| Headroom projection | `daysOfHeadroom` (duplicated in both backends) | Working, deliberately naive |
| Meters + sparkline | `components/providers/usage-meters.tsx` | Working, on the project page only |
| Static plan ceilings | `components/providers/plan-limits.tsx` | Working, Atlas/Upstash/Appwrite only |
| On-demand refresh | `refreshUsage` server action | Working |

And what does **not** exist:

- **Coverage.** Only Neon and Upstash implement `usage()`. Supabase and MongoDB Atlas both
  declare `capabilities.watch: false`, so for the two providers most users have, Keepstack
  currently reports no resource usage at all.
*(This section describes the state before the work; everything in it is now addressed. Kept
because the reasoning is what justifies the shape of the result.)*

- **A severity authority.** `severityOf()` is a private function inside a presentational
  component. The dashboard cannot sort by it, the sweep cannot log it, and Phase 8's alerts
  will have nothing to read. This is the single most important thing to fix, and it comes
  before any new page.
- **A rollup.** The dashboard counts pause risk (`atRisk`) and has no idea a project is at
  99% of its storage quota.
- **A surface.** There is no resource page. The project page's usage card is the whole UI.
- **Staleness handling.** A three-week-old reading renders identically to this morning's. A
  stale reading is not a healthy reading, and nothing currently says so.
- **Retention.** `ping_logs` is pruned to 90 days by the sweep. `usage_snapshots` is pruned
  by nothing.

---

## 2. Three kinds of limit, and a fourth state

The honesty rules in `docs/ARCHITECTURE.md` force a distinction the UI has to carry, because
"how much of my free tier have I used?" has four different answers depending on the provider.

| Kind | Meaning | Rendering | Example |
| --- | --- | --- | --- |
| **Measured quota** | The provider reports a reading *and* a ceiling | A meter | Neon CU-hours: 41.2 / 100 |
| **Static ceiling** | A published limit with no readable current value | A list item, never a meter | Atlas M0: 100 ops/sec |
| **Derived reading** | The provider won't tell us, but we can measure it ourselves | A meter, **labelled as ours** | Supabase DB size via `pg_database_size()` |
| **Unknowable** | Neither a reading nor a way to get one | Explicitly absent | Supabase egress |

The third row is the new idea in this feature, and the fourth is the trap.

**The trap, concretely — and it was real.** Neon's storage meter read `project.synthetic_storage_size`
(`lib/providers/neon.ts:302`). Neon's current API spec marks that field
**"Deprecated: always returns 0"**. So the meter renders `0 B / 512 MB · 0%` with a green
tick and the word **Healthy**, for every Neon project, right now. That is worse than showing
nothing: it is a confident wrong answer about the exact thing the panel exists to report.
Fixed in Stage 0, and the shape of it is now a
regression test (`lib/usage/__tests__/severity.test.ts`: *"a point-in-time metric never gets a
burn rate"*, *"a stale reading is unknown, never healthy"*).

So, as rules:

1. A meter requires a reading **and** a ceiling. Missing either → no meter.
2. Never render `0%` for "unknown". Render the absence.
3. A derived reading says so: *"measured by Keepstack, not reported by Supabase."*
4. A stale reading is `unknown`, not `ok`.
5. Never project a burn rate from a point-in-time metric. (Already respected — `daysOfHeadroom`
   returns `null` when `period_start` is null. Make that contract explicit rather than implicit.)
6. Quota risk and pause risk are **separate counters, never summed.** Same discipline as the
   sweep's `pinged` / `watched` / `checked`: two different claims about two different deaths.
7. Never spend the quota to measure the quota. A usage read must ride along with a request
   that was going to happen anyway, or be free.

---

## 3. Provider coverage: what the APIs actually allow

Researched against the live OpenAPI specs (Supabase `api.supabase.com/api/v1-json`, Neon
`neon.tech/api_spec/release/v2.json`) and provider docs, December 2026.

### 3.1 Supabase — the biggest gap, and it is solvable

`capabilities.watch` is `false` today. Four real sources exist, in descending order of value:

**a. SQL through the Management API — the dependable path.**

The adapter already pings with `POST /v1/projects/{ref}/database/query`. The spec now also
exposes **`POST /v1/projects/{ref}/database/query/read-only`**, scoped `database:read`
instead of `database:write` — strictly better for a scoped PAT, and worth switching the ping
to regardless of this feature. Through it:

| Metric | Query | Free ceiling |
| --- | --- | --- |
| `db_size_bytes` | `select pg_database_size(current_database())` | 500 MB |
| `storage_bytes` | `select coalesce(sum((metadata->>'size')::bigint),0) from storage.objects` | 1 GB |
| `connections` | `select count(*) from pg_stat_activity` | plan-dependent |
| `mau_proxy` | `select count(*) from auth.users where last_sign_in_at > now() - interval '30 days'` | 50 000 |
| cache hit ratio | `pg_statio_user_tables` | not a quota — a health signal |

**The elegant part:** Supabase's keep-alive is *already* a SQL round trip, and it is
`select 1`. Replace that payload with the stats query and one request does both jobs — no
extra API call, no extra cron budget, and the ping stays a real Postgres query. This inverts
`captureUsage`'s `readIsTheKeepAlive` flag: here *the ping is the read*.

Handle with care. `lib/usage.ts` already carries a comment explaining the hazard in the other
direction: a usage read must never set `last_pinged_at` for a `ping` provider, or `isDue`
stops firing and the keep-alive silently dies behind a green dashboard. The mirror hazard
applies — a stats query that fails to parse must not mark the project's *ping* as failed.
Ownership stays: **the ping owns status, the read owns snapshots**, even when they share a
request.

Caveats: `mau_proxy` is a proxy and must be labelled one — Supabase bills MAU on its own
definition, not on `auth.users.last_sign_in_at`. Summing `storage.objects` can be slow on a
bucket with many objects, so send `disable_statement_timeout: false` and cap it.

**b. `GET /v1/projects/{ref}/config/disk/util`** returns `fs_used_bytes`, `fs_size_bytes`,
`fs_avail_bytes`. Real disk utilisation, one call, no SQL. **Unverified on a free project** —
the sibling `POST` is plan-gated (`402 PlanGateErrorBody`) but the `GET` carries no gate in
the spec. Note that `fs_size_bytes` is the *volume*, not the plan ceiling, so the limit must
come from the plan: show 500 MB as the denominator that bites, and the volume as context.

**c. `GET /v1/projects/{ref}/analytics/endpoints/usage.api-counts?interval=7day`** returns
`total_auth_requests`, `total_rest_requests`, `total_storage_requests`,
`total_realtime_requests` over time (`interval` ∈ `15min…7day`). There is no published
free-tier ceiling on request counts, so this is a **chart without a meter** — and the closest
available leading indicator for egress. It must be labelled as *not* egress.

**d. `GET /v1/organizations/{slug}`** returns `plan: free | pro | team | enterprise | platform`.
Small call, large consequence: Keepstack currently *assumes* free-tier limits, and
`plan-limits.tsx` guesses from an instance size. With the plan known, every ceiling on the page
becomes a fact. It also retires the hardcoded "2 free Supabase slots" on the dashboard.
`GET /v1/organizations/{slug}/entitlements` adds per-plan feature caps
(`function.max_count`, `storage.max_file_size`, `branching_limit`, …) — useful later, mostly
not quota-shaped.

**What Supabase will not give us.** `GET /v1/projects/{ref}/analytics/endpoints/metrics` is a
full Prometheus scrape — CPU, memory, connections, everything — but Supabase's own pricing
page lists the metrics endpoint as **not included on the Free plan**. Treat it as
opportunistic: try it, and on `4xx` record nothing and say nothing. And the two limits that
actually bite free users — **5 GB egress and 50 000 MAU** — do not exist anywhere in the
Management API. The strings `egress`, `mau` and `bandwidth` appear **zero times** in the
entire OpenAPI document. They are org-level billing figures, dashboard-only. That must be
stated in the UI, not faked.

Net effect: Supabase moves from `watch: false` to `watch: true` with four or five honest
meters and two stated blind spots.

### 3.2 MongoDB Atlas — measurable, but only through the driver

Also `watch: false` today, and `docs/PROVIDERS.md` records the reason: "Atlas publishes no
per-cluster usage for free tiers, and invented numbers would be worse than none." That is
right about the *Admin API* and wrong about the *driver*.

- **Admin API measurements on M0: assume no.** The error-code table has `NO_FREE_TIER_API`,
  `FEATURE_UNSUPPORTED` and `UNSUPPORTED_FOR_CURRENT_PLAN`, and advanced-configuration
  endpoints are documented as unavailable on free clusters. Nothing states it for
  `measurements` specifically. **Probe once, record the `errorCode`, and branch on the
  answer** — same discipline as the Phase 5 `406` version walk.
- **`dbStats` through the driver: yes.** Atlas's unsupported-commands page blocks `dbStats`
  only on the `local` and `config` databases. So `dataSize`, `storageSize` and `indexSize`
  are readable per user database and summable against the 512 MB M0 ceiling. Best of all it
  costs **nothing extra**: the adapter already opens a real driver connection for every ping
  (Phase 5), so this folds into that connection and closes with it. Rule 7, satisfied.
- **`serverStatus`: no.** Documented as unsupported on M0/Flex (one community report says
  "fields are trimmed" rather than refused — probe, don't assume). Either way, treat
  connection count as unknowable and leave the 500-connection figure in `plan-limits.tsx`
  where it belongs.
- **10 GB / rolling 7 days transfer:** no API. Stays a static ceiling.

Atlas is a `ping` provider, so like Upstash it would ping *and* watch in the same sweep —
`sweepOne` already supports exactly that shape.

### 3.3 Neon — implemented, and currently reporting a wrong number

- **Fix the storage meter.** `synthetic_storage_size` and `data_storage_bytes_hour` are both
  marked *"Deprecated: always returns 0"* in the current spec. The adapter already *requests*
  `root_branch_bytes_month` from `/consumption_history/v2/projects` and then never reads it
  out of `totals`. Read it, or take `logical_size` per branch.
- **Use the real billing period.** `Project.consumption_period_start` /
  `consumption_period_end` exist. `usage()` currently assumes the first of the calendar month,
  which makes `daysOfHeadroom` wrong whenever Neon's period doesn't align. (`quota_reset_at`
  is deprecated in favour of `consumption_period_end`.)
- **Read quotas instead of hardcoding where possible.** `Project.settings.quota` carries
  `compute_time_seconds`, `active_time_seconds`, `written_data_bytes`, `data_transfer_bytes`,
  `logical_size_bytes`. These are *user-set* quotas, not plan limits — distinguish them in the
  UI ("your quota" vs "plan limit") rather than merging them into one ceiling.
- **Add `active_time_seconds`** as a meter; it is the other budget that suspends a compute.

### 3.4 Upstash — in good shape

`/v2/redis/stats/{id}` is already read defensively by name, with `db_request_limit` and
`db_disk_threshold` from discovery metadata as ceilings. Add a daily request trend; otherwise
leave it alone. Worth noting that reading stats goes through the *Developer API*, not the Redis
REST API, so it spends none of the 500 K monthly commands it is watching.

### 3.5 Appwrite — Phase 7, noted now

`GET /v1/project/usage` takes a `range` parameter and returns bandwidth, storage, executions
and users. But Appwrite's Partners documentation reads organization-level consumption with an
*organization* API key or OAuth with billing scopes — a different scope from the
`project.read` key Phase 7 plans on. Confirm which key reaches the project usage endpoint
before the adapter depends on it.

### 3.6 Coverage summary

| Provider | Measured | Derived | Unknowable |
| --- | --- | --- | --- |
| Supabase | api request counts; disk util *(verify)* | db size, file storage, connections, MAU proxy | **egress**, real MAU, compute metrics on Free |
| Neon | CU-hours, transfer, storage, active time | — | — |
| Atlas M0 | — | data/storage/index size via `dbStats` | connections, ops/sec, 7-day transfer |
| Upstash | commands, bandwidth, storage | — | — |
| Appwrite | bandwidth, storage, executions, users *(scope TBC)* | — | — |

---

## 4. The model

### 4.1 A metric registry

Metric ids are currently ad-hoc strings, and their labels live in a `Record` inside the meter
component. Once the dashboard compares metrics *across* providers, that has to become a real
vocabulary: `lib/usage/metrics.ts`, declaring per metric

```
id            'db_size_bytes' | 'compute_cu_hours' | …
label         'Database size'
unit          'bytes' | 'CU-hours' | 'commands' | 'count'
kind          'cumulative'    — resets each period; burn rate is meaningful
              'point_in_time' — a level; burn rate is meaningless
severityHint  'ceiling' | 'rate' | 'informational'
format(v)     the existing formatBytes / compact / round, moved out of the component
```

`kind` makes explicit what `daysOfHeadroom` currently infers from `period_start` being null.
That inference is correct but invisible, and a future adapter that sets a period on a
point-in-time metric would quietly produce a nonsense projection.

### 4.2 Severity, lifted out of the component

```ts
type SeverityReason = 'exhausted' | 'near_ceiling' | 'burn_rate' | 'stale' | 'unknown';
type Severity       = 'ok' | 'warning' | 'critical' | 'unknown';

type MetricState = {
  metric: string;
  severity: Severity;
  reason: SeverityReason;
  fraction: number | null;
  headroomDays: number | null;
  capturedAt: string;
  source: 'provider' | 'derived';
};

type ProjectResourceState = {
  projectId: string;
  severity: Severity;      // the worst metric's, with staleness overriding 'ok'
  worst: MetricState | null;
  metrics: MetricState[];
};
```

Three changes from today's `severityOf`:

- **It carries a reason.** Storage at 95% is critical-and-stable; CU-hours at 95% with 20 days
  left in the period is critical-and-accelerating. Today both render the same red bar. The
  reason is what lets the copy differ — and what lets an alert say something useful.
- **It has an `unknown` state.** For a missing ceiling, and for a reading older than its own
  expected cadence (snapshots are daily, so > ~2 days is stale). This is the staleness fix.
- **It is pure and dependency-free**, so the file copies verbatim into `backend-node/` the way
  `lib/providers/` and `lib/crypto/` did. `daysOfHeadroom` and `usageFraction` are already
  duplicated across the two backends; severity joins them, and the no-`@/`-imports rule is
  what keeps that copy honest.

Thresholds stay where they are (0.7 / 0.9, 7d / 3d), but become named constants in one place
rather than literals in a component. Once alerts exist they need **hysteresis** — a project
oscillating around 0.70 would otherwise page nightly. Suggest: a crossing only counts after
two consecutive readings on the same side, which is free because the readings are daily and
append-only.

### 4.3 One query for the dashboard

The project page calls `latestUsage(projectId)`. The dashboard cannot do that per project —
with 20 projects that is 20 round trips before first paint, and the codebase has already been
bitten by exactly this (the project page's per-metric history loop, and the
`vaultReady`/`vaultStatus` pair, both called out in comments as fixed round-trip stacks).

Add to both backends:

```
latestUsageForProjects(projectIds: string[]): Promise<Map<string, UsageRow[]>>
```

- Postgres: `select distinct on (project_id, metric) * from usage_snapshots
   where project_id = any($1) order by project_id, metric, captured_at desc`
- Mongo: `$match` → `$sort {captured_at:-1}` → `$group` by `{project_id, metric}` first doc
- Backend contract: one new route, `GET /api/usage/latest?projects=…`, beside the existing
  `/api/projects/:id/usage`.

### 4.4 Schema: migration `0008`

```sql
alter table public.usage_snapshots
  add column if not exists source text not null default 'provider',  -- 'provider' | 'derived'
  add column if not exists note   text;                              -- "measured by Keepstack"
```

Leave the unique index on `(project_id, metric, captured_on)` alone. Adding `source` to the
conflict target would let one metric stack two rows a day if its source ever flipped, which
breaks the one-reading-per-day guarantee that makes the sweep idempotent. One row per
metric per day; the last writer's source wins.

Optionally, append-only crossings for the timeline and for "new vs ongoing" alerts:

```sql
create table if not exists public.quota_events (
  id bigint generated always as identity primary key,
  project_id uuid not null references public.projects on delete cascade,
  metric text not null, threshold numeric not null,      -- 0.70 | 0.90 | 1.00
  direction text not null,                               -- 'crossed_up' | 'recovered'
  value numeric not null, limit_value numeric,
  created_at timestamptz not null default now()
);
```

That is what makes the monitoring page able to say *"crossed 90% on 3 November"* rather than
only *"is at 94% now"*, and it is the state Phase 8's alerts read instead of recomputing.

**Retention.** Nothing prunes `usage_snapshots` today. One row per project/metric/day is
small (≈1 500 rows/project/year), so 400 days is cheap — but the sweep should prune it
alongside `ping_logs` rather than leaving it unbounded.

---

## 5. The surfaces

### 5.1 Dashboard — one tile and a conditional band

The dashboard is a *registry table*. The danger here is turning it into a second monitoring
dashboard. Two additions, no more:

**A tile**, beside "At risk soon" and never merged with it:

```
At quota risk   2        ← critical metric states, 'exhausted' | 'near_ceiling' | 'burn_rate'
```

**A critical band**, rendered only when non-empty, in the slot the migration/claim notices
already use:

```
⚠  2 projects are nearly out of free-tier allowance
   neon · my-saas-db       Compute   94 CU-hours / 100 · ~2 days left      [Resources]
   supabase · portfolio    Database  487 MB / 500 MB · 97%                 [Resources]
```

Each row names the project, the provider, the *metric that is critical*, the number, and a
direct link to that project's resource page. Naming the metric is the point — "at risk" with
no number is an anxiety generator, not information.

**In the table**, extend the existing Status cell with a worst-metric chip (`94%`), and add
"Risk" to the sort so the full list can be ordered by it. Severity keeps travelling with an
icon and a word, never colour alone — the Phase 4 accessibility lesson.

### 5.2 Per-project — `/projects/[id]/resources`

A route, not a dialog: linkable, shareable, and it keeps the project page from growing a sixth
card. The entry point is a button beside **Open in Supabase** on the project page, shown only
when the project has something measurable:

```
[ Resource monitor ]   ← disabled with a reason when the provider reports nothing
```

The existing usage card stays where it is as a summary and gains a "See all resources →"
link. Progressive disclosure: the card answers *am I fine?*, the page answers *why, and what
do I do?*

Page contents, per metric:

- A large meter with the reading, the ceiling, and the percentage.
- **The period**, drawn as a bar, with today's position marked, so "94 of 100 CU-hours" reads
  differently on day 3 than on day 28. This is the single most useful thing the current panel
  lacks.
- A 30/90-day history line with a **"safe pace" reference line** — the straight line from 0 at
  period start to the ceiling at period end. Above it means you run out early. One glance,
  no arithmetic. (Hand-rolled SVG, as the existing `Sparkline` is — there is no chart library
  in `package.json` and this feature does not need one.)
- **What happens at 100%**, taken from the provider's own policy rather than written per page:
  Neon suspends the compute until the period rolls, Upstash throttles, Supabase's disk
  pressure puts Postgres into read-only.
- **What to do about it**, which for a `watch` provider includes the anti-ping Phase 4 already
  identified: *Suspend endpoint* to stop burning compute.
- For a derived reading, the label: *"Measured by Keepstack with `pg_database_size()`.
  Supabase does not report this."*
- For an unknowable one, a plain sentence instead of an empty meter: *"Supabase does not
  expose egress through its API. Check the dashboard's Usage page."* — with a link.

Plus, on the page: the `quota_events` timeline, the static `plan-limits.tsx` list for
ceilings with no reading, and a **Refresh** that reuses `refreshUsage`.

### 5.3 Cross-project — `/resources` (later)

One row per project/metric, sortable by severity, filterable by provider — the "show me
everything about to blow" view. Worth building only once three or more providers report
usage; before that the dashboard band covers it.

---

## 6. What shipped

Six stages, each landed on its own and each leaving `main` working. Everything below is in the
tree; the file names are real.

### Stage 0 — Foundation (no new UI)

- **`lib/usage/metrics.ts`** — the metric registry. Labels, units, descriptions, `kind`
  (`cumulative` vs `point_in_time`) and the formatters, all moved out of the meter component so
  three surfaces can't disagree about whether a figure is `487 MB` or `0.48 GB`.
- **`lib/usage/severity.ts`** — `MetricState`, `ProjectResourceState`, named thresholds,
  staleness, reasons, pace ratio, period progress. Pure and importing nothing but its sibling,
  so it copied into `backend-node/src/jobs/severity.ts` **with no edits**, the way
  `lib/providers/` and `lib/crypto/` did. `UsageRow`, `usageFraction` and `daysOfHeadroom`
  moved here out of the `server-only` module, because the dashboard is a client component and
  now forms an opinion about risk.
- **`lib/usage/index.ts`** — what was `lib/usage.ts`, plus `latestUsageForProjects()` and
  `pruneUsageSnapshots()`. Re-exports the moved helpers, so every existing `@/lib/usage`
  import still resolves.
- **The Neon storage bug, fixed** — `root_branch_bytes_month` instead of the always-zero
  deprecated field, and the real `consumption_period_start/end` instead of the calendar month.
- **Pruning** — the sweep now prunes `usage_snapshots` to 400 days alongside `ping_logs`. The
  Mongo backend already had a 400-day TTL index, so the two agree on the window and reach it
  differently; `docs/ARCHITECTURE.md` §4 had specified 400 days all along and only the
  Postgres half was missing.
- **20 unit tests** covering every null case, both the regressions above, and the formatting
  agreement.

### Stage 1 — Dashboard rollup

- An **"At quota risk"** tile beside "At risk soon", never summed with it.
- **`components/providers/quota-band.tsx`** — the critical strip, rendered only when it has
  rows, every row naming the metric and the number with a direct link to that project's
  resource page.
- A **worst-metric meter** column in the project table, a **Risk** sort, and a resource link
  per row.
- All of it from **one** query: `latestUsageForProjects` (`distinct on` in Postgres, a
  `$sort`/`$group`/`$replaceRoot` aggregation in Mongo, behind `GET /api/usage/latest`).

### Stage 2 — The resource page

- **`/projects/[id]/resources`** with its own `loading.tsx`, reached from a **Resources**
  button on the project page that appears only when the provider reports something.
- **`components/charts/`** — `meter.tsx` (meter + period bar), `usage-chart.tsx` (the
  interactive history chart), `sparkline.tsx`, `severity.ts` (the one severity→appearance
  table).
- **`lib/usage/consequence.ts`** — what happens at the limit and what helps, per provider per
  metric, plus the per-provider blind-spot list.
- **Migration `0008`** and the Mongo equivalent: `source` and `note`.

### Stage 3 — Supabase coverage

`capabilities.watch` is now true. `usage()` reads database size, file storage, connections and
a 30-day active-user count through one guarded SQL statement, disk utilisation opportunistically
from `config/disk/util`, request counts from `usage.api-counts`, and the organization's plan
from `GET /organizations/{slug}` so a ceiling is only attached when the Free plan actually
applies. The ping moved to `database/query/read-only` (`database:read` scope). Egress and
billed MAU are named as blind spots on the page.

> **Correction to the plan.** §3.1 proposed folding the stats query into the ping, and called
> it the elegant part. It isn't. The ping runs every `interval_days` — five, by default — while
> usage is read **daily**, because a trend needs daily points and `projectsWithUsageOn` exists
> precisely so the two don't share a clock. Folding would therefore have saved one request
> every five days, in exchange for five-day-resolution charts and a new field on `PingOutcome`
> in both backends. `usage()` is its own method, and the note in `lib/providers/supabase.ts`
> says why.

### Stage 4 — Atlas coverage

`capabilities.watch` is true. `usage()` sums `dataSize + indexSize` from `dbStats` across the
user's databases, inside a driver connection opened and closed the same way the ping's is, and
attaches the 512 MB ceiling only when `metadata.instance_size` is actually `M0`. The Admin API's
`measurements` endpoints are not called at all: a per-sweep 403 is a cost with no return.

### Stage 5 — The cross-project view

**`/resources`**, linked from the sidebar: every measured limit across every project as a
**meter list**, worst first. One row per *metric*, not per project, because "which limit is
about to go" is the question — and a meter list is the right form precisely because CU-hours,
bytes and request counts share no axis, so there is no chart to draw.

**Not built: `quota_events`.** The table was specified in §4.4 for crossing history and
"new vs ongoing" alerts. It is deferred rather than dropped, because the thing it exists to
feed — alert *delivery* — is Phase 8's, and building the event log before its only consumer
would be guessing at the shape that consumer needs. `MetricState` already carries severity and
reason, which is the state an alert reads; the crossing log is the increment.

## 7. Risks and open questions

Each of these is handled in code in a way that is safe whichever way the answer falls — the
adapters treat every optional source as opportunistic — but they are **unverified against a
live credential**, and that is the honest state of this feature.

| # | Question | How the code behaves either way | How to settle it |
| --- | --- | --- | --- |
| 1 | Does `GET /v1/projects/{ref}/config/disk/util` work on a Free project? | A 4xx records no `disk_used_bytes` and nothing else changes; `db_size_bytes` from SQL is the figure that matters anyway | One call with a real PAT |
| 2 | Is the Prometheus endpoint really Free-excluded? | Not called at all. If it turns out to be available on Free, it is worth adding | Try it on a Free project; a 4xx is the answer |
| 3 | Does the Atlas `measurements` API refuse M0? | Not called. `dbStats` is the only path taken | Probe once, record the `errorCode` here |
| 4 | Which denominator for Supabase disk: the 500 MB plan ceiling or the `fs_size_bytes` volume? | Both, as two separate metrics — `db_size_bytes` against the plan, `disk_used_bytes` against the volume. Two honest denominators beat one averaged guess | Nothing to settle; verify the numbers look sane |
| 5 | Cost of the `storage.objects` sum on a large bucket | It is in the daily usage read, not the ping, so a slow one delays nothing that keeps a project alive | Watch the sweep's timings |
| 6 | Is `serverStatus` refused or trimmed on M0? | Not called; connections stay a stated plan limit for Atlas | Probe |
| 7 | Which Appwrite key scope reaches project usage? | Phase 7 hasn't started | Confirm before that adapter depends on it |
| 8 | Does `database/query/read-only` behave identically to `database/query` for the ping? | A failure falls through to the anon-key path exactly as before, so a bad answer degrades rather than breaks | One real ping |

Two cross-cutting constraints, both already hard-won in this repo:

- **The cron budget.** Phase 5's lesson was that a sequential sweep with one slow provider
  blows 60 seconds. Every usage read in this plan therefore rides an existing request — the
  Supabase stats SQL inside the ping, Atlas `dbStats` inside the driver connection it already
  opens. No new per-project round trips in the sweep.
- **Both backends move together.** `lib/usage.ts` and `backend-node/src/jobs/usage.ts`,
  migration `0008` and the Mongo document, plus the `lib/backend/api.ts` contract. The shared
  pure modules (`metrics.ts`, `severity.ts`) must import nothing from `@/` so they copy across
  unchanged, exactly as `lib/providers/` and `lib/crypto/` did.

---

## 8. Sources

Supabase: [Management API OpenAPI document](https://api.supabase.com/api/v1-json) ·
[API introduction](https://supabase.com/docs/reference/api/introduction) ·
[pricing](https://supabase.com/pricing) ·
[billing](https://supabase.com/docs/guides/platform/billing-on-supabase) ·
[metrics with Prometheus/Grafana](https://supabase.com/docs/guides/monitoring-and-debugging/metrics/grafana-self-hosted) ·
[per-project cost attribution](https://erfi.dev/guides/supabase-per-project-cost-attribution/) ·
[running a platform on the Management API](https://erfi.dev/guides/supabase-platform-management-api/) ·
[free-tier endpoint probes](https://github.com/developing-today/code/pull/2369)

Neon: [API spec v2](https://neon.tech/api_spec/release/v2.json) ·
[consumption metrics](https://neon.com/docs/guides/consumption-metrics) ·
[free plan limits](https://neon.com/faqs/free-plan-limits-and-quotas)

MongoDB Atlas: [unsupported commands](https://www.mongodb.com/docs/atlas/unsupported-commands/) ·
[free and Flex cluster limitations](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) ·
[Administration API error codes](https://www.mongodb.com/docs/atlas/reference/api-errors/) ·
[cluster-level query latency endpoint](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-listgroupclustercollstatmeasurements)

Upstash: [Developer API](https://upstash.com/docs/devops/developer-api/introduction) ·
[Redis pricing](https://upstash.com/pricing/redis)

Appwrite: [Partners usage API](https://appwrite.io/docs/partners/usage) ·
[pricing](https://appwrite.io/pricing)
