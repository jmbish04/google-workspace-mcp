import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  checkD1: vi.fn(),
  checkSecrets: vi.fn(),
  checkEnvVars: vi.fn(),
  countLiveSubscriptions: vi.fn(),
  keepaliveGoogleTokens: vi.fn(),
  getDb: vi.fn(),
  withPg: vi.fn(),
}));

vi.mock("@/backend/db/health", () => ({ checkD1: mocks.checkD1 }));
vi.mock("@/backend/utils/health", () => ({
  checkSecrets: mocks.checkSecrets,
  checkEnvVars: mocks.checkEnvVars,
}));
vi.mock("@/backend/workspace-events/subscription-manager", () => ({
  countLiveSubscriptions: mocks.countLiveSubscriptions,
}));
vi.mock("@/backend/auth/oauth-keepalive", () => ({
  keepaliveGoogleTokens: mocks.keepaliveGoogleTokens,
}));
vi.mock("@/backend/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/backend/db/postgres", () => ({ withPg: mocks.withPg }));

import {
  checkGwsIngestDaemon,
  checkPostgresHyperdrive,
  gsuiteHealthRouter,
} from "../gsuite-health";
import {
  CHECK_LABELS,
  buildAgentPrompt,
  type HealthReport,
} from "@/components/gsuite-agents/HealthPanel";
import { formatCount, formatLatency } from "@/lib/format";

