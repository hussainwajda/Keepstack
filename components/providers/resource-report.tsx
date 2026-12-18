import { ArrowUpRightIcon, FlaskConicalIcon, InfoIcon } from "lucide-react";
import type { ProviderId } from "@/lib/providers/types";
import type { MetricState } from "@/lib/usage/severity";
import { reasonSentence } from "@/lib/usage/severity";
import { formatMetricLimit, formatMetricValue, metricDef, round } from "@/lib/usage/metrics";
import { periodProgress } from "@/lib/usage/severity";
import { BLIND_SPOTS, consequenceFor } from "@/lib/usage/consequence";
import { Meter, PeriodBar } from "@/components/charts/meter";
import { SEVERITY_UI } from "@/components/charts/severity";
import { UsageChart, type UsagePoint } from "@/components/charts/usage-chart";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/**
 * One metric, in full: the reading, where it sits in the period, its history against a pace
 * reference, what happens at the ceiling, and what to do about it.
 *
 * The project page's card answers "am I fine?" in one line per metric. This answers the
 * questions that follow it, which is why it is a separate route rather than a sixth card.
 */
export function MetricReport({
  state,
  history,
  provider,
}: {
  state: MetricState;
  history: UsagePoint[];
  provider: ProviderId;
}) {
  const def = metricDef(state.metric);
  const { ink, Icon, word, bg, border } = SEVERITY_UI[state.severity];
  const limit = state.limitValue === null ? null : formatMetricLimit(state.metric, state.limitValue);
  const progress = periodProgress(state.row);
  const consequence = consequenceFor(provider, state.metric);

  return (
    <Card className={cn("overflow-hidden", state.severity === "critical" && border)}>
      <CardContent className="grid gap-4">
        {/* Heading: the hero number for this metric, with its state beside it. */}
        <div className="grid gap-2">
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
            <div className="grid gap-0.5">
              <h2 className="text-[0.9375rem] font-semibold">{def.label}</h2>
              <p className="text-muted-foreground max-w-prose text-xs">{def.description}</p>
            </div>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
                bg,
                ink,
              )}
            >
              <Icon className="size-3.5" aria-hidden />
              {word}
            </span>
          </div>

          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            {/* Proportional figures, not tabular: this is a standalone display number, and
                tabular-nums makes a large value look loose. */}
            <span className="text-2xl leading-none font-semibold">
              {formatMetricValue(state.metric, state.value)}
            </span>
            {limit && <span className="text-muted-foreground text-sm">of {limit}</span>}
            {state.fraction !== null && (
              <span className={cn("text-sm font-medium", ink)}>
                {Math.round(state.fraction * 100)}%
              </span>
            )}
          </div>

          {state.fraction !== null && (
            <Meter
              fraction={state.fraction}
              severity={state.severity}
              size="lg"
              label={`${def.label}: ${formatMetricValue(state.metric, state.value)} of ${limit ?? "no limit"}`}
            />
          )}

          <p className="text-muted-foreground text-xs">
            {reasonSentence(state)}
            {state.paceRatio !== null && state.severity !== "unknown" && (
              <>
                {" · "}
                {state.paceRatio > 1.05
                  ? `${round(state.paceRatio, 1)}× the pace this period affords`
                  : "at or below the pace this period affords"}
              </>
            )}
            {" · read "}
            {state.ageDays < 1
              ? "today"
              : `${Math.round(state.ageDays)} day${Math.round(state.ageDays) === 1 ? "" : "s"} ago`}
          </p>
        </div>

        {progress && (
          <PeriodBar
            fraction={progress.fraction}
            elapsedDays={progress.elapsedDays}
            totalDays={progress.totalDays}
          />
        )}

        <UsageChart
          metric={state.metric}
          points={history}
          limit={state.limitValue}
          severity={state.severity}
          periodStart={state.row.period_start ? new Date(state.row.period_start).getTime() : null}
          periodEnd={state.row.period_end ? new Date(state.row.period_end).getTime() : null}
        />

        {/* Provenance. A derived reading says so, in words, next to the number it describes. */}
        {state.source === "derived" && state.note && (
          <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
            <FlaskConicalIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span>{state.note}</span>
          </p>
        )}

        {consequence && (
          <dl className="grid gap-2 border-t pt-3 text-xs">
            <div className="grid gap-0.5">
              <dt className="font-medium">At the limit</dt>
              <dd className="text-muted-foreground max-w-prose">{consequence.atLimit}</dd>
            </div>
            <div className="grid gap-0.5">
              <dt className="font-medium">What helps</dt>
              <dd className="text-muted-foreground max-w-prose">{consequence.remedy}</dd>
            </div>
          </dl>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The limits this provider imposes that no API will report.
 *
 * The honest other half of the page. Four green meters must not let a reader conclude they
 * are safe on the limits nobody can read — and for free Supabase, egress is both unreadable
 * and the one most likely to bite.
 */
export function BlindSpots({ provider, providerName }: { provider: ProviderId; providerName: string }) {
  const spots = BLIND_SPOTS[provider];
  if (!spots || spots.length === 0) return null;

  return (
    <Card>
      <CardContent className="grid gap-3">
        <div className="grid gap-0.5">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <InfoIcon className="text-muted-foreground size-3.5" aria-hidden />
            Not measurable here
          </h2>
          <p className="text-muted-foreground text-xs">
            {providerName} enforces these but reports no figure Keepstack can read. Shown so the
            meters above aren&apos;t mistaken for the whole picture.
          </p>
        </div>
        <ul className="grid gap-2.5">
          {spots.map((s) => (
            <li key={s.metric} className="grid gap-0.5">
              <span className="text-[0.8125rem] font-medium">{s.metric}</span>
              <span className="text-muted-foreground max-w-prose text-xs">{s.why}</span>
              <a
                href={s.where}
                target="_blank"
                rel="noreferrer"
                className="text-muted-foreground inline-flex w-fit items-center gap-1 text-xs underline underline-offset-4"
              >
                Where to look
                <ArrowUpRightIcon className="size-3" aria-hidden />
              </a>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
