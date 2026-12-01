/**
 * @file mcp/tool-runner.ts
 * @description The single chokepoint every MCP tool invocation flows through
 * (both the `/mcp` JSON-RPC dispatch and the code-mode `callTool` RPC). It layers
 * four cross-cutting behaviours onto a raw `tool.run`:
 *
 *  1. Input sanitization — repair mojibake / HTML-entity slop on content fields
 *     (see {@link sanitizeArgs}).
 *  2. Primary execution — the tool's own logic.
 *  3. Mandatory cross-account shadow search — for read-only tools, re-run the
 *     same read in every OTHER registered account and attach an `_shadowSearch`
 *     FYI so the model can self-correct when it targeted the wrong account.
 *
 *  4. Drive access — a create runs in the personal account, and every Drive file
 *     the call touched ends up open to both accounts (see drive/both-accounts.ts).
 *     Anything changed or still missing is reported as `_driveAccess`.
 *
 * Shadow search must never break or slow the primary result into failure: every
 * shadow branch is wrapped so its errors become informational, not fatal.
 */
import { bothAccounts, driveIds, driveSharingEnabled, ensureBothAccounts, MAX_FILES, type AccessReport } from "@/backend/drive/both-accounts";
import { acct } from "./tool-common";
import { SHADOW_TOOLS, type ToolCtx, type ToolDef, type ToolAsset } from "./tools";
import { sanitizeArgs } from "./text-sanitize";
import { listCaptureAccounts, accountEmailFor } from "@/backend/gmail/sync-service";

/** Per-account outcome of a shadow read. */
type ShadowHit = { account: string; hit: boolean; count?: number; error?: string };

/** FYI block attached to a read tool's result describing hits in other accounts. */
type ShadowSearch = {
  note: string;
  targetAccount: string;
  otherAccounts: ShadowHit[];
};

/** Cap on how many other accounts a single call will shadow (latency / subrequest budget). */
const MAX_SHADOW_ACCOUNTS = 5;

/**
 * Reduce a shadow tool result to a hit summary. Heuristic: the first array-valued
 * property is the result set (files/messages/permissions/events/…); a plain object
 * with no array is a successful single lookup (a "hit").
 */
function summarize(result: unknown): { hit: boolean; count?: number } {
  if (Array.isArray(result)) return { hit: result.length > 0, count: result.length };
  if (result && typeof result === "object") {
    for (const v of Object.values(result as Record<string, unknown>)) {
      if (Array.isArray(v)) return { hit: v.length > 0, count: v.length };
    }
    return { hit: true };
  }
  return { hit: result != null };
}

/** Attach the shadow FYI without clobbering the primary result's own shape. */
function withShadow(result: unknown, shadow: ShadowSearch): unknown {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return { ...(result as Record<string, unknown>), _shadowSearch: shadow };
  }
  return { result, _shadowSearch: shadow };
}

