/**
 * @fileoverview Both of the owner's Google accounts must open every Drive file
 * this Worker creates or touches, whichever Chrome profile a link opens in.
 *
 * Files are created in the PERSONAL account (the one with the storage) and the
 * Workspace account is added as `writer`. Rule: colby-ecosystem `AGENTS.md`,
 * "Google Drive: one account creates, both accounts can open".
 *
 * Only the missing one of these two accounts is ever added. A file that neither
 * account owns belongs to another person: it is reported, never shared. No
 * notification email is sent, and nothing here throws into the caller.
 *
 * Wired in three places: `mcp/googleClient.ts` and `google/core/client.ts` check
 * each file they create, and `mcp/tool-runner.ts` checks each file a tool touches.
 */
import { resolveAccount, WORKSPACE_EMAIL } from "@/backend/auth/provider";
import { extractGoogleId } from "@/backend/google/core/ids";
import { getAccessToken } from "@/backend/mcp/tokenProvider";

const FILES = "https://www.googleapis.com/drive/v3/files";
const FIELDS = "id,name,owners(emailAddress),capabilities(canShare),permissions(emailAddress)";
/** A file id. A My Drive or shared-drive root id is 19 characters, and a root is never shared. */
const ID = /^[\w-]{25,}$/;
const TIMEOUT_MS = 6_000;
/** Files checked per tool call; the rest are named in the report. */
export const MAX_FILES = 5;

/** `changed` = access was added. `problem` = somebody still has to act. Neither = both accounts already have it. */
export type AccessReport = { fileId: string; changed?: string; problem?: string };

type FileAccess = {
  name?: string;
  owners?: { emailAddress?: string }[];
  capabilities?: { canShare?: boolean };
  permissions?: { emailAddress?: string }[];
};
type View = { actor: string; file?: FileAccess; status?: number; error?: string };

/** [personal account that creates and owns, Workspace account that gets `writer`]. */
export function bothAccounts(env: Env): [string, string] {
  return [resolveAccount(env, "personal"), WORKSPACE_EMAIL];
}

export function driveSharingEnabled(env: Env): boolean {
  return (env.DRIVE_SHARE_BOTH ?? "").trim().toLowerCase() !== "off";
}

