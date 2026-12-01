import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/backend/mcp/tokenProvider", () => ({ getAccessToken: vi.fn(async (_e: unknown, a: string) => a) }));

vi.mock("@/backend/auth/provider", async (orig) => ({ ...(await orig<object>()), getGoogleAccessToken: async (_e: unknown, a: string) => a }));

import { getAccessToken } from "@/backend/mcp/tokenProvider";
import { bothAccounts, createdFileId, driveIds, ensureBothAccounts, shareCreated } from "@/backend/drive/both-accounts";
import { GoogleApiClient } from "@/backend/google/core/client";
import { googleJson } from "@/backend/mcp/googleClient";

const env = {} as Env;
const [OWNER, WORK] = bothAccounts(env);
const OTHER = "someone@example.com";
const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";

type File = { owner: string; perms: string[]; share?: boolean };
let file: File;
let posts: { url: URL; actor: string; body: any }[];
let postStatus = 200;
let readError: Record<string, number> = {};

/** A Drive that answers as the real one does: 404 without access, no permission list for a reader. */
function drive(input: string, init: any = {}) {
  const url = new URL(input);
  const actor = init.headers.Authorization.replace("Bearer ", "");
  if (init.method === "POST" && url.pathname.endsWith("/permissions")) {
    posts.push({ url, actor, body: JSON.parse(init.body) });
    return new Response("{}", { status: postStatus });
  }
  if (init.method === "POST") return Response.json({ id: ID });
  if (readError[actor]) return new Response("", { status: readError[actor] });
  if (!file.perms.includes(actor)) return new Response("", { status: 404 });
  const canShare = file.share ?? file.owner === actor;
  return Response.json({
    id: ID,
    name: "Plan",
    owners: [{ emailAddress: file.owner }],
    capabilities: { canShare },
    ...(canShare ? { permissions: file.perms.map((emailAddress) => ({ emailAddress })) } : {}),
  });
}

beforeEach(() => {
  posts = [];
  postStatus = 200;
  readError = {};
  vi.mocked(getAccessToken).mockImplementation(async (_e, a) => a);
  vi.stubGlobal("fetch", vi.fn(async (u: string, i: any) => drive(u, i)));
});

