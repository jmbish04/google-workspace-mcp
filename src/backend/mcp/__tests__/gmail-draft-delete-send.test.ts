/**
 * gmail_delete_draft and gmail_send_draft, run through the real tool handlers
 * and GmailService against a small in-memory Gmail. The fake keeps a Drafts
 * folder and a Sent folder and answers like the Gmail API does: 404 for an id
 * it does not hold, 204 with no body for a delete, and drafts.send moves the
 * stored message to Sent unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TOOLS } from "../tools";
import { getAccessToken } from "../tokenProvider";

vi.mock("../tokenProvider", () => ({ getAccessToken: vi.fn(async () => "at") }));

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
type Msg = { id: string; threadId: string; raw: string };

let drafts: Map<string, Msg>;
let sent: Msg[];
let calls: { url: string; method: string }[];

function fakeGmail(url: string, init: RequestInit = {}): Response {
  const method = init.method ?? "GET";
  calls.push({ url, method });
  const notFound = () =>
    new Response(JSON.stringify({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }), { status: 404 });

  if (url === `${BASE}/drafts/send` && method === "POST") {
    const { id } = JSON.parse(String(init.body));
    const d = drafts.get(id);
    if (!d) return notFound();
    drafts.delete(id);
    const msg = { ...d, id: `sent-${d.id}` };
    sent.push(msg);
    return new Response(JSON.stringify({ id: msg.id, threadId: msg.threadId, labelIds: ["SENT"] }), { status: 200 });
  }
  const one = url.match(/\/drafts\/([^/?]+)(\?.*)?$/);
  if (one) {
    const id = decodeURIComponent(one[1]);
    if (!drafts.has(id)) return notFound();
    if (method === "DELETE") {
      drafts.delete(id);
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ id, message: drafts.get(id) }), { status: 200 });
  }
  return new Response("unexpected call", { status: 500 });
}

function tool(name: string) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`tool ${name} missing`);
  return (args: Record<string, unknown>) =>
    t.run({ env: {} as Env, sub: "me@self.com" } as never, t.inputSchema.parse(args) as never) as Promise<{ result: unknown }>;
}

beforeEach(() => {
  drafts = new Map([
    ["d1", { id: "d1", threadId: "t1", raw: "RAW-ONE" }],
    ["d2", { id: "d2", threadId: "t2", raw: "RAW-TWO" }],
  ]);
  sent = [];
  calls = [];
  vi.mocked(getAccessToken).mockClear();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any, init?: RequestInit) => fakeGmail(String(u), init));
});
afterEach(() => vi.restoreAllMocks());

describe("gmail_delete_draft", () => {
  it("removes that draft and only that draft", async () => {
    const out = await tool("gmail_delete_draft")({ draftId: "d1" });
    expect(out.result).toEqual({ draftId: "d1", deleted: true });
    expect([...drafts.keys()]).toEqual(["d2"]);
    expect(sent).toEqual([]);
    expect(calls).toEqual([{ url: `${BASE}/drafts/d1`, method: "DELETE" }]);
  });

  it("gives a clear error naming an unknown id, and deletes nothing", async () => {
    await expect(tool("gmail_delete_draft")({ draftId: "nope" })).rejects.toThrow("Gmail draft not found: nope");
    expect([...drafts.keys()]).toEqual(["d1", "d2"]);
  });

  it("is flagged destructive in its description", () => {
    expect(TOOLS.find((t) => t.name === "gmail_delete_draft")!.description).toMatch(/^DESTRUCTIVE/);
  });

  it("acts as as_user when given", async () => {
    await tool("gmail_delete_draft")({ draftId: "d1", as_user: "Other@Example.com" });
    expect(vi.mocked(getAccessToken)).toHaveBeenLastCalledWith(expect.anything(), "other@example.com");
  });
});

describe("gmail_send_draft", () => {
  it("sends the stored draft unchanged and leaves nothing in Drafts", async () => {
    const out = await tool("gmail_send_draft")({ draftId: "d1" });
    expect(out.result).toEqual({ draftId: "d1", messageId: "sent-d1", threadId: "t1" });
    expect(sent).toEqual([{ id: "sent-d1", threadId: "t1", raw: "RAW-ONE" }]);
    expect(drafts.has("d1")).toBe(false);
    // Only the send call: no read-modify-write of the draft before it goes out.
    expect(calls).toEqual([{ url: `${BASE}/drafts/send`, method: "POST" }]);
    // Reading it back now fails: it is gone from Drafts.
    await expect(tool("gmail_get_draft")({ draftId: "d1" })).rejects.toThrow(/404/);
  });

  it("gives a clear error naming an unknown id, and sends nothing", async () => {
    await expect(tool("gmail_send_draft")({ draftId: "missing" })).rejects.toThrow("Gmail draft not found: missing");
    expect(sent).toEqual([]);
    expect(drafts.size).toBe(2);
  });

  it("acts as as_user when given", async () => {
    await tool("gmail_send_draft")({ draftId: "d2", as_user: "other@example.com" });
    expect(vi.mocked(getAccessToken)).toHaveBeenLastCalledWith(expect.anything(), "other@example.com");
  });

  it("rejects an empty id before calling Gmail", () => {
    expect(() => TOOLS.find((t) => t.name === "gmail_send_draft")!.inputSchema.parse({ draftId: "" })).toThrow();
    expect(calls).toEqual([]);
  });
});