/** Run the same read in each other account and summarize. Errors → informational entries. */
async function computeShadow(
  tool: ToolDef,
  ctx: ToolCtx,
  args: Record<string, unknown>,
): Promise<ShadowSearch | null> {
  const targetEmail = await accountEmailFor(ctx.env, acct(ctx.sub, args));
  const accounts = await listCaptureAccounts(ctx.env);
  const others = accounts.filter((x) => x.email !== targetEmail).slice(0, MAX_SHADOW_ACCOUNTS);
  if (others.length === 0) return null;

  const otherAccounts = await Promise.all(
    others.map(async (o): Promise<ShadowHit> => {
      try {
        // Re-target by email via as_user; call tool.run directly so we don't
        // recurse back through the runner (no nested shadow, no asset logging).
        const { result } = await tool.run(ctx, { ...args, as_user: o.email });
        return { account: o.email, ...summarize(result) };
      } catch (e) {
        return { account: o.email, hit: false, error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );

  const withHits = otherAccounts.filter((o) => o.hit).map((o) => o.account);
  const note =
    `Mandatory cross-account check: the same read was run in ${others.length} other registered ` +
    `account(s) besides ${targetEmail}. ` +
    (withHits.length
      ? `Hits also found in: ${withHits.join(", ")}. If your target account returned nothing, you may have queried the wrong account.`
      : `No hits in the other account(s).`);

  return { note, targetAccount: targetEmail, otherAccounts };
}

/** True unless GWS_SHADOW_SEARCH is explicitly turned off. */
function shadowEnabled(env: Env): boolean {
  const v = (env as unknown as { GWS_SHADOW_SEARCH?: string }).GWS_SHADOW_SEARCH;
  return (v ?? "").trim().toLowerCase() !== "off";
}

/** Tools whose whole job is a new Drive file, so the acting account becomes its owner. */
export const CREATE_TOOLS = new Set([
  "create_file", "copy_file", "drive_create_folder", "drive_upload_file", "docs_create",
  "gmail_draft_doc", "docs_create_from_markdown", "office_to_google", "instantiate_from_template",
  "sheets_create", "slides_create", "slides_create_from_markdown", "forms_create",
  "appsscript_create_project", "create_scratch_doc", "create_scratch_sheet", "create_scratch_slides",
]);

/** Trashing needs no access check; the others name ids that are not Drive files. */
const NO_ACCESS_CHECK = /^(trash_file|code_mode_|calendar_|people_|accounts_|document_|pdf_template)/;
const DRIVE_ASSETS = new Set(["drive", "doc", "sheet", "slide", "form", "script"]);

/**
 * Point a create at the personal account when it would run in the Workspace one.
 * The source or destination it names is opened to both accounts first, or the
 * personal account could not reach it. Any other account is left alone.
 */
async function retargetCreate(tool: ToolDef, ctx: ToolCtx, args: Record<string, unknown>): Promise<AccessReport[]> {
  if (!CREATE_TOOLS.has(tool.name) || !driveSharingEnabled(ctx.env)) return [];
  const [owner, workspace] = bothAccounts(ctx.env);
  if ((await accountEmailFor(ctx.env, acct(ctx.sub, args))) !== workspace) return [];
  const reports = await Promise.all(driveIds(args).slice(0, MAX_FILES).map((id) => ensureBothAccounts(ctx.env, id)));
  const blocked = reports.find((r) => r?.problem);
  if (blocked) {
    // e.g. a copy of another person's file that only the Workspace account can open.
    return [{ fileId: blocked.fileId, problem: `Created in ${workspace}, not ${owner}: ${blocked.problem}` }];
  }
  args.as_user = owner;
  return [
    { fileId: "", changed: `Created in ${owner}, not ${workspace}: Drive files are always created there.` },
    ...reports.filter((r): r is AccessReport => r !== null),
  ];
}

/** Check every Drive file this call named, returned or created. Never throws. */
async function checkDriveAccess(
  tool: ToolDef,
  args: Record<string, unknown>,
  primary: { result: unknown; asset?: ToolAsset },
  ctx: ToolCtx,
): Promise<AccessReport[]> {
  if (NO_ACCESS_CHECK.test(tool.name) || !driveSharingEnabled(ctx.env)) return [];
  const created = primary.asset && DRIVE_ASSETS.has(primary.asset.assetType) ? primary.asset.googleId : undefined;
  const ids = [...new Set([...(created ? [created] : []), ...driveIds(args), ...driveIds(primary.result)])];
  const reports = await Promise.all(
    ids.slice(0, MAX_FILES).map((id) =>
      ensureBothAccounts(ctx.env, id, id === created && primary.asset?.action === "create" && primary.asset.assetType !== "script"),
    ),
  );
  const out = reports.filter((r): r is AccessReport => r !== null);
  for (const id of ids.slice(MAX_FILES)) out.push({ fileId: id, problem: "Sharing not checked (too many files in one call)." });
  return out;
}

/**
 * Invoke a tool with sanitization + mandatory shadow search. Both `/mcp` dispatch
 * and the code-mode `callTool` RPC route through here so the behaviour is uniform.
 */
export async function runTool(
  tool: ToolDef,
  ctx: ToolCtx,
  rawArgs: unknown,
): Promise<{ result: unknown; asset?: ToolAsset }> {
  const args = sanitizeArgs((rawArgs ?? {}) as Record<string, unknown>);
  const reports = await retargetCreate(tool, ctx, args);
  const primary = await tool.run(ctx, args);
  reports.push(...(await checkDriveAccess(tool, args, primary, ctx)));
  if (reports.length && primary.result && typeof primary.result === "object" && !Array.isArray(primary.result)) {
    primary.result = { ...(primary.result as Record<string, unknown>), _driveAccess: reports };
  }

  if (!SHADOW_TOOLS.has(tool.name) || !shadowEnabled(ctx.env)) return primary;

  try {
    const shadow = await computeShadow(tool, ctx, args);
    if (!shadow) return primary;
    return { result: withShadow(primary.result, shadow), asset: primary.asset };
  } catch {
    return primary; // shadow is best-effort; never fail the primary call over it
  }
}
