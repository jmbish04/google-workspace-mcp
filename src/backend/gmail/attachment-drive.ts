/**
 * @file gmail/attachment-drive.ts
 * @description Upload a Gmail message's (non-junk) attachments to the acting
 * account's Drive and extract their text, returning the compact attachment
 * objects the agent consumes.
 *
 * For each kept attachment: download the bytes, upload to the resolved thread
 * folder (or an explicit parent), compute a SHA-256 content hash, and extract
 * `doc_text` via the shared OCR/text pipeline (Cloudflare Markdown conversion
 * for documents, docling for images when configured; empty string for formats
 * we can't read on the edge).
 */
import { DriveService } from "@/backend/mcp/services/drive";
import type { GmailService } from "@/backend/mcp/services/gmail";
import { OFFICE_TO_GOOGLE, exportGoogleAsMarkdown } from "@/backend/drive/office-markdown";
import { tryToMarkdown } from "@/backend/lib/to-markdown";

import { keepableAttachments, type AttachmentPart } from "./attachments";
import { decodeAttachment, hashBytes } from "./attachment-store";
import { extractDirectText } from "./attachment-text";
import { ocrAttachment } from "./ocr-service";
import { resolveThreadFolder } from "./threads-folder";

/** The attachment object returned to the agent alongside email content. */
export interface DriveAttachment {
  /** gws.gmail_attachments.id when the registry knows this attachment: use it to attach notes. */
  id?: number;
  filename: string;
  driveId: string;
  driveUrl: string | null;
  mimetype: string;
  size: number;
  sha256_hash: string;
  /** Extracted text: PDF/image OCR, or Markdown for converted Office files. */
  doc_text: string;
  /** For Office attachments: the Google-native file created by conversion. */
  googleDriveId?: string;
  googleMimeType?: string;
}

/** Safe Drive file name (mirrors attachment-store's private helper). */
function safeName(s: string): string {
  return (s || "file").replace(/[^\w.-]+/g, "_").slice(0, 120);
}

/** Read the `Subject` header out of a raw Gmail message payload. */
export function subjectFromPayload(payload: unknown): string | null {
  const headers = (payload as { headers?: { name?: string; value?: string }[] } | null | undefined)?.headers;
  return headers?.find((h) => h?.name?.toLowerCase() === "subject")?.value ?? null;
}

/** Lowercase hex SHA-256 of the bytes (WebCrypto — available in Workers). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hard cap on attachments uploaded in a single call (subrequest budget). */
export const MAX_ATTACHMENTS_PER_CALL = 25;

export interface UploadOpts {
  messageId: string;
  /** The raw Gmail message `payload` (MIME tree with headers/parts). */
  payload: unknown;
  /** Thread subject — used to name the destination subfolder. */
  subject: string;
  /** Explicit destination folder; skips threads-root/subject resolution. */
  parentId?: string;
  /** Pre-resolved destination folder id (used to reuse one folder across a thread). */
  folderId?: string;
  gmail: GmailService;
  /**
   * Registry of attachments already uploaded. A hit skips the download, upload
   * and OCR, and does not use the per-call upload cap. `put` runs after each new
   * upload so the next call is a hit.
   */
  cache?: {
    get(part: AttachmentPart): DriveAttachment | undefined;
    put(part: AttachmentPart, uploaded: DriveAttachment): Promise<void>;
  };
}

/**
 * Upload a message's kept attachments to Drive and return their objects.
 * Returns `{ folderId, attachments }`; `folderId` is null when nothing needed a
 * folder (no keepable attachments, or every one was already in `opts.cache`).
 */
export async function uploadMessageAttachments(
  env: Env,
  ref: string,
  accountKey: string,
  opts: UploadOpts,
): Promise<{ folderId: string | null; attachments: DriveAttachment[] }> {
  const parts = keepableAttachments(opts.payload);
  if (!parts.length) return { folderId: null, attachments: [] };

  // Resolved on the first real upload, so a fully-cached message costs no Drive call.
  let folderId: string | null = opts.folderId ?? null;
  const drive = new DriveService(env, ref);
  const attachments: DriveAttachment[] = [];
  let uploads = 0;

  for (const part of parts) {
    const hit = opts.cache?.get(part);
    if (hit) {
      attachments.push(hit);
      continue;
    }
    if (uploads++ >= MAX_ATTACHMENTS_PER_CALL) break;
    folderId ??= await resolveThreadFolder(env, ref, accountKey, opts.subject, opts.parentId);
    const bytes = decodeAttachment((await opts.gmail.getAttachment(opts.messageId, part.attachmentId)).data);
    const name = safeName(part.filename || part.attachmentId);
    const [sha256, file] = await Promise.all([
      sha256Hex(bytes),
      drive.uploadBinary(name, part.mimeType, bytes, folderId),
    ]);

    let docText = "";
    let googleDriveId: string | undefined;
    let googleMimeType: string | undefined;
    const office = OFFICE_TO_GOOGLE[part.mimeType];
    try {
      if (office) {
        // Cloudflare's converter first: it returns every sheet of a workbook,
        // where Drive's CSV export returns only the first. The Google-native
        // copy is still made because callers use googleDriveId.
        docText = (await tryToMarkdown(env, { bytes, mimeType: part.mimeType, filename: part.filename })) ?? "";
        const converted = await drive.convertToGoogle(file.id, name, folderId);
        googleDriveId = converted.id;
        googleMimeType = converted.mimeType;
        docText ||= await exportGoogleAsMarkdown(drive, converted.id, office.kind);
      } else {
        // csv/txt/json decoded as UTF-8 and forwarded .eml re-parsed in-worker;
        // everything else goes to OCR, which dedups by MD5 against prior bytes.
        docText =
          extractDirectText(bytes, part.mimeType, part.filename) ??
          (await ocrAttachment(env, {
            bytes,
            mimeType: part.mimeType,
            hash: hashBytes(bytes),
            filename: part.filename || undefined,
          })) ??
          "";
      }
    } catch (err) {
      console.error(`[attachment-drive] text extract ${part.filename}:`, err instanceof Error ? err.message : err);
    }

    const uploaded: DriveAttachment = {
      filename: part.filename || name,
      driveId: file.id,
      driveUrl: file.webViewLink ?? null,
      mimetype: part.mimeType,
      size: part.size,
      sha256_hash: sha256,
      doc_text: docText,
      ...(googleDriveId ? { googleDriveId, googleMimeType } : {}),
    };
    await opts.cache?.put(part, uploaded);
    attachments.push(uploaded);
  }

  return { folderId, attachments };
}
