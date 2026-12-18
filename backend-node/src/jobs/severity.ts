/**
 * Resource severity: the one place that decides whether a reading is fine.
 *
 * This used to be a private `severityOf()` inside `components/providers/usage-meters.tsx`.
 * That meant the meter was the only thing in the codebase that could form an opinion — the
 * dashboard couldn't sort by risk, the sweep couldn't log it, and Phase 8's alerts would have
 * had nothing to read but the raw rows. Lifting it out is the whole foundation of the
 * resource-monitoring feature; the pages are downstream of it.
 *
 * Pure, and importing nothing, for two reasons. It is copied verbatim into
 * `backend-node/src/jobs/severity.ts` the way `lib/providers/` was, so it cannot reach for
 * `@/…`. And `project-board.tsx` is a client component, so it cannot reach for `server-only`
 * either — which is why `UsageRow`, `usageFraction` and `daysOfHeadroom` live here now rather
 * than in the server-only `lib/usage/index.ts` they came from.
 */

import { metricDef } from "./metrics";

export type UsageRow = {
  /**
   * `number` under Supabase (a Postgres `bigint`), `string` under the Node backend (a UUID —
   * see backend-node/src/db/ids.ts). Widened rather than cast at the boundary because it is
   * only ever a React key; nothing does arithmetic on it.
   */
  id: number | string;
  project_id: string;
  metric: string;
  value: number;
  limit_value: number | null;
  unit: string;
  period_start: string | null;
  period_end: string | null;
  captured_at: string;
  /** The UTC day, written alongside `captured_at`; the upsert's conflict target. */
  captured_on?: string;
  /**
   * Where the number came from (migration 0008).
   *
   *   provider — the provider reported it
   *   derived  — Keepstack measured it itself, because the provider won't report it
   *
   * The UI has to say which. "487 MB of 500 MB" carries a different weight when the figure
   * came from `pg_database_size()` than when Supabase published it, and a reader who can't
   * tell can't judge it. Defaults to `provider` so a registry that hasn't run 0008 behaves
   * exactly as it does today.
   */
  source?: "provider" | "derived";
  /** One clause naming how a derived reading was measured. */
  note?: string | null;
};

// ─── the shared arithmetic ────────────────────────────────────────────────────

/** How much of the allowance is used, 0-1+, or null when there's no limit. */
export function usageFraction(row: UsageRow): number | null {
  if (row.limit_value === null || row.limit_value <= 0) return null;
  return row.value / row.limit_value;
}

/**
 * The reading's period, but only when the metric is one that *has* a period.
 *
 * `kind === "point_in_time"` is checked here rather than at every call site, so a provider
 * that starts attaching a period to a storage figure cannot produce a burn-rate projection
 * for a number that doesn't burn.
 */
export function periodOf(row: UsageRow): { start: number; end: number | null } | null {
  if (metricDef(row.metric).kind !== "cumulative") return null;
  if (!row.period_start) return null;
  const start = new Date(row.period_start).getTime();
  if (!Number.isFinite(start)) return null;
  const endMs = row.period_end ? new Date(row.period_end).getTime() : NaN;
  return { start, end: Number.isFinite(endMs) ? endMs : null };
}

/**
 * Days of headroom at the current burn rate.
 *
 * Deliberately simple: spend so far ÷ elapsed days in the period, projected against what is
 * left. A 7-day moving average would be better once there's history, but a rough number today
 * is worth more than a precise one next month — and this is a warning, not a billing forecast.
 *
 * Returns null when there's no limit, nothing has been used, or the metric isn't periodic.
 */
export function daysOfHeadroom(row: UsageRow, now = Date.now()): number | null {
  if (row.limit_value === null || row.limit_value <= 0) return null;
  const period = periodOf(row);
  if (!period) return null;
  if (row.value <= 0) return null;

  const elapsedDays = Math.max(0.5, (now - period.start) / 86_400_000);
  const perDay = row.value / elapsedDays;
  if (perDay <= 0) return null;

  const remaining = row.limit_value - row.value;
  if (remaining <= 0) return 0;
  return remaining / perDay;
}

