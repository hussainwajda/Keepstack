import type {
  AccountOverview,
  ConnectionStrings,
  CredentialField,
  Credentials,
  Discovered,
  HealthReport,
  Lifecycle,
  ParsedIdentifier,
  PingOutcome,
  ProjectRef,
  ProviderAdapter,
  UsageSnapshot,
} from "./types";

/** Supabase project refs are 20 lowercase alphanumerics. */
const REF = "[a-z0-9]{20}";

/**
 * Pull a project ref out of anything you might paste: a bare ref, an API URL
 * (https://<ref>.supabase.co), a dashboard URL (/dashboard/project/<ref>), a Postgres
 * connection string (postgres.<ref> / db.<ref>.supabase.co) or a whole .env file.
 */
export function extractRef(input: string): string | null {
  const s = input.trim().toLowerCase();
  const patterns: [RegExp, string][] = [
    [new RegExp(`^(${REF})$`), "project ref"],
    [new RegExp(`(${REF})\\.supabase\\.(?:co|in)`), "project URL"],
    [new RegExp(`/project/(${REF})`), "dashboard URL"],
    [new RegExp(`postgres\\.(${REF})`), "connection string"],
  ];
  for (const [p] of patterns) {
    const m = s.match(p);
    if (m) return m[1];
  }
  return null;
}

export function dashboardUrl(ref: string) {
  return `https://supabase.com/dashboard/project/${ref}`;
}

/** Reject a service_role JWT pasted into an anon-key field. */
function looksLikeServiceRole(key: string): boolean {
  if (!key.startsWith("eyJ")) return false;
  try {
    const payload = JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString());
    return payload.role === "service_role";
  } catch {
    return false;
  }
}

function validateAnonKey(key: string): string | null {
  if (key.startsWith("sb_secret_") || looksLikeServiceRole(key)) {
    return "That looks like a service_role / secret key. Only store the anon or publishable key here.";
  }
  return null;
}

/** Map Supabase's project status enum onto our normalised lifecycle. */
export function lifecycleFromStatus(status: string | null | undefined): Lifecycle {
  switch (status) {
    case "ACTIVE_HEALTHY":
    case "ACTIVE_UNHEALTHY":
      return "active";
    case "INACTIVE": // Supabase's word for "paused".
    case "PAUSING":
    case "PAUSE_FAILED":
      return "paused";
    case "REMOVED":
      return "deleted";
    case "COMING_UP":
    case "RESTORING":
    case "RESTARTING":
    case "UPGRADING":
    case "RESIZING":
    case "GOING_DOWN":
      return "idle";
    default:
      return "unknown";
  }
}

const accountFields: CredentialField[] = [
  {
    key: "pat",
    label: "Personal access token",
    help: "Create a scoped token at supabase.com/dashboard/account/tokens. Scope it to the organizations you want Keepstack to see — not a legacy full-access token. Unlocks auto-discovery, automatic anon keys, SQL keep-alive pings and one-click restore.",
    secret: true,
    required: false,
    tier: "server",
    placeholder: "sbp_...",
    validate: (v) =>
      v.startsWith("sbp_") ? null : "Supabase personal access tokens start with `sbp_`.",
  },
  {
    key: "account_password",
    label: "Account login password",
    help: "Only if you sign into Supabase with email + password and it isn't already in a password manager. Encrypted with your PIN — the server can't read it unattended.",
    secret: true,
    required: false,
    tier: "personal",
  },
];

const projectFields: CredentialField[] = [
  {
    key: "anon_key",
    label: "Anon / publishable key",
    help: "Project Settings → API. Never paste the service_role or secret key. Fetched automatically when the account has a personal access token.",
    secret: true,
    required: false,
    tier: "server",
    placeholder: "eyJhbGciOi… or sb_publishable_…",
    validate: validateAnonKey,
  },
  {
    key: "db_password",
    label: "Database password",
    help: "The Postgres password you chose when the project was created. Supabase never shows it again, and you need it for DATABASE_URL / DIRECT_URL. Encrypted with your PIN.",
    secret: true,
    required: false,
    tier: "personal",
  },
];

const API = "https://api.supabase.com/v1";

