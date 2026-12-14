/**
 * @fileoverview Health check route for the ported `HealthPanel` island,
 * ported from `core-gsuite-tools` Phase 3.
 *
 * MOUNTED AT `/api/gsuite-health` (not `/api/health`): this Worker already has
 * a richer `/api/health` (`healthRouter`, D1-persisted runs + per-agent DO
 * pings) with a DIFFERENT response shape. Rather than reshape `HealthPanel`
 * around that schema, this ports the SRC health probe as-is — it reuses
 * `db/health.ts` (`checkD1`) and `utils/health.ts` (`checkSecrets`,
 * `checkEnvVars`), which were already present in this Worker (ported ahead of
 * this phase) but unused by any route until now.
 *
 * Probes all live bindings: D1, KV (SESSIONS), secrets, and env vars. Returns
 * a structured status object suitable for uptime monitors.
 *
 * Route: GET /api/gsuite-health
 */

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";

import { checkD1 } from "@/backend/db/health";
import { withPg } from "@/backend/db/postgres";
import { checkSecrets, checkEnvVars } from "@/backend/utils/health";
import { getDb } from "@/backend/db";
import { googleAccounts } from "@db/schemas";
import { isReauthExposed } from "@/backend/lib/google-auth";
import { keepaliveGoogleTokens } from "@/backend/auth/oauth-keepalive";
import { countLiveSubscriptions } from "@/backend/workspace-events/subscription-manager";

/**
 * Workspace Events coverage.
 *
 * The verdict must NOT key on `verified` alone. `verified` depends on
 * `subscriptions.list`, which caps at 100 rows per user with no cursor, so for
 * an account with more folders than that it is bounded by the instrument rather
 * than by reality. Keying on it reported `fail` over a pipeline that was
 * delivering events — proven 2026-10-01, when a folder counted as missing
 * produced three CloudEvents seconds after a write.
 *
 * Coverage is `verified` (confirmed and renewable) plus `assumedLive`
 * (confirmed by ALREADY_EXISTS, unrenewable, recreated each TTL).
 *
 * - fail: an account has no coverage at all, or rows abandoned (legacy — the
 *   sweep no longer creates them).
 * - degraded: coverage exists but some rows are unproven or unsettled.
 * - ok: every row on every account is accounted for.
 */
async function checkWorkspaceSubscriptions(
  env: Env,
): Promise<{ status: "ok" | "fail" | "degraded"; accounts: unknown[] }> {
  const coverage = await countLiveSubscriptions(env);
  if (!coverage.length) return { status: "fail", accounts: [] };

  const covered = (c: (typeof coverage)[number]) => c.verified + c.assumedLive;
  if (coverage.some((c) => covered(c) === 0 || c.abandoned > 0)) {
    return { status: "fail", accounts: coverage };
  }

  const anyUnsettled = coverage.some((c) => c.unverified > 0 || c.unconfirmable > 0);
  return { status: anyUnsettled ? "degraded" : "ok", accounts: coverage };
}

/**
 * Google OAuth liveness for every registered account.
 *
 * Default (cheap): report the status recorded in D1, which the weekly keepalive
 * cron and every real token refresh keep current. `?probe=1` forces a live
 * refresh-token exchange per account instead.
 *
 * Severity is the point: an account that cannot refresh makes this check
 * `"fail"`, which makes the whole response `"fail"`. A check that notices a
 * dead account and still returns ok is worse than no check.
 */
async function checkGoogleOAuth(
  env: Env,
  probe: boolean,
): Promise<{ status: "ok" | "fail" | "degraded"; accounts: unknown[] }> {
  if (probe) {
    const results = await keepaliveGoogleTokens(env);
    const anyDead = results.some((r) => !r.ok);
    const anyExposed = results.some((r) => r.reauthExposed);
    return {
      status: anyDead ? "fail" : anyExposed ? "degraded" : "ok",
      accounts: results,
    };
  }

  const rows = await getDb(env).select().from(googleAccounts);
  const accounts = rows.map((r) => {
    const scopes = Array.isArray(r.scopesJson) ? (r.scopesJson as string[]) : null;
    return {
      email: r.email,
      status: r.status,
      // A Cloud scope means this grant is under Workspace Google Cloud session
      // control and will keep dying until it is re-consented without them.
      reauthExposed: isReauthExposed(scopes),
    };
  });

  const anyDead = accounts.some((a) => a.status !== "active" && a.status !== "revoked");
  const anyExposed = accounts.some((a) => a.reauthExposed && a.status !== "revoked");
  return { status: anyDead ? "fail" : anyExposed ? "degraded" : "ok", accounts };
}

