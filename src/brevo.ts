import net from "node:net";
import tls from "node:tls";
import type { BrevoConfig } from "./config.js";
import type { DnsRecord } from "./records.js";
import { envelopeAddress } from "./message.js";

const API = "https://api.brevo.com";
const RELAY_HOST = "smtp-relay.brevo.com";
const RELAY_PORT = 587;

export class BrevoFailure extends Error {
  constructor(message: string, readonly deliveryUncertain = false) {
    super(message);
    this.name = "BrevoFailure";
  }
}

export type BrevoDomainState = {
  authenticated: boolean;
  verified: boolean;
  records: DnsRecord[];
};

export type BrevoProbe = {
  email: string;
  domains: { name: string; authenticated: boolean; verified: boolean }[];
  smtp: "authenticated";
};

export async function probeBrevo(brevo: BrevoConfig): Promise<BrevoProbe> {
  const account = await api(brevo.apiKey, "GET", "/v3/account");
  const email = typeof account.email === "string" ? account.email : "";
  const listed = await api(brevo.apiKey, "GET", "/v3/senders/domains");
  const domains = domainRows(listed).map((row) => ({
    name: row.name,
    authenticated: row.authenticated,
    verified: row.verified,
  }));
  await smtpSession(brevo, async () => {});
  return { email, domains, smtp: "authenticated" };
}

/** Brevo answers "already exists" with 400, 409, or 404 depending on the account. */
export function brevoDomainAlreadyExists(status: number, body: string): boolean {
  if (status === 400 || status === 409) return true;
  return status === 404 && /already exists/i.test(body);
}

export async function registerSenderDomain(apiKey: string, domain: string): Promise<BrevoDomainState & { created: boolean }> {
  const created = await apiRaw(apiKey, "POST", "/v3/senders/domains", JSON.stringify({ name: domain }));
  if (created.status !== 200 && created.status !== 201) {
    if (brevoDomainAlreadyExists(created.status, created.body)) return { ...await readDomain(apiKey, domain, ""), created: false };
    throw new BrevoFailure("Brevo did not accept the domain.");
  }
  const records = mapBrevoDns(readJson(created.body));
  if (records.length) return { authenticated: false, verified: false, records, created: true };
  return { ...await readDomain(apiKey, domain, ""), created: true };
}

export async function authenticateSenderDomain(apiKey: string, domain: string): Promise<BrevoDomainState> {
  const requested = await apiRaw(apiKey, "PUT", `/v3/senders/domains/${encodeURIComponent(domain)}/authenticate`);
  if (requested.status === 404) return registerSenderDomain(apiKey, domain);
  // A 400 can mean Brevo has yet to see the DNS records. Read its current flags.
  if (requested.status !== 200 && requested.status !== 400) throw new BrevoFailure("Brevo could not verify the domain.");
  return readDomain(apiKey, domain, "");
}

export async function deleteSenderDomain(apiKey: string, domain: string): Promise<void> {
  const removed = await apiRaw(apiKey, "DELETE", `/v3/senders/domains/${encodeURIComponent(domain)}`);
  if (removed.status === 404 || removed.status === 204 || removed.status === 200) return;
  throw new BrevoFailure("Brevo did not remove the domain.");
}

export async function sendTransactionalEmail(apiKey: string, input: {
  from: string; to: string; subject: string; text: string; html: string;
}): Promise<void> {
  const response = await apiRaw(apiKey, "POST", "/v3/smtp/email", JSON.stringify({
    sender: { email: input.from, name: "MTNMail" },
    to: [{ email: input.to }],
    subject: input.subject,
    textContent: input.text,
    htmlContent: input.html,
  }));
  if (response.status !== 201) throw new BrevoFailure("The verification email could not be sent.");
}