/**
 * Free-plan ceilings, for the metrics a reading exists for.
 *
 * Deliberately not read from the API: the Management API exposes no plan-limit endpoint, and
 * `GET /v1/organizations/{slug}` gives the plan *name* only. So these are the published Free
 * figures, and `usage()` measures against them only when the project's organization really is
 * on the Free plan — on a paid plan it reports the readings with no ceiling rather than
 * against a limit that doesn't apply.
 */
const FREE_LIMITS = {
  dbSizeBytes: 500 * 1024 ** 2,
  fileStorageBytes: 1024 ** 3,
  mau: 50_000,
} as const;

/**
 * One round trip that answers everything SQL can answer.
 *
 * Three notes, because this query looks stranger than it is:
 *
 * 1. **`to_regclass` guards.** `storage.objects` and `auth.users` exist on every Supabase
 *    project by default, but "by default" is not "always" — someone can drop a schema they
 *    don't use. A plain `select … from storage.objects` would fail to *parse* in that case,
 *    taking the whole statement with it, so a project missing one optional table would report
 *    no metrics at all instead of the three it can.
 *
 * 2. **`query_to_xml` for the guarded parts.** It takes its query as a *string*, so the
 *    optional subqueries aren't parsed until the `case` has already decided to run them.
 *    That is the whole trick: it turns a parse-time dependency into a runtime one the guard
 *    can short-circuit. The `xpath(...)[1]::text::bigint` dance only unwraps the single value
 *    back out of the `<row><v>123</v></row>` that `query_to_xml` returns.
 *
 * 3. **`read_only`.** Nothing here writes, and saying so lets the Management API run it in a
 *    read-only transaction — which is what makes it safe to run on a schedule against
 *    someone's production database.
 */
const STATS_SQL = `
with g as (
  select to_regclass('storage.objects') as storage_objects,
         to_regclass('auth.users')      as auth_users
)
select
  pg_database_size(current_database())::bigint                             as db_size_bytes,
  (select count(*) from pg_stat_activity)::bigint                          as connections,
  (select setting::bigint from pg_settings where name = 'max_connections')  as max_connections,
  case when g.storage_objects is not null then
    (xpath('/row/v/text()', query_to_xml(
      'select coalesce(sum((metadata->>''size'')::bigint), 0) as v from storage.objects',
      false, true, '')))[1]::text::bigint
  end                                                                      as file_storage_bytes,
  case when g.auth_users is not null then
    (xpath('/row/v/text()', query_to_xml(
      'select count(*) as v from auth.users where last_sign_in_at > now() - interval ''30 days''',
      false, true, '')))[1]::text::bigint
  end                                                                      as mau
from g
`;

type StatsRow = {
  db_size_bytes?: number | string | null;
  connections?: number | string | null;
  max_connections?: number | string | null;
  file_storage_bytes?: number | string | null;
  mau?: number | string | null;
};

/** A `bigint` arrives as a string often enough to be worth centralising. */
function num(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}


/**
 * One place for every Management API call: bearer auth, a timeout, and errors that quote the
 * provider instead of swallowing it. 429 is called out because the limit (120/min per user,
 * per endpoint) is easy to hit while syncing several accounts at once.
 */
async function api(
  pat: string,
  path: string,
  init: RequestInit = {},
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  try {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${pat}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      const error =
        res.status === 401
          ? "The personal access token was rejected. It may be revoked, expired, or scoped to a different organization."
          : res.status === 429
            ? "Supabase rate limit reached (120 requests/minute). Try again shortly."
            : `Supabase API ${res.status}: ${body || res.statusText}`;
      return { ok: false, status: res.status, error };
    }

    const text = await res.text();
    return { ok: true, data: text ? JSON.parse(text) : null };
  } catch (e) {
    return { ok: false, status: 0, error: (e as Error).message };
  }
}

