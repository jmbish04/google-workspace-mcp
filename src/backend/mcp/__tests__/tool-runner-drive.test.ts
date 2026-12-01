import { beforeEach, describe, expect, it, vi } from "vitest";

const ensure = vi.hoisted(() => vi.fn());
vi.mock("@/backend/drive/both-accounts", async (orig) => ({ ...(await orig<object>()), ensureBothAccounts: ensure }));
vi.mock("@/backend/gmail/sync-service", () => ({
  accountEmailFor: vi.fn(async (_e: unknown, ref: string) => ref),
  listCaptureAccounts: vi.fn(async () => []),
}));

import { bothAccounts } from "@/backend/drive/both-accounts";
import { CREATE_TOOLS, runTool } from "@/backend/mcp/tool-runner";
import { TOOLS } from "@/backend/mcp/tools";

const env = {} as Env;
const [OWNER, WORK] = bothAccounts(env);
const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const FOLDER = "0FoLdErGhIjKlMnOpQrStUvWxYz012345";

const tool = (name: string, out: any = { result: {} }) =>
  ({ name, description: "", inputSchema: {} as any, run: vi.fn(async () => structuredClone(out)) }) as any;
const checked = () => ensure.mock.calls.map((c) => c[1]);

beforeEach(() => ensure.mockReset().mockResolvedValue(null));

describe("creates run in the personal account", () => {
  it("every name in CREATE_TOOLS is a real tool that takes as_user", () => {
    for (const name of CREATE_TOOLS) {
      const t = TOOLS.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      expect(Object.keys((t!.inputSchema as any).shape), name).toContain("as_user");
    }
  });

  it.each([["signed-in", WORK, {}], ["as_user", OWNER, { as_user: WORK }]])("moves a Workspace create (%s)", async (_l, sub, extra) => {
    const t = tool("docs_create");
    const { result } = await runTool(t, { env, sub }, { title: "x", ...extra });
    expect(t.run.mock.calls[0][1].as_user).toBe(OWNER);
    expect((result as any)._driveAccess[0].changed).toContain(OWNER);
  });

  it("opens the destination folder before the create runs", async () => {
    const t = tool("docs_create");
    let before: string[] = [];
    t.run.mockImplementation(async () => ((before = checked()), { result: {} }));
    await runTool(t, { env, sub: WORK }, { folderId: FOLDER });
    expect(before).toEqual([FOLDER]);
  });

  it("stays in the Workspace account, and says so, when the personal one cannot reach the source", async () => {
    ensure.mockResolvedValueOnce({ fileId: ID, problem: "another person's file" });
    const t = tool("copy_file");
    const { result } = await runTool(t, { env, sub: WORK }, { fileId: ID });
    expect(t.run.mock.calls[0][1].as_user).toBeUndefined();
    expect((result as any)._driveAccess[0].problem).toContain(`Created in ${WORK}`);
  });

  it("leaves the personal account, any third account, and other tools alone", async () => {
    for (const [name, sub] of [["docs_create", OWNER], ["docs_create", "x@example.com"], ["docs_insert_text", WORK], ["gmail_send", WORK]]) {
      const t = tool(name);
      await runTool(t, { env, sub }, {});
      expect(t.run.mock.calls[0][1].as_user, `${name} ${sub}`).toBeUndefined();
    }
  });

  it("does nothing when switched off", async () => {
    const t = tool("docs_create", { result: { documentId: ID } });
    const { result } = await runTool(t, { env: { DRIVE_SHARE_BOTH: "off" } as Env, sub: WORK }, {});
    expect(t.run.mock.calls[0][1].as_user).toBeUndefined();
    expect(result).toEqual({ documentId: ID });
    expect(ensure).not.toHaveBeenCalled();
  });
});

describe("every touched file is checked", () => {
  it("checks the asset, the arguments and the result, once each", async () => {
    await runTool(
      tool("docs_create", { result: { documentId: ID, folderId: FOLDER }, asset: { assetType: "doc", googleId: ID, action: "create" } }),
      { env, sub: OWNER },
      { folderId: FOLDER },
    );
    expect(ensure.mock.calls.map((c) => [c[1], c[2]])).toEqual([[ID, true], [FOLDER, false]]);
  });

  it("checks an id that only the result carries", async () => {
    await runTool(tool("drive_file_to_pdf", { result: { driveFileId: ID } }), { env, sub: OWNER }, {});
    expect(checked()).toEqual([ID]);
  });

  it("checks a read, and leaves the result alone when both have access", async () => {
    const { result } = await runTool(tool("docs_insert_text", { result: { ok: 1 } }), { env, sub: OWNER }, { documentId: ID });
    expect(checked()).toEqual([ID]);
    expect(result).toEqual({ ok: 1 });
  });

  it("reports a problem without changing an array result", async () => {
    ensure.mockResolvedValue({ fileId: ID, problem: "p" });
    const obj = await runTool(tool("docs_insert_text", { result: { ok: 1 } }), { env, sub: OWNER }, { documentId: ID });
    expect(obj.result).toEqual({ ok: 1, _driveAccess: [{ fileId: ID, problem: "p" }] });
    const arr = await runTool(tool("docs_insert_text", { result: [1] }), { env, sub: OWNER }, { documentId: ID });
    expect(arr.result).toEqual([1]);
  });

  it("skips Gmail assets, trash, and ids that are not Drive files", async () => {
    await runTool(tool("gmail_send", { result: {}, asset: { assetType: "gmail", googleId: ID, action: "create" } }), { env, sub: OWNER }, {});
    await runTool(tool("trash_file"), { env, sub: OWNER }, { fileId: ID });
    await runTool(tool("document_read"), { env, sub: OWNER }, { documentId: ID });
    expect(ensure).not.toHaveBeenCalled();
  });

  it("re-checks after a permission was removed", async () => {
    await runTool(tool("delete_permission"), { env, sub: OWNER }, { fileId: ID, permissionId: "1" });
    expect(checked()).toEqual([ID]);
  });

  it("names the files past the cap", async () => {
    const fileIds = [..."abcdefg"].map((x) => x.repeat(30));
    const { result } = await runTool(tool("gmail_x"), { env, sub: OWNER }, { fileIds });
    expect(checked()).toEqual(fileIds.slice(0, 5));
    expect((result as any)._driveAccess.map((r: any) => r.fileId)).toEqual(fileIds.slice(5));
  });
});
