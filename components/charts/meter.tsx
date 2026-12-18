import { cn } from "@/lib/utils";
import { SEVERITY_UI } from "./severity";
import type { Severity } from "@/lib/usage/severity";

/**
 * One ratio against a limit.
 *
 * A meter, not a chart: `choosing-a-form` is explicit that a single ratio against a limit is
 * the one case where a same-ramp track beats every chart type, and that a 2-slice donut is
 * the wrong answer to it. The fill carries severity; the unfilled track is a lighter step of
 * the same ramp, so the state reads across the whole bar rather than only where the fill ends.
 *
 * `fraction` may exceed 1 — an exhausted allowance is a real state. The bar clamps at 100%
 * and the caller's figure tells the truth.
 */
export function Meter({
  fraction,
  severity,
  label,
  size = "sm",
  className,
}: {
  /** 0-1+, or null when there is no published limit — which renders no bar at all. */
  fraction: number | null;
  severity: Severity;
  /** The accessible name. The visible label is the caller's business. */
  label: string;
  size?: "sm" | "lg";
  className?: string;
}) {
  if (fraction === null) return null;
  const pct = Math.min(100, Math.max(0, fraction * 100));
  const { fill, track } = SEVERITY_UI[severity];

  return (
    <div
      className={cn(
        "w-full overflow-hidden rounded-full",
        size === "lg" ? "h-2.5" : "h-2",
        track,
        className,
      )}
      role="meter"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      {/* 4px rounded data-end; square where it meets the baseline at 0. */}
      <div
        className={cn("h-full rounded-r-[4px] transition-[width] duration-300", fill)}
        style={{ width: `${Math.max(pct, pct > 0 ? 1.5 : 0)}%` }}
      />
    </div>
  );
}

/**
 * How far through its period a cumulative reading is.
 *
 * Context, not data: it wears the neutral chrome ink rather than a severity colour, because
 * the period is the same whether the project is in trouble or not. What makes it worth the
 * space is that "94 of 100 CU-hours" is a crisis on day 3 and a rounding error on day 28,
 * and the meter above it cannot tell those apart.
 */
export function PeriodBar({
  fraction,
  elapsedDays,
  totalDays,
}: {
  fraction: number;
  elapsedDays: number;
  totalDays: number;
}) {
  const pct = Math.min(100, Math.max(0, fraction * 100));
  return (
    <div className="grid gap-1">
      <div className="text-muted-foreground flex items-baseline justify-between text-xs">
        <span>Billing period</span>
        <span className="tabular">
          day {Math.max(1, Math.round(elapsedDays))} of {Math.round(totalDays)}
        </span>
      </div>
      <div className="bg-meter-track-unknown relative h-1.5 w-full overflow-hidden rounded-full">
        <div
          className="bg-muted-foreground/45 h-full rounded-r-[4px]"
          style={{ width: `${Math.max(pct, 1.5)}%` }}
        />
      </div>
    </div>
  );
}
