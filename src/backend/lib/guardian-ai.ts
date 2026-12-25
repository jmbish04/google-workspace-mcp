/**
 * @file lib/guardian-ai.ts
 * @description Self-contained client for core-guardian's metered AI router
 * (https://core-guardian.hacolby.workers.dev). One job: take a provider + model +
 * OpenAI-compatible `input` and POST it to `/api/ai-router/run`, returning the
 * provider's response. Auth is the Secret Store binding WORKER_API_KEY; identity
 * (project / base URL) comes from the optional `GUARDIAN` env var.
 *
 * Every call is best-effort: token read, config parse, fetch, and JSON parse are
 * all guarded, so this NEVER throws — it returns null on any failure and the
 * caller degrades gracefully. This is the ONLY place that knows how to reach
 * Guardian; feature modules (e.g. vision-critique) import `guardianRun` and stay
 * free of transport/auth details.
 */
import { getSecret, getWorkerApiKey } from "@/backend/utils/secrets";

const DEFAULT_BASE_URL = "https://core-guardian.hacolby.workers.dev";
const DEFAULT_PROJECT = "google-workspace-mcp";

export type Importance = "low" | "medium" | "high";

export interface GuardianRunInput {
  provider: string;
  model: string;
  /** Provider payload — OpenAI-compatible, e.g. `{ messages: [...] }`. */
  input: unknown;
  importance?: Importance;
  mode?:
    | "gateway"
    | "gateway-custom"
    | "provider-sdk-gateway"
    | "openai-compat"
    | "native"
    | "gemini-native";
}

/** core-guardian `/api/ai-router/run` result. `body` is the raw provider response. */
export interface GuardianRunResult {
  request_uuid?: string;
  status?: number;
  provider?: string;
  model?: string;
  cost_usd?: number;
  body?: unknown;
}

interface GuardianConfig {
  project?: string;
  baseUrl?: string;
}

function guardianConfig(env: Env): GuardianConfig {
  const raw = (env as unknown as Record<string, unknown>).GUARDIAN;
  if (!raw) return {};
  try {
    return (typeof raw === "string" ? JSON.parse(raw) : raw) as GuardianConfig;
  } catch {
    return {};
  }
}

/**
 * Route one AI call through core-guardian. Returns the parsed result, or null if
 * Guardian is unreachable / unauthenticated / the call fails. Never throws.
 */
export async function guardianRun(
  env: Env,
  run: GuardianRunInput,
): Promise<GuardianRunResult | null> {
  try {
    const token =
      (await getSecret(env, "AI_GATEWAY_TOKEN")) ??
      (await getSecret(env, "CLOUDFLARE_AI_GATEWAY_TOKEN")) ??
      (await getWorkerApiKey(env));
    if (!token) return null;
    const cfg = guardianConfig(env);
    const baseUrl = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");

    const res = await fetch(`${baseUrl}/api/ai-router/run`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        project: cfg.project ?? DEFAULT_PROJECT,
        importance: run.importance ?? "low",
        provider: run.provider,
        model: run.model,
        mode: run.mode,
        stream: false,
        input: run.input,
      }),
    });
    if (!res.ok) return null;
    return (await res.json()) as GuardianRunResult;
  } catch {
    return null;
  }
}

/** Pull assistant text out of an OpenAI-compat OR native-Ollama chat response body. */
export function extractChatText(body: unknown): string {
  const b = body as any;
  return (
    b?.choices?.[0]?.message?.content ?? // openai-compat
    b?.message?.content ?? // native ollama /api/chat
    b?.response ?? // native ollama /api/generate
    (typeof b === "string" ? b : "")
  );
}

export interface GuardianUsage {
  provider: string;
  model: string;
  tokensOut?: number;
  costUsd: number;
  /** Shown in core-guardian's trace log. Never put file names or user data here. */
  taskDescription: string;
}

/**
 * Record AI usage that did not run through core-guardian, under this Worker's
 * project. Uses the GUARDIAN_HTTP service binding: a workers.dev fetch between
 * two Workers on one account fails with Cloudflare error 1042. Best-effort:
 * a failure is logged and never thrown, so it cannot break the caller's work.
 *
 * @param env Worker env
 * @param usage provider, model, tokens, cost and a description
 * @returns true when core-guardian accepted the record
 * @example await registerGuardianUsage(env, { provider: "workers-ai", model: "toMarkdown", costUsd: 0, taskDescription: "…" })
 */
export async function registerGuardianUsage(env: Env, usage: GuardianUsage): Promise<boolean> {
  try {
    const guardian = (env as unknown as { GUARDIAN_HTTP?: { fetch: typeof fetch } }).GUARDIAN_HTTP;
    if (!guardian) throw new Error("GUARDIAN_HTTP binding is missing");
    const token = await getWorkerApiKey(env);
    if (!token) throw new Error("WORKER_API_KEY is missing");
    const res = await guardian.fetch(`${DEFAULT_BASE_URL}/api/guardian/usage/register`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ worker: guardianConfig(env).project ?? DEFAULT_PROJECT, requests: 1, ...usage }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return true;
  } catch (err) {
    console.error("[guardian] usage not recorded:", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * {@link registerGuardianUsage} in the background, so a slow core-guardian never
 * delays the caller. The runtime keeps the request alive until the record is sent.
 * Outside workerd (tests) there is no `waitUntil`, so it waits instead.
 *
 * @param env Worker env
 * @param usage provider, model, tokens, cost and a description
 * @example await recordGuardianUsageInBackground(env, usage)
 */
export async function recordGuardianUsageInBackground(env: Env, usage: GuardianUsage): Promise<void> {
  const sending = registerGuardianUsage(env, usage); // never rejects
  try {
    const { waitUntil } = await import("cloudflare:workers");
    waitUntil(sending);
  } catch {
    await sending;
  }
}
