import net from "node:net";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { BrevoFailure, relayToBrevo } from "./brevo.js";
import { INTERNAL_PER_DAY, MESSAGE_BYTES, type Config } from "./config.js";
import { asSystem } from "./db.js";
import { sha256 } from "./crypto.js";
import { deliverCopies, parseMessage } from "./mailstore.js";
import { envelopeAddress } from "./message.js";
import { commitReservation, Refusal, reserve } from "./quota.js";

export type AcceptedMail = { from: string; recipients: string[]; raw: string; queueId?: string };
type MailResult = { smtp: number; message: string };
type GateConfig = Pick<Config, "brevoMode" | "brevo" | "stripe" | "gateHost" | "gateSecret">;
const oversized = { smtp: 552, message: "Message is larger than 25 MiB." };
const pending = { smtp: 452, message: "The delivery is awaiting confirmation." };

export async function externalRecipients(db: pg.Pool, recipients: string[]): Promise<string[]> {
  const domains = recipients.map((address) => address.slice(address.lastIndexOf("@") + 1));
  const hosted = await asSystem(() => db.query<{ name: string }>(
    "SELECT name FROM domains WHERE ownership_verified_at IS NOT NULL AND (state = 'verified' OR (state = 'verifying' AND stalwart_id IS NOT NULL)) AND name = ANY($1::text[])",
    [domains],
  ));
  const names = new Set(hosted.rows.map((row) => row.name));
  return recipients.filter((_address, index) => !names.has(domains[index]!));
}

export async function acceptMail(
  db: pg.Pool, config: Pick<Config, "brevoMode" | "brevo" | "stripe">, input: AcceptedMail, source: "app" | "stalwart" = "app",
): Promise<MailResult> {
  return asSystem(() => acceptInSystemScope(db, config, input, source));
}

async function acceptInSystemScope(
  db: pg.Pool, config: Pick<Config, "brevoMode" | "brevo" | "stripe">, input: AcceptedMail, source: "app" | "stalwart",
): Promise<MailResult> {
  const from = envelopeAddress(input.from);
  const parsed = input.recipients.map(envelopeAddress);
  if (!from || !parsed.length || parsed.some((address) => !address)) return { smtp: 550, message: "Valid sender and recipient addresses are required." };
  if (Buffer.byteLength(input.raw) > MESSAGE_BYTES) return oversized;
  const recipients = [...new Set(parsed as string[])].sort();
  // Stalwart applies its native local route before handing a delivery to the relay.
  const external = source === "stalwart" && config.brevoMode === "live" ? recipients : await externalRecipients(db, recipients);
  const headers = input.raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const messageId = headers.match(/^message-id:[ \t]*<([^<>\s]{1,254})>/im)?.[1];
  const queueId = input.queueId ?? (source === "stalwart"
    ? `relay:${sha256(JSON.stringify([from, recipients, messageId ?? sha256(input.raw)]))}`
    : randomUUID());
  try {
    const reservation = await reserve(db, { queueId, mailboxAddress: from, externalRecipients: external.length, bodyHash: sha256(parseMessage(input.raw).body), stripeMode: config.stripe?.mode });
    if (reservation.previousState === "spent") return { smtp: 250, message: "Accepted" };
    if (reservation.previousState === "rejected") return { smtp: 550, message: "This delivery was refused." };
    if (reservation.alreadyReserved) return pending;

    if (reservation.channel === "external" && config.brevoMode === "live") {
      if (!config.brevo) {
        await commitReservation(db, queueId, "released");
        return { smtp: 452, message: "The relay is temporarily unavailable." };
      }
      let relay: Awaited<ReturnType<typeof relayToBrevo>>;
      try {
        relay = await relayToBrevo(config.brevo, { from, recipients: external, raw: input.raw });
      } catch (error) {
        const uncertain = error instanceof BrevoFailure && error.deliveryUncertain;
        await commitReservation(db, queueId, uncertain ? "uncertain" : "released");
        return uncertain ? pending : { smtp: 452, message: "The relay is temporarily unavailable." };
      }
      // A failed database write leaves the reservation held, preventing a second send.
      await commitReservation(db, queueId, relay.accepted ? "spent" : relay.permanent ? "rejected" : "released");
      return { smtp: relay.accepted ? 250 : relay.permanent ? 550 : 452, message: relay.detail };
    }

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await deliverCopies(client, from, recipients, input.raw);
      await commitReservation(client, queueId, "spent");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      await commitReservation(client, queueId, "released");
      throw error;
    } finally {
      client.release();
    }
    return { smtp: 250, message: "Accepted" };
  } catch (error) {
    if (error instanceof Refusal) return { smtp: error.refusal === "temporary" ? 452 : 550, message: error.message };
    throw error;
  }
}

