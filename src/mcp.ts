import type pg from "pg";
import { scoped } from "./db.js";
import type { Config } from "./config.js";
import { sha256 } from "./crypto.js";
import { submitMailboxMessage } from "./submission.js";
import { listMessages, mailboxAttachments, messageForMailbox, saveDraft, searchMessages, setMessageSeen } from "./mailstore.js";
import { mailboxCalendar } from "./calendar.js";
import { usageForMailbox } from "./quota.js";

type Rpc = { jsonrpc?: string; id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };

const TOOLS = [
  { name: "whoami", description: "The mailbox this key can use.", inputSchema: { type: "object", properties: {} } },
  { name: "list_identities", description: "Addresses this key can send as.", inputSchema: { type: "object", properties: {} } },
  { name: "list_mailboxes", description: "Folders in this mailbox.", inputSchema: { type: "object", properties: {} } },
  { name: "get_thread", description: "One message as text.", inputSchema: { type: "object", properties: { messageId: { type: "string" } }, required: ["messageId"] } },
  { name: "download_attachment", description: "List attachments or download one as base64, up to 1 MiB.", inputSchema: { type: "object", properties: { messageId: { type: "string" }, attachmentId: { type: "string" } }, required: ["messageId"] } },
  { name: "save_draft", description: "Save a draft.", inputSchema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" }, text: { type: "string" } }, required: ["text"] } },
  { name: "list_calendars", description: "Calendars for this mailbox.", inputSchema: { type: "object", properties: {} } },
  { name: "get_event", description: "One calendar event.", inputSchema: { type: "object", properties: { eventId: { type: "string" } }, required: ["eventId"] } },
  { name: "get_availability", description: "Events between two times.", inputSchema: { type: "object", properties: { startsAt: { type: "string" }, endsAt: { type: "string" } }, required: ["startsAt", "endsAt"] } },
  { name: "update_event", description: "Change one event.", inputSchema: { type: "object", properties: { eventId: { type: "string" }, title: { type: "string" }, startsAt: { type: "string" }, endsAt: { type: "string" } }, required: ["eventId", "title", "startsAt", "endsAt"] } },
  { name: "rsvp", description: "Answer yes, no, or maybe.", inputSchema: { type: "object", properties: { eventId: { type: "string" }, answer: { type: "string" } }, required: ["eventId", "answer"] } },
  { name: "list_inbox", description: "Recent inbox messages for this mailbox, plus the send allowance.", inputSchema: { type: "object", properties: {} } },
  { name: "search_mail", description: "Search this mailbox by subject, body, or sender.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "send_email", description: "Send from this mailbox. Uses the same daily and weekly cap as the website.", inputSchema: { type: "object", properties: { to: { type: "array", items: { type: "string" } }, subject: { type: "string" }, text: { type: "string" } }, required: ["to", "subject", "text"] } },
  { name: "reply", description: "Reply to one message in this mailbox.", inputSchema: { type: "object", properties: { messageId: { type: "string" }, text: { type: "string" } }, required: ["messageId", "text"] } },
  { name: "set_mail_state", description: "Mark one message seen or unseen.", inputSchema: { type: "object", properties: { messageId: { type: "string" }, seen: { type: "boolean" } }, required: ["messageId", "seen"] } },
  { name: "list_events", description: "Upcoming calendar events for this mailbox.", inputSchema: { type: "object", properties: {} } },
  { name: "create_event", description: "Add a calendar event.", inputSchema: { type: "object", properties: { title: { type: "string" }, startsAt: { type: "string" }, endsAt: { type: "string" } }, required: ["title", "startsAt", "endsAt"] } },
  { name: "cancel_event", description: "Cancel one calendar event.", inputSchema: { type: "object", properties: { eventId: { type: "string" } }, required: ["eventId"] } },
];

export async function handleMcp(db: pg.Pool, config: Config, authorization: string | undefined, body: Rpc): Promise<unknown> {
  if (body.method === "initialize") {
    return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mtnmail", version: "0.1.0" } };
  }
  if (body.method === "notifications/initialized" || body.method === "initialized") return {};
  const mailbox = await mailboxFromKey(db, authorization);
  if (body.method === "tools/list") return { tools: TOOLS };
  if (body.method === "tools/call") {
    const name = body.params?.name ?? "";
    const args = body.params?.arguments ?? {};
    const text = await scoped({ mailbox: mailbox.id }, () => callTool(db, config, mailbox, name, args));
    await db.query("INSERT INTO audit_log (actor, action, object_id, detail) VALUES ($1, $2, $3, '')", [
      mailbox.address,
      `mcp.${name}`,
      typeof args.messageId === "string" ? args.messageId : typeof args.eventId === "string" ? args.eventId : mailbox.id,
    ]);
    return { content: [{ type: "text", text }] };
  }
  throw new Error(`Unknown method ${body.method ?? ""}.`);
}

async function mailboxFromKey(db: pg.Pool, authorization: string | undefined): Promise<{ id: string; address: string }> {
  const secret = authorization?.replace(/^Bearer\s+/i, "").trim() ?? "";
  if (!secret.startsWith("mtn_")) throw new Error("An API key is required.");
  const hash = sha256(secret);
  const found = await scoped({ key: hash }, () => db.query<{ id: string; address: string; api_access: string }>(
    `SELECT m.id, m.address, m.api_access
     FROM api_keys k JOIN mailboxes m ON m.id = k.mailbox_id
     WHERE k.secret_hash = $1 AND k.revoked_at IS NULL AND m.status = 'active'`,
    [hash],
  ));
  const row = found.rows[0];
  if (!row || row.api_access === "locked") throw new Error("That API key cannot be used.");
  return { id: row.id, address: row.address };
}

async function callTool(db: pg.Pool, config: Config, mailbox: { id: string; address: string }, name: string, args: Record<string, unknown>): Promise<string> {
  if (name === "whoami" || name === "list_identities") return JSON.stringify({ address: mailbox.address, identities: [mailbox.address] });
  if (name === "list_mailboxes") return JSON.stringify({ folders: ["inbox", "sent", "draft"] });
  const calendar = () => mailboxCalendar(db, config, mailbox.id, mailbox.address);
  if (name === "list_calendars") return JSON.stringify({ calendars: await (await calendar()).calendars() });
  if (name === "download_attachment") {
    return JSON.stringify(await mailboxAttachments(db, config, mailbox.id, String(args.messageId ?? ""), String(args.attachmentId ?? "")));
  }
  if (name === "get_thread") {
    const messageId = typeof args.messageId === "string" ? args.messageId : "";
    const message = await messageForMailbox(db, mailbox.id, messageId, config);
    if (!message) throw new Error("That message is not in this mailbox.");
    const text = message.body_text.slice(0, 1024 * 1024);
    return JSON.stringify({ id: message.id, from: message.from_address, subject: message.subject, text });
  }
  if (name === "save_draft") {
    const id = await saveDraft(db, mailbox.id, mailbox.address, typeof args.to === "string" ? args.to : "", typeof args.subject === "string" ? args.subject : "", typeof args.text === "string" ? args.text : "", config);
    return JSON.stringify({ id });
  }
  if (name === "get_event") {
    const event = await (await calendar()).get(typeof args.eventId === "string" ? args.eventId : "");
    if (!event) throw new Error("That event is not on this calendar.");
    return JSON.stringify(event);
  }
  if (name === "get_availability") {
    const start = new Date(typeof args.startsAt === "string" ? args.startsAt : "");
    const end = new Date(typeof args.endsAt === "string" ? args.endsAt : "");
    const items = (await (await calendar()).list()).filter((item) => item.starts_at < end && item.ends_at > start);
    return JSON.stringify({ items });
  }
  if (name === "update_event") {
    const updated = await (await calendar()).update(String(args.eventId ?? ""), String(args.title ?? ""), String(args.startsAt ?? ""), String(args.endsAt ?? ""));
    if (!updated) throw new Error("That event is not on this calendar.");
    return JSON.stringify({ id: args.eventId, updated: true });
  }
  if (name === "rsvp") {
    const updated = await (await calendar()).rsvp(String(args.eventId ?? ""), String(args.answer ?? ""));
    if (!updated) throw new Error("That event is not on this calendar.");
    return JSON.stringify({ id: args.eventId, answer: args.answer });
  }
  if (name === "list_inbox") {
    const usage = await usageForMailbox(db, mailbox.id);
    const items = await listMessages(db, mailbox.id, "inbox", config);
    return JSON.stringify({
      address: mailbox.address,
      items: items.map((item) => ({ id: item.id, from: item.from_address, subject: item.subject, text: item.body_text })),
      sentToday: usage.today,
      sentThisWeek: usage.week,
    });
  }
  if (name === "search_mail") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) throw new Error("A search query is required.");
    const items = await searchMessages(db, mailbox.id, query, config);
    return JSON.stringify({ items: items.map((item) => ({ id: item.id, from: item.from_address, subject: item.subject, text: item.body_text })) });
  }
  if (name === "reply") {
    const messageId = typeof args.messageId === "string" ? args.messageId : "";
    const text = typeof args.text === "string" ? args.text : "";
    const original = await messageForMailbox(db, mailbox.id, messageId, config);
    if (!original) throw new Error("That message is not in this mailbox.");
    const subject = original.subject.toLowerCase().startsWith("re:") ? original.subject : `Re: ${original.subject}`;
    const result = await submitMailboxMessage(db, config, mailbox, [original.from_address], subject, text);
    if (result.smtp !== 250) throw new Error(result.message);
    return JSON.stringify({ accepted: true, detail: result.message });
  }
  if (name === "set_mail_state") {
    const messageId = typeof args.messageId === "string" ? args.messageId : "";
    const seen = args.seen === true;
    const updated = await setMessageSeen(db, mailbox.id, messageId, seen, config);
    if (!updated) throw new Error("That message is not in this mailbox.");
    return JSON.stringify({ id: messageId, seen });
  }
  if (name === "list_events") {
    const items = await (await calendar()).list();
    return JSON.stringify({
      items: items.map((item) => ({ id: item.id, title: item.title, startsAt: item.starts_at, endsAt: item.ends_at })),
    });
  }
  if (name === "create_event") {
    const title = typeof args.title === "string" ? args.title : "";
    const startsAt = typeof args.startsAt === "string" ? args.startsAt : "";
    const endsAt = typeof args.endsAt === "string" ? args.endsAt : "";
    const event = await (await calendar()).create(title, startsAt, endsAt);
    return JSON.stringify({ id: event.id, title: event.title });
  }
  if (name === "cancel_event") {
    const eventId = typeof args.eventId === "string" ? args.eventId : "";
    const cancelled = await (await calendar()).cancel(eventId);
    if (!cancelled) throw new Error("That event is not on this calendar.");
    return JSON.stringify({ id: eventId, cancelled: true });
  }
  if (name === "send_email") {
    const to = Array.isArray(args.to) ? args.to.filter((item): item is string => typeof item === "string") : [];
    const subject = typeof args.subject === "string" ? args.subject : "";
    const text = typeof args.text === "string" ? args.text : "";
    const result = await submitMailboxMessage(db, config, mailbox, to, subject, text);
    if (result.smtp !== 250) throw new Error(result.message);
    return JSON.stringify({ accepted: true, detail: result.message });
  }
  throw new Error(`Unknown tool ${name}.`);
}
