import type pg from "pg";
import type { Config } from "./config.js";
import { sha256 } from "./crypto.js";
import { asSystem } from "./db.js";
import { deliverCopies } from "./mailstore.js";
import { composeMail } from "./message.js";
import { deliverJmapInbox } from "./stalwart.js";

export const contactLimits = { name: 100, email: 254, message: 4000 } as const;
export type ContactFields = { name: string; email: string; message: string };

async function takeContactSlot(db: pg.Pool, bucket: string, limit: number): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO login_limits (bucket, window_at, attempts)
     VALUES ($1, date_trunc('hour', now()), 1)
     ON CONFLICT (bucket, window_at) DO UPDATE SET attempts = login_limits.attempts + 1
       WHERE login_limits.attempts < $2`,
    [sha256(bucket), limit],
  );
  return result.rowCount === 1;
}

export async function allowContactDelivery(db: pg.Pool, ip: string): Promise<boolean> {
  return await takeContactSlot(db, `contact:ip:${ip}`, 6) && await takeContactSlot(db, "contact:site", 120);
}

export async function deliverContactMessage(db: pg.Pool, config: Config, contact: ContactFields): Promise<void> {
  const supportAddress = `support@${config.platformDomain}`;
  const mailbox = await asSystem(async () => (await db.query<{ stalwart_id: string | null }>(
    `SELECT m.stalwart_id FROM mailboxes m JOIN domains d ON d.id = m.domain_id
     WHERE m.address = $1 AND d.name = $2 AND m.status = 'active' AND d.state = 'verified'`,
    [supportAddress, config.platformDomain],
  )).rows[0]);
  if (!mailbox) throw new Error("The support mailbox is unavailable.");
  const mail = composeMail(`website@${config.platformDomain}`, [supportAddress], "MTNMail website feedback",
    `Name: ${contact.name}\nEmail: ${contact.email}\n\n${contact.message}`, { senderName: "MTNMail website", replyTo: contact.email });
  if (config.stalwart && mailbox.stalwart_id) {
    await deliverJmapInbox(config.stalwart, mailbox.stalwart_id, mail.raw);
  } else if (!config.stalwart && config.brevoMode === "fake") {
    await asSystem(() => deliverCopies(db, mail.from, mail.recipients, mail.raw));
  } else {
    throw new Error("The support mail server is unavailable.");
  }
}
