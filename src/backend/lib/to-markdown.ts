/**
 * @file lib/to-markdown.ts
 * @description Convert PDF, Office, OpenDocument and Apple Numbers bytes to
 * Markdown with Cloudflare's `env.AI.toMarkdown` service, so file contents reach
 * the model as text. Docs:
 * https://developers.cloudflare.com/workers-ai/features/markdown-conversion/
 *
 * Images are left out on purpose: Cloudflare runs two Workers AI models per
 * image, which costs neurons. The document formats below are free.
 *
 * Every conversion is recorded in core-guardian (provider `workers-ai`, model
 * `toMarkdown`, `account:paid`), because `env.AI` bypasses its metering.
 *
 * Measured live 2026-12-17: PowerPoint works although the docs table omits it
 * (the `/supported` endpoint lists it), every sheet of a workbook is returned,
 * and a scanned PDF comes back as "success" holding only page headings.
 */
import { truncateText } from "@/backend/gmail/attachment-text";
import { registerGuardianUsage } from "@/backend/lib/guardian-ai";

/** Extension → MIME type for every document format we send to the converter. */
const CONVERTIBLE: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroenabled.12",
  xlsb: "application/vnd.ms-excel.sheet.binary.macroenabled.12",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  numbers: "application/vnd.apple.numbers",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppsx: "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  potx: "application/vnd.openxmlformats-officedocument.presentationml.template",
  pptm: "application/vnd.ms-powerpoint.presentation.macroenabled.12",
  ppsm: "application/vnd.ms-powerpoint.slideshow.macroenabled.12",
  odp: "application/vnd.oasis.opendocument.presentation",
  otp: "application/vnd.oasis.opendocument.presentation-template",
};
const CONVERTIBLE_MIMES = new Set(Object.values(CONVERTIBLE));

/**
 * The MIME type to convert a file as, or null when it is not a convertible document.
 *
 * @param mimeType declared MIME type
 * @param filename used only when the declared type is missing or octet-stream
 * @returns the canonical MIME type, or null
 * @example convertibleMime("application/octet-stream", "bid.pdf") // "application/pdf"
 */
export function convertibleMime(mimeType: string, filename = ""): string | null {
  const m = mimeType.toLowerCase().split(";")[0].trim();
  if (CONVERTIBLE_MIMES.has(m)) return m;
  if (m !== "" && m !== "application/octet-stream") return null;
  const ext = /\.([a-z]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? "";
  return CONVERTIBLE[ext] ?? null;
}

/** True when a converted PDF holds only the converter's own headings (a scan). */
function isBlankPdf(markdown: string, name: string): boolean {
  return markdown
    .split("\n")
    .map((l) => l.trim())
    .every((l) => l === "" || l === `# ${name}` || l === "## Contents" || /^### Page \d+$/.test(l));
}

/**
 * Convert document bytes to Markdown.
 *
 * @param env Worker env (uses the `AI` binding)
 * @param file bytes, declared MIME type and filename
 * @returns Markdown, or null when the type is not convertible or the document
 *   has no text layer (a scanned PDF)
 * @throws when Cloudflare reports a conversion error (corrupt or encrypted file)
 * @example await toMarkdown(env, { bytes, mimeType: "application/pdf", filename: "bid.pdf" })
 */
export async function toMarkdown(
  env: Env,
  file: { bytes: Uint8Array; mimeType: string; filename?: string },
): Promise<string | null> {
  const type = convertibleMime(file.mimeType, file.filename);
  if (!type) return null;
  const name = file.filename || "attachment";
  const blob = new Blob([file.bytes as unknown as BlobPart], { type });
  // ai-guard-allow direct-ai-call: document conversion runs no model and bills no neurons; core-guardian has no route for it, so usage is registered below
  const result = await env.AI.toMarkdown({ name, blob }, { conversionOptions: { pdf: { metadata: false } } });
  // Awaited, so the record is sent before the request can end. The AI binding
  // always runs on this Worker's own account, which is the paid one.
  await registerGuardianUsage(env, {
    provider: "workers-ai",
    model: "toMarkdown",
    tokensOut: result.format === "error" ? 0 : result.tokens,
    costUsd: 0,
    taskDescription: `toMarkdown ${type} ${result.format === "error" ? "error" : "ok"} account:paid`,
  });
  if (result.format === "error") throw new Error(`Could not convert ${name} to Markdown: ${result.error}`);
  if (!result.data.trim() || (type === CONVERTIBLE.pdf && isBlankPdf(result.data, name))) return null;
  return truncateText(result.data);
}

/**
 * {@link toMarkdown} for callers that have another extractor to fall back to:
 * logs a failure and returns null instead of throwing.
 *
 * @param env Worker env
 * @param file bytes, declared MIME type and filename
 * @returns Markdown, or null when nothing could be extracted
 * @example (await tryToMarkdown(env, file)) ?? (await otherExtractor(file))
 */
export async function tryToMarkdown(
  env: Env,
  file: { bytes: Uint8Array; mimeType: string; filename?: string },
): Promise<string | null> {
  try {
    return await toMarkdown(env, file);
  } catch (err) {
    console.error("[to-markdown]", err instanceof Error ? err.message : err);
    return null;
  }
}
