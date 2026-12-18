import "server-only";
import { supabaseService } from "@/lib/supabase/service";
import { getProvider } from "@/lib/providers/registry";
import { resolveServerCredentials } from "@/lib/vault/resolve";
import { vaultConfigured } from "@/lib/crypto/env";
import { toProjectRef } from "@/lib/ping";
import type { Project } from "@/lib/registry";
import type { UsageSnapshot } from "@/lib/providers/types";
import { usingNodeBackend } from "@/lib/backend/env";
import * as api from "@/lib/backend/api";
import type { UsageRow } from "./severity";

/*
  `UsageRow` and the arithmetic over it (`usageFraction`, `daysOfHeadroom`, …) moved into
  `./severity`, which imports nothing and carries no `server-only`. They had to: the dashboard
  is a client component and now forms an opinion about quota risk, and it cannot import from a
  module that throws when it reaches a browser bundle.

  Re-exported here so the ~dozen existing `from "@/lib/usage"` call sites keep working.
*/
export type { UsageRow, MetricState, ProjectResourceState, Severity } from "./severity";
export {
  daysOfHeadroom,
  usageFraction,
  metricState,
  projectResourceState,
  isQuotaRisk,
} from "./severity";


/**
 * The UTC calendar day of an instant.
 *
 * Must agree with the `captured_on` column default in migration 0007,
 * `(now() AT TIME ZONE 'UTC')::date`, because that column is the upsert's conflict target —
 * and the uniqueness guarantee is only "one reading per day" if both sides agree on which
 * day it is. `toISOString()` is always UTC, so this is independent of the server's timezone.
 */
export function utcDay(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

export type WatchResult = {
  projectId: string;
  name: string;
  provider: string;
  status: "ok" | "error";
  metrics: number;
  error: string | null;
};

/**
 * Read a `watch` provider's usage and record it.
 *
 * Upserts on (project, metric, day) so a re-run replaces the day's reading rather than
 * stacking rows — the daily sweep and a manual refresh then behave the same way.
 */
export async function captureUsage(p: Project): Promise<WatchResult> {
  const adapter = getProvider(p.provider);
  const base = { projectId: p.id, name: p.name, provider: p.provider };

  if (!adapter.usage) {
    return { ...base, status: "error", metrics: 0, error: `${adapter.name} reports no usage.` };
  }

  const credentials =
    vaultConfigured() && p.user_id
      ? await resolveServerCredentials(p.user_id, { accountId: p.account_id, projectId: p.id })
      : {};

  /*
   * Whether a usage read is this project's keep-alive, or merely extra information.
   *
   * For a `watch` provider (Neon) the daily read *is* the whole activity — so it sets the
   * project's last-checked time and status. For a `ping` provider that also reports quotas
   * (Upstash) it must not: writing `last_pinged_at` here would make the project look pinged
   * every single day, `isDue` would never fire again, and the keep-alive would silently stop
   * while the dashboard showed green. The same reason a failed stats read must not mark a
   * project as failing — the ping is what decides that.
   */
  const readIsTheKeepAlive = adapter.policy.strategy === "watch";

  let snapshots: UsageSnapshot[];
  try {
    snapshots = await adapter.usage(toProjectRef(p), credentials);
  } catch (e) {
    const error = (e as Error).message;
    if (readIsTheKeepAlive) {
      await supabaseService()
        .from("projects")
        .update({
          last_pinged_at: new Date().toISOString(),
          last_status: "error",
          last_error: error,
        })
        .eq("id", p.id);
    }
    return { ...base, status: "error", metrics: 0, error };
  }

  const db = supabaseService();
  const capturedAt = new Date().toISOString();
  // Derived from the same instant, so the two columns can never disagree.
  const capturedOn = utcDay(capturedAt);

  for (const s of snapshots) {
    // One row per metric per day: the nightly sweep and a manual refresh both replace
    // today's reading rather than stacking rows. `captured_on` is sent explicitly because
    // it is what the unique index — and therefore the conflict target — is on.
    const { error } = await db.from("usage_snapshots").upsert(
      {
        project_id: p.id,
        metric: s.metric,
        value: s.value,
        limit_value: s.limitValue,
        unit: s.unit,
        period_start: s.periodStart,
        period_end: s.periodEnd,
        captured_at: capturedAt,
        captured_on: capturedOn,
        // Provenance (migration 0008). `forWrite` is not used here because this table has no
        // schema-drift history; a registry that hasn't run 0008 will reject these two columns,
        // which is why the write below falls back without them.
        source: s.source ?? "provider",
        note: s.note ?? null,
      },
      { onConflict: "project_id,metric,captured_on", ignoreDuplicates: false },
    );
    if (error) {
      /*
       * A registry that hasn't run migration 0008 has no `source`/`note` columns, and
       * PostgREST answers that with 42703 (undefined column) or PGRST204. Retry without
       * them rather than failing the capture: the same "code can run ahead of hand-applied
       * SQL" rule the rest of the codebase follows, and the readings matter more than their
       * provenance.
       */
      const missingColumn = error.code === "42703" || error.code === "PGRST204";
      if (!missingColumn) {
        // Don't let one metric's write failure look like a successful capture.
        return { ...base, status: "error", metrics: 0, error: error.message };
      }

      const { error: retryError } = await db.from("usage_snapshots").upsert(
        {
          project_id: p.id,
          metric: s.metric,
          value: s.value,
          limit_value: s.limitValue,
          unit: s.unit,
          period_start: s.periodStart,
          period_end: s.periodEnd,
          captured_at: capturedAt,
          captured_on: capturedOn,
        },
        { onConflict: "project_id,metric,captured_on", ignoreDuplicates: false },
      );
      if (retryError) {
        return { ...base, status: "error", metrics: 0, error: retryError.message };
      }
    }
  }

  if (readIsTheKeepAlive) {
    await db
      .from("projects")
      .update({
        last_pinged_at: capturedAt,
        last_status: "ok",
        last_error: null,
        lifecycle: "active",
      })
      .eq("id", p.id);
  }

  return { ...base, status: "ok", metrics: snapshots.length, error: null };
}

/**
 * Which of these projects already have a reading for the given UTC day.
 *
 * One query for the whole sweep, and the answer comes from the snapshots themselves rather
 * than from a column on `projects` — so a `ping` provider's daily usage read has its own
 * cadence without borrowing the ping clock, which it would otherwise reset. See `captureUsage`.
 */
export async function projectsWithUsageOn(
  projectIds: string[],
  day: string,
): Promise<Set<string>> {
  if (projectIds.length === 0) return new Set();

  const { data, error } = await supabaseService()
    .from("usage_snapshots")
    .select("project_id")
    .in("project_id", projectIds)
    .eq("captured_on", day);

  // A missing `captured_on` column means migration 0007 hasn't been run. Returning an empty
  // set makes every project look due, which is the safe direction: a usage read is cheap and
  // the upsert will surface the real problem.
  if (error) return new Set();
  return new Set((data ?? []).map((r) => (r as { project_id: string }).project_id));
}

/** Latest reading per metric for one project. */
export async function latestUsage(projectId: string): Promise<UsageRow[]> {
  if (usingNodeBackend()) return (await api.latestUsage(projectId)).usage;

  const { data, error } = await supabaseService()
    .from("usage_snapshots")
    .select("*")
    .eq("project_id", projectId)
    .order("captured_at", { ascending: false })
    .limit(60);
  if (error) return [];

  const seen = new Set<string>();
  const latest: UsageRow[] = [];
  for (const row of (data ?? []) as UsageRow[]) {
    if (seen.has(row.metric)) continue;
    seen.add(row.metric);
    latest.push(row);
  }
  return latest;
}

/** History for one metric, oldest first, for a sparkline. */
export async function usageHistory(
  projectId: string,
  metric: string,
  days = 30,
): Promise<UsageRow[]> {
  if (usingNodeBackend()) return (await api.usageHistory(projectId, metric, days)).history;

  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data, error } = await supabaseService()
    .from("usage_snapshots")
    .select("*")
    .eq("project_id", projectId)
    .eq("metric", metric)
    .gte("captured_at", since)
    .order("captured_at");
  if (error) return [];
  return (data ?? []) as UsageRow[];
}

