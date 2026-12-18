/**
 * The metric vocabulary.
 *
 * Metric ids used to be ad-hoc strings, and their labels lived in a `Record` inside the meter
 * component. That was fine while one panel on one page was the only reader. It stops being
 * fine the moment the dashboard compares metrics *across* providers: a rollup that says
 * "2 projects at quota risk" has to know that `compute_cu_hours` resets every month and
 * `storage_bytes` does not, because only one of those can be projected forward.
 *
 * This module is pure — no imports, no `process.env`, no server-only — for the same reason
 * `lib/providers/` and `lib/crypto/` are: it is copied verbatim into `backend-node/`, and
 * anything it reached for would have to be edited there and would then drift.
 */

/**
 * Whether a reading accumulates within a period or describes a level right now.
 *
 * This distinction used to be *implicit*: `daysOfHeadroom` returns null when `period_start`
 * is null, which is correct, but a future adapter that set a period on a point-in-time metric
 * would have quietly produced a burn-rate projection for a number that doesn't burn. Saying
 * it out loud is what stops that.
 */
export type MetricKind =
  /** Resets at the start of each period. A burn rate and days-of-headroom are meaningful. */
  | "cumulative"
  /** A level, measured now. There is no rate; it goes up and down. */
  | "point_in_time";

/** What pushes this metric into trouble, which decides the copy and the alert wording. */
export type SeverityHint =
  /** Hitting the ceiling is the event. */
  | "ceiling"
  /** Running out before the period ends is the event. */
  | "rate";

export type MetricDef = {
  id: string;
  /** Sentence case, no trailing colon. */
  label: string;
  /** What the number means in one clause, for the resource page. */
  description: string;
  unit: "bytes" | "cu_hours" | "seconds" | "count" | "requests";
  kind: MetricKind;
  severityHint: SeverityHint;
};

/**
 * Every metric any adapter emits.
 *
 * An adapter is free to emit something not listed here — `metricDef` falls back to a
 * reasonable guess rather than throwing, because a missing row in this table should degrade a
 * label, never break a page. But anything worth charting belongs here.
 */
export const METRICS: Record<string, MetricDef> = {
  compute_cu_hours: {
    id: "compute_cu_hours",
    label: "Compute",
    description:
      "Compute-unit hours burned by this project's endpoints. Exhausting it suspends the compute until the period rolls over.",
    unit: "cu_hours",
    kind: "cumulative",
    severityHint: "rate",
  },
  active_time_seconds: {
    id: "active_time_seconds",
    label: "Active time",
    description:
      "Wall-clock time this project's endpoints spent awake. Billed separately from compute, and capped separately.",
    unit: "seconds",
    kind: "cumulative",
    severityHint: "rate",
  },
  storage_bytes: {
    id: "storage_bytes",
    label: "Storage",
    description: "Data at rest. A level, not a budget — it goes up and down as you write and delete.",
    unit: "bytes",
    kind: "point_in_time",
    severityHint: "ceiling",
  },
  db_size_bytes: {
    id: "db_size_bytes",
    label: "Database size",
    description:
      "On-disk size of the Postgres database. Filling the plan's allowance is what puts Postgres into read-only.",
    unit: "bytes",
    kind: "point_in_time",
    severityHint: "ceiling",
  },
  disk_used_bytes: {
    id: "disk_used_bytes",
    label: "Disk used",
    description: "Filesystem usage on the project's volume, as the provider measures it.",
    unit: "bytes",
    kind: "point_in_time",
    severityHint: "ceiling",
  },
  file_storage_bytes: {
    id: "file_storage_bytes",
    label: "File storage",
    description: "Bytes held in storage buckets, separate from the database's own allowance.",
    unit: "bytes",
    kind: "point_in_time",
    severityHint: "ceiling",
  },
  transfer_bytes: {
    id: "transfer_bytes",
    label: "Data transfer",
    description: "Bytes sent out of the provider's network to clients over the period.",
    unit: "bytes",
    kind: "cumulative",
    severityHint: "rate",
  },
  commands: {
    id: "commands",
    label: "Commands",
    description: "Commands served over the period. Exhausting the budget throttles the database.",
    unit: "count",
    kind: "cumulative",
    severityHint: "rate",
  },
  api_requests: {
    id: "api_requests",
    label: "API requests",
    description:
      "Requests across auth, REST, storage and realtime. There is no published free-tier ceiling, so this is a trend rather than a budget.",
    unit: "requests",
    kind: "cumulative",
    severityHint: "rate",
  },
  connections: {
    id: "connections",
    label: "Connections",
    description: "Backends connected right now. Running out refuses new connections.",
    unit: "count",
    kind: "point_in_time",
    severityHint: "ceiling",
  },
  mau: {
    id: "mau",
    label: "Monthly active users",
    description:
      "Distinct users who signed in over the last 30 days. Counted by Keepstack from the auth schema, so treat it as an estimate of the figure the provider bills on.",
    unit: "count",
    kind: "point_in_time",
    severityHint: "ceiling",
  },
  rows_read: {
    id: "rows_read",
    label: "Rows read",
    description: "Rows read over the period.",
    unit: "count",
    kind: "cumulative",
    severityHint: "rate",
  },
};

