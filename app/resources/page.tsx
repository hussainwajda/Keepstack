import Link from "next/link";
import { ArrowRightIcon, CircleCheckIcon } from "lucide-react";
import { listProjects } from "@/lib/registry";
import { activeProviders, getProvider } from "@/lib/providers/registry";
import { latestUsageForProjects } from "@/lib/usage";
import {
  projectResourceState,
  reasonSentence,
  severityRank,
  type ProjectResourceState,
} from "@/lib/usage/severity";
import { formatMetricLimit, formatMetricValue } from "@/lib/usage/metrics";
import { Meter } from "@/components/charts/meter";
import { SEVERITY_UI } from "@/components/charts/severity";
import { ProviderBadge } from "@/components/providers/provider-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

/**
 * Every measured limit, across every project, worst first.
 *
 * **Form: a meter list.** Several ratios, one per named row, each against its own limit — the
 * case where a name, a bar and a figure per row beats any chart, and where a gauge or a donut
 * per row would be actively worse. There is no single shared scale here (CU-hours, bytes and
 * request counts do not belong on one axis), so there is no chart to draw: the bars are
 * aligned and each is read against its own ceiling.
 *
 * One row per *metric*, not per project, because "which limit is about to go" is the question.
 * A project with a full disk and plenty of compute should appear once, loudly, about the disk.
 */
