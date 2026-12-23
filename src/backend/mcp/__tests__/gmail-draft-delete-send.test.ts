/**
 * gmail_delete_draft and gmail_send_draft, run through the real tool handlers
 * and GmailService against a small in-memory Gmail and a fake D1 binding.
 *
 * The fake Gmail keeps a Drafts folder and a Sent folder and answers like the
 * Gmail API does: 404 for an id it does not hold, 204 with no body for a
 * delete, and drafts.send moves the stored message to Sent unchanged.
 *
 * The fake D1 records every SQL statement drizzle sends, so the tests check
 * the real queries: the scheduled_sends rows a send or delete settles, and the
 * email_records row a send marks as sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TOOLS } from "../tools";
import { getAccessToken } from "../tokenProvider";

vi.mock("../tokenProvider", () => ({ getAccessToken: vi.fn(async () => "at") }));

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
type Msg = { id: string; threadId: string; raw: string; html?: string };

let drafts: Map<string, Msg>;
let sent: Msg[];
let calls: { url: string; method: string }[];
let sqls: { sql: string; params: unknown[] }[];

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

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
    const d = drafts.get(id);
    if (!d) return notFound();
    if (method === "DELETE") {
      drafts.delete(id);
      return new Response(null, { status: 204 });
    }
    const payload = d.html ? { mimeType: "text/html", headers: [], body: { data: b64url(d.html) } } : { mimeType: "text/plain", headers: [], body: {} };
    return new Response(JSON.stringify({ id, message: { id: `msg-${id}`, threadId: d.threadId, payload } }), { status: 200 });
  }
  return new Response("unexpected call", { status: 500 });
}

/** A D1 binding that records each statement; `rowsFor` answers SELECTs (default: no rows). */
function fakeD1(rowsFor: (sql: string) => unknown[][] = () => []) {
  const stmt = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    async run() { sqls.push({ sql, params }); return { success: true, results: [], meta: {} }; },
    async all() { sqls.push({ sql, params }); return { success: true, results: [], meta: {} }; },
    async raw() { sqls.push({ sql, params }); return /^select/i.test(sql) ? rowsFor(sql) : []; },
    async first() { sqls.push({ sql, params }); return null; },
  });
  return { prepare: (sql: string) => stmt(sql), batch: async () => [] };
}

function tool(name: string) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`tool ${name} missing`);
  return (args: Record<string, unknown>) =>
    t.run({ env: { DB: fakeD1() } as unknown as Env, sub: "me@self.com" } as never, t.inputSchema.parse(args) as never) as Promise<{ result: any }>;
}

const writesTo = (table: string) => sqls.filter((s) => s.sql.includes(`"${table}"`) && !/^select/i.test(s.sql));

beforeEach(() => {
  drafts = new Map([
    ["d1", { id: "d1", threadId: "t1", raw: "RAW-ONE", html: `<p>Hi</p><div data-plaintext="omit">ref:${UUID}</div>` }],
    ["d2", { id: "d2", threadId: "t2", raw: "RAW-TWO" }],
  ]);
  sent = [];
  calls = [];
  sqls = [];
  vi.mocked(getAccessToken).mockClear();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any, init?: RequestInit) => fakeGmail(String(u), init));
});
afterEach(() => vi.restoreAllMocks());

describe("gmail_delete_draft", () => {
  it("removes that draft and only that draft", async () => {
    const out = await tool("gmail_delete_draft")({ draftId: "d1" });
    expect(out.result).toMatchObject({ draftId: "d1", deleted: true, schedules: { settled: 0 } });
    expect([...drafts.keys()]).toEqual(["d2"]);
    expect(sent).toEqual([]);
    expect(calls).toEqual([{ url: `${BASE}/drafts/d1`, method: "DELETE" }]);
  });

  it("cancels the draft's pending schedules in this mailbox only", async () => {
    await tool("gmail_delete_draft")({ draftId: "d1" });
    const w = writesTo("scheduled_sends");
    expect(w).toHaveLength(1);
    expect(w[0].sql).toMatch(/^delete from "scheduled_sends" where/i);
    expect(w[0].sql).toMatch(/"draft_id" = \?/);
    expect(w[0].sql).toMatch(/"account_ref" = \?/);
    expect(w[0].sql).toMatch(/"sent" = \?/);
    expect(w[0].params).toEqual(["d1", "me@self.com", 0]);
  });

  it("gives a clear error naming an unknown id, and changes nothing", async () => {
    await expect(tool("gmail_delete_draft")({ draftId: "nope" })).rejects.toThrow("Gmail draft not found: nope");
    expect([...drafts.keys()]).toEqual(["d1", "d2"]);
    expect(writesTo("scheduled_sends")).toEqual([]);
  });

  it("is flagged destructive in its description", () => {
    expect(TOOLS.find((t) => t.name === "gmail_delete_draft")!.description).toMatch(/^DESTRUCTIVE/);
  });

  it("acts as as_user when given", async () => {
    await tool("gmail_delete_draft")({ draftId: "d1", as_user: "Other@Example.com" });
    expect(vi.mocked(getAccessToken)).toHaveBeenLastCalledWith(expect.anything(), "other@example.com");
    expect(writesTo("scheduled_sends")[0].params).toEqual(["d1", "other@example.com", 0]);
  });
});