/** A definition for any metric id, inventing a readable label for one we don't know. */
export function metricDef(id: string): MetricDef {
  const known = METRICS[id];
  if (known) return known;
  return {
    id,
    label: id.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
    description: "Reported by the provider.",
    // Byte-shaped names are the common case for an unknown metric; everything else counts.
    unit: id.endsWith("_bytes") ? "bytes" : "count",
    // The cautious default: no period means no projection, which `periodOf` enforces anyway.
    kind: "point_in_time",
    severityHint: "ceiling",
  };
}

// ─── formatting ───────────────────────────────────────────────────────────────
//
// These were private to `usage-meters.tsx`. They move here because three surfaces now render
// the same numbers — the meter, the dashboard band and the chart axis — and a storage figure
// that reads `487 MB` in one place and `0.48 GB` in another is a bug the reader has to debug.

export function round(n: number, places: number): string {
  return n.toFixed(places).replace(/\.0+$/, "");
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${round(v, v < 10 ? 2 : 1)} ${units[i]}`;
}

export function compact(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 1_000_000_000) return `${round(n / 1_000_000_000, 1)}B`;
  if (n >= 1_000_000) return `${round(n / 1_000_000, 1)}M`;
  if (n >= 1_000) return `${round(n / 1_000, 1)}K`;
  return String(Math.round(n));
}

function formatSeconds(n: number): string {
  if (n < 60) return `${Math.round(n)}s`;
  if (n < 3600) return `${round(n / 60, 0)}m`;
  return `${round(n / 3600, n < 36_000 ? 1 : 0)}h`;
}

/** A reading, formatted for its unit. No unit suffix — `unitSuffix` carries that. */
export function formatMetricValue(metric: string, value: number): string {
  switch (metricDef(metric).unit) {
    case "bytes":
      return formatBytes(value);
    case "cu_hours":
      return round(value, 1);
    case "seconds":
      return formatSeconds(value);
    default:
      return compact(value);
  }
}

/** A ceiling, formatted with its unit spelled out — it is read once, not scanned. */
export function formatMetricLimit(metric: string, limit: number): string {
  const def = metricDef(metric);
  switch (def.unit) {
    case "bytes":
      return formatBytes(limit);
    case "cu_hours":
      return `${round(limit, 0)} CU-hours`;
    case "seconds":
      return formatSeconds(limit);
    case "requests":
      return `${compact(limit)} requests`;
    default:
      return compact(limit);
  }
}

/** What goes after a bare number on an axis tick. */
export function unitSuffix(metric: string): string {
  switch (metricDef(metric).unit) {
    case "cu_hours":
      return " CU-h";
    default:
      return "";
  }
}
