import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => {
  const q = { select: () => q, from: () => q, where: () => q, limit: async () => [] };
  return { getDb: () => q };
});

import { readAttachment } from "../read-attachment";

const part = (partId: string, filename: string, mimeType: string, size = 50_000) => ({
  partId,
  filename,
  mimeType,
  body: { attachmentId: `id-${partId}`, size },
});
const gmailWith = (parts: unknown[]) => {
  const getAttachment = vi.fn(async (_m: string, _id: string) => ({ data: btoa("a,b\n1,2"), size: 7 }));
  return { gmail: { getRawMessage: async () => ({ payload: { parts } }), getAttachment } as never, getAttachment };
};
const envWith = (data: string) =>
  ({ AI: { toMarkdown: async () => ({ format: "markdown", data }) } }) as unknown as Env;

describe("readAttachment", () => {
  it("converts the only real attachment and ignores the signature logo", async () => {
    const { gmail, getAttachment } = gmailWith([
      part("1", "logo.png", "image/png"),
      part("2", "bid.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ]);
    const out = await readAttachment(envWith("# Contract Title"), gmail, { messageId: "m" });
    expect(out).toMatchObject({ filename: "bid.docx", partId: "2", content: "# Contract Title" });
    expect(getAttachment).toHaveBeenCalledWith("m", "id-2");
  });

  it("decodes csv directly", async () => {
    const { gmail } = gmailWith([part("1", "q.csv", "text/csv")]);
    const out = await readAttachment(envWith("WRONG"), gmail, { messageId: "m", filename: "Q.CSV" });
    expect(out.content).toBe("a,b\n1,2");
  });

  it("refuses to guess between same-named files, and partId settles it", async () => {
    const { gmail, getAttachment } = gmailWith([part("1", "a.pdf", "application/pdf"), part("2", "a.pdf", "application/pdf")]);
    await expect(readAttachment(envWith("x"), gmail, { messageId: "m", filename: "a.pdf" })).rejects.toThrow(
      "2 attachments match",
    );
    expect(getAttachment).not.toHaveBeenCalled();
    expect((await readAttachment(envWith("x"), gmail, { messageId: "m", partId: "2" })).partId).toBe("2");
  });

  it("names the files that exist when nothing matches", async () => {
    const { gmail } = gmailWith([part("1", "a.pdf", "application/pdf")]);
    await expect(readAttachment(envWith("x"), gmail, { messageId: "m", filename: "b.pdf" })).rejects.toThrow("a.pdf");
  });

  it("reads a small file that Gmail put in the message itself, without a fetch", async () => {
    const { gmail, getAttachment } = gmailWith([
      { partId: "0", filename: "", mimeType: "text/plain", body: { data: btoa("message body"), size: 12 } },
      { partId: "1", filename: "small.csv", mimeType: "text/csv", body: { data: btoa("sku,qty"), size: 7 } },
    ]);
    const out = await readAttachment(envWith("x"), gmail, { messageId: "m" });
    expect(out).toMatchObject({ filename: "small.csv", content: "sku,qty" });
    expect(getAttachment).not.toHaveBeenCalled();
  });
});
