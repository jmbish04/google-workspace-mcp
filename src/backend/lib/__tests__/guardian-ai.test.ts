import { describe, it, expect, vi, afterEach } from "vitest";

import { extractChatText, guardianRun, registerGuardianUsage } from "../guardian-ai";

describe("extractChatText", () => {
  it("reads OpenAI-compatible responses", () => {
    expect(extractChatText({ choices: [{ message: { content: "clean, professional" } }] })).toBe("clean, professional");
  });
  it("reads native Ollama /api/chat responses", () => {
    expect(extractChatText({ message: { content: "crowded header" } })).toBe("crowded header");
  });
  it("reads native Ollama /api/generate responses", () => {
    expect(extractChatText({ response: "playful style" })).toBe("playful style");
  });
  it("returns '' for an unrecognized shape", () => {
    expect(extractChatText({ nope: true })).toBe("");
  });
});

describe("guardianRun", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns null (never throws) when the token is absent", async () => {
    const env = {} as any; // no WORKER_API_KEY
    expect(await guardianRun(env, { provider: "ollama", model: "m", input: {} })).toBeNull();
  });

  it("returns null (never throws) when fetch rejects", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const env = { WORKER_API_KEY: "tok" } as any;
    expect(await guardianRun(env, { provider: "ollama", model: "m", input: {} })).toBeNull();
  });

  it("posts to /api/ai-router/run with a bearer token and returns the parsed result", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ body: { response: "ok" } }), { status: 200 }));
    const env = { WORKER_API_KEY: "tok" } as any;
    const out = await guardianRun(env, { provider: "ollama", model: "qwen3.5", input: { messages: [] } });
    expect(out?.body).toEqual({ response: "ok" });
    const [url, init] = spy.mock.calls[0];
    expect(String(url)).toContain("/api/ai-router/run");
    expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer tok" });
  });
});

describe("registerGuardianUsage", () => {
  afterEach(() => vi.restoreAllMocks());
  const usage = { provider: "workers-ai", model: "toMarkdown", costUsd: 0, taskDescription: "t" };

  it("records under this project through the binding, never workers.dev fetch", async () => {
    const publicFetch = vi.spyOn(globalThis, "fetch");
    const bound = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 200 }));
    const env = { WORKER_API_KEY: "tok", GUARDIAN_HTTP: { fetch: bound } } as any;
    expect(await registerGuardianUsage(env, usage)).toBe(true);
    const [url, init] = bound.mock.calls[0];
    expect(url).toContain("/api/guardian/usage/register");
    expect(init.headers).toMatchObject({ authorization: "Bearer tok" });
    expect(JSON.parse(String(init.body))).toEqual({ worker: "google-workspace-mcp", requests: 1, ...usage });
    expect(publicFetch).not.toHaveBeenCalled();
  });

  it("reports and logs a refused record instead of throwing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = {
      WORKER_API_KEY: "tok",
      GUARDIAN_HTTP: { fetch: async () => new Response("nope", { status: 401 }) },
    } as any;
    expect(await registerGuardianUsage(env, usage)).toBe(false);
    expect(await registerGuardianUsage({} as any, usage)).toBe(false);
    expect(String(log.mock.calls[0][1])).toContain("401");
    expect(log).toHaveBeenCalledTimes(2);
  });
});
