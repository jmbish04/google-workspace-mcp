/**
 * @file gmail/scheduled-send.ts
 * @description Hourly sweep for the scheduled_sends queue: for each unsent row
 * whose cron has come due since it was last checked, send the pinned draft and
 * mark it sent. Idempotent-ish — `sent` is the guard; the hourly cadence is far
 * longer than a send, so overlap is unlikely.
 *
 * ponytail: no per-row lock — a slow send overlapping the next hourly tick could
 * double-send. Add a "sending" claim column if that ever bites.
 */
import { and, eq } from "drizzle-orm";

import { getDb } from "@/backend/db";
import { scheduledSends } from "@db/schemas";
import { GmailService } from "@/backend/mcp/services/gmail";
import { cronDueSince } from "./cron";

/**
 * Settle the pending schedules for a draft that was just sent or deleted by
 * hand (gmail_send_draft / gmail_delete_draft). Without this the hourly sweep
 * keeps retrying a draft id that no longer exists and the schedule stays
 * pending in the UI. A send marks the rows sent with the message id; a delete
 * removes them, exactly as cancelling from the scheduled-sends page does.
 * Only unsent rows for this draft in this mailbox (`accountRef`) are touched.
 *
 * @param env - Worker env with the D1 binding
 * @param accountRef - the token ref the tool acted as (same value gmail_schedule_send stores)
 * @param draftId - the Gmail draft id
 * @param outcome - `{ sentMessageId }` after a send, `"deleted"` after a delete
 * @returns how many schedule rows were settled; never throws (the Gmail action already happened)
 * @example await settleScheduledSends(env, ref, "r123", { sentMessageId: "m9" })
 */
export async function settleScheduledSends(
  env: Env,
  accountRef: string,
  draftId: string,
  outcome: { sentMessageId: string } | "deleted",
): Promise<{ settled: number } | { error: string }> {
  try {
    const db = getDb(env);
    const match = and(eq(scheduledSends.draftId, draftId), eq(scheduledSends.accountRef, accountRef), eq(scheduledSends.sent, false));
    const rows =
      outcome === "deleted"
        ? await db.delete(scheduledSends).where(match).returning({ id: scheduledSends.id })
        : await db
            .update(scheduledSends)
            .set({ sent: true, sentMessageId: outcome.sentMessageId, sentAt: new Date(), error: null })
            .where(match)
            .returning({ id: scheduledSends.id });
    return { settled: rows.length };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Send every scheduled draft that has come due. Returns counts for logging. */
export async function sweepScheduledSends(env: Env, now: number = Date.now()): Promise<{ checked: number; sent: number }> {
  const db = getDb(env);
  const pending = await db.select().from(scheduledSends).where(eq(scheduledSends.sent, false));
  let sent = 0;

  for (const row of pending) {
    const createdMs = row.createdAt instanceof Date ? row.createdAt.getTime() : Number(row.createdAt) * 1000;
    const since = row.lastCheckedAt ?? createdMs;

    if (!cronDueSince(row.cron, since, now)) {
      await db.update(scheduledSends).set({ lastCheckedAt: now }).where(eq(scheduledSends.id, row.id));
      continue;
    }

    try {
      const res = await new GmailService(env, row.accountRef).sendDraft(row.draftId);
      await db
        .update(scheduledSends)
        .set({ sent: true, sentMessageId: res.id, sentAt: new Date(), lastCheckedAt: now, error: null })
        .where(eq(scheduledSends.id, row.id));
      sent += 1;
    } catch (e) {
      // Only while still unsent: a manual gmail_send_draft may have settled this
      // row after the sweep loaded it, and that send's 404 here is not an error.
      await db
        .update(scheduledSends)
        .set({ lastCheckedAt: now, error: e instanceof Error ? e.message : String(e) })
        .where(and(eq(scheduledSends.id, row.id), eq(scheduledSends.sent, false)));
    }
  }

  return { checked: pending.length, sent };
}
