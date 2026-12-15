import type pg from "pg";
import type { Db } from "./db.js";
import type { Config, StalwartConfig } from "./config.js";
import { composeMail } from "./message.js";
import { createJmapDraft, readJmapAttachment, readJmapMail, setJmapSeen, StalwartFailure, type JmapMail } from "./stalwart.js";

export type StoredMessage = {
  id: string;
  folder: string;
  from_address: string;
  recipients: string;
  subject: string;
  body_text: string;
  created_at: Date;
};

export function parseMessage(raw: string): { subject: string; body: string } {
  const separator = /\r?\n\r?\n/.exec(raw);
  const headers = separator ? raw.slice(0, separator.index) : raw;
  const payload = separator ? raw.slice(separator.index + separator[0].length) : "";
  const decoded = /^content-transfer-encoding:\s*base64\s*$/im.test(headers)
    ? Buffer.from(payload, "base64").toString("utf8")
    : payload;
  const subject = headers.replace(/\r?\n[ \t]+/g, " ").match(/^subject:\s*(.*)$/im)?.[1]?.trim() ?? "(no subject)";
  const readable = subject.replace(/(\?=)\s+(=\?UTF-8\?B\?)/gi, "$1$2")
    .replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/gi, (_word, value: string) => Buffer.from(value, "base64").toString("utf8"));
  return { subject: readable.slice(0, 200), body: decoded.replace(/\r\n/g, "\n").trim().slice(0, 100_000) };

}

export async function deliverCopies(db: Db, from: string, recipients: string[], raw: string): Promise<void> {
  const parsed = parseMessage(raw);
  const targets = await db.query<{ id: string; address: string }>(
    "SELECT id, address FROM mailboxes WHERE status = 'active' AND address = ANY($1::text[])",
    [[from, ...recipients]],
  );
  const byAddress = new Map(targets.rows.map((row) => [row.address, row.id]));
  const recipientList = recipients.join(", ");
  for (const recipient of recipients) {
    const local = recipient.slice(0, recipient.lastIndexOf("@"));
    if (local === "postmaster" || local === "abuse") {
      await db.query(
        `INSERT INTO service_messages (domain_id, recipient, from_address, subject, body_text)
         SELECT id, $2, $3, $4, $5 FROM domains WHERE name = $1 AND state = 'verified'`,
        [recipient.slice(recipient.lastIndexOf("@") + 1), recipient, from, parsed.subject, parsed.body],
      );
    }
    const mailboxId = byAddress.get(recipient);
    if (!mailboxId) continue;
    await db.query(
      `INSERT INTO messages (mailbox_id, folder, from_address, recipients, subject, body_text)
       VALUES ($1, 'inbox', $2, $3, $4, $5)`,
      [mailboxId, from, recipientList, parsed.subject, parsed.body],
    );
  }
  const senderId = byAddress.get(from);
  if (senderId) {
    await db.query(
      `INSERT INTO messages (mailbox_id, folder, from_address, recipients, subject, body_text)
       VALUES ($1, 'sent', $2, $3, $4, $5)`,
      [senderId, from, recipientList, parsed.subject, parsed.body],
    );
  }
}

export async function mailboxServer(db: Db, config: Pick<Config, "stalwart"> | undefined, mailboxId: string): Promise<{ config: StalwartConfig; accountId: string } | null> {
  if (!config?.stalwart) return null;
  const mailbox = await db.query<{ stalwart_id: string | null }>(
    "SELECT stalwart_id FROM mailboxes WHERE id = $1 AND status = 'active'", [mailboxId],
  );
  const accountId = mailbox.rows[0]?.stalwart_id;
  if (!accountId) throw new StalwartFailure(503, "The mailbox is still being set up.");
  return { config: config.stalwart, accountId };
}

export async function mailboxSenderName(db: Db, mailboxId: string): Promise<string> {
  const result = await db.query<{ sender_name: string | null }>("SELECT sender_name FROM mailboxes WHERE id = $1", [mailboxId]);
  return result.rows[0]?.sender_name ?? "";
}