describe("ensureBothAccounts", () => {
  it("is two different accounts", () => {
    expect(OWNER).not.toBe(WORK);
    expect(bothAccounts({ GOOGLE_WORKSPACE_ACCOUNT_EMAIL: OWNER } as Env)).toEqual([OWNER, WORK]);
  });

  it("adds the Workspace account as writer, with no email", async () => {
    file = { owner: OWNER, perms: [OWNER] };
    expect((await ensureBothAccounts(env, ID))?.changed).toContain(WORK);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ type: "user", role: "writer", emailAddress: WORK });
    expect(posts[0].url.searchParams.get("sendNotificationEmail")).toBe("false");
  });

  it("adds the personal account, acting as the Workspace owner", async () => {
    file = { owner: WORK, perms: [WORK] };
    expect((await ensureBothAccounts(env, ID))?.changed).toContain(OWNER);
    expect(posts.map((p) => [p.actor, p.body.emailAddress])).toEqual([[WORK, OWNER]]);
  });

  it("writes nothing and reads once when both have access", async () => {
    file = { owner: OWNER, perms: [OWNER, WORK] };
    expect(await ensureBothAccounts(env, ID)).toBeNull();
    expect(posts).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("matches addresses whatever their case", async () => {
    file = { owner: OWNER, perms: [OWNER, WORK.toUpperCase()] };
    expect(await ensureBothAccounts(env, ID)).toBeNull();
    expect(posts).toEqual([]);
  });

  it("never shares another person's file, even when it may", async () => {
    file = { owner: OTHER, perms: [OTHER, OWNER], share: true };
    expect((await ensureBothAccounts(env, ID))?.problem).toContain(OTHER);
    expect(posts).toEqual([]);
  });

  it("does not read a hidden permission list as no access", async () => {
    file = { owner: OTHER, perms: [OTHER, OWNER, WORK] };
    expect(await ensureBothAccounts(env, ID)).toBeNull();
    expect(posts).toEqual([]);
  });

  it("reports an account it could not ask, instead of calling it missing", async () => {
    file = { owner: OTHER, perms: [OTHER, OWNER] };
    readError = { [WORK]: 500 };
    expect((await ensureBothAccounts(env, ID))?.problem).toMatch(/not checked.*500/);
  });

  it("reports a file neither account may share", async () => {
    file = { owner: OWNER, perms: [OWNER], share: false };
    expect((await ensureBothAccounts(env, ID))?.problem).toContain("may change its sharing");
    expect(posts).toEqual([]);
  });

  it("reports a refused share", async () => {
    file = { owner: OWNER, perms: [OWNER] };
    postStatus = 403;
    const r = await ensureBothAccounts(env, ID);
    expect(r?.problem).toContain("403");
    expect(r?.changed).toBeUndefined();
  });

  it("ignores an unknown id from arguments but reports a created one", async () => {
    file = { owner: OTHER, perms: [OTHER] };
    expect(await ensureBothAccounts(env, ID)).toBeNull();
    expect((await ensureBothAccounts(env, ID, true))?.problem).toContain("404");
  });

  it("reports a missing credential and never throws", async () => {
    vi.mocked(getAccessToken).mockRejectedValue(new Error("no stored OAuth credentials"));
    expect((await ensureBothAccounts(env, ID))?.problem).toContain("no stored OAuth");
  });

  it("makes no request when switched off or for something that is not an id", async () => {
    file = { owner: OWNER, perms: [OWNER] };
    expect(await ensureBothAccounts({ DRIVE_SHARE_BOTH: "off" } as Env, ID)).toBeNull();
    expect(await ensureBothAccounts(env, "root")).toBeNull();
    expect(await ensureBothAccounts(env, "0ABcdefghijklmnopVA")).toBeNull();
    expect(await ensureBothAccounts(env, `${ID}/../x`)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("created files", () => {
  const D = "https://www.googleapis.com/drive/v3/files";
  it.each([
    [D, "id"],
    [`${D}?fields=id`, "id"],
    [`${D}/${ID}/copy?fields=id`, "id"],
    ["https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", "id"],
    ["https://docs.googleapis.com/v1/documents", "documentId"],
    ["https://sheets.googleapis.com/v4/spreadsheets", "spreadsheetId"],
    ["https://slides.googleapis.com/v1/presentations", "presentationId"],
    ["https://forms.googleapis.com/v1/forms", "formId"],
    ["https://script.googleapis.com/v1/projects", "scriptId"],
  ])("POST %s is a create", (url, key) => {
    expect(createdFileId("POST", url, { [key]: ID })).toBe(ID);
    expect(createdFileId("GET", url, { [key]: ID })).toBeNull();
    expect(createdFileId(undefined, url, { [key]: ID })).toBeNull();
  });

  it.each([
    `${D}/${ID}/permissions?fields=id`,
    `${D}/${ID}/comments`,
    `https://docs.googleapis.com/v1/documents/${ID}:batchUpdate`,
    `https://gmail.googleapis.com/gmail/v1/users/me/drafts`,
    `https://example.com/?u=${D}`,
  ])("POST %s is not", (url) => {
    expect(createdFileId("POST", url, { id: ID, documentId: ID })).toBeNull();
  });

  it("googleJson shares what it created", async () => {
    file = { owner: OWNER, perms: [OWNER] };
    await googleJson(env, OWNER, `${D}?fields=id`, { method: "POST", body: "{}" });
    expect(posts.map((p) => p.body.emailAddress)).toEqual([WORK]);
  });

  it("the agents' client shares what it created, also with the default method", async () => {
    file = { owner: OWNER, perms: [OWNER] };
    vi.stubGlobal("fetch", vi.fn(async (u: string, i: any) =>
      drive(u, { ...i, headers: { Authorization: i.headers.Authorization ?? i.headers.authorization } })));
    await new GoogleApiClient(env, OWNER).request(D, { body: { name: "x" }, scopes: [] });
    expect(posts.map((p) => p.body.emailAddress)).toEqual([WORK]);
  });

  it("a failed share does not fail the create", async () => {
    file = { owner: OWNER, perms: [OWNER] };
    postStatus = 500;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(shareCreated(env, "POST", D, { id: ID })).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});

describe("driveIds", () => {
  it("reads bare ids, URLs and arrays, once each", () => {
    const B = ID.replace("1A", "2B");
    expect(driveIds({ fileId: ID, folderId: `https://drive.google.com/drive/folders/${B}`, fileIds: [ID, B] })).toEqual([ID, B]);
  });
  it("ignores everything else", () => {
    expect(driveIds({ id: ID, threadId: ID, folderId: "root", fileId: "" })).toEqual([]);
    expect(driveIds(null)).toEqual([]);
    expect(driveIds([{ fileId: ID }])).toEqual([]);
  });
});
