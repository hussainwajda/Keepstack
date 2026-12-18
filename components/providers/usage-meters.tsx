import Link from "next/link";
import { ArrowRightIcon, FlaskConicalIcon } from "lucide-react";
import type { MetricState } from "@/lib/usage/severity";
import { reasonSentence } from "@/lib/usage/severity";
import { formatMetricLimit, formatMetricValue, round } from "@/lib/usage/metrics";
import { Meter } from "@/components/charts/meter";
import { SEVERITY_UI } from "@/components/charts/severity";
import { Sparkline } from "@/components/charts/sparkline";
import { cn } from "@/lib/utils";

/**
 * The project page's quota summary.
 *
 * Deliberately a *summary* now that `/projects/[id]/resources` exists: this card answers
 * "am I fine?" and the page it links to answers "why, and what do I do about it?". Keeping
 * both is progressive disclosure, not duplication — the alternative was a project page with
 * a sixth card the size of all the others.
 *
 * It no longer computes severity. `lib/usage/severity.ts` does, so the dashboard, this card
 * and the resource page cannot disagree about whether 71% is a problem.
 */
export function UsageMeters({
  states,
  history,
  projectId,
}: {
  states: MetricState[];
  history?: Record<string, { t: number; value: number }[]>;
  projectId?: string;
}) {
  if (states.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        No usage recorded yet. The nightly sweep reads it, or press Refresh above.
      </p>
    );
  }

  return (
    <div className="grid gap-4">
      <ul className="grid gap-4">
        {states.map((m) => {
          const { ink, Icon, word } = SEVERITY_UI[m.severity];
          const limit = m.limitValue === null ? null : formatMetricLimit(m.metric, m.limitValue);
          const pct = m.fraction === null ? null : Math.min(100, Math.max(0, m.fraction * 100));
          const trend = history?.[m.metric];

          return (
            <li key={m.metric} className="grid gap-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="flex items-center gap-1.5 text-[0.8125rem] font-medium">
                  {m.label}
                  {/* Provenance, as an icon with a title rather than a sentence: the card is
                      a summary, and the full note lives on the resource page. */}
                  {m.source === "derived" && (
                    <span
                      className="text-muted-foreground inline-flex"
                      title={m.note ?? "Measured by Keepstack, not reported by the provider"}
                      aria-label="Measured by Keepstack, not reported by the provider"
                      role="img"
                    >
                      <FlaskConicalIcon className="size-3" aria-hidden />
                    </span>
                  )}
                </span>
                <span className="text-muted-foreground text-xs tabular">
                  <span className="text-foreground font-semibold">
                    {formatMetricValue(m.metric, m.value)}
                  </span>
                  {limit && <> / {limit}</>}
                  {pct !== null && <> · {Math.round(pct)}%</>}
                </span>
              </div>

              {m.fraction !== null ? (
                <Meter
                  fraction={m.fraction}
                  severity={m.severity}
                  label={`${m.label}: ${formatMetricValue(m.metric, m.value)} of ${limit ?? "no limit"}`}
                />
              ) : (
                <p className="text-muted-foreground text-xs">
                  {m.reason === "stale"
                    ? "This reading is too old to describe the present."
                    : "No published limit for this metric — a trend, not a budget."}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className={cn("inline-flex items-center gap-1", ink)}>
                  <Icon className="size-3.5" aria-hidden />
                  {word}
                </span>

                <span className="text-muted-foreground">{reasonSentence(m)}</span>

                {m.paceRatio !== null && m.paceRatio > 1.1 && m.severity !== "unknown" && (
                  <span className="text-muted-foreground">
                    {round(m.paceRatio, 1)}× the pace this period affords
                  </span>
                )}

                {trend && trend.length > 2 && <Sparkline points={trend} severity={m.severity} />}
              </div>
            </li>
          );
        })}
      </ul>

      {projectId && (
        <Link
          href={`/projects/${projectId}/resources`}
          className="text-accent inline-flex items-center gap-1 text-xs underline-offset-4 hover:underline"
        >
          See all resources
          <ArrowRightIcon className="size-3" aria-hidden />
        </Link>
      )}
    </div>
  );
}