function jmapMessage(item: JmapMail, folder: string): StoredMessage {
  const text = item.textBody?.map(({ partId }) => item.bodyValues?.[partId]?.value ?? "").join("\n").trim();
  return {
    id: `jmap:${item.id}`, folder, from_address: item.from?.map(({ email }) => email).join(", ") ?? "",
    recipients: item.to?.map(({ email }) => email).join(", ") ?? "", subject: item.subject ?? "(no subject)",
    body_text: text || item.preview || "", created_at: new Date(item.receivedAt ?? 0),
  };
}

export async function listMessages(db: pg.Pool, mailboxId: string, folder: "inbox" | "sent" | "draft", config?: Pick<Config, "stalwart">): Promise<StoredMessage[]> {
  const server = await mailboxServer(db, config, mailboxId);
  if (server) return (await readJmapMail(server.config, server.accountId, { role: folder === "draft" ? "drafts" : folder })).map((item) => jmapMessage(item, folder));
  const result = await db.query<StoredMessage>(
    `SELECT id, folder, from_address, recipients, subject, body_text, created_at
     FROM messages WHERE mailbox_id = $1 AND folder = $2
     ORDER BY created_at DESC LIMIT 30`,
    [mailboxId, folder],
  );
  return result.rows;
}

export async function searchMessages(db: pg.Pool, mailboxId: string, query: string, config?: Pick<Config, "stalwart">): Promise<StoredMessage[]> {
  const server = await mailboxServer(db, config, mailboxId);
  if (server) return (await readJmapMail(server.config, server.accountId, { text: query.slice(0, 80) })).map((item) => jmapMessage(item, ""));
  const result = await db.query<StoredMessage>(
    `SELECT id, folder, from_address, recipients, subject, body_text, created_at
     FROM messages
     WHERE mailbox_id = $1 AND (subject ILIKE $2 OR body_text ILIKE $2 OR from_address ILIKE $2)
     ORDER BY created_at DESC LIMIT 30`,
    [mailboxId, `%${query.slice(0, 80)}%`],
  );
  return result.rows;
}

export async function messageForMailbox(db: pg.Pool, mailboxId: string, messageId: string, config?: Pick<Config, "stalwart">): Promise<StoredMessage | null> {
  const server = await mailboxServer(db, config, mailboxId);
  if (server && messageId.startsWith("jmap:")) {
    const [item] = await readJmapMail(server.config, server.accountId, { id: messageId.slice(5) });
    return item ? jmapMessage(item, "") : null;
  }
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) return null;
  const result = await db.query<StoredMessage>(
    `SELECT id, folder, from_address, recipients, subject, body_text, created_at
     FROM messages WHERE id = $1 AND mailbox_id = $2`,
    [messageId, mailboxId],
  );
  return result.rows[0] ?? null;
}

export async function setMessageSeen(db: pg.Pool, mailboxId: string, messageId: string, seen: boolean, config?: Pick<Config, "stalwart">): Promise<boolean> {
  const server = await mailboxServer(db, config, mailboxId);
  if (server && messageId.startsWith("jmap:")) return setJmapSeen(server.config, server.accountId, messageId.slice(5), seen);
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) return false;
  const result = await db.query("UPDATE messages SET seen = $3 WHERE id = $1 AND mailbox_id = $2", [messageId, mailboxId, seen]);
  return (result.rowCount ?? 0) === 1;
}

export async function mailboxAttachments(db: Db, config: Pick<Config, "stalwart">, mailboxId: string, messageId: string, attachmentId: string) {
  const server = await mailboxServer(db, config, mailboxId);
  if (!server || !messageId.startsWith("jmap:")) throw new Error("This message has no available attachments.");
  const [message] = await readJmapMail(server.config, server.accountId, { id: messageId.slice(5) });
  if (!message) throw new Error("That message is not in this mailbox.");
  const attachments = (message.attachments ?? []).map(({ blobId, name, type, size }) => ({ id: blobId, name, type, size }));
  if (!attachmentId) return { attachments };
  const attachment = attachments.find(({ id }) => id === attachmentId);
  if (!attachment) throw new Error("That attachment is not on this message.");
  if (attachment.size > 1024 * 1024) throw new Error("That attachment is larger than 1 MiB.");
  return { ...attachment, base64: await readJmapAttachment(server.config, server.accountId, attachment.id) };
}