async function driveFetch(env: Env, actor: string, url: string, body?: unknown): Promise<Response> {
  const token = await getAccessToken(env, actor);
  return fetch(url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function view(env: Env, actor: string, fileId: string): Promise<View> {
  try {
    const q = new URLSearchParams({ fields: FIELDS, supportsAllDrives: "true" });
    const res = await driveFetch(env, actor, `${FILES}/${fileId}?${q}`);
    if (!res.ok) return { actor, status: res.status, error: `Drive ${res.status}` };
    return { actor, file: (await res.json()) as FileAccess };
  } catch (e) {
    return { actor, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Check one file and add the missing account as `writer`.
 *
 * @param created - the caller just created this id, so "not found" is a problem
 *   (an id that merely appeared in the arguments may not be a Drive file at all)
 * @returns a report, or `null` when both accounts already have access
 * @example
 * const report = await ensureBothAccounts(env, file.id, true);
 */
export async function ensureBothAccounts(
  env: Env,
  fileId: string,
  created = false,
): Promise<AccessReport | null> {
  if (!driveSharingEnabled(env) || !ID.test(fileId)) return null;
  const both = bothAccounts(env);
  const first = await view(env, both[0], fileId);
  const views = [first];
  const listed = new Set((first.file?.permissions ?? []).map((p) => p.emailAddress?.toLowerCase()));
  if (!both.every((e) => listed.has(e))) views.push(await view(env, both[1], fileId));

  const readable = views.filter((v) => v.file);
  if (!readable.length) {
    if (!created && views.every((v) => v.status === 404)) return null; // not a Drive file id
    return { fileId, problem: `Sharing not checked: ${views.map((v) => `${v.actor}: ${v.error}`).join("; ")}` };
  }

  const name = readable[0].file?.name ?? fileId;
  const owners = readable.flatMap((v) => v.file?.owners ?? []).map((o) => (o.emailAddress ?? "").toLowerCase());
  const have = new Set(owners);
  for (const v of readable) {
    for (const p of v.file?.permissions ?? []) have.add((p.emailAddress ?? "").toLowerCase());
    // Drive hides the list from an account that may not share, and that account just read the file.
    if (!v.file?.permissions) have.add(v.actor);
  }
  const missing = both.filter((e) => !have.has(e));
  if (!missing.length) return null;
  // An account that could not be asked is unknown, not missing. Only Drive's 403/404 is an answer.
  const unknown = views.find((v) => v.error && v.status !== 403 && v.status !== 404);
  if (unknown && !readable.some((v) => v.file?.permissions)) {
    return { fileId, problem: `Sharing not checked: ${unknown.actor}: ${unknown.error}` };
  }

  if (!both.some((e) => owners.includes(e))) {
    return {
      fileId,
      problem: `"${name}" belongs to ${owners[0] || "a shared drive"}; ${missing.join(", ")} has no direct access. Another person's file, so it was not shared.`,
    };
  }
  const sharer = readable.find((v) => v.file?.capabilities?.canShare);
  if (!sharer) return { fileId, problem: `"${name}": neither account may change its sharing. Missing: ${missing.join(", ")}.` };
  try {
    for (const emailAddress of missing) {
      const q = new URLSearchParams({ sendNotificationEmail: "false", supportsAllDrives: "true", fields: "id" });
      const res = await driveFetch(env, sharer.actor, `${FILES}/${fileId}/permissions?${q}`, {
        type: "user",
        role: "writer",
        emailAddress,
      });
      if (!res.ok) throw new Error(`Drive ${res.status}`);
    }
  } catch (e) {
    return { fileId, problem: `"${name}": sharing with ${missing.join(", ")} failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { fileId, changed: `Shared "${name}" with ${missing.join(", ")} (writer).` };
}

const CREATE_URL = new RegExp(
  "^https://(?:" +
    "www\\.googleapis\\.com/(?:upload/)?drive/v3/files(?:/[^/?]+/copy)?" +
    "|docs\\.googleapis\\.com/v1/documents" +
    "|sheets\\.googleapis\\.com/v4/spreadsheets" +
    "|slides\\.googleapis\\.com/v1/presentations" +
    "|forms\\.googleapis\\.com/v1/forms" +
    "|script\\.googleapis\\.com/v1/projects" +
    ")(?:\\?|$)",
);

/** The id a Google response carries for a file it just created, or `null` when the call created none. */
export function createdFileId(method: string | undefined, url: string, json: unknown): string | null {
  if ((method ?? "GET").toUpperCase() !== "POST" || !CREATE_URL.test(url)) return null;
  const j = (json ?? {}) as Record<string, unknown>;
  const id = j.id ?? j.documentId ?? j.spreadsheetId ?? j.presentationId ?? j.formId ?? j.scriptId;
  return typeof id === "string" ? id : null;
}

/** Share a just-created file. Called by both Google clients; a failure is logged, never thrown. */
export async function shareCreated(env: Env, method: string | undefined, url: string, json: unknown): Promise<void> {
  const id = createdFileId(method, url, json);
  if (!id) return;
  const report = await ensureBothAccounts(env, id, true);
  if (report?.problem) console.error("[drive-both-accounts]", report.fileId, report.problem);
}

const ID_KEYS = [
  "fileId", "documentId", "spreadsheetId", "presentationId", "formId", "folderId", "parentId",
  "parentFolderId", "targetFolderId", "fileIds", "driveFileId", "jsonDriveId", "exportDriveId",
];

/** Drive ids named by these top-level keys (bare ids or full URLs, single or array). */
export function driveIds(v: unknown): string[] {
  if (!v || typeof v !== "object" || Array.isArray(v)) return [];
  const o = v as Record<string, unknown>;
  const raw = ID_KEYS.flatMap((k) => o[k]).filter((x): x is string => typeof x === "string" && x !== "");
  return [...new Set(raw.map((x) => extractGoogleId(x)).filter((x) => ID.test(x)))];
}
