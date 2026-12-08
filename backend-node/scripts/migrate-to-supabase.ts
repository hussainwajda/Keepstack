/**
 * Copy a MongoDB registry into Supabase, re-sealing every secret for a new user id.
 *
 *   pnpm migrate:to-supabase -- --to you@example.com --dry-run    # prove it, write nothing
 *   pnpm migrate:to-supabase -- --to you@example.com              # do it
 *
 * Mind the colons: `pnpm migrate:to-supabase` is a script name, `pnpm migrate to-supabase`
 * is pnpm running some other script with an argument.
 *
 * The reverse of `migrate-from-supabase.ts`, and it cannot work the same way. That script
 * carries ciphertext across byte for byte because the user ids are preserved. Here they are
 * not: Supabase Auth mints its own uuid when you sign in, and `secrets` references
 * `auth.users`, so the old id cannot be reused.
 *
 * ── Why re-sealing is sound ───────────────────────────────────────────────────────────────
 *
 * `src/crypto/secrets.ts` seals with AAD of ("keepstack/secret/v1", userId, kind, tier). The
 * AAD binds a *ciphertext* to a user id — it says nothing about the plaintext. So the move is
 * decrypt under the old id, re-encrypt under the new one. Nothing else in the AAD changes:
 * account_id and project_id are not part of it, which is why every other primary key can
 * still travel verbatim.
 *
 * ── Why this does not use src/crypto/secrets.ts ───────────────────────────────────────────
 *
 * `src/crypto/env.ts` caches the master key on first use, so one process cannot call
 * `openServerSecret` under the old key and `sealServerSecret` under a new one — the second
 * call would silently reuse the first key. This script therefore builds the same AAD by hand
 * and calls `seal`/`open` from `src/crypto/aead.ts` with explicit key buffers. The AAD strings
 * below MUST stay in step with src/crypto/secrets.ts and src/crypto/dek.ts.
 *
 * ── The plaintext window ──────────────────────────────────────────────────────────────────
 *
 * For a few milliseconds this process holds every credential in the registry in clear. That
 * is the one thing the vault exists to prevent, so: it stays in memory, it is never written to
 * disk, it is never logged, and the process exits as soon as it is done. Run it locally, never
 * in CI, and never with any output redirected to a file you keep.
 *
 * ── Order it imposes ──────────────────────────────────────────────────────────────────────
 *
 * The destination user must already exist AND have a vault PIN set, because re-sealing needs
 * their new id and (for personal-tier secrets) their new DEK. So: run the SQL migrations, sign
 * in on the new deployment, set a PIN on /vault, then run this.
 *
 * Re-runnable. Accounts, projects, secrets and usage snapshots are upserts keyed on their
 * original primary key. Ping logs and audit entries have no natural key, so they are skipped
 * when the destination already holds some — pass --force-logs to add them anyway.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { aad, open, openToString, seal } from "../src/crypto/aead";
import { closeMongo, connectMongo } from "../src/db/client";
import {
  accounts,
  auditLog,
  pingLogs,
  projects,
  secrets,
  usageSnapshots,
  users,
} from "../src/db/collections";

const DRY_RUN = process.argv.includes("--dry-run");
const FORCE_LOGS = process.argv.includes("--force-logs");

function flag(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1]?.trim() ?? null) : null;
}

function env(name: string, ...alternatives: string[]): string {
  for (const key of [name, ...alternatives]) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  throw new Error(`${name} is not set.`);
}

/** 32 bytes, base64. Same leniency as src/crypto/env.ts: a longer key is truncated, not rejected. */
function key(name: string, ...alternatives: string[]): Buffer {
  const raw = env(name, ...alternatives);
  const buf = Buffer.from(raw, "base64");
  if (buf.length < 32) {
    throw new Error(`${name} decodes to ${buf.length} bytes; 32 are required.`);
  }
  return buf.subarray(0, 32);
}

// These four must match src/crypto/secrets.ts and src/crypto/dek.ts exactly. A mismatch does
// not corrupt anything — GCM fails closed and the run aborts — but it does waste your time.
const SECRET_CTX = (userId: string, kind: string, tier: "server" | "personal") =>
  aad("keepstack/secret/v1", userId, kind, tier);
const SRV_CTX = (userId: string) => aad("keepstack/dek-srv/v1", userId);

const iso = (d: unknown): string | null =>
  d instanceof Date ? d.toISOString() : typeof d === "string" && d ? d : null;

