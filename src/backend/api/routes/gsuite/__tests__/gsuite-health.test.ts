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
import { healthRouter } from "../../health";
import {
  CHECK_LABELS,
  buildAgentPrompt,
  parseHealthReport,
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
    vi.useRealTimers();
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

  it("enforces a single shared 3,500ms deadline across /api/health 404 + /health fallback", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(new Response("Not Found", { status: 404 })), 2000);
          }),
      )
      .mockImplementationOnce(() => new Promise(() => {}));

    const env = makeBaseEnv({ GWS_INGEST: { fetch: fetchMock } });
    const promise = checkGwsIngestDaemon(env);

    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(1500);

    const result = await promise;
    expect(result.status).toBe("fail");
    expect(result.latencyMs).toBeLessThanOrEqual(3500);
    expect(result.error).toContain("timed out");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("enforces a 6,000ms deadline on hanging postgres_hyperdrive queries", async () => {
    vi.useFakeTimers();
    mocks.withPg.mockImplementationOnce(() => new Promise(() => {}));
    const env = makeBaseEnv();

    const promise = checkPostgresHyperdrive(env);
    await vi.advanceTimersByTimeAsync(6000);

    const result = await promise;
    expect(result.status).toBe("fail");
    expect(result.latencyMs).toBeLessThanOrEqual(6000);
    expect(result.error).toContain("timed out after 6000ms");
  });

  it("handles malformed daemon JSON and non-string error objects cleanly", async () => {
    const malformedEnv = makeBaseEnv({
      GWS_INGEST: {
        fetch: vi.fn().mockResolvedValue(new Response("not-json{{{", { status: 200 })),
      },
    });
    const malformedRes = await checkGwsIngestDaemon(malformedEnv);
    expect(malformedRes.status).toBe("fail");
    expect(malformedRes.error).toContain("invalid health payload");

    const objectErrEnv = makeBaseEnv({
      GWS_INGEST: {
        fetch: vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({ status: "fail", checks: {}, error: { code: "E_DB", detail: "down" } }),
            {
              status: 503,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
      },
    });
    const objectErrRes = await checkGwsIngestDaemon(objectErrEnv);
    expect(objectErrRes.status).toBe("fail");
    expect(objectErrRes.error).toBe('{"code":"E_DB","detail":"down"}');
  });

  it("rejects HTTP 200 {} empty payload from gws_ingest_daemon", async () => {
    const emptyEnv = makeBaseEnv({
      GWS_INGEST: {
        fetch: vi.fn().mockResolvedValue(
          new Response("{}", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      },
    });
    const res = await checkGwsIngestDaemon(emptyEnv);
    expect(res.status).toBe("fail");
    expect(res.error).toContain("invalid health payload");
  });
});

describe("Public POST /api/health/run sanitization", () => {
  beforeEach(() => {
    mocks.getDb.mockReturnValue({
      insert: () => ({ values: vi.fn().mockResolvedValue(undefined) }),
      select: () => ({
        from: () => ({
          where: () => Object.assign(Promise.resolve([]), { limit: () => Promise.resolve([]) }),
        }),
      }),
    });
    mocks.withPg.mockImplementation(async (_env, fn) => {
      const sql = vi.fn().mockResolvedValueOnce([{ db: "secret_prod_db", vector: "0.8.0" }]);
      return fn({}, sql);
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("does not expose internal DB names, pgvector versions, counts, or nested daemon checks", async () => {
    const env = makeBaseEnv({
      DB: {
        prepare: () => ({ first: vi.fn().mockResolvedValue({ ok: 1, n: 0 }) }),
      },
      AI: {},
      EMAIL_DRAFT_ROOM: {},
      GWS_INGEST: {
        fetch: vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              status: "fail",
              error: "http://192.168.1.234:8765 refused",
              checks: { postgres: { ok: false, host: "192.168.1.50" } },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          ),
        ),
      },
    });

    const res = await healthRouter.request("/run", { method: "POST" }, env);
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).not.toContain("secret_prod_db");
    expect(bodyText).not.toContain("0.8.0");
    expect(bodyText).not.toContain("192.168.1.234");
    expect(bodyText).not.toContain("192.168.1.50");
  });

  it("sanitizes historical pre-patch persisted rows on GET /api/health and GET /api/health/latest", async () => {
    const legacyRun = {
      id: "run-legacy",
      status: "unhealthy",
      trigger: "manual",
      durationMs: 120,
      createdAt: "2026-12-14T00:00:00.000Z",
      metadata: { checkCount: 2 },
    };
    const legacyResults = [
      {
        id: "r1",
        runId: "run-legacy",
        category: "database",
        name: "postgres_hyperdrive",
        status: "ok",
        message: "Connected to secret_prod_db via Hyperdrive; pgvector 0.8.0",
        details: { database: "secret_prod_db", pgvector: "0.8.0", counts: { drive_files: 99 } },
        durationMs: 42,
        aiSuggestion: null,
        timestamp: "2026-12-14T00:00:00.000Z",
      },
      {
        id: "r2",
        runId: "run-legacy",
        category: "binding",
        name: "gws_ingest_daemon",
        status: "fail",
        message: "connect ECONNREFUSED 192.168.1.234:8765",
        details: { httpStatus: 503, checks: { postgres: { ok: false, host: "192.168.1.50" } } },
        durationMs: 15,
        aiSuggestion: null,
        timestamp: "2026-12-14T00:00:00.000Z",
      },
    ];

    mocks.getDb.mockReturnValue({
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => Promise.resolve([legacyRun]),
            }),
            then: undefined,
          }),
        }),
      }),
    });
    // Second select() call returns legacyResults from .where(...)
    let selectCount = 0;
    mocks.getDb.mockReturnValue({
      select: () => ({
        from: () => ({
          where: () => {
            selectCount += 1;
            if (selectCount % 2 === 1) {
              return { orderBy: () => ({ limit: () => Promise.resolve([legacyRun]) }) };
            }
            return Promise.resolve(legacyResults);
          },
        }),
      }),
    });

    const env = makeBaseEnv();
    for (const path of ["/", "/latest"]) {
      const res = await healthRouter.request(path, { method: "GET" }, env);
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      expect(bodyText).not.toContain("secret_prod_db");
      expect(bodyText).not.toContain("0.8.0");
      expect(bodyText).not.toContain("192.168.1.234");
      expect(bodyText).not.toContain("192.168.1.50");
      expect(bodyText).toContain("Postgres reachable via Hyperdrive; pgvector enabled");
      expect(bodyText).toContain("gws-ingest daemon unreachable via VPC");
    }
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

  it("normalizes non-string error objects and rejects malformed HealthPanel payloads", () => {
    const normalized = parseHealthReport({
      status: "weird_status",
      timestamp: "2026-12-14T00:00:00.000Z",
      checks: {
        gws_ingest_daemon: {
          status: "fail",
          error: { reason: "timeout" },
        },
      },
    });
    expect(normalized.status).toBe("fail");
    expect(normalized.checks.gws_ingest_daemon.error).toBe('{"reason":"timeout"}');
    expect(() => parseHealthReport("not-an-object")).toThrow("Malformed health report payload");
  });
});
