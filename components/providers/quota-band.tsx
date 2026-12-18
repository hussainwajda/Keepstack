import Link from "next/link";
import { CircleAlertIcon } from "lucide-react";
import type { ProviderId } from "@/lib/providers/types";
import type { ProjectResourceState } from "@/lib/usage/severity";
import { reasonSentence } from "@/lib/usage/severity";
import { formatMetricLimit, formatMetricValue } from "@/lib/usage/metrics";
import { Meter } from "@/components/charts/meter";
import { ProviderBadge } from "@/components/providers/provider-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

export type QuotaRiskRow = {
  projectId: string;
  name: string;
  provider: ProviderId;
  state: ProjectResourceState;
};

/**
 * The dashboard's critical strip.
 *
 * Rendered only when it has rows, in the slot the migration and claim notices already use —
 * a permanent "0 projects at risk" panel is chrome, not information.
 *
 * Every row **names the metric and the number**. "At risk" with no figure is an anxiety
 * generator: the reader still has to open each project to find out what is wrong and whether
 * it can wait. The number plus a direct link to that project's resource page is the whole
 * value of the band.
 */
export function QuotaBand({ rows }: { rows: QuotaRiskRow[] }) {
  if (rows.length === 0) return null;

  return (
    <Card className="border-destructive/35 bg-destructive/5 mb-5">
      <CardContent className="grid gap-3">
        <h2 className="text-destructive flex items-center gap-1.5 text-[0.8125rem] font-semibold">
          <CircleAlertIcon className="size-4" aria-hidden />
          {rows.length} {rows.length === 1 ? "project is" : "projects are"} nearly out of
          free-tier allowance
        </h2>

        <ul className="grid gap-3">
          {rows.map((row) => {
            const worst = row.state.worst;
            if (!worst) return null;
            const limit =
              worst.limitValue === null ? null : formatMetricLimit(worst.metric, worst.limitValue);

            return (
              <li
                key={row.projectId}
                className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_auto] sm:items-center sm:gap-4"
              >
                <div className="grid gap-0.5">
                  <Link
                    href={`/projects/${row.projectId}`}
                    className="text-[0.8125rem] font-medium underline-offset-4 hover:underline"
                  >
                    {row.name}
                  </Link>
                  <ProviderBadge provider={row.provider} />
                </div>

                <div className="grid gap-1">
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="font-medium">{worst.label}</span>
                    <span className="text-muted-foreground tabular">
                      <span className="text-foreground font-semibold">
                        {formatMetricValue(worst.metric, worst.value)}
                      </span>
                      {limit && <> / {limit}</>}
                    </span>
                  </div>
                  <Meter
                    fraction={worst.fraction}
                    severity={worst.severity}
                    label={`${row.name} — ${worst.label}: ${formatMetricValue(worst.metric, worst.value)} of ${limit ?? "no limit"}`}
                  />
                  <span className="text-muted-foreground text-xs">{reasonSentence(worst)}</span>
                </div>

                <Button asChild size="sm" variant="outline" className="w-fit">
                  <Link href={`/projects/${row.projectId}/resources`}>Resources</Link>
                </Button>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
