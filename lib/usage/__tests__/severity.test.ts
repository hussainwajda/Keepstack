import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  THRESHOLDS,
  daysOfHeadroom,
  isQuotaRisk,
  metricState,
  paceRatio,
  periodOf,
  periodProgress,
  projectResourceState,
  reasonSentence,
  usageFraction,
  worseOf,
  type UsageRow,
} from "../severity";
import { formatBytes, formatMetricLimit, formatMetricValue, metricDef } from "../metrics";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

/** A cumulative reading: half of a 100 CU-hour allowance, ten days into a 30-day period. */
function cumulative(over: Partial<UsageRow> = {}): UsageRow {
  return {
    id: 1,
    project_id: "p1",
    metric: "compute_cu_hours",
    value: 50,
    limit_value: 100,
    unit: "CU-hours",
    period_start: new Date(NOW - 10 * DAY).toISOString(),
    period_end: new Date(NOW + 20 * DAY).toISOString(),
    captured_at: new Date(NOW).toISOString(),
    ...over,
  };
}

/** A point-in-time reading: a storage level, which has no period and no burn rate. */
function level(over: Partial<UsageRow> = {}): UsageRow {
  return {
    id: 2,
    project_id: "p1",
    metric: "storage_bytes",
    value: 100 * 1024 ** 2,
    limit_value: 512 * 1024 ** 2,
    unit: "bytes",
    period_start: null,
    period_end: null,
    captured_at: new Date(NOW).toISOString(),
    ...over,
  };
}

describe("usage arithmetic", () => {
  test("the used fraction is null when there is no known limit", () => {
    assert.equal(usageFraction(cumulative()), 0.5);
    assert.equal(usageFraction(cumulative({ limit_value: null })), null);
    // A zero or negative limit is a limit nobody can be measured against.
    assert.equal(usageFraction(cumulative({ limit_value: 0 })), null);
  });

  test("headroom projects the current burn rate", () => {
    // 50 of 100 over 10 days is 5/day, 50 left, so ~10 days.
    const days = daysOfHeadroom(cumulative(), NOW);
    assert.ok(days !== null && Math.abs(days - 10) < 0.5, `got ${days}`);
  });

  test("headroom is null when the question doesn't apply, and zero when spent", () => {
    assert.equal(daysOfHeadroom(cumulative({ limit_value: null }), NOW), null);
    assert.equal(daysOfHeadroom(cumulative({ value: 0 }), NOW), null);
    assert.equal(daysOfHeadroom(cumulative({ period_start: null }), NOW), null);
    assert.equal(daysOfHeadroom(cumulative({ value: 120 }), NOW), 0);
  });

  test("a point-in-time metric never gets a burn rate, even if given a period", () => {
    /*
     * The regression this is here for. `daysOfHeadroom` used to infer "is this periodic?"
     * from `period_start` being null, which was correct but invisible — an adapter that
     * started attaching a period to a storage figure would have produced a confident
     * projection for a number that does not burn. `metricDef().kind` now decides.
     */
    assert.equal(metricDef("storage_bytes").kind, "point_in_time");
    const withPeriod = level({
      period_start: new Date(NOW - 10 * DAY).toISOString(),
      period_end: new Date(NOW + 20 * DAY).toISOString(),
    });
    assert.equal(periodOf(withPeriod), null);
    assert.equal(daysOfHeadroom(withPeriod, NOW), null);
    assert.equal(periodProgress(withPeriod, NOW), null);
    assert.equal(paceRatio(withPeriod, NOW), null);
  });

  test("period progress is where we are between the two ends", () => {
    const p = periodProgress(cumulative(), NOW);
    assert.ok(p, "expected a period");
    assert.ok(Math.abs(p.fraction - 10 / 30) < 0.01, `got ${p.fraction}`);
    assert.ok(Math.abs(p.elapsedDays - 10) < 0.01);
    assert.ok(Math.abs(p.totalDays - 30) < 0.01);
  });

  test("pace compares spend against the spend the period affords", () => {
    // 50% spent one third of the way through: 1.5x the affordable pace.
    const ratio = paceRatio(cumulative(), NOW);
    assert.ok(ratio !== null && Math.abs(ratio - 1.5) < 0.05, `got ${ratio}`);
    // Dead on pace.
    const onPace = paceRatio(cumulative({ value: 100 / 3 }), NOW);
    assert.ok(onPace !== null && Math.abs(onPace - 1) < 0.05, `got ${onPace}`);
    // At the very start of a period every ratio is a divide-by-almost-zero, so: null.
    assert.equal(
      paceRatio(
        cumulative({
          period_start: new Date(NOW - 60_000).toISOString(),
          period_end: new Date(NOW + 30 * DAY).toISOString(),
        }),
        NOW,
      ),
      null,
    );
  });
});