const POSTGRES_HYPERDRIVE_TIMEOUT_MS = 6000;
const POSTGRES_STATEMENT_TIMEOUT_MS = 5500;
const GWS_INGEST_TIMEOUT_MS = 3500;

export type GwsIngestCounts = {
  drive_files: number;
  file_contents: number;
  gmail_messages: number;
  ingest_jobs: number;
};

const DaemonHealthSchema = z.object({
  status: z.string().optional(),
  checks: z.record(z.string(), z.unknown()).optional(),
  error: z.unknown().optional(),
});

function normalizeErrorValue(err: unknown): string | undefined {
  if (err === undefined || err === null) return undefined;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Race a promise against a strict timeout so an unreachable home tunnel cannot hang the Worker.
 * Attaches a no-op `.catch` to `work` so a late rejection after timeout never triggers an
 * unhandled rejection.
 */
async function withProbeTimeout<T>(ms: number, label: string, work: Promise<T>): Promise<T> {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Isolate any unexpected throw from a health probe into a `fail` result. */
async function isolateProbe<T extends { status: string }>(
  fn: () => Promise<T>,
): Promise<T | { status: "fail"; latencyMs: number; error: string }> {
  const start = Date.now();
  try {
    return await fn();
  } catch (e) {
    return {
      status: "fail" as const,
      latencyMs: Date.now() - start,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * Probe Postgres via Hyperdrive and collect `gws.*` table counts with a strict 6,000 ms timeout.
 */
export async function checkPostgresHyperdrive(env: Env): Promise<{
  status: "ok" | "fail" | "degraded";
  latencyMs: number;
  database?: string;
  pgvector?: string | null;
  counts?: GwsIngestCounts;
  error?: string;
}> {
  const start = Date.now();
  if (!(env as { HYPERDRIVE?: unknown }).HYPERDRIVE) {
    return {
      status: "fail",
      latencyMs: Date.now() - start,
      error: "env.HYPERDRIVE is not bound",
    };
  }

  try {
    const data = await withProbeTimeout(
      POSTGRES_HYPERDRIVE_TIMEOUT_MS,
      "postgres_hyperdrive",
      withPg(env, async (_db, sql) => {
        const [meta] = await sql<{ db: string; vector: string | null }[]>`
          select set_config('statement_timeout', ${String(POSTGRES_STATEMENT_TIMEOUT_MS)}, false),
                 current_database() as db,
                 (select extversion from pg_extension where extname = 'vector') as vector
        `;
        const [counts] = await sql<GwsIngestCounts[]>`
          select (select count(*)::int from gws.drive_files) as drive_files,
                 (select count(*)::int from gws.file_contents) as file_contents,
                 (select count(*)::int from gws.gmail_messages) as gmail_messages,
                 (select count(*)::int from gws.ingest_jobs) as ingest_jobs
        `;
        return { meta, counts };
      }),
    );

    if (!data.meta?.db) {
      return {
        status: "fail",
        latencyMs: Date.now() - start,
        error: "Postgres answered but returned no database row",
      };
    }

    if (!data.meta.vector) {
      return {
        status: "degraded",
        latencyMs: Date.now() - start,
        database: data.meta.db,
        pgvector: null,
        counts: data.counts,
        error: "pgvector extension is not installed",
      };
    }

    return {
      status: "ok",
      latencyMs: Date.now() - start,
      database: data.meta.db,
      pgvector: data.meta.vector,
      counts: data.counts,
    };
  } catch (e) {
    return {
      status: "fail",
      latencyMs: Date.now() - start,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * Probe LXC 156 `gws-ingest` daemon over the `GWS_INGEST` VPC service binding
 * (`http://192.168.1.234:8765/api/health`) with a strict 3,500 ms `AbortSignal.timeout`.
 */
export async function checkGwsIngestDaemon(env: Env): Promise<{
  status: "ok" | "fail" | "degraded";
  latencyMs: number;
  httpStatus?: number;
  checks?: Record<string, unknown>;
  error?: string;
}> {
  const start = Date.now();
  const binding = (env as { GWS_INGEST?: Fetcher }).GWS_INGEST;
  if (!binding || typeof binding.fetch !== "function") {
    return {
      status: "fail",
      latencyMs: Date.now() - start,
      error: "env.GWS_INGEST VPC service is not bound",
    };
  }

  const deadlineMs = start + GWS_INGEST_TIMEOUT_MS;
  const remainingMs = () => deadlineMs - Date.now();

  try {
    const firstBudget = remainingMs();
    if (firstBudget <= 0) {
      return {
        status: "fail",
        latencyMs: Date.now() - start,
        error: `gws_ingest_daemon timed out after ${GWS_INGEST_TIMEOUT_MS}ms`,
      };
    }

    let res = await withProbeTimeout(
      firstBudget,
      "gws_ingest_daemon",
      binding.fetch("http://192.168.1.234:8765/api/health", {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(firstBudget),
      }),
    );

    if (res.status === 404) {
      const fallbackBudget = remainingMs();
      if (fallbackBudget <= 0) {
        return {
          status: "fail",
          latencyMs: Date.now() - start,
          httpStatus: 404,
          error: `gws_ingest_daemon timed out after ${GWS_INGEST_TIMEOUT_MS}ms before /health fallback`,
        };
      }
      res = await withProbeTimeout(
        fallbackBudget,
        "gws_ingest_daemon",
        binding.fetch("http://192.168.1.234:8765/health", {
          method: "GET",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(fallbackBudget),
        }),
      );
    }

    let rawJson: unknown = null;
    let jsonValid = true;
    try {
      rawJson = await res.json();
    } catch {
      jsonValid = false;
    }

    const parsed = jsonValid ? DaemonHealthSchema.safeParse(rawJson) : null;
    if (!jsonValid || !parsed?.success) {
      return {
        status: "fail",
        latencyMs: Date.now() - start,
        httpStatus: res.status,
        error: `gws-ingest returned invalid health payload (HTTP ${res.status})`,
      };
    }

    const daemonStatus = parsed.data.status;
    const normalizedError = normalizeErrorValue(parsed.data.error);
    const isOk = res.ok && (daemonStatus === "ok" || daemonStatus === undefined);
    if (!isOk) {
      return {
        status: "fail",
        latencyMs: Date.now() - start,
        httpStatus: res.status,
        checks: parsed.data.checks,
        error: normalizedError ?? `gws-ingest returned HTTP ${res.status} (${daemonStatus ?? "unhealthy"})`,
      };
    }

    return {
      status: "ok",
      latencyMs: Date.now() - start,
      httpStatus: res.status,
      checks: parsed.data.checks,
    };
  } catch (e) {
    return {
      status: "fail",
      latencyMs: Date.now() - start,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

const ErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/**
 * z.any() for health response: the rich union of ModuleResult subtypes returned
 * by check helpers would cause handler-type mismatch in @hono/zod-openapi if
 * described precisely. Explicit `200 as const` pins _status.
 */
const HealthSchema = z.any();

export const gsuiteHealthRouter = new OpenAPIHono<{ Bindings: Env }>();

gsuiteHealthRouter.openapi(createRoute({
  method: "get", path: "/",
  tags: ["Health"], summary: "Live binding health probe (ported gsuite hub)", operationId: "gsuiteHealthCheck",
  request: { query: z.object({ probe: z.string().optional() }) },
  responses: {
    200: { description: "Health status", content: { "application/json": { schema: HealthSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
}), async (c) => {
  const probe = c.req.query("probe") === "1";
  const [d1, kv, secrets, env, oauth, subscriptions, postgres_hyperdrive, gws_ingest_daemon] = await Promise.all([
    isolateProbe(() => checkD1(c.env)),
    // SESSIONS binding is the relevant KV for health checking
    isolateProbe(async () => {
      const start = Date.now();
      try {
        await c.env.SESSIONS.get("__health");
        return { status: "ok" as const, latencyMs: Date.now() - start };
      } catch (e) {
        return { status: "fail" as const, latencyMs: Date.now() - start, error: e instanceof Error ? e.message : String(e) };
      }
    }),
    isolateProbe(() => checkSecrets(c.env)),
    isolateProbe(() => checkEnvVars(c.env)),
    isolateProbe(() => checkGoogleOAuth(c.env, probe)),
    isolateProbe(() => checkWorkspaceSubscriptions(c.env)),
    isolateProbe(() => checkPostgresHyperdrive(c.env)),
    isolateProbe(() => checkGwsIngestDaemon(c.env)),
  ]);

  const modules = [d1, kv, secrets, env, oauth, subscriptions, postgres_hyperdrive, gws_ingest_daemon];
  const allOk = modules.every(r => r.status === "ok");
  const anyFail = modules.some(r => r.status === "fail");

  return c.json({
    status: allOk ? "ok" : anyFail ? "fail" : "degraded",
    timestamp: new Date().toISOString(),
    checks: { d1, kv, secrets, env, oauth, subscriptions, postgres_hyperdrive, gws_ingest_daemon },
  } as any, 200);
});
