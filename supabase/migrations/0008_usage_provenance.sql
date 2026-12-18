-- Keepstack 0008 — where a usage reading came from (resource monitoring)
--
-- Run this in the SQL editor of your REGISTRY Supabase project. Safe at any point after 0007;
-- it only adds two nullable-in-practice columns. Safe to re-run.
--
-- The app works before this runs. `captureUsage` retries its upsert without these two columns
-- when PostgREST reports them missing (42703 / PGRST204), so readings keep being recorded and
-- only their provenance is lost in the meantime — the same "code can run ahead of hand-applied
-- SQL" rule the earlier migrations follow.

-- Where the number came from.
--
--   provider — the provider reported it through its own API
--   derived  — Keepstack measured it itself, because the provider will not report it
--
-- This exists because resource monitoring added measurements the providers do not publish:
-- Supabase's database size comes from `pg_database_size()` over the Management API's SQL
-- endpoint, and an Atlas M0's storage comes from `dbStats` over the driver. Both are real
-- readings, and both are ours rather than the vendor's. A reader looking at "487 MB of
-- 500 MB" has to be able to tell which, because it changes how much the number is worth.
alter table public.usage_snapshots
  add column if not exists source text not null default 'provider';

-- One clause naming how a derived reading was measured, rendered next to its meter.
alter table public.usage_snapshots
  add column if not exists note text;

alter table public.usage_snapshots
  drop constraint if exists usage_snapshots_source_check;
alter table public.usage_snapshots
  add constraint usage_snapshots_source_check check (source in ('provider', 'derived'));

/*
  The daily unique index is deliberately NOT touched.

  `(project_id, metric, captured_on)` stays the conflict target, without `source`. Adding
  `source` to it would let one metric stack two rows in a day the moment its source changed —
  which is exactly what happens when a provider starts publishing a figure Keepstack used to
  derive — and that would break the one-reading-per-day guarantee that makes the sweep
  idempotent. One row per metric per day; the last writer's source wins.
*/

-- The dashboard asks for the latest reading per metric across every project at once, filtered
-- by project and ordered by recency. The existing index is (project_id, metric, captured_at
-- desc), which serves that: the `in (…)` is a scan over a small set of leading-column values.
-- No new index needed, recorded here so the next person doesn't add a redundant one.
