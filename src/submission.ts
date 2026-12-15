import type pg from "pg";
import type { Config } from "./config.js";
import { asSystem } from "./db.js";
import { acceptMail, externalRecipients } from "./gate.js";
import { mailboxSenderName, mailboxServer } from "./mailstore.js";
import { composeMail } from "./message.js";
import { commitReservation, dryRun, Refusal, reserve } from "./quota.js";
import { submitJmapMail } from "./stalwart.js";

export async function submitMailboxMessage(
  db: pg.Pool, config: Config, mailbox: { id: string; address: string }, to: string[], subject: string, text: string,
): Promise<{ smtp: number; message: string }> {
  const senderName = await mailboxSenderName(db, mailbox.id);
  let message: ReturnType<typeof composeMail>;
  try {
    message = composeMail(mailbox.address, to, subject, text, { senderName });
  } catch (error) {
    return { smtp: 550, message: error instanceof Error ? error.message : "Invalid email." };
  }
  const server = await mailboxServer(db, config, mailbox.id);
  if (!server) return acceptMail(db, config, message);
  const external = await externalRecipients(db, message.recipients);
  const reservation = { queueId: `internal:${message.queueId}`, mailboxAddress: message.from, externalRecipients: external.length, stripeMode: config.stripe?.mode };
  try {
    // Stalwart's durable queue routes external deliveries through the reservation gate.
    if (external.length) {
      await asSystem(() => dryRun(db, reservation));
    } else {
      await asSystem(() => reserve(db, reservation));
    }
    try {
      await submitJmapMail(server.config, server.accountId, message);
    } catch {
      if (!external.length) await commitReservation(db, reservation.queueId, "uncertain");
      return { smtp: 452, message: "The mail server did not confirm submission. Check Sent and Drafts before trying again." };
    }
    if (!external.length) await commitReservation(db, reservation.queueId, "spent");
    return { smtp: 250, message: "Queued for delivery" };
  } catch (error) {
    if (error instanceof Refusal) return { smtp: error.refusal === "temporary" ? 452 : 550, message: error.message };
    throw error;
  }
}