export async function relayToBrevo(
  brevo: BrevoConfig,
  input: { from: string; recipients: string[]; raw: string },
): Promise<{ accepted: boolean; permanent: boolean; detail: string }> {
  if (!envelopeAddress(input.from) || !input.recipients.every(envelopeAddress)) throw new BrevoFailure("Invalid email address.");
  let result = { accepted: false, permanent: false, detail: "Brevo did not accept the message." };
  await smtpSession(brevo, async (say) => {
    const mail = await say(`MAIL FROM:<${input.from}>`);
    if (!mail.startsWith("250")) {
      result = { accepted: false, permanent: mail.startsWith("5"), detail: mail };
      return;
    }
    for (const recipient of input.recipients) {
      const rcpt = await say(`RCPT TO:<${recipient}>`);
      if (!rcpt.startsWith("250")) {
        result = { accepted: false, permanent: rcpt.startsWith("5"), detail: rcpt };
        return;
      }
    }
    const data = await say("DATA");
    if (!data.startsWith("354")) {
      result = { accepted: false, permanent: data.startsWith("5"), detail: data };
      return;
    }
    const stuffed = input.raw.replace(/(^|\r\n)\./g, "$1..");
    let accepted: string;
    try {
      accepted = await say(`${stuffed}\r\n.`);
    } catch {
      throw new BrevoFailure("Delivery confirmation was interrupted.", true);
    }
    result = accepted.startsWith("250")
      ? { accepted: true, permanent: false, detail: "Accepted" }
      : { accepted: false, permanent: accepted.startsWith("5"), detail: accepted };
  });
  return {
    ...result,
    detail: redact(result.detail, [brevo.apiKey, brevo.smtpKey, brevo.smtpLogin]),
  };
}

export async function verifyBrevoRelay(config: BrevoConfig): Promise<boolean> {
  let accepted = false;
  await smtpSession(config, async (send) => {
    accepted = (await send("NOOP")).startsWith("250");
  });
  return accepted;
}

export function mapBrevoDns(payload: unknown): DnsRecord[] {
  if (!payload || typeof payload !== "object") return [];
  const dns = (payload as Record<string, unknown>).dns_records;
  if (!dns || typeof dns !== "object" || Array.isArray(dns)) return [];
  const records = dns as Record<string, unknown>;
  const mapped: DnsRecord[] = [];
  for (const key of ["brevo_code", "dkim_record", "dkim", "dkim1Record", "dkim2Record", "dmarc_record", "dmarc"]) {
    const raw = records[key];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const type = String(record.type ?? "").toUpperCase();
    if (type !== "TXT" && type !== "CNAME") continue;
    const value = typeof record.value === "string" ? record.value.trim() : "";
    if (!value || value.length > 4000) continue;
    const hostName = typeof record.host_name === "string" ? record.host_name : typeof record.host === "string" ? record.host : "";
    const host = hostName.trim().replace(/\.$/, "");
    const normalized = !host || (key === "brevo_code" && host.toUpperCase() === "NA") ? "@" : host;
    if (normalized.length > 253 || /\s/.test(normalized)) continue;
    if (mapped.some((item) => item.type === type && item.host === normalized && item.value === value)) continue;
    mapped.push({ type, host: normalized, value, source: "brevo" });
  }
  return mapped;
}

async function readDomain(apiKey: string, domain: string, earlierBody: string): Promise<BrevoDomainState> {
  const read = await apiRaw(apiKey, "GET", `/v3/senders/domains/${encodeURIComponent(domain)}`);
  if (read.status !== 200) throw new BrevoFailure("Brevo could not verify the domain.");
  const payload = readJson(read.body);
  const flags = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  let records = mapBrevoDns(payload);
  if (!records.length) records = mapBrevoDns(readJson(earlierBody));
  return { authenticated: flags.authenticated === true, verified: flags.verified === true, records };
}

function domainRows(payload: Record<string, unknown>): { name: string; authenticated: boolean; verified: boolean }[] {
  const list = Array.isArray(payload.domains) ? payload.domains : Array.isArray(payload) ? payload : [];
  return list.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const name = typeof row.domain_name === "string" ? row.domain_name : typeof row.domain === "string" ? row.domain : "";
    if (!name) return [];
    return [{ name, authenticated: row.authenticated === true, verified: row.verified === true }];
  });
}

async function api(apiKey: string, method: "GET" | "POST" | "PUT", path: string, body?: string): Promise<Record<string, unknown>> {
  const response = await apiRaw(apiKey, method, path, body);
  const payload = readJson(response.body);
  return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
}