/**
 * How far through its period a cumulative reading is, 0-1.
 *
 * The single most useful number the old panel lacked: "94 of 100 CU-hours" is a crisis on
 * day 3 and a rounding error on day 28, and the meter alone cannot tell them apart.
 */
export function periodProgress(
  row: UsageRow,
  now = Date.now(),
): { fraction: number; elapsedDays: number; totalDays: number } | null {
  const period = periodOf(row);
  if (!period || period.end === null) return null;
  const total = period.end - period.start;
  if (total <= 0) return null;
  const elapsed = Math.min(total, Math.max(0, now - period.start));
  return {
    fraction: elapsed / total,
    elapsedDays: elapsed / 86_400_000,
    totalDays: total / 86_400_000,
  };
}

/**
 * Spend ÷ the spend that would exactly exhaust the allowance on the period's last day.
 *
 * 1 is dead on pace; 2 means burning twice as fast as the period affords. This is what the
 * chart's reference line draws, and it is a better signal than the raw fraction — 60% used is
 * healthy in week three and alarming on day two.
 */
export function paceRatio(row: UsageRow, now = Date.now()): number | null {
  const fraction = usageFraction(row);
  const progress = periodProgress(row, now);
  if (fraction === null || !progress) return null;
  // Before the period has meaningfully started, every ratio is a divide-by-almost-zero.
  if (progress.fraction < 0.02) return null;
  return fraction / progress.fraction;
}

// ─── severity ─────────────────────────────────────────────────────────────────

export type Severity = "ok" | "warning" | "critical" | "unknown";

export type SeverityReason =
  /** The allowance for this period is spent. */
  | "exhausted"
  /** Close enough to the ceiling that the ceiling is the story. */
  | "near_ceiling"
  /** Not close yet, but will arrive before the period ends. */
  | "burn_rate"
  /** The last reading is too old to describe the present. */
  | "stale"
  /** No limit published, or nothing measured. */
  | "unmeasured"
  /** Comfortably inside the allowance. */
  | "healthy";

/**
 * Thresholds, named once.
 *
 * The numbers are the ones the meter has used since Phase 4 — lifting them did not move them.
 * They live here so the dashboard, the resource page and (later) an alert all agree, and so
 * changing one is a one-line change rather than a hunt.
 */
export const THRESHOLDS = {
  /** Fraction of the allowance at which the ceiling becomes the story. */
  criticalFraction: 0.9,
  warningFraction: 0.7,
  /** Days of headroom at the current burn rate. */
  criticalDays: 3,
  warningDays: 7,
  /**
   * How old a reading may be before it stops describing the present.
   *
   * Snapshots are written once per UTC day, so a gap of more than two days means the sweep
   * missed at least one run — the project's credentials broke, or the provider stopped
   * answering. Either way the honest severity is `unknown`: the old panel would render a
   * three-week-old reading with a green tick and the word "Healthy", which is the failure
   * this whole feature exists to stop.
   */
  staleAfterDays: 2.5,
} as const;

export type MetricState = {
  metric: string;
  label: string;
  severity: Severity;
  reason: SeverityReason;
  /** 0-1+, or null with no published limit. */
  fraction: number | null;
  headroomDays: number | null;
  paceRatio: number | null;
  value: number;
  limitValue: number | null;
  capturedAt: string;
  ageDays: number;
  source: "provider" | "derived";
  note: string | null;
  row: UsageRow;
};

const RANK: Record<Severity, number> = { ok: 0, unknown: 1, warning: 2, critical: 3 };

/** The worse of two severities. `unknown` outranks `ok`: not knowing is not reassurance. */
export function worseOf(a: Severity, b: Severity): Severity {
  return RANK[a] >= RANK[b] ? a : b;
}

export function severityRank(s: Severity): number {
  return RANK[s];
}

