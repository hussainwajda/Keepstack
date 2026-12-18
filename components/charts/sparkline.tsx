import type { Severity } from "@/lib/usage/severity";
import { SEVERITY_VAR } from "./severity";

/**
 * A 12-point trend, inline beside a meter.
 *
 * Context for the meter, so it carries no axes, labels or tooltip — the meter above it is
 * what gets read, and every value it hints at is on the resource page in full. The trend line
 * wears the de-emphasis ink and only the current point takes the status colour, so a row of
 * these doesn't turn a card into a colour chart.
 */
export function Sparkline({
  points,
  severity,
}: {
  points: { t: number; value: number }[];
  severity: Severity;
}) {
  const pts = points.slice(-12);
  if (pts.length < 2) return null;

  const values = pts.map((p) => p.value);
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = max - min || 1;

  const w = 56;
  const h = 14;
  const step = w / (pts.length - 1);

  const path = pts
    .map((p, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${(h - ((p.value - min) / span) * h).toFixed(1)}`)
    .join(" ");

  const last = pts[pts.length - 1];

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      className="overflow-visible"
      role="img"
      aria-label={`Trend over the last ${pts.length} readings`}
    >
      <path
        d={path}
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-muted-foreground/50"
      />
      <circle
        cx={(pts.length - 1) * step}
        cy={h - ((last.value - min) / span) * h}
        r={2.5}
        fill={SEVERITY_VAR[severity]}
      />
    </svg>
  );
}
