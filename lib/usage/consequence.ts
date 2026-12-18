import type { ProviderId } from "@/lib/providers/types";

/**
 * What actually happens when a metric reaches its ceiling, and what to do about it.
 *
 * A percentage with no consequence attached is just anxiety. "94% of compute" means something
 * very different from "94% of storage": one suspends the database until the period rolls
 * over, the other puts Postgres into read-only until you delete something. The resource page
 * says which, per provider and per metric, because that is the sentence that decides whether
 * the reader acts today or next week.
 *
 * Keyed provider-first, because the same metric has different consequences at different
 * providers — exhausting `transfer_bytes` throttles an Upstash database and suspends a Neon
 * compute. The `*` entry is the fallback for a metric whose provider has nothing specific.
 */
type Consequence = { atLimit: string; remedy: string };

const CONSEQUENCES: Partial<Record<ProviderId, Record<string, Consequence>>> = {
  supabase: {
    db_size_bytes: {
      atLimit:
        "Filling the Free plan's 500 MB puts the database into read-only: reads keep working, writes start failing.",
      remedy:
        "Delete or archive the largest tables, VACUUM FULL to reclaim the space, or move to a paid plan for an 8 GB disk.",
    },
    file_storage_bytes: {
      atLimit: "New uploads are rejected once the plan's storage allowance is full.",
      remedy: "Empty unused buckets, or delete the objects you no longer serve.",
    },
    connections: {
      atLimit:
        "New connections are refused with “too many clients”, which looks like the database being down.",
      remedy:
        "Connect through the pooler rather than directly, and make sure serverless functions reuse a client instead of opening one per invocation.",
    },
    mau: {
      atLimit:
        "Passing 50,000 monthly active users on the Free plan means the project needs a paid plan to keep authenticating people.",
      remedy: "Nothing to fix if the growth is real — this is the signal to upgrade.",
    },
    disk_used_bytes: {
      atLimit: "A full volume stops Postgres writing, including its own WAL.",
      remedy: "Reclaim space in the database, or raise the disk on a paid plan.",
    },
  },
  neon: {
    compute_cu_hours: {
      atLimit:
        "Exhausting the 100 CU-hours suspends the compute and drops connections until the next billing period. The data is safe; the database simply stops answering.",
      remedy:
        "Suspend endpoints you are not using — a Neon compute that is awake burns the budget even when idle, and scale-to-zero only helps if nothing is connecting.",
    },
    active_time_seconds: {
      atLimit: "Passing the active-time quota suspends the compute for the rest of the period.",
      remedy: "Suspend idle endpoints, or raise the quota in Neon's project settings.",
    },
    transfer_bytes: {
      atLimit: "Exceeding the transfer allowance suspends the compute until the period resets.",
      remedy: "Cache reads in your app, and avoid pulling whole tables where a query would do.",
    },
    storage_bytes: {
      atLimit: "Passing the branch size limit means computes can still start, but writes fail.",
      remedy: "Delete old branches — they hold their own history — and drop unused tables.",
    },
  },
  mongodb: {
    storage_bytes: {
      atLimit:
        "An M0 cluster stops accepting writes at 512 MB of data and indexes. Reads keep working.",
      remedy:
        "Drop unused collections and indexes — indexes count toward the same 512 MB — or move to a Flex cluster.",
    },
  },
  upstash: {
    commands: {
      atLimit:
        "Exhausting the monthly command budget throttles the database until the next period.",
      remedy: "Batch commands with pipelines, and cache in-process what you are re-reading.",
    },
    transfer_bytes: {
      atLimit: "Passing the bandwidth allowance throttles the database for the rest of the month.",
      remedy: "Store smaller values, and avoid reading whole keys you only need part of.",
    },
    storage_bytes: {
      atLimit: "Writes are rejected once the data size limit is reached.",
      remedy: "Set TTLs on keys that don't need to live forever, and delete stale ones.",
    },
  },
};

const FALLBACK: Record<string, Consequence> = {
  api_requests: {
    atLimit: "No published ceiling, so there is nothing to exhaust — this is a trend to watch.",
    remedy: "Worth watching as an early sign of egress growth, which no API reports directly.",
  },
};

export function consequenceFor(provider: ProviderId, metric: string): Consequence | null {
  return CONSEQUENCES[provider]?.[metric] ?? FALLBACK[metric] ?? null;
}

/**
 * Limits this provider imposes that nothing can measure, named plainly.
 *
 * The honest other half of a resource page. A reader who sees four green meters should not
 * conclude they are safe on four limits that happen to be the ones nobody can read — and the
 * two that bite free Supabase users hardest, egress and billed MAU, are exactly those.
 */
export const BLIND_SPOTS: Partial<Record<ProviderId, { metric: string; why: string; where: string }[]>> = {
  supabase: [
    {
      metric: "Egress (5 GB/month on Free)",
      why: "The Management API exposes no egress figure at all — the word does not appear anywhere in its API description. It is an organization-level billing number.",
      where: "https://supabase.com/dashboard/project/_/settings/billing/usage",
    },
    {
      metric: "Billed monthly active users",
      why: "Supabase counts MAU on its own definition. The figure above is Keepstack counting sign-ins in auth.users, which is an estimate of it, not the same number.",
      where: "https://supabase.com/dashboard/project/_/settings/billing/usage",
    },
    {
      metric: "CPU, memory and disk I/O",
      why: "These come from the project's Prometheus endpoint, which Supabase's pricing lists as excluded from the Free plan.",
      where: "https://supabase.com/docs/guides/monitoring-and-debugging/metrics",
    },
  ],
  mongodb: [
    {
      metric: "Connections (500 on M0)",
      why: "serverStatus is not supported on free clusters, so the open-connection count cannot be read through the driver, and the Admin API's measurement endpoints refuse free tiers.",
      where: "https://www.mongodb.com/docs/atlas/unsupported-commands/",
    },
    {
      metric: "Operations per second (100 on M0)",
      why: "Atlas throttles past 100 ops/sec but publishes no per-cluster rate for free clusters.",
      where: "https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/",
    },
    {
      metric: "Transfer (10 GB per rolling 7 days)",
      why: "No API reports it for a free cluster.",
      where: "https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/",
    },
  ],
  upstash: [
    {
      metric: "Commands per second (10,000 on Free)",
      why: "Upstash reports monthly totals, not a peak rate.",
      where: "https://upstash.com/pricing/redis",
    },
  ],
};