export async function purgeExpiredMail(db: pg.Pool): Promise<number> {
  const result = await db.query(
    `DELETE FROM messages
     WHERE mailbox_id IN (
       SELECT id FROM mailboxes WHERE status = 'deleted' AND purge_at IS NOT NULL AND purge_at <= now()
     )`,
  );
  await db.query(
    `DELETE FROM events WHERE mailbox_id IN (
       SELECT id FROM mailboxes WHERE status = 'deleted' AND purge_at <= now()
     )`,
  );
  return result.rowCount ?? 0;
}

export type StoredEvent = { id: string; title: string; starts_at: Date; ends_at: Date; cancelled: boolean };

export async function listEvents(db: pg.Pool, mailboxId: string): Promise<StoredEvent[]> {
  const result = await db.query<StoredEvent>(
    `SELECT id, title, starts_at, ends_at, cancelled FROM events
     WHERE mailbox_id = $1 AND cancelled = false AND ends_at >= now() - interval '1 day'
     ORDER BY starts_at LIMIT 50`,
    [mailboxId],
  );
  return result.rows;
}

export async function createEvent(db: pg.Pool, mailboxId: string, title: string, startsAt: string, endsAt: string): Promise<StoredEvent> {
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error("An event needs a title.");
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    throw new Error("The event needs a start and a later end.");
  }
  const result = await db.query<StoredEvent>(
    `INSERT INTO events (mailbox_id, title, starts_at, ends_at)
     VALUES ($1, $2, $3, $4)
     RETURNING id, title, starts_at, ends_at, cancelled`,
    [mailboxId, clean, start.toISOString(), end.toISOString()],
  );
  return result.rows[0]!;
}

export async function saveDraft(db: pg.Pool, mailboxId: string, from: string, to: string, subject: string, text: string, config?: Pick<Config, "stalwart">): Promise<string> {
  const server = await mailboxServer(db, config, mailboxId);
  if (server) {
    const senderName = await mailboxSenderName(db, mailboxId);
    const message = composeMail(from, to.split(/[, ]+/).filter(Boolean), subject, text, { allowEmptyRecipients: true, senderName });
    return `jmap:${await createJmapDraft(server.config, server.accountId, message.raw)}`;
  }
  const result = await db.query<{ id: string }>(
    `INSERT INTO messages (mailbox_id, folder, from_address, recipients, subject, body_text)
     VALUES ($1, 'draft', $2, $3, $4, $5) RETURNING id`,
    [mailboxId, from, to.slice(0, 500), subject.slice(0, 200), text.slice(0, 100_000)],
  );
  return result.rows[0]!.id;
}

export async function getEvent(db: pg.Pool, mailboxId: string, eventId: string): Promise<StoredEvent | null> {
  const result = await db.query<StoredEvent>(
    "SELECT id, title, starts_at, ends_at, cancelled FROM events WHERE id = $1 AND mailbox_id = $2",
    [eventId, mailboxId],
  );
  return result.rows[0] ?? null;
}

export async function updateEvent(db: pg.Pool, mailboxId: string, eventId: string, title: string, startsAt: string, endsAt: string): Promise<boolean> {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) throw new Error("The event needs a start and a later end.");
  const result = await db.query(
    "UPDATE events SET title = $3, starts_at = $4, ends_at = $5 WHERE id = $1 AND mailbox_id = $2 AND cancelled = false",
    [eventId, mailboxId, title.trim().slice(0, 200), start.toISOString(), end.toISOString()],
  );
  return (result.rowCount ?? 0) === 1;
}

export async function rsvpEvent(db: pg.Pool, mailboxId: string, eventId: string, answer: string): Promise<boolean> {
  if (!["yes", "no", "maybe"].includes(answer)) throw new Error("RSVP must be yes, no, or maybe.");
  const result = await db.query("UPDATE events SET rsvp = $3 WHERE id = $1 AND mailbox_id = $2", [eventId, mailboxId, answer]);
  return (result.rowCount ?? 0) === 1;
}

export async function cancelEvent(db: pg.Pool, mailboxId: string, eventId: string): Promise<boolean> {
  const result = await db.query(
    "UPDATE events SET cancelled = true WHERE id = $1 AND mailbox_id = $2 AND cancelled = false",
    [eventId, mailboxId],
  );
  return (result.rowCount ?? 0) === 1;
}
