/**
 * @file gmail/tracking.ts
 * @description Outgoing-email tracking. For every draft/reply/send the worker
 * proxies, we (1) mint a UUID, (2) embed it hidden (white, ~0-height) at the
 * bottom of the body, and (3) log the message metadata to D1 (`email_records`).
 * Later an agent can recall the exact thread by UUID/subject/date instead of
 * re-reading mail, and disambiguate near-duplicate drafts.
 *
 * Best-effort: recording never throws into the send path (a logging failure must
 * not block the actual email).
 */
import { and, desc, eq, gte, inArray, like, lte } from "drizzle-orm";

import { getDb } from "@/db";
import { refMarkerHtml } from "@/backend/gmail/compose";
import { emailRecords, type EmailRecordRow } from "@db/schemas";

/** A fresh tracking id. */
export function newEmailUuid(): string {
  return crypto.randomUUID();
}

/**
 * Hidden (white, collapsed) HTML carrying the tracking id — invisible in
 * clients and omitted from the text/plain alternative. Re-exported from
 * `compose.ts`, which owns the marker's shape and recognises it when stripping
 * ids carried over from an earlier draft.
 */
export const hiddenUuidHtml = refMarkerHtml;

export interface EmailRecordInput {
  uuid: string;
  account?: string;
  action: "draft" | "reply_draft" | "send";
  subject?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  body?: string;
  threadId?: string;
  messageId?: string;
  sub?: string;
}

/** Log an outgoing email to D1. Best-effort — swallows errors. */
export async function recordEmail(env: Env, r: EmailRecordInput): Promise<void> {
  try {
    await getDb(env)
      .insert(emailRecords)
      .values({
        uuid: r.uuid,
        account: r.account ?? null,
        action: r.action,
        subject: r.subject ?? null,
        recipients: { to: r.to, cc: r.cc, bcc: r.bcc },
        body: r.body ?? null,
        threadId: r.threadId ?? null,
        messageId: r.messageId ?? null,
        createdBySub: r.sub ?? null,
      });
  } catch {
    /* logging must never break the send */
  }
}

/**
 * Upsert an outgoing-email log row keyed by `uuid`. A draft edit reuses the
 * draft's existing `uuid`, and `email_records.uuid` carries a unique index
 * (`email_records_uuid_unique`), so a second plain insert fails — and
 * {@link recordEmail} swallows that error, silently keeping the pre-edit
 * recipients. This updates the existing row instead (recipients, subject, body,
 * messageId, threadId), so one row follows the draft through every update.
 * Best-effort, like {@link recordEmail}: logging must never break the edit.
 */
export async function upsertEmailRecord(env: Env, r: EmailRecordInput): Promise<void> {
  try {
    await getDb(env)
      .insert(emailRecords)
      .values({
        uuid: r.uuid,
        account: r.account ?? null,
        action: r.action,
        subject: r.subject ?? null,
        recipients: { to: r.to, cc: r.cc, bcc: r.bcc },
        body: r.body ?? null,
        threadId: r.threadId ?? null,
        messageId: r.messageId ?? null,
        createdBySub: r.sub ?? null,
      })
      .onConflictDoUpdate({
        target: emailRecords.uuid,
        set: {
          action: r.action,
          subject: r.subject ?? null,
          recipients: { to: r.to, cc: r.cc, bcc: r.bcc },
          body: r.body ?? null,
          threadId: r.threadId ?? null,
          messageId: r.messageId ?? null,
        },
      });
  } catch {
    /* logging must never break the edit */
  }
}

/**
 * Mark a tracked draft as sent: its row becomes `action: "send"` with the sent
 * message's ids. Subject, recipients and body are left as the draft recorded
 * them. A draft this worker never tracked has no matching row, and nothing
 * changes. Best-effort, like {@link recordEmail}.
 *
 * The row must match on all of: the hidden `uuid`, the mailbox (`account`),
 * a draft action, and a stored id that is THIS draft's. That last test is what
 * stops a reply which quotes an older worker message, or a marker copied into
 * another mailbox, from rewriting the older message's row. A new draft stores
 * its draft id and an edited one its message id, so both are accepted.
 *
 * @param env - Worker env with the D1 binding
 * @param draft - `uuid` from the draft's own marker, `account` the mailbox, `ids` the draft id and its current message id
 * @param sent - the message id and thread id that users.drafts.send returned
 * @example await markEmailSent(env, { uuid, account, ids: [draftId, view.messageId] }, { messageId: sent.id })
 */
export async function markEmailSent(
  env: Env,
  draft: { uuid: string; account: string; ids: string[] },
  sent: { messageId: string; threadId?: string },
): Promise<void> {
  const ids = draft.ids.filter(Boolean);
  if (!ids.length) return;
  try {
    await getDb(env)
      .update(emailRecords)
      .set({ action: "send", messageId: sent.messageId, ...(sent.threadId ? { threadId: sent.threadId } : {}) })
      .where(
        and(
          eq(emailRecords.uuid, draft.uuid),
          eq(emailRecords.account, draft.account),
          inArray(emailRecords.action, ["draft", "reply_draft"]),
          inArray(emailRecords.messageId, ids),
        ),
      );
  } catch {
    /* logging must never break the send */
  }
}

/** Query the outgoing-email log for recall. */
export async function findEmailRecords(
  env: Env,
  q: { uuid?: string; subject?: string; recipient?: string; since?: Date; until?: Date; limit?: number },
): Promise<EmailRecordRow[]> {
  const conds = [];
  if (q.uuid) conds.push(eq(emailRecords.uuid, q.uuid));
  if (q.subject) conds.push(like(emailRecords.subject, `%${q.subject}%`));
  // Recipient spans the JSON blob; match in SQL so the limit is applied AFTER
  // the filter (SQLite LIKE is case-insensitive for ASCII).
  if (q.recipient) conds.push(like(emailRecords.recipients, `%${q.recipient}%`));
  if (q.since) conds.push(gte(emailRecords.createdAt, q.since));
  if (q.until) conds.push(lte(emailRecords.createdAt, q.until));
  return getDb(env)
    .select()
    .from(emailRecords)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(emailRecords.createdAt))
    .limit(Math.min(q.limit ?? 25, 100));
}