async function apiRaw(apiKey: string, method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: string): Promise<{ status: number; body: string }> {
  if (!path.startsWith("/v3/")) throw new BrevoFailure("Brevo could not be reached.");
  let response: Response;
  let text: string;
  try {
    response = await fetch(new URL(path, API), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: {
        "api-key": apiKey,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body,
    });
    text = await response.text();
  } catch {
    throw new BrevoFailure("Brevo could not be reached.");
  }
  if (response.status === 401 || response.status === 403) throw new BrevoFailure("Brevo rejected the API key.");
  if (response.status >= 500) throw new BrevoFailure("Brevo could not be reached.");
  return { status: response.status, body: text.slice(0, 200_000) };
}

function readJson(body: string): unknown {
  if (!body.trim()) return {};
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return {};
  }
}

function redact(text: string, secrets: string[]): string {
  let out = text.replace(/[\r\n]+/g, " ");
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  return out.slice(0, 240);
}

async function smtpSession(brevo: BrevoConfig, use: (say: (line: string) => Promise<string>) => Promise<void>): Promise<void> {
  const plain = net.connect({ host: RELAY_HOST, port: RELAY_PORT });
  plain.setTimeout(20000);
  plain.on("timeout", () => plain.destroy());
  try {
    await once(plain, "connect");
    const buffer = { text: "" };
    const greeting = await readReply(plain, buffer);
    if (!greeting.startsWith("220")) throw new BrevoFailure("Brevo SMTP did not greet.");
    const first = await send(plain, buffer, "EHLO mtnmail.test");
    if (!first.startsWith("250")) throw new BrevoFailure("Brevo SMTP refused the greeting.");
    const ready = await send(plain, buffer, "STARTTLS");
    if (!ready.startsWith("220")) throw new BrevoFailure("Brevo SMTP did not start TLS.");
    const secure = tls.connect({ socket: plain, servername: RELAY_HOST });
    secure.setTimeout(20000);
    secure.on("timeout", () => secure.destroy());
    await once(secure, "secureConnect");
    const secureBuffer = { text: "" };
    const again = await send(secure, secureBuffer, "EHLO mtnmail.test");
    if (!again.startsWith("250")) throw new BrevoFailure("Brevo SMTP refused the greeting.");
    const login = await send(secure, secureBuffer, "AUTH LOGIN");
    if (!login.startsWith("334")) throw new BrevoFailure("Brevo SMTP refused authentication.");
    const user = await send(secure, secureBuffer, Buffer.from(brevo.smtpLogin).toString("base64"));
    if (!user.startsWith("334")) throw new BrevoFailure("Brevo rejected the SMTP login.");
    const pass = await send(secure, secureBuffer, Buffer.from(brevo.smtpKey).toString("base64"));
    if (!pass.startsWith("235")) throw new BrevoFailure("Brevo rejected the SMTP login.");
    await use((line) => send(secure, secureBuffer, line));
    secure.end("QUIT\r\n");
  } catch (error) {
    plain.destroy();
    if (error instanceof BrevoFailure) throw error;
    throw new BrevoFailure("The Brevo relay could not be reached.");
  }
}

function send(socket: net.Socket, buffer: { text: string }, line: string): Promise<string> {
  socket.write(`${line}\r\n`);
  return readReply(socket, buffer);
}

function readReply(socket: net.Socket, buffer: { text: string }): Promise<string> {
  return readLine(socket, buffer).then(async (line) => {
    if (line.length >= 4 && line[3] === "-") {
      const rest = await readReply(socket, buffer);
      return `${line.slice(0, 3)} ${rest.slice(4)}`;
    }
    return line;
  });
}

function readLine(socket: net.Socket, buffer: { text: string }): Promise<string> {
  const end = buffer.text.indexOf("\r\n");
  if (end >= 0) {
    const line = buffer.text.slice(0, end);
    buffer.text = buffer.text.slice(end + 2);
    return Promise.resolve(line);
  }
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      buffer.text += chunk.toString("utf8");
      cleanup();
      resolve(readLine(socket, buffer));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onClose = () => onError(new BrevoFailure("Brevo closed the connection."));
    socket.once("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

function once(socket: net.Socket, event: "connect" | "secureConnect"): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new BrevoFailure("The Brevo relay could not be reached."));
    }, 20000);
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new BrevoFailure("The Brevo relay could not be reached."));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off(event, onReady);
      socket.off("error", onError);
    };
    socket.once(event, onReady);
    socket.once("error", onError);
  });
}
