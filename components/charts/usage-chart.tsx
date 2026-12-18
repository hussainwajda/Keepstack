"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TableIcon, LineChartIcon } from "lucide-react";
import { formatMetricValue, metricDef, unitSuffix } from "@/lib/usage/metrics";
import type { Severity } from "@/lib/usage/severity";
import { SEVERITY_VAR } from "./severity";
import { Button } from "@/components/ui/button";

/**
 * A metric's history, as an area chart with a pace reference.
 *
 * **Form.** One series, change over time → a line with a single-series area wash. One series
 * takes no legend and no categorical palette: the card's heading already says what is
 * plotted, so the only colour decisions left are the status hue for the current value and the
 * neutral chrome for everything else. That sidesteps the whole categorical-palette problem
 * rather than solving it — there is no second series to tell apart.
 *
 * **One axis, always.** Two measures of different scale are two charts. Nothing here is ever
 * plotted against a second y-scale.
 *
 * **The pace line is the point of this chart.** For a cumulative metric it draws the spend
 * that would exactly exhaust the allowance on the period's final day. Above it means running
 * out early, and that reads in one glance where "61% used" needs arithmetic and a calendar.
 * It is dashed because it is a threshold rather than data — the one place dashing belongs.
 *
 * **Interaction ships by default.** A crosshair snaps to the nearest reading and a tooltip
 * lists it; arrow keys do the same from the keyboard; and a table view makes every value
 * reachable without hovering at all, so the tooltip enhances and never gates.
 */

export type UsagePoint = { t: number; value: number };

const PLOT_H = 168;
const AXIS_H = 22;
/**
 * The left gutter holds the widest y-axis tick, right-aligned 8px off the plot.
 *
 * 64 rather than the 52 it started at: a compute axis topping out at "108 CU-h" is ~48px at
 * 10px, and 52 − 8 clipped its first character to "l08". Measured from the rendered output,
 * not guessed — which is the only way to get this right, since the tick text depends on the
 * metric's unit.
 */
const PAD = { top: 14, right: 12, bottom: 0, left: 64 };