export const supabaseAdapter: ProviderAdapter = {
  id: "supabase",
  name: "Supabase",
  accentVar: "--color-provider-supabase",

  capabilities: {
    discover: true,
    ping: true,
    /*
      True since the resource-monitoring work. It was false, with a good reason at the time:
      Supabase's Management API publishes no per-project usage, and `docs/PROVIDERS.md`
      recorded that inventing numbers would be worse than none.

      That reason was right about the *usage endpoints* and wrong about the *database*. The
      ping already runs real SQL through the Management API, and SQL can answer most of the
      question — see `usage()`. The two limits it genuinely cannot answer, egress and billed
      MAU, are named as blind spots rather than estimated.
    */
    watch: true,
    revive: true,
    health: true,
    rotate: true,
  },

  policy: {
    strategy: "ping",
    pausesAfterDays: 7,
    deletesAfterDays: null,
    pauseNoun: "paused",
    defaultIntervalDays: 5,
    summary:
      "Free projects pause after 7 days without activity. Data is kept and can be restored. Two free projects per organization.",
    docsUrl: "https://supabase.com/docs/guides/platform/billing-on-supabase#inactive-projects",
  },

  accountFields,
  projectFields,

  parse(input: string): ParsedIdentifier | null {
    const s = input.trim().toLowerCase();
    const patterns: [RegExp, string][] = [
      [new RegExp(`^(${REF})$`), "project ref"],
      [new RegExp(`(${REF})\\.supabase\\.(?:co|in)`), "project URL"],
      [new RegExp(`/project/(${REF})`), "dashboard URL"],
      [new RegExp(`postgres\\.(${REF})`), "connection string"],
    ];
    for (const [p, hint] of patterns) {
      const m = s.match(p);
      if (m) return { externalId: m[1], hint };
    }
    return null;
  },

  consoleUrl: (project) => dashboardUrl(project.externalId),

  /**
   * Keep the project alive, best transport first.
   *
   *   1. **Management API SQL** (`POST /v1/projects/{ref}/database/query`) — a real
   *      `select 1` against Postgres. No anon key, no `keep_alive` table, and it works even
   *      when PostgREST is unhealthy. Marked experimental/beta in Supabase's own spec, which
   *      is exactly why it's a preferred path with fallbacks rather than the only path.
   *   2. **REST on a table** with the anon key — the original behaviour.
   *   3. **Auth health check** — weakest; proves the gateway is up, not that Postgres ran
   *      anything, so it is a last resort and is labelled as such in the log.
   */
  async ping(project: ProjectRef, credentials: Credentials): Promise<PingOutcome> {
    const started = Date.now();
    const ref = project.externalId;

    if (credentials.pat) {
      /*
       * `database/query/read-only` rather than `database/query`.
       *
       * Same transport, same real Postgres query, but the OAuth scope it demands is
       * `database:read` instead of `database:write`. A keep-alive that only ever runs
       * `select 1` has no business asking for write scope, and a user who scopes their PAT
       * tightly — which the setup copy tells them to do — would otherwise find the ping
       * refused. Both endpoints are marked Beta in Supabase's spec, so the fallbacks below
       * stay exactly as they were.
       */
      const res = await api(
        credentials.pat,
        `/projects/${encodeURIComponent(ref)}/database/query/read-only`,
        {
          method: "POST",
          body: JSON.stringify({ query: "select 1 as keepstack_ping;" }),
        },
      );
      const durationMs = Date.now() - started;

      if (res.ok) {
        return {
          status: "ok",
          strategy: "ping",
          httpStatus: 201,
          durationMs,
          error: null,
          lifecycle: "active",
          via: "management API read-only SQL (select 1)",
        };
      }

      // A paused project can't run SQL. Report that clearly rather than as a generic failure.
      if (/paused|not found|inactive/i.test(res.error) || res.status === 404) {
        return {
          status: "error",
          strategy: "ping",
          httpStatus: res.status || null,
          durationMs,
          error: `Project appears to be PAUSED or unreachable — use Restore. ${res.error}`,
          lifecycle: "paused",
          via: "management API SQL",
        };
      }

      // Anything else (a 401 on a narrowly scoped token, a 5xx, the beta endpoint changing):
      // fall through to the anon-key path rather than reporting a false failure.
      if (!credentials.anon_key) {
        return {
          status: "error",
          strategy: "ping",
          httpStatus: res.status || null,
          durationMs,
          error: res.error,
          via: "management API SQL",
        };
      }
    }

    const anonKey = credentials.anon_key;
    if (!anonKey) {
      return {
        status: "error",
        strategy: "ping",
        httpStatus: null,
        durationMs: Date.now() - started,
        error:
          "No credentials for this project. Add a personal access token to its account, or save an anon/publishable key.",
      };
    }

    const base = `https://${ref}.supabase.co`;
    const pingTable = (project.metadata.ping_table as string | undefined) ?? null;

    const headers: Record<string, string> = { apikey: anonKey };
    // Legacy anon keys are JWTs and go in Authorization too; new sb_publishable_ keys must not.
    if (anonKey.startsWith("eyJ")) headers.Authorization = `Bearer ${anonKey}`;

    const url = pingTable
      ? `${base}/rest/v1/${encodeURIComponent(pingTable)}?select=*&limit=1`
      : `${base}/auth/v1/health`;
    const via = pingTable ? `REST select on "${pingTable}"` : "auth health check (weak)";

    try {
      const res = await fetch(url, {
        headers,
        cache: "no-store",
        signal: AbortSignal.timeout(20_000),
      });
      const durationMs = Date.now() - started;
      if (res.ok) {
        return {
          status: "ok",
          strategy: "ping",
          httpStatus: res.status,
          durationMs,
          error: null,
          lifecycle: "active",
          via,
        };
      }

      let body = (await res.text()).slice(0, 300);
      let lifecycle: Lifecycle = "unknown";
      if (res.status === 404 && pingTable) {
        body = `Table "${pingTable}" not found — run the keep-alive SQL in this project, or add a personal access token to its account to ping without one. ${body}`;
      }
      if (res.status === 540 || /paused/i.test(body)) {
        body = `Project appears to be PAUSED — restore it. ${body}`;
        lifecycle = "paused";
      }
      return {
        status: "error",
        strategy: "ping",
        httpStatus: res.status,
        durationMs,
        error: body || res.statusText,
        lifecycle,
        via,
      };
    } catch (e) {
      return {
        status: "error",
        strategy: "ping",
        httpStatus: null,
        durationMs: Date.now() - started,
        error: (e as Error).message,
        via,
      };
    }
  },

  /** Auto-discovery: every project the token can see, with its real status. */
  async discover(credentials: Credentials): Promise<Discovered[]> {
    const pat = credentials.pat;
    if (!pat) throw new Error("A Supabase personal access token is required to list projects.");

    const res = await api(pat, "/projects");
    if (!res.ok) throw new Error(res.error);

    const projects = (res.data ?? []) as {
      ref: string;
      name: string;
      region: string;
      status: string;
      created_at: string;
      organization_slug: string;
      database?: { host?: string; version?: string };
    }[];

    return projects.map((p) => ({
      externalId: p.ref,
      name: p.name,
      region: p.region ?? null,
      plan: null,
      providerStatus: p.status ?? null,
      lifecycle: lifecycleFromStatus(p.status),
      createdAt: p.created_at ?? null,
      metadata: {
        organization_slug: p.organization_slug,
        db_host: p.database?.host ?? null,
        db_version: p.database?.version ?? null,
      },
    }));
  },

  /** One project's current status, without listing everything. */
  async status(project: ProjectRef, credentials: Credentials) {
    const pat = credentials.pat;
    if (!pat) throw new Error("A Supabase personal access token is required to read status.");

    const res = await api(pat, `/projects/${encodeURIComponent(project.externalId)}`);
    if (!res.ok) {
      // A ref the token can't see reads as removed rather than as an error, because that is
      // what it means operationally: it is gone, or it belongs to another organization.
      if (res.status === 404) return { lifecycle: "deleted" as Lifecycle, raw: "NOT_FOUND" };
      throw new Error(res.error);
    }

    const raw = ((res.data as { status?: string })?.status ?? "UNKNOWN") as string;
    return { lifecycle: lifecycleFromStatus(raw), raw };
  },

  /** Per-service health, so "the project is up" can be more specific than a single ping. */
  async health(project: ProjectRef, credentials: Credentials): Promise<HealthReport[]> {
    const pat = credentials.pat;
    if (!pat) return [];

    const services = "db,auth,rest,realtime,storage";
    const res = await api(
      pat,
      `/projects/${encodeURIComponent(project.externalId)}/health?services=${services}`,
    );
    if (!res.ok) return [];

    return ((res.data ?? []) as { name?: string; healthy?: boolean; status?: string; error?: string }[]).map(
      (h) => ({
        service: h.name ?? "unknown",
        status: h.healthy === true ? "healthy" : h.healthy === false ? "unhealthy" : "unknown",
        detail: h.error ?? h.status ?? null,
      }),
    );
  },

  /**
   * Fetch the project's anon/publishable key so the user never has to paste one.
   *
   * Prefers a publishable key, then a legacy anon JWT. Secret and service_role keys are
   * filtered out explicitly — this runs unattended and stores what it finds as a `server`
   * secret, so picking the wrong one would quietly put a God-mode key in the registry.
   */
  async fetchProjectCredentials(
    project: ProjectRef,
    credentials: Credentials,
  ): Promise<Record<string, string>> {
    const pat = credentials.pat;
    if (!pat) return {};

    const res = await api(pat, `/projects/${encodeURIComponent(project.externalId)}/api-keys`);
    if (!res.ok) return {};

    const keys = (res.data ?? []) as { name?: string; api_key?: string; type?: string }[];
    const safe = keys.filter((k) => {
      const value = k.api_key ?? "";
      if (!value) return false;
      if (value.startsWith("sb_secret_")) return false;
      if (k.name === "service_role") return false;
      return !looksLikeServiceRole(value);
    });

    const publishable = safe.find((k) => k.api_key!.startsWith("sb_publishable_"));
    const anon = safe.find((k) => k.name === "anon") ?? safe.find((k) => k.api_key!.startsWith("eyJ"));
    const chosen = publishable ?? anon;

    return chosen?.api_key ? { anon_key: chosen.api_key } : {};
  },

  /**
   * Per-project resource usage, assembled from the three things Supabase will actually tell us.
   *
   * **Why this exists at all.** The Management API has no usage endpoint worth the name. The
   * strings `egress`, `mau` and `bandwidth` appear *zero* times in its entire OpenAPI
   * document; `analytics/endpoints/metrics` is a full Prometheus scrape but Supabase's
   * pricing page lists it as excluded from the Free plan. What is left:
   *
   *   1. **SQL**, through the same transport the ping already uses. Database size, connections,
   *      file-storage bytes and a 30-day active-user count — one round trip, `STATS_SQL`.
   *      These are *derived*: Keepstack measured them, Supabase didn't report them, and the
   *      UI says so.
   *   2. **`GET /config/disk/util`**, which reports real filesystem usage. Opportunistic: the
   *      sibling `POST` is plan-gated and this `GET` may be too, so a failure is silent.
   *   3. **`GET /organizations/{slug}`**, for the plan — so the ceilings are a fact rather
   *      than an assumption.
   *
   * **Why this is not folded into the ping**, which an earlier draft of the plan proposed.
   * The ping and the usage read deliberately run on different clocks: a Supabase project is
   * pinged every `interval_days` (5 by default) while usage is read daily, because a trend
   * needs daily points and `projectsWithUsageOn` exists precisely so the two don't share a
   * clock. Folding the stats query into the ping would therefore buy one saved request every
   * five days, at the cost of five-day-resolution charts and a change to `PingOutcome` in
   * both backends. Not worth it.
   */
  async usage(project: ProjectRef, credentials: Credentials): Promise<UsageSnapshot[]> {
    const pat = credentials.pat;
    if (!pat) {
      throw new Error(
        "Supabase reports resource usage only to a personal access token. Add a scoped PAT under this project's account to see database size, storage and connections.",
      );
    }

    const ref = project.externalId;
    const snapshots: UsageSnapshot[] = [];

    /*
     * Is this project's organization on the Free plan?
     *
     * It decides whether a ceiling may be attached at all. A Pro project has 8 GB of disk and
     * 100 GB of egress included; measuring it against 500 MB would paint a perfectly healthy
     * database bright red. When the plan can't be determined, no ceiling is attached — the
     * readings still chart, they just don't claim a limit.
     */
    const slug = project.metadata.organization_slug as string | undefined;
    let onFreePlan: boolean | null = null;
    if (slug) {
      const orgRes = await api(pat, `/organizations/${encodeURIComponent(slug)}`);
      if (orgRes.ok) {
        const plan = (orgRes.data as { plan?: string } | null)?.plan;
        if (plan) onFreePlan = plan === "free";
      }
    }
    /** A Free-plan ceiling, or null when the plan says it doesn't apply or isn't known. */
    const ceiling = (v: number): number | null => (onFreePlan === true ? v : null);

    /*
     * ── 1. SQL, the dependable path.
     *
     * `database/query/read-only`, for the reason spelled out in `ping` above: the plain
     * `database/query` endpoint demands the `database:write` OAuth scope no matter what the
     * request body says, and `read_only: true` in the body does not change that. Asking for
     * write scope to run a `select` would have punished exactly the users who followed the
     * setup copy and scoped their token tightly — their ping would succeed and their usage
     * read would come back 403, which reads as "Supabase is broken" rather than "the scope is
     * wrong".
     */
    const sqlRes = await api(
      pat,
      `/projects/${encodeURIComponent(ref)}/database/query/read-only`,
      {
        method: "POST",
        body: JSON.stringify({ query: STATS_SQL }),
      },
    );

    if (sqlRes.ok) {
      // The endpoint returns an array of rows; our query returns exactly one.
      const rows = (Array.isArray(sqlRes.data) ? sqlRes.data : []) as StatsRow[];
      const row = rows[0];
      if (row) {
        const derived = { source: "derived" as const };

        const dbSize = num(row.db_size_bytes);
        if (dbSize !== null) {
          snapshots.push({
            metric: "db_size_bytes",
            value: dbSize,
            limitValue: ceiling(FREE_LIMITS.dbSizeBytes),
            unit: "bytes",
            periodStart: null,
            periodEnd: null,
            ...derived,
            note: "Measured by Keepstack with pg_database_size(). Supabase does not report it.",
          });
        }

        const fileStorage = num(row.file_storage_bytes);
        if (fileStorage !== null) {
          snapshots.push({
            metric: "file_storage_bytes",
            value: fileStorage,
            limitValue: ceiling(FREE_LIMITS.fileStorageBytes),
            unit: "bytes",
            periodStart: null,
            periodEnd: null,
            ...derived,
            note: "Summed from storage.objects metadata by Keepstack.",
          });
        }

        const connections = num(row.connections);
        const maxConnections = num(row.max_connections);
        if (connections !== null) {
          snapshots.push({
            metric: "connections",
            value: connections,
            // The ceiling comes from Postgres itself, so it is right on every plan — no
            // `ceiling()` guard needed, and no published figure to disagree with.
            limitValue: maxConnections,
            unit: "count",
            periodStart: null,
            periodEnd: null,
            ...derived,
            note: "Counted from pg_stat_activity against this instance's max_connections.",
          });
        }

        const mau = num(row.mau);
        if (mau !== null) {
          snapshots.push({
            metric: "mau",
            value: mau,
            limitValue: ceiling(FREE_LIMITS.mau),
            unit: "count",
            periodStart: null,
            periodEnd: null,
            ...derived,
            note: "Distinct auth.users sign-ins in the last 30 days. Supabase bills MAU on its own definition, so treat this as an estimate.",
          });
        }
      }
    }

    // ── 2. Disk utilisation. Opportunistic: may be plan-gated, and a 4xx here is not a
    //      failure of the whole read — it just means this one figure isn't available.
    const diskRes = await api(pat, `/projects/${encodeURIComponent(ref)}/config/disk/util`);
    if (diskRes.ok) {
      const m = (diskRes.data as { metrics?: { fs_used_bytes?: number; fs_size_bytes?: number } } | null)
        ?.metrics;
      const used = num(m?.fs_used_bytes);
      const size = num(m?.fs_size_bytes);
      if (used !== null) {
        snapshots.push({
          metric: "disk_used_bytes",
          value: used,
          /*
           * The volume, not the plan allowance. On Free these differ a lot — the filesystem
           * is sized for the instance while the figure that bites is 500 MB of database —
           * which is why `db_size_bytes` above carries the plan ceiling and this one carries
           * the disk's own. Two honest denominators beat one averaged guess.
           */
          limitValue: size,
          unit: "bytes",
          periodStart: null,
          periodEnd: null,
          source: "provider",
          note: null,
        });
      }
    }

    // ── 3. API request counts. A trend, not a budget: Supabase publishes no free-tier
    //      ceiling on requests, so this carries no limit and therefore no meter. It is the
    //      closest available leading indicator for egress, and it is *not* egress.
    const countsRes = await api(
      pat,
      `/projects/${encodeURIComponent(ref)}/analytics/endpoints/usage.api-counts?interval=1day`,
    );
    if (countsRes.ok) {
      const result = (countsRes.data as { result?: Record<string, unknown>[] } | null)?.result ?? [];
      let total = 0;
      let seen = false;
      for (const point of result) {
        for (const k of [
          "total_auth_requests",
          "total_rest_requests",
          "total_storage_requests",
          "total_realtime_requests",
        ]) {
          const v = num(point[k] as number | string | null | undefined);
          if (v !== null) {
            total += v;
            seen = true;
          }
        }
      }
      if (seen) {
        snapshots.push({
          metric: "api_requests",
          value: total,
          limitValue: null,
          unit: "requests",
          periodStart: null,
          periodEnd: null,
          source: "provider",
          note: "Auth, REST, storage and realtime requests over the last day. Not egress — Supabase does not expose egress through its API.",
        });
      }
    }

    if (snapshots.length === 0) {
      throw new Error(
        sqlRes.ok
          ? "Supabase returned no usable figures for this project."
          : `Supabase would not report usage for this project. ${sqlRes.error}`,
      );
    }

    return snapshots;
  },

  /**
   * Organisations and their project counts, so the free-slot counter reflects reality rather
   * than assuming two per account.
   */
  async overview(credentials: Credentials): Promise<AccountOverview> {
    const pat = credentials.pat;
    if (!pat) throw new Error("A Supabase personal access token is required.");

    const orgsRes = await api(pat, "/organizations");
    if (!orgsRes.ok) throw new Error(orgsRes.error);

    const orgs = (orgsRes.data ?? []) as { id: string; slug?: string; name: string; plan?: string }[];
    const projects = await this.discover!(credentials);

    return {
      organizations: orgs.map((o) => {
        const slug = o.slug ?? o.id;
        const plan = o.plan ?? null;
        return {
          id: slug,
          name: o.name,
          plan,
          projectCount: projects.filter((p) => p.metadata.organization_slug === slug).length,
          // Free organisations get two active projects; paid plans have no small fixed cap
          // worth showing, so report null rather than inventing a number.
          freeProjectLimit: plan === null || plan === "free" ? 2 : null,
        };
      }),
    };
  },

  /** Un-pause a project. `POST /v1/projects/{ref}/restore`. */
  async revive(project: ProjectRef, credentials: Credentials): Promise<void> {
    const pat = credentials.pat;
    if (!pat) throw new Error("A Supabase personal access token is required to restore a project.");

    const res = await api(pat, `/projects/${encodeURIComponent(project.externalId)}/restore`, {
      method: "POST",
      body: "{}",
    });
    if (!res.ok) throw new Error(`Restore failed. ${res.error}`);
  },

  /**
   * Assemble Prisma-style URLs from a stored database password.
   *
   * The pooler host is read from `metadata.pooler_host` when discovery supplied it. We do not
   * guess `aws-0-<region>.pooler.supabase.com` — that pattern has changed before. Without a
   * known pooler host we return the direct URL only, which is correct rather than plausible.
   */
  connectionStrings(project: ProjectRef, secrets: Record<string, string>): ConnectionStrings {
    const password = secrets.db_password;
    if (!password) return { pooled: null, direct: null };

    const ref = project.externalId;
    const encoded = encodeURIComponent(password);
    const poolerHost = project.metadata.pooler_host as string | undefined;
    const directHost = (project.metadata.db_host as string | undefined) ?? `db.${ref}.supabase.co`;

    return {
      pooled: poolerHost
        ? `postgresql://postgres.${ref}:${encoded}@${poolerHost}:6543/postgres?pgbouncer=true&connection_limit=1`
        : null,
      direct: `postgresql://postgres:${encoded}@${directHost}:5432/postgres`,
    };
  },
};