export function startGate(db: pg.Pool, config: GateConfig, port = 2526): Promise<net.Server> {
  const host = config.gateHost || "127.0.0.1";
  const requireAuth = config.brevoMode === "live" || !!config.gateSecret;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    socket.setTimeout(45_000, () => socket.end("421 Connection timed out\r\n"));
    const peer = socket.remoteAddress?.replace(/^::ffff:/, "");
    if (requireAuth && peer !== host && peer !== "127.0.0.1" && peer !== "::1") {
      socket.end("421 Local relay only\r\n");
      return;
    }
    const say = (line: string) => socket.write(`${line}\r\n`);
    let buffer = "";
    let bytes = 0;
    let from = "";
    const recipients: string[] = [];
    let mode: "line" | "body" | "auth" = "line";
    let authenticated = !requireAuth;
    let busy = false;
    let closed = false;
    const close = (line: string) => { closed = true; socket.end(`${line}\r\n`); };
    const consume = (count: number) => {
      const value = buffer.slice(0, count);
      buffer = buffer.slice(count);
      bytes -= Buffer.byteLength(value);
      return value;
    };
    const auth = (code: string) => {
      if (!config.gateSecret || code.length > 2048) { close("535 Authentication failed"); return; }
      const parts = Buffer.from(code, "base64").toString("utf8").split("\0");
      const expected = Buffer.from(config.gateSecret);
      const supplied = Buffer.from(parts[2] ?? "");
      if (parts.length !== 3 || parts[1] !== "mtnmail-gate" || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        close("535 Authentication failed");
        return;
      }
      authenticated = true;
      say("235 Authenticated");
    };
    say("220 mtnmail-gate ESMTP");
    socket.on("data", (chunk: string) => {
      if (closed) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MESSAGE_BYTES + 1024 * 1024) { close("552 Message is too large"); return; }
      buffer += chunk;
      void drain();
    });
    async function drain(): Promise<void> {
      if (busy || closed) return;
      busy = true;
      try {
        while (!closed) {
          if (mode === "body") {
            const marker = buffer.indexOf("\r\n.\r\n");
            if (marker < 0) break;
            const raw = consume(marker + 5).slice(0, -5).replace(/(^|\r\n)\.\./g, "$1.");
            mode = "line";
            socket.setTimeout(90_000);
            const result = await acceptMail(db, config, { from, recipients: [...recipients], raw }, "stalwart");
            socket.setTimeout(45_000);
            say(`${result.smtp} ${result.message.replace(/[\r\n]/g, " ")}`);
            from = "";
            recipients.length = 0;
            continue;
          }
          const end = buffer.indexOf("\r\n");
          if (end < 0) {
            if (bytes > 4096) close("500 Command is too long");
            break;
          }
          if (end > 4096) { close("500 Command is too long"); break; }
          const line = consume(end + 2).slice(0, -2);
          const upper = line.toUpperCase();
          if (mode === "auth") { mode = "line"; auth(line); }
          else if (upper.startsWith("EHLO ")) say(requireAuth ? "250-mtnmail-gate\r\n250 AUTH PLAIN" : "250 mtnmail-gate");
          else if (upper.startsWith("HELO ")) say("250 mtnmail-gate");
          else if (upper === "QUIT") close("221 Bye");
          else if (upper === "NOOP") say("250 OK");
          else if (requireAuth && !authenticated && (upper === "AUTH PLAIN" || upper.startsWith("AUTH PLAIN "))) {
            if (line.length > 10) auth(line.slice(11));
            else { mode = "auth"; say("334 "); }
          } else if (!authenticated) say("530 Authentication required");
          else if (upper.startsWith("MAIL FROM:")) {
            from = commandAddress(line, "MAIL FROM:") ?? "";
            recipients.length = 0;
            say(from ? "250 OK" : "550 Bad sender");
          } else if (upper.startsWith("RCPT TO:")) {
            const recipient = commandAddress(line, "RCPT TO:");
            if (!from) say("503 Send MAIL FROM first");
            else if (!recipient) say("550 Bad recipient");
            else if (recipients.length >= INTERNAL_PER_DAY) say("452 Too many recipients");
            else { recipients.push(recipient); say("250 OK"); }
          } else if (upper === "DATA") {
            if (!from || !recipients.length) say("503 Send MAIL FROM and RCPT TO first");
            else { mode = "body"; say("354 End data with <CR><LF>.<CR><LF>"); }
          } else if (upper === "RSET") {
            from = "";
            recipients.length = 0;
            say("250 OK");
          } else say("502 Command not implemented");
        }
      } catch {
        close("451 Delivery temporarily unavailable");
      } finally {
        busy = false;
      }
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

function commandAddress(line: string, prefix: string): string | null {
  const value = line.slice(prefix.length).trim();
  const bracketed = /^<([^<>]+)>(?: [A-Za-z][A-Za-z0-9-]*(?:=[^\s]+)?)*$/.exec(value);
  return envelopeAddress(bracketed?.[1] ?? value);
}
