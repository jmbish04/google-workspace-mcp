import { describe, expect, it, vi } from "vitest";

import { convertibleMime, toMarkdown, tryToMarkdown } from "../to-markdown";

const envWith = (result: unknown) => {
  const spy = vi.fn(async (_doc: { name: string; blob: Blob }, _opts?: unknown) => result);
  return { env: { AI: { toMarkdown: spy } } as unknown as Env, spy };
};
const pdf = { bytes: new Uint8Array([1, 2]), mimeType: "application/pdf", filename: "a.pdf" };

describe("convertibleMime", () => {
  it("trusts the extension only for untyped files, and never sends images", () => {
    expect(convertibleMime("Application/PDF; name=x")).toBe("application/pdf");
    expect(convertibleMime("application/octet-stream", "Bid.XLSX")).toContain("spreadsheetml");
    expect(convertibleMime("text/plain", "notes.pdf")).toBeNull();
    expect(convertibleMime("image/png", "a.png")).toBeNull();
    expect(convertibleMime("application/octet-stream", "a.png")).toBeNull();
  });
});

describe("toMarkdown", () => {
  it("sends the inferred type and returns the markdown", async () => {
    const { env, spy } = envWith({ format: "markdown", data: "# a.pdf\n## Contents\n### Page 1\nTotal 4521\n" });
    const out = await toMarkdown(env, { ...pdf, mimeType: "application/octet-stream" });
    expect(out).toContain("Total 4521");
    expect(spy.mock.calls[0][0].blob.type).toBe("application/pdf");
    expect(spy.mock.calls[0][0].blob.size).toBe(2);
  });

  it("treats a scan (headings only, reported as success) as no text", async () => {
    // Exact live response for an image-only PDF, 2026-12-17.
    const { env } = envWith({ format: "markdown", data: "# a.pdf\n## Contents\n### Page 1\n\n\n" });
    expect(await toMarkdown(env, pdf)).toBeNull();
  });

  it("surfaces a conversion error, and the try variant turns it into null", async () => {
    const { env } = envWith({ format: "error", error: "Invalid PDF structure." });
    await expect(toMarkdown(env, pdf)).rejects.toThrow("Invalid PDF structure.");
    expect(await tryToMarkdown(env, pdf)).toBeNull();
  });

  it("never calls the converter for an image", async () => {
    const { env, spy } = envWith({ format: "markdown", data: "a cat" });
    expect(await toMarkdown(env, { ...pdf, mimeType: "image/png", filename: "a.png" })).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("records each conversion in core-guardian, failed ones too, without the file name", async () => {
    const sent: any[] = [];
    const run = async (result: unknown) => {
      const { env } = envWith(result);
      Object.assign(env, {
        WORKER_API_KEY: "tok",
        GUARDIAN_HTTP: { fetch: async (_u: string, i: RequestInit) => (sent.push(JSON.parse(String(i.body))), new Response("{}")) },
      });
      await tryToMarkdown(env, { ...pdf, filename: "private-name.pdf" });
    };
    await run({ format: "markdown", data: "Total", tokens: 28 });
    await run({ format: "error", error: "bad" });
    expect(sent).toMatchObject([
      { worker: "google-workspace-mcp", provider: "workers-ai", model: "toMarkdown", tokensOut: 28, costUsd: 0, taskDescription: "toMarkdown application/pdf ok account:paid" },
      { tokensOut: 0, taskDescription: "toMarkdown application/pdf error account:paid" },
    ]);
    expect(JSON.stringify(sent)).not.toContain("private-name");
  });

  it("still returns the text when core-guardian is down", async () => {
    const { env } = envWith({ format: "markdown", data: "Total", tokens: 1 });
    Object.assign(env, { WORKER_API_KEY: "tok", GUARDIAN_HTTP: { fetch: async () => Promise.reject(new Error("down")) } });
    expect(await toMarkdown(env, pdf)).toBe("Total");
  });
});