/**
 * Latest reading per metric for *many* projects, in one round trip.
 *
 * The dashboard needs this and `latestUsage` cannot give it to it. Calling `latestUsage(id)`
 * per project is one query per project before first paint — with twenty projects that is
 * twenty sequential round trips, and this codebase has already been bitten by exactly that
 * shape twice (the project page's per-metric history loop, and the `vaultReady`/`vaultStatus`
 * pair, both fixed with a comment explaining why). So: one query, `distinct on`, and let
 * Postgres pick the newest row per (project, metric).
 *
 * Returns a Map keyed by project id. Projects with no readings are simply absent, which is
 * what `projectResourceState` turns into `unknown` rather than `ok`.
 */
export async function latestUsageForProjects(
  projectIds: string[],
): Promise<Map<string, UsageRow[]>> {
  const byProject = new Map<string, UsageRow[]>();
  if (projectIds.length === 0) return byProject;

  if (usingNodeBackend()) {
    const { usage } = await api.latestUsageForProjects(projectIds);
    for (const row of usage) {
      const list = byProject.get(row.project_id) ?? [];
      list.push(row);
      byProject.set(row.project_id, list);
    }
    return byProject;
  }

  /*
   * PostgREST has no `distinct on`, so this orders by (project, metric, captured_at desc) and
   * takes the first row per pair in application code. The window is bounded by metric count,
   * not by history: at most ~8 metrics per project, so 32 rows per project is a generous
   * ceiling that still reads one page.
   */
  const { data, error } = await supabaseService()
    .from("usage_snapshots")
    .select("*")
    .in("project_id", projectIds)
    .order("project_id")
    .order("metric")
    .order("captured_at", { ascending: false })
    .limit(projectIds.length * 32);

  if (error) return byProject;

  const seen = new Set<string>();
  for (const row of (data ?? []) as UsageRow[]) {
    const key = `${row.project_id}:${row.metric}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = byProject.get(row.project_id) ?? [];
    list.push(row);
    byProject.set(row.project_id, list);
  }
  return byProject;
}

/**
 * Keep the snapshot table from growing forever.
 *
 * `ping_logs` has been pruned to 90 days by the sweep since Phase 0; `usage_snapshots` was
 * pruned by nothing at all. One row per project/metric/UTC day is small — roughly 1,500 rows
 * per project per year — so the window is generous: 400 days keeps a full year of
 * year-on-year comparison available and still bounds the table.
 */
export async function pruneUsageSnapshots(days = 400): Promise<void> {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  await supabaseService().from("usage_snapshots").delete().lt("captured_on", cutoff);
}
