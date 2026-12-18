import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeftIcon, ArrowUpRightIcon } from "lucide-react";
import { getProject } from "@/lib/registry";
import { getProvider } from "@/lib/providers/registry";
import { latestUsage, usageHistory } from "@/lib/usage";
import { projectResourceState } from "@/lib/usage/severity";
import { SEVERITY_UI } from "@/components/charts/severity";
import { BlindSpots, MetricReport } from "@/components/providers/resource-report";
import { PlanLimits, hasPlanLimits } from "@/components/providers/plan-limits";
import { ProviderBadge } from "@/components/providers/provider-badge";
import { SubmitButton } from "@/components/buttons";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { refreshUsage } from "@/app/providers/actions";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

/**
 * One project's resource monitor.
 *
 * A route rather than a dialog on the project page: it is linkable, so the dashboard's
 * critical band can point straight at the metric that is in trouble, and it keeps the project
 * page from growing a card the size of all the others.
 */
export default async function ResourcesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const project = await getProject(id);
  if (!project) notFound();

  const adapter = getProvider(project.provider);
  const rows = adapter.capabilities.watch ? await latestUsage(id) : [];
  const state = projectResourceState(id, rows);

  // One request per metric, in parallel. Awaited in a loop this would be one round trip per
  // meter before the page could render at all — the same mistake the project page already
  // fixed once.
  const history = Object.fromEntries(
    await Promise.all(
      state.metrics.map(
        async (m) =>
          [
            m.metric,
            (await usageHistory(id, m.metric, 90)).map((r) => ({
              t: new Date(r.captured_at).getTime(),
              value: r.value,
            })),
          ] as const,
      ),
    ),
  );

  const consoleUrl = adapter.consoleUrl({
    externalId: project.external_id,
    name: project.name,
    metadata: project.metadata,
  });

  const { ink, Icon, word, bg } = SEVERITY_UI[state.severity];
  const critical = state.metrics.filter((m) => m.severity === "critical").length;
  const watching = state.metrics.filter((m) => m.limitValue !== null).length;

  return (
    <>
      <div className="mb-5 grid gap-3">
        <Link
          href={`/projects/${project.id}`}
          className="text-muted-foreground inline-flex w-fit items-center gap-1 text-xs underline-offset-4 hover:underline"
        >
          <ArrowLeftIcon className="size-3" aria-hidden />
          {project.name}
        </Link>

        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="grid gap-1.5">
            <h1 className="text-xl font-semibold tracking-tight">Resources</h1>
            <div className="flex flex-wrap items-center gap-1.5">
              <ProviderBadge provider={project.provider} />
              <code className="text-muted-foreground font-mono text-xs">{project.external_id}</code>
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
                  bg,
                  ink,
                )}
              >
                <Icon className="size-3.5" aria-hidden />
                {word}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <a href={consoleUrl} target="_blank" rel="noreferrer">
                Open in {adapter.name}
                <ArrowUpRightIcon aria-hidden />
              </a>
            </Button>
            {adapter.capabilities.watch && (
              <form action={refreshUsage}>
                <input type="hidden" name="project_id" value={project.id} />
                <SubmitButton size="sm" pending="Reading…">
                  Refresh now
                </SubmitButton>
              </form>
            )}
          </div>
        </div>
      </div>

      {!adapter.capabilities.watch ? (
        <Card>
          <CardContent className="grid gap-2">
            <h2 className="text-base font-semibold">
              {adapter.name} reports no usage Keepstack can read
            </h2>
            <p className="text-muted-foreground max-w-prose text-[0.8125rem]">
              Nothing is shown here rather than an empty meter, because an empty meter implies a
              measurement that was never taken. {adapter.policy.summary}
            </p>
            <div>
              <Button asChild variant="outline" size="sm">
                <a href={adapter.policy.docsUrl} target="_blank" rel="noreferrer">
                  {adapter.name} limits
                  <ArrowUpRightIcon aria-hidden />
                </a>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : state.metrics.length === 0 ? (
        <Card>
          <CardContent className="grid gap-2">
            <h2 className="text-base font-semibold">No readings yet</h2>
            <p className="text-muted-foreground max-w-prose text-[0.8125rem]">
              The nightly sweep records one reading per metric per day, so the first chart
              appears tomorrow. <strong className="text-foreground font-medium">Refresh now</strong>{" "}
              takes the first reading immediately.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4">
          {/* A KPI row, not a chart: three headline numbers are three stat tiles. */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile value={state.metrics.length} label="Metrics tracked" />
            <Tile value={watching} label="With a known limit" />
            <Tile value={critical} label="At risk" tone={critical ? "err" : undefined} />
            <Tile
              value={state.worst?.fraction !== null && state.worst?.fraction !== undefined
                ? `${Math.round(state.worst.fraction * 100)}%`
                : "—"}
              label={state.worst ? `Highest · ${state.worst.label}` : "Highest"}
              tone={state.severity === "critical" ? "err" : state.severity === "warning" ? "warn" : undefined}
            />
          </div>

          <div className="grid items-start gap-4 lg:grid-cols-2">
            {state.metrics.map((m) => (
              <MetricReport
                key={m.metric}
                state={m}
                history={history[m.metric] ?? []}
                provider={project.provider}
              />
            ))}
          </div>

          <div className="grid items-start gap-4 lg:grid-cols-2">
            <BlindSpots provider={project.provider} providerName={adapter.name} />
            {hasPlanLimits(project.provider, project.metadata.instance_size as string | null) && (
              <Card>
                <CardContent>
                  <PlanLimits
                    provider={project.provider}
                    instanceSize={project.metadata.instance_size as string | null}
                  />
                </CardContent>
              </Card>
            )}
          </div>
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