describe("gmail_send_draft", () => {
  it("sends the stored draft unchanged and leaves nothing in Drafts", async () => {
    const out = await tool("gmail_send_draft")({ draftId: "d1" });
    expect(out.result).toMatchObject({ draftId: "d1", messageId: "sent-d1", threadId: "t1", schedules: { settled: 0 } });
    expect(sent).toEqual([expect.objectContaining({ id: "sent-d1", threadId: "t1", raw: "RAW-ONE" })]);
    expect(drafts.has("d1")).toBe(false);
    // A read for the tracking id, then the send. Never a PUT: the draft goes out as stored.
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect(calls[1].url).toBe(`${BASE}/drafts/send`);
    await expect(tool("gmail_get_draft")({ draftId: "d1" })).rejects.toThrow(/404/);
  });

  it("marks this draft's email record as sent: same hidden id, same mailbox, a draft row holding this draft's id", async () => {
    await tool("gmail_send_draft")({ draftId: "d1" });
    const w = writesTo("email_records");
    expect(w).toHaveLength(1);
    expect(w[0].sql).toMatch(/^update "email_records" set "action" = \?, "thread_id" = \?, "message_id" = \? where/i);
    expect(w[0].sql).toMatch(/"uuid" = \?.*"account" = \?.*"action" in \(\?, \?\).*"message_id" in \(\?, \?\)/i);
    expect(w[0].params).toEqual(["send", "t1", "sent-d1", UUID, "me@self.com", "draft", "reply_draft", "d1", "msg-d1"]);
  });

  it("leaves email_records alone when the draft only quotes another message's marker", async () => {
    // A Gmail reply quoting a worker-sent message carries that message's ref plus none (or another) of its own.
    const OTHER = "11111111-2222-4333-8444-555555555555";
    drafts.set("d3", { id: "d3", threadId: "t3", raw: "RAW-3", html: `<p>reply</p><blockquote>ref:${UUID}</blockquote><div>ref:${OTHER}</div>` });
    await tool("gmail_send_draft")({ draftId: "d3" });
    expect(writesTo("email_records")).toEqual([]);
    expect(sent.map((m) => m.id)).toEqual(["sent-d3"]);
  });

  it("leaves email_records alone for a draft this worker never tracked", async () => {
    await tool("gmail_send_draft")({ draftId: "d2" });
    expect(writesTo("email_records")).toEqual([]);
  });

  it("marks the draft's pending schedules sent, in this mailbox only", async () => {
    await tool("gmail_send_draft")({ draftId: "d1" });
    const w = writesTo("scheduled_sends");
    expect(w).toHaveLength(1);
    expect(w[0].sql).toMatch(/^update "scheduled_sends" set "sent" = \?, "sent_message_id" = \?, "error" = \?, "sent_at" = \? where/i);
    expect(w[0].params.slice(0, 3)).toEqual([1, "sent-d1", null]);
    expect(w[0].params.slice(-3)).toEqual(["d1", "me@self.com", 0]);
  });

  it("gives a clear error naming an unknown id, and sends or writes nothing", async () => {
    await expect(tool("gmail_send_draft")({ draftId: "missing" })).rejects.toThrow("Gmail draft not found: missing");
    expect(sent).toEqual([]);
    expect(drafts.size).toBe(2);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(writesTo("scheduled_sends")).toEqual([]);
    expect(writesTo("email_records")).toEqual([]);
  });

  it("acts as as_user when given", async () => {
    await tool("gmail_send_draft")({ draftId: "d2", as_user: "other@example.com" });
    expect(vi.mocked(getAccessToken)).toHaveBeenLastCalledWith(expect.anything(), "other@example.com");
  });

  it("the hourly sweep cannot stamp an error on a schedule a manual send already settled", async () => {
    // The sweep loaded the row while it was pending; meanwhile gmail_send_draft sent the draft.
    const { sweepScheduledSends } = await import("@/backend/gmail/scheduled-send");
    const pendingRow = [7, "gone", "me@self.com", "me@self.com", "* * * * *", 0, null, null, null, Math.floor(Date.now() / 1000) - 7200, null];
    const env = { DB: fakeD1((sql) => (/from "scheduled_sends"/.test(sql) ? [pendingRow] : [])) } as unknown as Env;
    const out = await sweepScheduledSends(env);
    expect(out).toEqual({ checked: 1, sent: 0 });
    const errorWrite = writesTo("scheduled_sends").find((s) => /"error" = \?/.test(s.sql));
    expect(errorWrite?.sql).toMatch(/where \("scheduled_sends"\."id" = \? and "scheduled_sends"\."sent" = \?\)/i);
    expect(errorWrite?.params.slice(-2)).toEqual([7, 0]);
  });

  it("rejects an empty id before calling Gmail", () => {
    expect(() => TOOLS.find((t) => t.name === "gmail_send_draft")!.inputSchema.parse({ draftId: "" })).toThrow(/too_small|at least/i);
    expect(calls).toEqual([]);
  });
});