function makeBaseEnv(overrides: Partial<Record<string, unknown>> = {}): Env {
  return {
    SESSIONS: { get: vi.fn().mockResolvedValue(null) },
    HYPERDRIVE: { connectionString: "postgres://local/test" },
    GWS_INGEST: {
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "ok",
            checks: {
              postgres: { ok: true },
              guardian_embeddings: { ok: true, dims: 1024 },
              worker: { ok: true, status: 200 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    },
    ...overrides,
  } as unknown as Env;
}

describe("GET /api/gsuite-health VPC & Hyperdrive isolation", () => {
  beforeEach(() => {
    mocks.checkD1.mockResolvedValue({ status: "ok", latencyMs: 3 });
    mocks.checkSecrets.mockResolvedValue({ status: "ok", latencyMs: 2 });
    mocks.checkEnvVars.mockResolvedValue({ status: "ok", latencyMs: 1 });
    mocks.countLiveSubscriptions.mockResolvedValue([
      { verified: 2, assumedLive: 0, abandoned: 0, unverified: 0, unconfirmable: 0 },
    ]);
    mocks.getDb.mockReturnValue({
      select: () => ({
        from: () => Promise.resolve([{ email: "jmbish04@gmail.com", status: "active", scopesJson: [] }]),
      }),
    });
    mocks.withPg.mockImplementation(async (_env, fn) => {
      const sql = vi
        .fn()
        .mockResolvedValueOnce([{ db: "postgres", vector: "0.8.0" }])
        .mockResolvedValueOnce([
          { drive_files: 1234, file_contents: 5678, gmail_messages: 9012, ingest_jobs: 42 },
        ]);
      return fn({}, sql);
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("returns ok with live postgres_hyperdrive counts and gws_ingest_daemon checks", async () => {
    const env = makeBaseEnv();
    const res = await gsuiteHealthRouter.request("/", {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthReport;
    expect(body.status).toBe("ok");
    expect(body.checks.postgres_hyperdrive.status).toBe("ok");
    expect(body.checks.postgres_hyperdrive.counts).toEqual({
      drive_files: 1234,
      file_contents: 5678,
      gmail_messages: 9012,
      ingest_jobs: 42,
    });
    expect(body.checks.gws_ingest_daemon.status).toBe("ok");
    expect(body.checks.gws_ingest_daemon.httpStatus).toBe(200);
  });

  it("isolates a dead/timed-out LXC 156 gws_ingest_daemon without crashing sibling checks with 500", async () => {
    const abortErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const env = makeBaseEnv({
      GWS_INGEST: {
        fetch: vi.fn().mockRejectedValue(abortErr),
      },
    });

    const res = await gsuiteHealthRouter.request("/", {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthReport;
    expect(body.status).toBe("fail");
    expect(body.checks.gws_ingest_daemon.status).toBe("fail");
    expect(body.checks.gws_ingest_daemon.error).toContain("aborted");
    // Sibling checks stay healthy
    expect(body.checks.d1.status).toBe("ok");
    expect(body.checks.kv.status).toBe("ok");
    expect(body.checks.postgres_hyperdrive.status).toBe("ok");
  });

  it("marks gws_ingest_daemon as fail when LXC 156 returns HTTP 503", async () => {
    const env = makeBaseEnv({
      GWS_INGEST: {
        fetch: vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ status: "fail", checks: { postgres: { ok: false } } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          }),
        ),
      },
    });

    const result = await checkGwsIngestDaemon(env);
    expect(result.status).toBe("fail");
    expect(result.httpStatus).toBe(503);
  });

  it("falls back from /api/health (404) to /health (200) on GWS_INGEST", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "ok", checks: { postgres: { ok: true } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const env = makeBaseEnv({ GWS_INGEST: { fetch: fetchMock } });

    const result = await checkGwsIngestDaemon(env);
    expect(result.status).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://192.168.1.234:8765/api/health");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://192.168.1.234:8765/health");
  });

  it("isolates postgres_hyperdrive failures without crashing sibling checks", async () => {
    mocks.withPg.mockRejectedValueOnce(new Error("connect ECONNREFUSED 192.168.1.50:5432"));
    const env = makeBaseEnv();

    const res = await gsuiteHealthRouter.request("/", {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthReport;
    expect(body.status).toBe("fail");
    expect(body.checks.postgres_hyperdrive.status).toBe("fail");
    expect(body.checks.postgres_hyperdrive.error).toContain("ECONNREFUSED");
    expect(body.checks.gws_ingest_daemon.status).toBe("ok");
    expect(body.checks.d1.status).toBe("ok");
  });

  it("reports fail when HYPERDRIVE is unbound", async () => {
    const env = makeBaseEnv({ HYPERDRIVE: undefined });
    const result = await checkPostgresHyperdrive(env);
    expect(result.status).toBe("fail");
    expect(result.error).toContain("HYPERDRIVE");
  });
});

describe("HealthPanel formatting and labels", () => {
  it("formats counts and latencies with Intl.NumberFormat grouping", () => {
    expect(formatCount(1234567)).toBe("1,234,567");
    expect(formatCount(0)).toBe("0");
    expect(formatCount(undefined)).toBe("—");
    expect(formatLatency(1240)).toBe("1,240 ms");
    expect(formatLatency(null)).toBe("—");
  });

  it("defines human labels for all subsystem probes including VPC and Hyperdrive", () => {
    expect(CHECK_LABELS.d1).toBe("D1 Database");
    expect(CHECK_LABELS.postgres_hyperdrive).toBe("Postgres (Hyperdrive)");
    expect(CHECK_LABELS.gws_ingest_daemon).toBe("gws-ingest Daemon (LXC 156)");
  });

  it("includes postgres_hyperdrive and gws_ingest_daemon guidance in buildAgentPrompt", () => {
    const prompt = buildAgentPrompt({
      status: "fail",
      timestamp: "2026-12-14T00:00:00.000Z",
      checks: {
        postgres_hyperdrive: { status: "ok", latencyMs: 12 },
        gws_ingest_daemon: { status: "fail", latencyMs: 3500, error: "timed out" },
      },
    });
    expect(prompt).toContain("postgres_hyperdrive");
    expect(prompt).toContain("gws_ingest_daemon");
    expect(prompt).toContain("74451ffa-0481-4f01-8fbc-9149214c714e");
  });
});