export default async function ResourcesOverview() {
  const projects = await listProjects();
  const usageByProject = await latestUsageForProjects(projects.map((p) => p.id));

  const states = new Map<string, ProjectResourceState>(
    projects.map((p) => [p.id, projectResourceState(p.id, usageByProject.get(p.id) ?? [])]),
  );

  type Row = {
    projectId: string;
    projectName: string;
    provider: (typeof projects)[number]["provider"];
    metric: ReturnType<typeof projectResourceState>["metrics"][number];
  };

  const rows: Row[] = [];
  for (const p of projects) {
    for (const metric of states.get(p.id)?.metrics ?? []) {
      rows.push({ projectId: p.id, projectName: p.name, provider: p.provider, metric });
    }
  }
  rows.sort(
    (a, b) =>
      severityRank(b.metric.severity) - severityRank(a.metric.severity) ||
      (b.metric.fraction ?? -1) - (a.metric.fraction ?? -1),
  );

  const counts = {
    critical: rows.filter((r) => r.metric.severity === "critical").length,
    warning: rows.filter((r) => r.metric.severity === "warning").length,
    unknown: rows.filter((r) => r.metric.severity === "unknown").length,
  };
  const measuring = new Set(rows.map((r) => r.projectId)).size;

  /*
   * Which providers can report anything at all. Shown because a reader whose projects are all
   * on a provider that meters nothing should learn that here, rather than concluding from an
   * empty page that Keepstack is broken.
   */
  const watchers = activeProviders().filter((a) => a.capabilities.watch);
  const nonWatchers = activeProviders().filter((a) => !a.capabilities.watch);

  return (
    <>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Resources</h1>
          <p className="text-muted-foreground text-[0.8125rem]">
            Every free-tier limit Keepstack can measure, across every account, worst first.
          </p>
        </div>
      </div>

      {rows.length === 0 ? (
        <Card>
          <CardContent className="grid gap-2">
            <h2 className="text-base font-semibold">Nothing measured yet</h2>
            <p className="text-muted-foreground max-w-prose text-[0.8125rem]">
              {projects.length === 0
                ? "Add a project and Keepstack will start recording one reading a day."
                : `The nightly sweep records one reading per metric per day. ${
                    watchers.length > 0
                      ? `${watchers.map((a) => a.name).join(", ")} report usage; `
                      : ""
                  }${
                    nonWatchers.length > 0
                      ? `${nonWatchers.map((a) => a.name).join(", ")} report none, so those projects show nothing here rather than an empty meter.`
                      : ""
                  }`}
            </p>
            <div>
              <Button asChild variant="outline" size="sm">
                <Link href="/">Back to projects</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile value={measuring} label="Projects measured" />
            <Tile value={rows.length} label="Limits tracked" />
            <Tile value={counts.warning} label="Watch" tone={counts.warning ? "warn" : undefined} />
            <Tile
              value={counts.critical}
              label="At risk"
              tone={counts.critical ? "err" : undefined}
            />
          </div>

          {counts.critical === 0 && (
            <p className="text-success flex items-center gap-1.5 text-xs">
              <CircleCheckIcon className="size-3.5" aria-hidden />
              Nothing is near a limit right now.
            </p>
          )}

          <Card className="py-0">
            <ul className="divide-y">
              {rows.map((row) => {
                const m = row.metric;
                const { ink, Icon, word } = SEVERITY_UI[m.severity];
                const limit =
                  m.limitValue === null ? null : formatMetricLimit(m.metric, m.limitValue);
                const adapter = getProvider(row.provider);

                return (
                  <li
                    key={`${row.projectId}:${m.metric}`}
                    className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] sm:items-center sm:gap-4"
                  >
                    <div className="grid gap-0.5">
                      <Link
                        href={`/projects/${row.projectId}/resources`}
                        className="text-[0.8125rem] font-medium underline-offset-4 hover:underline"
                      >
                        {row.projectName}
                      </Link>
                      <div className="flex items-center gap-1.5">
                        <ProviderBadge provider={row.provider} />
                        <span className="text-muted-foreground text-xs">{adapter.name}</span>
                      </div>
                    </div>

                    <div className="grid gap-1">
                      <div className="flex items-baseline justify-between gap-2 text-xs">
                        <span className={cn("inline-flex items-center gap-1 font-medium", ink)}>
                          <Icon className="size-3.5" aria-hidden />
                          {m.label}
                        </span>
                        <span className="text-muted-foreground tabular">
                          <span className="text-foreground font-semibold">
                            {formatMetricValue(m.metric, m.value)}
                          </span>
                          {limit && <> / {limit}</>}
                          {m.fraction !== null && <> · {Math.round(m.fraction * 100)}%</>}
                        </span>
                      </div>
                      {m.fraction !== null ? (
                        <Meter
                          fraction={m.fraction}
                          severity={m.severity}
                          label={`${row.projectName} — ${m.label}: ${formatMetricValue(m.metric, m.value)} of ${limit ?? "no limit"}`}
                        />
                      ) : (
                        <div className="bg-meter-track-unknown h-2 w-full rounded-full" aria-hidden />
                      )}
                      <span className="text-muted-foreground text-xs">
                        {word} · {reasonSentence(m)}
                      </span>
                    </div>

                    <Button asChild variant="ghost" size="sm" className="w-fit">
                      <Link href={`/projects/${row.projectId}/resources`}>
                        Detail
                        <ArrowRightIcon aria-hidden />
                      </Link>
                    </Button>
                  </li>
                );
              })}
            </ul>
          </Card>

          {nonWatchers.length > 0 && (
            <p className="text-muted-foreground text-xs">
              {nonWatchers.map((a) => a.name).join(", ")} report no usage Keepstack can read, so
              projects on {nonWatchers.length === 1 ? "it" : "them"} are absent here rather than
              listed with empty meters.
            </p>
          )}
        </div>
      )}
    </>
  );
}

function Tile({
  value,
  label,
  tone,
}: {
  value: React.ReactNode;
  label: React.ReactNode;
  tone?: "warn" | "err";
}) {
  return (
    <Card className="gap-1 py-3">
      <CardContent className="grid gap-0.5">
        <div
          className={`text-2xl leading-none font-semibold ${
            tone === "err" ? "text-destructive" : tone === "warn" ? "text-warning" : ""
          }`}
        >
          {value}
        </div>
        <div className="text-muted-foreground text-xs">{label}</div>
      </CardContent>
    </Card>
  );
}
