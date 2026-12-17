import { expect, it, vi } from "vitest";

const pending: Promise<unknown>[] = [];
vi.mock("cloudflare:workers", () => ({ waitUntil: (p: Promise<unknown>) => void pending.push(p) }));

import { toMarkdown } from "../to-markdown";

it("returns the text while core-guardian is still answering, and keeps the record alive", async () => {
  let answer: (r: Response) => void = () => {};
  const env = {
    WORKER_API_KEY: "tok",
    AI: { toMarkdown: async () => ({ format: "markdown", data: "Total", tokens: 1 }) },
    GUARDIAN_HTTP: { fetch: () => new Promise<Response>((r) => (answer = r)) },
  } as unknown as Env;
  const text = await toMarkdown(env, { bytes: new Uint8Array([1]), mimeType: "application/pdf", filename: "a.pdf" });
  expect(text).toBe("Total");
  expect(pending).toHaveLength(1);
  answer(new Response("{}"));
  expect(await pending[0]).toBe(true);
}, 2000);
