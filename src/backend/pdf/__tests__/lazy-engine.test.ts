import { expect, it, vi } from "vitest";

// pdfme at module scope pushed the Worker past Cloudflare's 1 s startup CPU
// limit (error 10021), so importing the service must not load it.
const loaded: string[] = [];
vi.mock("@pdfme/generator", async (original) => (loaded.push("generator"), await original()));
vi.mock("@pdfme/schemas", async (original) => (loaded.push("schemas"), await original()));

it("loads pdfme on the first render, not on import, and still renders a PDF", async () => {
  const { renderPdfBuffer } = await import("../service");
  expect(loaded).toEqual([]);

  const { BUILTIN_TEMPLATES } = await import("../templates/builtin");
  const t = BUILTIN_TEMPLATES[0];
  const { pdfBytes } = await renderPdfBuffer({ template: t.schema, inputs: t.sampleData } as never);
  expect(new TextDecoder().decode(pdfBytes.slice(0, 5))).toBe("%PDF-");
  expect(pdfBytes.byteLength).toBeGreaterThan(1000);
  expect([...loaded].sort()).toEqual(["generator", "schemas"]);
}, 30_000);