/** Classify one reading. */
export function metricState(row: UsageRow, now = Date.now()): MetricState {
  const def = metricDef(row.metric);
  const fraction = usageFraction(row);
  const headroomDays = daysOfHeadroom(row, now);
  const pace = paceRatio(row, now);
  const ageDays = (now - new Date(row.captured_at).getTime()) / 86_400_000;

  const base: Omit<MetricState, "severity" | "reason"> = {
    metric: row.metric,
    label: def.label,
    fraction,
    headroomDays,
    paceRatio: pace,
    value: row.value,
    limitValue: row.limit_value,
    capturedAt: row.captured_at,
    ageDays,
    source: row.source ?? "provider",
    note: row.note ?? null,
    row,
  };

  // Order matters. Staleness is checked before anything reassuring, but *after* nothing —
  // a stale reading that already said "exhausted" is still exhausted, and downgrading that
  // to "unknown" would hide the worse fact.
  if (fraction !== null && fraction >= 1) {
    return { ...base, severity: "critical", reason: "exhausted" };
  }
  if (Number.isFinite(ageDays) && ageDays > THRESHOLDS.staleAfterDays) {
    return { ...base, severity: "unknown", reason: "stale" };
  }
  if (fraction === null) {
    // A reading with no ceiling. Worth charting as a trend; impossible to call healthy or not.
    return { ...base, severity: "unknown", reason: "unmeasured" };
  }
  if (fraction >= THRESHOLDS.criticalFraction) {
    return { ...base, severity: "critical", reason: "near_ceiling" };
  }
  if (headroomDays !== null && headroomDays <= THRESHOLDS.criticalDays) {
    return { ...base, severity: "critical", reason: "burn_rate" };
  }
  if (fraction >= THRESHOLDS.warningFraction) {
    return { ...base, severity: "warning", reason: "near_ceiling" };
  }
  if (headroomDays !== null && headroomDays <= THRESHOLDS.warningDays) {
    return { ...base, severity: "warning", reason: "burn_rate" };
  }
  return { ...base, severity: "ok", reason: "healthy" };
}

export type ProjectResourceState = {
  projectId: string;
  /** The worst metric's severity. */
  severity: Severity;
  /** The metric that decided it, for a one-line summary that names a number. */
  worst: MetricState | null;
  metrics: MetricState[];
};

/**
 * Roll one project's readings into a single state.
 *
 * Worst-wins, then sorted worst-first, so `worst` is what a one-line summary should name and
 * `metrics` is already in the order a page should render. A project with no readings is
 * `unknown`, never `ok` — see the staleness note above.
 */
export function projectResourceState(
  projectId: string,
  rows: UsageRow[],
  now = Date.now(),
): ProjectResourceState {
  const metrics = rows.map((r) => metricState(r, now));
  metrics.sort(
    (a, b) =>
      RANK[b.severity] - RANK[a.severity] || (b.fraction ?? -1) - (a.fraction ?? -1),
  );
  const severity = metrics.reduce<Severity>((acc, m) => worseOf(acc, m.severity), "ok");
  return {
    projectId,
    severity: metrics.length ? severity : "unknown",
    worst: metrics[0] ?? null,
    metrics,
  };
}

/**
 * Whether this state belongs in the dashboard's "at quota risk" count.
 *
 * Deliberately `critical` only, and deliberately not `unknown`. A tile that counts "I don't
 * know" alongside "nearly out" produces a number nobody can act on, and the count has to mean
 * one thing: open this project now. Staleness is surfaced on the project's own row instead.
 */
export function isQuotaRisk(state: ProjectResourceState): boolean {
  return state.severity === "critical";
}

/** One clause naming why, for a band row or an alert subject. */
export function reasonSentence(m: MetricState): string {
  switch (m.reason) {
    case "exhausted":
      return "allowance spent for this period";
    case "near_ceiling":
      return m.fraction === null
        ? "near its limit"
        : `${Math.round(m.fraction * 100)}% of the limit used`;
    case "burn_rate":
      return m.headroomDays === null
        ? "burning faster than the period allows"
        : `about ${m.headroomDays < 10 ? m.headroomDays.toFixed(1) : Math.round(m.headroomDays)} days left at this rate`;
    case "stale":
      return `last read ${Math.round(m.ageDays)} days ago`;
    case "unmeasured":
      return "no published limit for this metric";
    case "healthy":
      return "inside its allowance";
  }
}