export function UsageChart({
  metric,
  points,
  limit,
  severity,
  periodStart,
  periodEnd,
}: {
  metric: string;
  /** Oldest first. */
  points: UsagePoint[];
  limit: number | null;
  severity: Severity;
  periodStart: number | null;
  periodEnd: number | null;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);

  /*
   * Real pixel width rather than a stretched viewBox. `preserveAspectRatio="none"` would scale
   * a 2px stroke into a 3.4px one on a wide card and a 1.1px one on a narrow phone, and
   * hairline grid lines would stop being hairlines. Measuring costs one observer.
   */
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const w = entry?.contentRect.width ?? 0;
      if (w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const def = metricDef(metric);
  const innerW = Math.max(80, width - PAD.left - PAD.right);
  const innerH = PLOT_H - PAD.top;

  const geom = useMemo(() => {
    if (points.length === 0) return null;

    /*
     * A time domain, not an index domain. If the sweep missed two days the gap shows as a gap
     * rather than being closed up into a straight line — which would be a quiet lie about
     * when the readings were taken.
     */
    const t0 = periodStart !== null ? Math.min(periodStart, points[0].t) : points[0].t;
    const t1 =
      periodEnd !== null ? Math.max(periodEnd, points[points.length - 1].t) : points[points.length - 1].t;
    const tSpan = Math.max(1, t1 - t0);

    const maxValue = Math.max(...points.map((p) => p.value), 0);
    // Leave the limit visible on the axis when it is in reach, so "how close am I" is a
    // distance on screen and not a number to remember.
    const top = limit !== null ? Math.max(limit, maxValue) * 1.08 : Math.max(maxValue * 1.15, 1);

    const x = (t: number) => PAD.left + ((t - t0) / tSpan) * innerW;
    const y = (v: number) => PAD.top + innerH - (Math.min(v, top) / top) * innerH;

    const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
    const base = PAD.top + innerH;
    const area = `${line} L${x(points[points.length - 1].t).toFixed(1)},${base} L${x(points[0].t).toFixed(1)},${base} Z`;

    // Three gridlines plus the baseline: enough to read a value off, few enough to recede.
    const ticks = [0, 0.5, 1].map((f) => ({ v: top * f, y: y(top * f) }));

    const pace =
      def.kind === "cumulative" && limit !== null && periodStart !== null && periodEnd !== null
        ? { x1: x(periodStart), y1: y(0), x2: x(periodEnd), y2: y(limit) }
        : null;

    return { x, y, line, area, ticks, top, base, pace, t0, tSpan };
  }, [points, limit, periodStart, periodEnd, innerW, innerH, def.kind]);

  const nearest = useCallback(
    (clientX: number) => {
      const el = wrapRef.current;
      if (!el || !geom || points.length === 0) return null;
      const rect = el.getBoundingClientRect();
      const px = clientX - rect.left;
      let best = 0;
      let bestD = Infinity;
      for (let i = 0; i < points.length; i++) {
        const d = Math.abs(geom.x(points[i].t) - px);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      return best;
    },
    [geom, points],
  );

  if (points.length === 0) {
    return (
      <p className="text-muted-foreground py-6 text-center text-xs">
        No history yet. The nightly sweep adds one reading a day.
      </p>
    );
  }

  const color = SEVERITY_VAR[severity];
  const last = points[points.length - 1];
  const active = hover !== null ? points[hover] : null;

  if (asTable) {
    return (
      <div className="grid gap-2">
        <ChartToggle asTable onToggle={() => setAsTable(false)} />
        <div className="max-h-56 overflow-auto rounded-md border">
          <table className="w-full text-xs">
            <caption className="sr-only">{def.label} readings, oldest first</caption>
            <thead className="bg-muted/50 sticky top-0">
              <tr>
                <th scope="col" className="px-3 py-1.5 text-left font-medium">
                  Date
                </th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">
                  {def.label}
                </th>
                {limit !== null && (
                  <th scope="col" className="px-3 py-1.5 text-right font-medium">
                    Of limit
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {[...points].reverse().map((p) => (
                <tr key={p.t} className="border-t">
                  <td className="px-3 py-1 whitespace-nowrap">
                    {new Date(p.t).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                  </td>
                  <td className="px-3 py-1 text-right tabular">{formatMetricValue(metric, p.value)}</td>
                  {limit !== null && (
                    <td className="px-3 py-1 text-right tabular">
                      {limit > 0 ? `${Math.round((p.value / limit) * 100)}%` : "—"}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-2">
      <ChartToggle asTable={false} onToggle={() => setAsTable(true)} />

      <div ref={wrapRef} className="relative w-full">
        <svg
          width={width}
          height={PLOT_H + AXIS_H}
          className="block touch-none outline-none"
          role="img"
          tabIndex={0}
          aria-label={`${def.label} over the last ${points.length} readings. Latest ${formatMetricValue(metric, last.value)}${
            limit !== null ? ` of ${formatMetricValue(metric, limit)}` : ""
          }. Use the arrow keys to read each point, or switch to the table view.`}
          onPointerMove={(e) => setHover(nearest(e.clientX))}
          onPointerLeave={() => setHover(null)}
          onBlur={() => setHover(null)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            const from = hover ?? points.length - 1;
            setHover(
              Math.min(points.length - 1, Math.max(0, from + (e.key === "ArrowRight" ? 1 : -1))),
            );
          }}
        >
          {geom && (
            <>
              {/* Gridlines: solid hairlines one step off the surface. Never dashed — that
                  reads as a threshold, and this chart has a real one to say it with. */}
              {geom.ticks.map((t) => (
                <line
                  key={t.y}
                  x1={PAD.left}
                  x2={PAD.left + innerW}
                  y1={t.y}
                  y2={t.y}
                  stroke="var(--chart-grid)"
                  strokeWidth={1}
                  shapeRendering="crispEdges"
                />
              ))}
              {geom.ticks.map((t) => (
                <text
                  key={`l${t.y}`}
                  x={PAD.left - 8}
                  y={t.y}
                  textAnchor="end"
                  dominantBaseline="middle"
                  className="fill-muted-foreground text-[10px] tabular"
                >
                  {formatMetricValue(metric, t.v)}
                  {unitSuffix(metric)}
                </text>
              ))}

              {/* The allowance. A solid rule in the status ink: it is a fact about the plan,
                  not a projection, so it does not get the dashes. */}
              {limit !== null && limit <= geom.top && (
                <>
                  <line
                    x1={PAD.left}
                    x2={PAD.left + innerW}
                    y1={geom.y(limit)}
                    y2={geom.y(limit)}
                    stroke={color}
                    strokeWidth={1}
                    strokeOpacity={0.55}
                    shapeRendering="crispEdges"
                  />
                  {/* Left-anchored: the right edge is where the pace line ends and the
                      current marker sits, and three labels in one corner is a pile. */}
                  <text
                    x={PAD.left + 4}
                    y={geom.y(limit) - 5}
                    className="fill-muted-foreground text-[10px]"
                  >
                    limit
                  </text>
                </>
              )}

              {/* The pace reference: spend that exactly exhausts the allowance on the last
                  day of the period. Dashed, because it is a threshold rather than data. */}
              {geom.pace && (
                <>
                  <line
                    x1={geom.pace.x1}
                    y1={geom.pace.y1}
                    x2={geom.pace.x2}
                    y2={geom.pace.y2}
                    stroke="var(--muted-foreground)"
                    strokeWidth={1.5}
                    strokeOpacity={0.5}
                    strokeDasharray="4 4"
                    strokeLinecap="round"
                  />
                  {/* On the line, at its midpoint, nudged below it — so it reads as that
                      line's name rather than as another note in the top-right corner. */}
                  <text
                    x={(geom.pace.x1 + geom.pace.x2) / 2}
                    y={(geom.pace.y1 + geom.pace.y2) / 2 + 12}
                    textAnchor="middle"
                    className="fill-muted-foreground text-[10px]"
                  >
                    safe pace
                  </text>
                </>
              )}

              {/* The data. Area at ~10% as a wash, never a saturated block. */}
              <path d={geom.area} fill={color} fillOpacity={0.1} />
              <path
                d={geom.line}
                fill="none"
                stroke={color}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />

              {/* Crosshair. The reader aims at a date, never at a 2px line. */}
              {active && (
                <line
                  x1={geom.x(active.t)}
                  x2={geom.x(active.t)}
                  y1={PAD.top}
                  y2={geom.base}
                  stroke="var(--muted-foreground)"
                  strokeWidth={1}
                  strokeOpacity={0.5}
                  shapeRendering="crispEdges"
                />
              )}

              {/* The current reading, direct-labelled. The only point that gets a number:
                  one on every point is chaos and goes unread. */}
              <circle
                cx={geom.x(last.t)}
                cy={geom.y(last.value)}
                r={4.5}
                fill={color}
                stroke="var(--card)"
                strokeWidth={2}
              />
              {active && active !== last && (
                <circle
                  cx={geom.x(active.t)}
                  cy={geom.y(active.value)}
                  r={4}
                  fill={color}
                  stroke="var(--card)"
                  strokeWidth={2}
                />
              )}

              {/*
                X-axis band: the ends of the **domain**, not of the data.

                These used to print the first and last reading's dates, which was wrong
                whenever the two differed — and for a cumulative metric read mid-period they
                always differ, because the domain is stretched to the period's end so the
                remaining time is visible. A chart whose right edge was 1 January while its
                label said 9 December misstated every horizontal distance on it, including
                the gap to the pace line. Two labels, at the two real ends; they cannot
                collide.
              */}
              <text x={PAD.left} y={PLOT_H + 13} className="fill-muted-foreground text-[10px]">
                {dayLabel(geom.t0)}
              </text>
              <text
                x={PAD.left + innerW}
                y={PLOT_H + 13}
                textAnchor="end"
                className="fill-muted-foreground text-[10px]"
              >
                {dayLabel(geom.t0 + geom.tSpan)}
              </text>
            </>
          )}
        </svg>

        {/* Tooltip: value leads, label follows — the reader has the series and wants the
            number. Text is set through React children, never innerHTML. */}
        {active && geom && (
          <div
            className="bg-popover text-popover-foreground pointer-events-none absolute z-10 rounded-md border px-2.5 py-1.5 shadow-sm"
            style={{
              left: Math.min(Math.max(geom.x(active.t) - 56, 0), Math.max(0, width - 124)),
              top: Math.max(0, geom.y(active.value) - 56),
            }}
            role="status"
          >
            <div className="flex items-center gap-1.5">
              <span
                aria-hidden
                className="h-0.5 w-3 shrink-0 rounded-full"
                style={{ background: color }}
              />
              <span className="text-[0.8125rem] font-semibold tabular">
                {formatMetricValue(metric, active.value)}
              </span>
            </div>
            <div className="text-muted-foreground text-[11px]">
              {limit !== null && limit > 0 && (
                <>{Math.round((active.value / limit) * 100)}% · </>
              )}
              {dayLabel(active.t)}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function dayLabel(t: number): string {
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function ChartToggle({ asTable, onToggle }: { asTable: boolean; onToggle: () => void }) {
  return (
    <div className="flex justify-end">
      <Button
        variant="ghost"
        size="sm"
        onClick={onToggle}
        className="text-muted-foreground h-6 px-1.5 text-xs"
      >
        {asTable ? <LineChartIcon aria-hidden /> : <TableIcon aria-hidden />}
        {asTable ? "Chart" : "Table"}
      </Button>
    </div>
  );
}
