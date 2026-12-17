/**
 * @file gmail/read-attachment.ts
 * @description Read ONE Gmail attachment as text/Markdown without writing
 * anything to Drive: csv/txt/json/eml decode in-worker, documents go through
 * Cloudflare Markdown conversion, and scans/images use OCR when configured.
 */
import type { GmailService } from "@/backend/mcp/services/gmail";

import { decodeAttachment, hashBytes } from "./attachment-store";
import { extractDirectText } from "./attachment-text";
import { extractAttachmentParts, junkReason, type AttachmentPart } from "./attachments";
import { ocrAttachment } from "./ocr-service";

/**
 * Choose the attachment a caller means.
 *
 * @param parts every attachment part in the message
 * @param want optional filename (case-insensitive) and/or partId
 * @returns the single matching part
 * @throws with the available filenames when zero or several parts match
 * @example pickAttachment(parts, { filename: "bid.pdf" })
 */
export function pickAttachment(
  parts: AttachmentPart[],
  want: { filename?: string; partId?: string },
): AttachmentPart {
  const named = want.filename !== undefined || want.partId !== undefined;
  // With no selector, signature images must not make a one-PDF email ambiguous.
  const hits = named
    ? parts.filter(
        (p) =>
          (want.partId === undefined || p.partId === want.partId) &&
          (want.filename === undefined || p.filename.toLowerCase() === want.filename.toLowerCase()),
      )
    : parts.filter((p) => junkReason(p) === null);
  if (hits.length === 1) return hits[0];
  const list = parts.map((p) => `${p.filename || "(no name)"} [partId ${p.partId}]`).join(", ") || "none";
  throw new Error(
    `${hits.length === 0 ? "No attachment matches" : `${hits.length} attachments match; pass partId to choose one`}. Attachments: ${list}.`,
  );
}

/**
 * Fetch one attachment and return its contents as text.
 *
 * @param env Worker env
 * @param gmail Gmail client for the acting account
 * @param opts message id plus an optional filename / partId selector
 * @returns attachment metadata and its text `content`
 * @throws when the selector is ambiguous or no text can be read from the file
 * @example await readAttachment(env, gmail, { messageId, filename: "bid.pdf" })
 */
export async function readAttachment(
  env: Env,
  gmail: GmailService,
  opts: { messageId: string; filename?: string; partId?: string },
): Promise<{ filename: string; partId: string | null; mimeType: string; size: number; content: string }> {
  const raw = (await gmail.getRawMessage(opts.messageId)) as { payload?: unknown };
  const part = pickAttachment(extractAttachmentParts(raw.payload, { includeInlineData: true }), opts);
  const bytes = decodeAttachment(
    part.data ?? (await gmail.getAttachment(opts.messageId, part.attachmentId)).data,
  );
  const content =
    extractDirectText(bytes, part.mimeType, part.filename) ??
    (await ocrAttachment(env, {
      bytes,
      mimeType: part.mimeType,
      hash: hashBytes(bytes),
      filename: part.filename || undefined,
    }));
  if (content === null) {
    throw new Error(
      `No text could be read from ${part.filename || "the attachment"} (${part.mimeType}). It is a scan, an image, a damaged file or an unsupported type.`,
    );
  }
  return {
    filename: part.filename,
    partId: part.partId ?? null,
    mimeType: part.mimeType,
    size: bytes.length,
    content,
  };
}