describe("severity", () => {
  test("a comfortable reading is healthy", () => {
    const s = metricState(level(), NOW);
    assert.equal(s.severity, "ok");
    assert.equal(s.reason, "healthy");
  });

  test("near the ceiling is critical, and says so by the ceiling not the rate", () => {
    const s = metricState(level({ value: 0.95 * 512 * 1024 ** 2 }), NOW);
    assert.equal(s.severity, "critical");
    assert.equal(s.reason, "near_ceiling");
  });

  test("a spent allowance is exhausted, and outranks staleness", () => {
    /*
     * Order matters here. A reading that is both old *and* already over the limit is still
     * over the limit — downgrading it to `unknown` because nobody has looked lately would
     * hide the worse of the two facts.
     */
    const s = metricState(
      cumulative({ value: 110, captured_at: new Date(NOW - 20 * DAY).toISOString() }),
      NOW,
    );
    assert.equal(s.severity, "critical");
    assert.equal(s.reason, "exhausted");
  });

  test("burning too fast is critical before the ceiling is anywhere near", () => {
    // 30 of 100 used in a single day: ~2.3 days of headroom, but only 30% of the bar full.
    const s = metricState(
      cumulative({
        value: 30,
        period_start: new Date(NOW - 1 * DAY).toISOString(),
        period_end: new Date(NOW + 29 * DAY).toISOString(),
      }),
      NOW,
    );
    assert.equal(s.severity, "critical");
    assert.equal(s.reason, "burn_rate");
    assert.ok((s.fraction ?? 0) < THRESHOLDS.warningFraction, "the meter alone would say fine");
  });

  test("a stale reading is unknown, never healthy", () => {
    /*
     * The failure this whole feature exists to stop: the old meter rendered a three-week-old
     * reading with a green tick and the word "Healthy", because nothing looked at its age.
     */
    const s = metricState(level({ captured_at: new Date(NOW - 21 * DAY).toISOString() }), NOW);
    assert.equal(s.severity, "unknown");
    assert.equal(s.reason, "stale");
    assert.match(reasonSentence(s), /last read 21 days ago/);
  });

  test("a reading with no ceiling is unknown, not healthy and not a meter", () => {
    const s = metricState(level({ limit_value: null }), NOW);
    assert.equal(s.severity, "unknown");
    assert.equal(s.reason, "unmeasured");
    assert.equal(s.fraction, null, "no fraction means the UI draws no bar");
  });

  test("not knowing outranks being fine, and never outranks a real warning", () => {
    assert.equal(worseOf("ok", "unknown"), "unknown");
    assert.equal(worseOf("unknown", "warning"), "warning");
    assert.equal(worseOf("warning", "critical"), "critical");
    assert.equal(worseOf("ok", "ok"), "ok");
  });

  test("provenance defaults to the provider, and carries through when it is ours", () => {
    assert.equal(metricState(level(), NOW).source, "provider");
    const ours = metricState(level({ source: "derived", note: "pg_database_size()" }), NOW);
    assert.equal(ours.source, "derived");
    assert.equal(ours.note, "pg_database_size()");
  });
});

describe("a project's state", () => {
  test("worst-wins, sorted worst first, and the worst metric is named", () => {
    const state = projectResourceState(
      "p1",
      [level(), cumulative({ value: 97 })],
      NOW,
    );
    assert.equal(state.severity, "critical");
    assert.equal(state.worst?.metric, "compute_cu_hours");
    assert.equal(state.metrics[0].metric, "compute_cu_hours", "sorted worst first");
    assert.equal(state.metrics.length, 2);
  });

  test("a project with no readings is unknown, not healthy", () => {
    const state = projectResourceState("p1", [], NOW);
    assert.equal(state.severity, "unknown");
    assert.equal(state.worst, null);
  });

  test("quota risk counts critical only — never 'I don't know'", () => {
    /*
     * The dashboard tile has to mean one thing: open this project now. Counting unknowns
     * alongside near-exhaustion would produce a number nobody can act on.
     */
    assert.equal(isQuotaRisk(projectResourceState("p1", [cumulative({ value: 97 })], NOW)), true);
    assert.equal(isQuotaRisk(projectResourceState("p1", [level({ limit_value: null })], NOW)), false);
    assert.equal(isQuotaRisk(projectResourceState("p1", [], NOW)), false);
    assert.equal(isQuotaRisk(projectResourceState("p1", [level()], NOW)), false);
  });
});

describe("formatting", () => {
  test("bytes scale to a unit a human reads", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1024), "1 KB");
    assert.equal(formatBytes(500 * 1024 ** 2), "500 MB");
    assert.equal(formatBytes(1024 ** 3), "1 GB");
  });

  test("a metric's value and its limit are formatted by the same rule", () => {
    // The bug this prevents: a storage figure reading `487 MB` beside a limit of `0.48 GB`.
    assert.equal(formatMetricValue("db_size_bytes", 487 * 1024 ** 2), "487 MB");
    assert.equal(formatMetricLimit("db_size_bytes", 500 * 1024 ** 2), "500 MB");
    assert.equal(formatMetricValue("compute_cu_hours", 41.24), "41.2");
    assert.equal(formatMetricLimit("compute_cu_hours", 100), "100 CU-hours");
  });

  test("an unknown metric gets a readable label rather than throwing", () => {
    const def = metricDef("wal_written_bytes");
    assert.equal(def.label, "Wal written bytes");
    assert.equal(def.unit, "bytes");
    // Cautious default: no projection for something we know nothing about.
    assert.equal(def.kind, "point_in_time");
  });
});