const counts: Record<string, number> = {};
const bump = (k: string, n = 1) => {
  counts[k] = (counts[k] ?? 0) + n;
};

async function main(): Promise<void> {
  const supabaseUrl = env("SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL");
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");

  // Old key defaults to the one already in this backend's env; new key defaults to the old,
  // which is the common case (same master key on Vercel). Supplying a different NEW_MASTER_KEY
  // rotates the master key as part of the move.
  const OLD = key("OLD_MASTER_KEY", "KEEPSTACK_MASTER_KEY");
  const NEW = key("NEW_MASTER_KEY", "OLD_MASTER_KEY", "KEEPSTACK_MASTER_KEY");

  const toEmail = flag("to")?.toLowerCase();
  if (!toEmail) {
    throw new Error(
      "--to <email> is required: the email of the user on the NEW Supabase deployment that will own everything. Sign in there first.",
    );
  }
  const fromEmail = flag("from")?.toLowerCase() ?? null;

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  await connectMongo();
  console.log(`\nMigrating MongoDB -> ${supabaseUrl}${DRY_RUN ? "  (dry run)" : ""}\n`);

  // ── resolve the source user ─────────────────────────────────────────────────
  const mongoUsers = await users().find({}).toArray();
  let source = fromEmail
    ? mongoUsers.find((u) => u.email?.toLowerCase() === fromEmail)
    : undefined;

  if (!source) {
    // Pick the one that actually owns rows. A registry often has a second, empty user.
    const owners = new Set<string>();
    for (const a of await accounts().find({}, { projection: { user_id: 1 } }).toArray()) {
      owners.add(a.user_id);
    }
    for (const p of await projects().find({}, { projection: { user_id: 1 } }).toArray()) {
      owners.add(p.user_id);
    }
    const candidates = mongoUsers.filter((u) => owners.has(u._id));
    if (candidates.length !== 1) {
      throw new Error(
        `Could not pick a source user on its own (${candidates.length} own data). Pass --from <email>. Known: ${mongoUsers.map((u) => u.email).join(", ")}`,
      );
    }
    source = candidates[0];
  }
  const oldUid = source._id;

  // ── resolve the destination user ────────────────────────────────────────────
  let target: { id: string; email: string } | null = null;
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(`Listing auth users failed: ${error.message}`);
    const hit = data.users.find((u) => u.email?.toLowerCase() === toEmail);
    if (hit) {
      target = { id: hit.id, email: hit.email! };
      break;
    }
    if (data.users.length < 200) break;
  }
  if (!target) {
    throw new Error(
      `No user with email ${toEmail} exists on ${supabaseUrl}. Sign in on the new deployment first — Supabase Auth has to mint the id this migration seals against.`,
    );
  }
  const newUid = target.id;

  console.log(`  source: ${source.email}  (${oldUid})`);
  console.log(`  target: ${target.email}  (${newUid})`);
  console.log(`  master key: ${OLD.equals(NEW) ? "unchanged" : "ROTATED (old -> new)"}\n`);

  // ── DEKs, only if there is a personal-tier secret to move ───────────────────
  const personalCount = await secrets().countDocuments({ user_id: oldUid, tier: "personal" });
  let oldDek: Buffer | null = null;
  let newDek: Buffer | null = null;

  if (personalCount > 0) {
    if (!source.dek_srv) {
      throw new Error(
        `${personalCount} personal-tier secret(s) to move, but the source user has no dek_srv (recovery copy deleted). Only their PIN can open those, which this script cannot use. Re-enter those ${personalCount} value(s) by hand on the new deployment and re-run with the rest.`,
      );
    }
    oldDek = open(OLD, source.dek_srv, SRV_CTX(oldUid));
    if (!oldDek) {
      throw new Error(
        "Could not unwrap the source DEK. OLD_MASTER_KEY is not the key this registry was encrypted with.",
      );
    }

    const { data: profile, error } = await supabase
      .from("profiles")
      .select("dek_srv, vault_initialized_at")
      .eq("id", newUid)
      .maybeSingle();
    if (error) throw new Error(`Reading the destination profile failed: ${error.message}`);
    if (!profile?.dek_srv) {
      throw new Error(
        `The destination user has no vault yet. Sign in on the new deployment and set a PIN on /vault, then re-run — re-sealing ${personalCount} personal-tier secret(s) needs their new DEK.`,
      );
    }
    newDek = open(NEW, profile.dek_srv, SRV_CTX(newUid));
    if (!newDek) {
      throw new Error(
        "Could not unwrap the destination DEK. NEW_MASTER_KEY is not the key the new deployment is running with.",
      );
    }
  }

  // ── accounts ────────────────────────────────────────────────────────────────
  const accountRows = await accounts().find({ user_id: oldUid }).toArray();
  for (const a of accountRows) {
    bump("accounts");
    if (DRY_RUN) continue;
    const { error } = await supabase.from("accounts").upsert(
      {
        id: a._id,
        user_id: newUid,
        provider: a.provider,
        email: a.email,
        label: a.label,
        login_method: a.login_method,
        notes: a.notes,
        last_synced_at: iso(a.last_synced_at),
        last_sync_status: a.last_sync_status,
        last_sync_error: a.last_sync_error,
        created_at: iso(a.created_at),
      },
      { onConflict: "id" },
    );
    if (error) throw new Error(`accounts ${a._id}: ${error.message}`);
  }

  // ── projects ────────────────────────────────────────────────────────────────
  const projectRows = await projects().find({ user_id: oldUid }).toArray();
  const migratedProjectIds = projectRows.map((p) => p._id);
  for (const p of projectRows) {
    bump("projects");
    if (DRY_RUN) continue;
    const { error } = await supabase.from("projects").upsert(
      {
        id: p._id,
        user_id: newUid,
        account_id: p.account_id,
        provider: p.provider,
        external_id: p.external_id,
        name: p.name,
        region: p.region,
        plan: p.plan,
        provider_status: p.provider_status,
        lifecycle: p.lifecycle,
        strategy: p.strategy,
        keep_alive: p.keep_alive,
        interval_days: p.interval_days,
        repo_url: p.repo_url,
        local_path: p.local_path,
        notes: p.notes,
        metadata: p.metadata ?? {},
        last_pinged_at: iso(p.last_pinged_at),
        last_status: p.last_status,
        last_error: p.last_error,
        discovered_at: iso(p.discovered_at),
        created_at: iso(p.created_at),
      },
      { onConflict: "id" },
    );
    if (error) throw new Error(`projects ${p._id}: ${error.message}`);
  }

  // ── secrets — the only part that is not a copy ───────────────────────────────
  const secretRows = await secrets().find({ user_id: oldUid }).toArray();
  for (const s of secretRows) {
    const tier = s.tier === "server" ? "server" : "personal";
    const unwrapKey = tier === "server" ? OLD : oldDek!;
    const rewrapKey = tier === "server" ? NEW : newDek!;

    const plain = openToString(unwrapKey, s.ciphertext, SECRET_CTX(oldUid, s.kind, tier));
    if (plain === null) {
      // GCM failed closed. Abort rather than carry on: a half-migrated vault where some
      // credentials are missing is worse than one that is clearly not migrated at all.
      throw new Error(
        `Could not decrypt ${tier} secret ${s.kind} (${s._id}). Either the key is wrong or the row has been altered. Nothing further was written.`,
      );
    }
    bump(`secrets decrypted (${tier})`);

    // Re-seal immediately, so `plain` goes out of scope with this iteration.
    const ciphertext = seal(rewrapKey, plain, SECRET_CTX(newUid, s.kind, tier));
    if (DRY_RUN) continue;

    const { error } = await supabase.from("secrets").upsert(
      {
        id: s._id,
        user_id: newUid,
        account_id: s.account_id,
        project_id: s.project_id,
        kind: s.kind,
        label: s.label,
        tier,
        ciphertext,
        key_version: s.key_version ?? 1,
        last_used_at: iso(s.last_used_at),
        last_verified_at: iso(s.last_verified_at),
        created_at: iso(s.created_at),
      },
      { onConflict: "id" },
    );
    if (error) throw new Error(`secrets ${s._id}: ${error.message}`);
    bump("secrets re-sealed");
  }

  // ── ping logs ───────────────────────────────────────────────────────────────
  //
  // `id` is an identity column, so it is omitted and Postgres assigns a fresh one. That means
  // there is no key to upsert on, hence the guard: a second run would otherwise double the
  // history. Nothing depends on these rows — lib/ping.ts reads due-ness from
  // projects.last_pinged_at, never from here — so they are display-only history.
  if (migratedProjectIds.length) {
    const { count, error } = await supabase
      .from("ping_logs")
      .select("id", { count: "exact", head: true })
      .in("project_id", migratedProjectIds);
    if (error) throw new Error(`Counting existing ping logs failed: ${error.message}`);

    if (count && !FORCE_LOGS) {
      console.log(
        `  ping logs: ${count} already in the destination for these projects — skipped (pass --force-logs to append anyway)`,
      );
    } else {
      const logRows = await pingLogs()
        .find({ user_id: oldUid })
        .sort({ created_at: 1 })
        .toArray();
      const payload = logRows
        .filter((l) => migratedProjectIds.includes(l.project_id))
        .map((l) => ({
          project_id: l.project_id,
          status: l.status,
          strategy: l.strategy,
          via: l.via,
          http_status: l.http_status,
          duration_ms: l.duration_ms,
          error: l.error,
          created_at: iso(l.created_at),
        }));
      bump("ping logs", payload.length);
      // Batched: PostgREST will take a large array, but a 500-row cap keeps one bad row's
      // error message readable.
      for (let i = 0; i < payload.length && !DRY_RUN; i += 500) {
        const { error: insertError } = await supabase
          .from("ping_logs")
          .insert(payload.slice(i, i + 500));
        if (insertError) throw new Error(`ping_logs: ${insertError.message}`);
      }
    }
  }

  // ── usage snapshots ─────────────────────────────────────────────────────────
  const usageRows = await usageSnapshots().find({ user_id: oldUid }).toArray();
  for (const u of usageRows) {
    if (!migratedProjectIds.includes(u.project_id)) continue;
    bump("usage snapshots");
    if (DRY_RUN) continue;
    // Keyed on the daily uniqueness tuple, matching idx_usage_snapshots_daily.
    const { error } = await supabase.from("usage_snapshots").upsert(
      {
        project_id: u.project_id,
        metric: u.metric,
        value: u.value,
        limit_value: u.limit_value,
        unit: u.unit,
        period_start: iso(u.period_start),
        period_end: iso(u.period_end),
        captured_at: iso(u.captured_at),
        captured_on: u.captured_on,
      },
      { onConflict: "project_id,metric,captured_on" },
    );
    if (error) throw new Error(`usage_snapshots ${u._id}: ${error.message}`);
  }

  // ── audit log ───────────────────────────────────────────────────────────────
  //
  // Same identity-column problem as ping_logs, same guard. `target_id` is left as-is: it
  // points at an account or project, whose ids did travel verbatim.
  {
    const { count, error } = await supabase
      .from("audit_log")
      .select("id", { count: "exact", head: true })
      .eq("user_id", newUid);
    if (error) throw new Error(`Counting existing audit entries failed: ${error.message}`);

    if (count && !FORCE_LOGS) {
      console.log(
        `  audit log: ${count} already in the destination for this user — skipped (pass --force-logs to append anyway)`,
      );
    } else {
      const auditRows = await auditLog().find({ user_id: oldUid }).sort({ created_at: 1 }).toArray();
      const payload = auditRows.map((a) => ({
        user_id: newUid,
        action: a.action,
        target_type: a.target_type,
        target_id: a.target_id,
        method: a.method,
        ip: a.ip,
        user_agent: a.user_agent,
        detail: a.detail ?? {},
        created_at: iso(a.created_at),
      }));
      bump("audit entries", payload.length);
      for (let i = 0; i < payload.length && !DRY_RUN; i += 500) {
        const { error: insertError } = await supabase
          .from("audit_log")
          .insert(payload.slice(i, i + 500));
        if (insertError) throw new Error(`audit_log: ${insertError.message}`);
      }
    }
  }

  // ── profile ─────────────────────────────────────────────────────────────────
  //
  // Display name and avatar only. The vault columns are deliberately NOT copied: the
  // destination has its own DEK, its own PIN and its own salt, and overwriting them with the
  // old registry's would make every secret this script just re-sealed undecryptable.
  if (!DRY_RUN && (source.display_name || source.avatar_url)) {
    const { error } = await supabase
      .from("profiles")
      .update({ display_name: source.display_name, avatar_url: source.avatar_url })
      .eq("id", newUid);
    if (error) throw new Error(`profiles ${newUid}: ${error.message}`);
    bump("profile updated");
  }

  console.log("");
  for (const [k, v] of Object.entries(counts)) console.log(`  ${String(v).padStart(5)}  ${k}`);
  console.log(
    DRY_RUN
      ? "\n  Dry run. Every ciphertext above opened cleanly; nothing was written.\n"
      : "\n  Done. Sign in on the new deployment, unlock the vault and check one credential.\n",
  );
}

main()
  .catch((e) => {
    console.error(`\n  ✗ ${(e as Error).message}\n`);
    process.exitCode = 1;
  })
  .finally(closeMongo);
