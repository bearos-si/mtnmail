import { createHmac } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { mergeSpf, type DnsRecord } from "./records.js";

export type DnsProviderName = "namecom" | "hostinger" | "godaddy" | "dynadot";

export type DnsCredential =
  | { method: "api"; provider: "namecom"; username: string; token: string }
  | { method: "api"; provider: "hostinger" | "godaddy"; token: string }
  | { method: "api"; provider: "dynadot"; token: string; secret: string }
  | { method: "classic"; provider: "godaddy"; username: string; secret: string };

export type DnsUpdateProgress =
  | { stage: "connecting" | "checking" | "verifying" }
  | { stage: "publishing"; completed: number; total: number };

export type DnsTransport = (input: {
  method: "GET" | "PUT" | "POST" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body?: string;
}) => Promise<{ status: number; body: string }>;

type DynadotRecord = { record_type: string; record_value1: string; record_value2?: string; sub_host?: string };
type ZoneRow = { id?: string; type: string; host: string; value: string; dynadot?: DynadotRecord };
type GroupedDnsProvider = Exclude<DnsProviderName, "dynadot">;
type DnsPlan = DnsRecord[] | (() => Promise<DnsRecord[]>);

const PROVIDERS: Array<{ provider: DnsProviderName; pattern: RegExp }> = [
  { provider: "namecom", pattern: /(^|\.)name\.com$/ },
  { provider: "hostinger", pattern: /(^|\.)(hostinger\.com|dns-parking\.com)$/ },
  { provider: "godaddy", pattern: /(^|\.)domaincontrol\.com$/ },
  { provider: "dynadot", pattern: /^ns\d+\.(dyna-ns\.net|dynadot\.com)$/ },
];

export function providerLabel(provider: DnsProviderName | null): string {
  if (provider === "namecom") return "Name.com";
  if (provider === "hostinger") return "Hostinger";
  if (provider === "godaddy") return "GoDaddy";
  if (provider === "dynadot") return "Dynadot";
  return "another DNS host";
}

export function detectDnsProvider(nameservers: string[]): DnsProviderName | null {
  const names = nameservers.map((name) => name.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
  if (!names.length) return null;
  const matched = new Set<DnsProviderName>();
  for (const name of names) {
    const provider = PROVIDERS.find((item) => item.pattern.test(name))?.provider ?? null;
    if (!provider) return null;
    matched.add(provider);
  }
  return matched.size === 1 ? [...matched][0]! : null;
}

const PUBLIC_DNS = ["8.8.8.8", "1.1.1.1"];

/** Resolvers on this host can be the cloud metadata server, which lags public DNS. */
export function publicResolver(): Resolver {
  const resolver = new Resolver({ timeout: 1800, tries: 1 });
  resolver.setServers(PUBLIC_DNS);
  return resolver;
}

export function publicVerificationResolvers(): Resolver[] {
  return PUBLIC_DNS.map((server) => {
    const resolver = new Resolver({ timeout: 1800, tries: 1 });
    resolver.setServers([server]);
    return resolver;
  });
}

export async function lookupNameservers(domain: string): Promise<string[]> {
  const resolver = publicResolver();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = resolver.resolveNs(domain).then((names) => names, () => [] as string[]);
  try {
    const names = await Promise.race([
      pending,
      new Promise<string[]>((resolve) => {
        timer = setTimeout(() => {
          resolver.cancel();
          resolve([]);
        }, 5000);
      }),
    ]);
    return names.map((name) => name.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean).sort();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function publishDnsRecords(input: {
  zone: string;
  credential: DnsCredential;
  records: DnsPlan;
  transport?: DnsTransport;
  onProgress?: (completed: number, total: number) => void;
}): Promise<{ written: number }> {
  const zone = input.zone.trim().toLowerCase().replace(/\.$/, "");
  const transport = input.transport ?? liveDnsTransport;
  const headers = providerHeaders(input.credential);
  if (input.credential.provider === "dynadot") {
    return publishDynadotZone(transport, input.credential, zone, headers, input.records, input.onProgress);
  }
  const { provider } = input.credential;
  const existing = await readZone(transport, provider, zone, headers);
  const desired = applyPlan(existing, typeof input.records === "function" ? await input.records() : input.records, zone);
  const touched = changedGroups(existing, desired).sort((a, b) => Number(a.startsWith("MX|")) - Number(b.startsWith("MX|")));
  if (!touched.length) return { written: 0 };
  input.onProgress?.(0, touched.length);
  for (const [index, key] of touched.entries()) {
    await writeGroup(transport, provider, zone, headers, existing, desired, key);
    input.onProgress?.(index + 1, touched.length);
  }
  return { written: touched.length };
}

function providerHeaders(credential: DnsCredential): Record<string, string> {
  const headers = { accept: "application/json", "content-type": "application/json" };
  if (credential.provider === "namecom") {
    rejectHeaderValue(credential.username);
    rejectHeaderValue(credential.token);
    return { ...headers, authorization: `Basic ${Buffer.from(`${credential.username}:${credential.token}`).toString("base64")}` };
  }
  if (credential.method === "classic") {
    rejectHeaderValue(credential.username);
    rejectHeaderValue(credential.secret);
    return { ...headers, authorization: `sso-key ${credential.username}:${credential.secret}` };
  }
  rejectHeaderValue(credential.token);
  return { ...headers, authorization: `Bearer ${credential.token}` };
}

function rejectHeaderValue(value: string): void {
  if (!value.trim() || /[\r\n]/.test(value)) throw new Error("The DNS credential was rejected.");
}

async function readZone(transport: DnsTransport, provider: GroupedDnsProvider, zone: string, headers: Record<string, string>): Promise<ZoneRow[]> {
  const url = provider === "namecom"
    ? `https://api.name.com/v4/domains/${encodeURIComponent(zone)}/records?perPage=1000&page=1`
    : provider === "hostinger"
      ? `https://developers.hostinger.com/api/dns/v1/zones/${encodeURIComponent(zone)}`
      : `https://api.godaddy.com/v1/domains/${encodeURIComponent(zone)}/records`;
  const response = await call(transport, { method: "GET", url, headers });
  return normalizeZone(response.body, zone);
}

async function writeGroup(
  transport: DnsTransport,
  provider: GroupedDnsProvider,
  zone: string,
  headers: Record<string, string>,
  existing: ZoneRow[],
  desired: ZoneRow[],
  key: string,
): Promise<void> {
  const ttl = provider === "godaddy" ? 600 : 300;
  const [type, host] = key.split("|") as [string, string];
  const rows = desired.filter((record) => record.type === type && record.host === host);
  if (provider === "namecom") {
    const base = `https://api.name.com/v4/domains/${encodeURIComponent(zone)}/records`;
    const stale = existing.filter((record) => record.type === type && record.host === host && record.id && !rows.some((row) => row.value === record.value));
    for (const record of stale) {
      await call(transport, { method: "DELETE", url: `${base}/${encodeURIComponent(record.id!)}`, headers });
    }
    for (const row of rows) {
      if (existing.some((item) => item.type === row.type && item.host === row.host && item.value === row.value)) continue;
      const priority = type === "MX" ? mxPriority(row.value) : undefined;
      await call(transport, {
        method: "POST",
        url: base,
        headers,
        body: JSON.stringify({
          host: host === "@" ? "" : host,
          type,
          answer: type === "MX" ? mxTarget(row.value) : row.value,
          ttl,
          ...(priority === undefined ? {} : { priority }),
        }),
      });
    }
    return;
  }
  if (provider === "hostinger") {
    await call(transport, {
      method: "PUT",
      url: `https://developers.hostinger.com/api/dns/v1/zones/${encodeURIComponent(zone)}`,
      headers,
      body: JSON.stringify({
        overwrite: true,
        zone: [{
          name: host,
          type,
          ttl,
          records: rows.map((row) => (type === "MX"
            ? { content: mxTarget(row.value), priority: mxPriority(row.value) }
            : { content: row.value })),
        }],
      }),
    });
    return;
  }
  await call(transport, {
    method: "PUT",
    url: `https://api.godaddy.com/v1/domains/${encodeURIComponent(zone)}/records/${encodeURIComponent(type)}/${encodeURIComponent(host)}`,
    headers,
    body: JSON.stringify(rows.map((row) => ({
      data: type === "MX" ? mxTarget(row.value) : row.value,
      ttl,
      ...(type === "MX" ? { priority: mxPriority(row.value) } : {}),
    }))),
  });
}

async function publishDynadotZone(
  transport: DnsTransport, credential: Extract<DnsCredential, { provider: "dynadot" }>, zone: string,
  headers: Record<string, string>, plan: DnsPlan, progress?: (completed: number, total: number) => void,
): Promise<{ written: number }> {
  rejectHeaderValue(credential.secret);
  const request = async (resource: "records" | "nameservers", method: "GET" | "POST", body?: string) => {
    const path = `/restful/v2/domains/${encodeURIComponent(zone)}/${resource}`;
    // Dynadot signs the exact path and JSON sent on the wire. The request ID is optional.
    const signature = createHmac("sha256", credential.secret).update(`${credential.token}\n${path}\n\n${body ?? ""}`).digest("base64");
    const response = await requestDns(transport, {
      method, url: `https://api.dynadot.com${path}`, headers: { ...headers, "x-signature": signature }, body,
    });
    return dynadotResponse(response);
  };
  const data = await request("records", "GET");
  const info = asObject(data.glue_info);
  // A whole-zone write needs a complete snapshot, including records outside the mail plan.
  const invalidZone = new Error("Dynadot did not return a complete DNS zone. Try again or use Manual setup.");
  const recordsMode = dynadotMode(info.glue_type);
  if (!isDynadotDnsMode(recordsMode)) {
    const delegation = await request("nameservers", "GET");
    const delegationMode = dynadotMode(delegation.glue_type);
    if (!isDynadotDnsMode(delegationMode)) {
      console.warn("Dynadot DNS write skipped", { zone, recordsMode, delegationMode });
      const mode = delegationMode ?? recordsMode;
      if (!mode) throw invalidZone;
      const label = mode.replace(/^registrar_/, "").replaceAll("_", " ");
      throw new Error(`Dynadot reports “${label}” for this domain. Check Manage Domains → DNS Settings. If you already use Dynadot DNS, try Manual setup.`);
    }
  }
  const ttl = typeof info.ttl === "string" && /^\d+$/.test(info.ttl) ? Number(info.ttl) : info.ttl;
  const mainRecords = info.dns_main_list;
  const subRecords = info.dns_sub_list;
  if (!Array.isArray(mainRecords) || !Array.isArray(subRecords)
    || typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0) throw invalidZone;

  const readRow = (input: unknown, subdomain: boolean): ZoneRow => {
    const { record_type, record_value1, record_value2, sub_host } = asObject(input);
    const type = typeof record_type === "string" ? record_type.toUpperCase() : "";
    const value2 = type === "MX" && Number.isSafeInteger(record_value2) ? String(record_value2) : record_value2;
    if (typeof record_type !== "string" || !record_type.trim() || typeof record_value1 !== "string"
      || (value2 != null && typeof value2 !== "string")
      || (subdomain && (typeof sub_host !== "string" || relativeHost(sub_host, zone) === "@"))) throw invalidZone;
    if (type === "MX" && (typeof value2 !== "string" || !/^\d+$/.test(value2))) throw invalidZone;
    return {
      type, host: typeof sub_host === "string" && subdomain ? relativeHost(sub_host, zone) : "@",
      value: type === "MX" ? `${value2} ${mxTarget(record_value1)}` : cleanValue(type, record_value1),
      dynadot: { record_type, record_value1, record_value2: value2 ?? undefined, sub_host: subdomain ? sub_host as string : undefined },
    };
  };
  const existing = [...mainRecords.map((row) => readRow(row, false)), ...subRecords.map((row) => readRow(row, true))];
  const desired = applyPlan(existing, typeof plan === "function" ? await plan() : plan, zone);
  const changed = changedGroups(existing, desired).length;
  if (!changed) return { written: 0 };

  const main: DynadotRecord[] = [];
  const sub: DynadotRecord[] = [];
  for (const row of desired) {
    const record = row.dynadot ?? {
      record_type: row.type.toLowerCase(),
      record_value1: row.type === "MX" ? mxTarget(row.value) : row.value,
      record_value2: row.type === "MX" ? String(mxPriority(row.value)) : undefined,
      sub_host: row.host === "@" ? undefined : row.host,
    };
    (row.host === "@" ? main : sub).push(record);
  }
  progress?.(0, changed);
  await request("records", "POST", JSON.stringify({ dns_main_list: main, dns_sub_list: sub, ttl, add_dns_to_current_setting: false }));
  progress?.(changed, changed);
  return { written: changed };
}

function dynadotMode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const mode = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return /^[a-z][a-z_]{0,39}$/.test(mode) ? mode : null;
}

function isDynadotDnsMode(mode: string | null): boolean {
  return mode === "dns" || mode === "dynadot_dns" || mode === "registrar_dns";
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function dynadotResponse(response: { status: number; body: string }): Record<string, unknown> {
  let result: Record<string, unknown> = {};
  try { result = asObject(JSON.parse(response.body)); } catch { /* Handle unexpected responses like other API errors. */ }
  if (response.status === 200 && (result.code === 0 || result.code === 200)) return asObject(result.data);
  const error = `${result.message ?? ""} ${asObject(result.error).description ?? ""}`;
  if (response.status === 401 || response.status === 403) {
    throw new Error("Dynadot rejected the credentials. Check the production key, secret key, and IP settings in Dynadot.");
  }
  if (response.status === 404) throw new Error("Dynadot could not find this domain in the account for that key.");
  if (/txt record.{0,80}(too long|255 characters)/is.test(error)) {
    throw new Error("Dynadot’s API rejected a long TXT record. Open Manual setup to use the full value listed there.");
  }
  if (/existing email settings/i.test(error)) {
    throw new Error("Dynadot’s Email Settings are blocking DNS changes. Review those settings in Dynadot before switching email providers.");
  }
  if (response.status === 429) throw new Error("Dynadot is limiting DNS updates. Wait a minute and try again.");
  throw new Error("Dynadot rejected the DNS request. Review the DNS records in Dynadot or use Manual setup.");
}

function applyPlan(existing: ZoneRow[], incoming: DnsRecord[], zone: string): ZoneRow[] {
  let desired = existing.map((record) => ({ ...record }));
  for (const record of incoming) {
    if (record.type !== "MX" && record.type !== "TXT" && record.type !== "CNAME") continue;
    const host = relativeHost(record.host, zone);
    let value = cleanValue(record.type, record.value);
    if (!value) continue;
    if (record.type === "MX") {
      desired = desired.filter((item) => !(item.type === "MX" && item.host === host));
    } else if (record.type === "TXT" && isSpf(value)) {
      const spf = desired.filter((item) => item.type === "TXT" && item.host === host && isSpf(item.value));
      if (spf.length > 1) throw new Error("There is more than one SPF record. Combine them into one at your DNS provider and try again.");
      if (spf[0]) value = spf[0].value.includes("include:spf.brevo.com") ? spf[0].value : mergeSpf(spf[0].value);
      desired = desired.filter((item) => !(item.type === "TXT" && item.host === host && isSpf(item.value)));
    } else if (record.type === "TXT" && record.source === "mtnmail" && host === "mtnmail._domainkey") {
      desired = desired.filter((item) => !(item.type === "TXT" && item.host === host && /^v=DKIM1\s*;/i.test(item.value)));
    } else if (record.type === "TXT" && isDmarc(value)) {
      desired = desired.filter((item) => !(item.type === "TXT" && item.host === host && isDmarc(item.value)));
    } else if (desired.some((item) => item.type === record.type && item.host === host && item.value === value)) {
      continue;
    }
    desired.push({ type: record.type, host, value });
  }
  return desired;
}

function isSpf(value: string): boolean {
  return value.trim().toLowerCase().startsWith("v=spf1");
}

function isDmarc(value: string): boolean {
  return value.trim().toLowerCase().startsWith("v=dmarc1");
}

function mxPriority(value: string): number {
  const match = /^(\d+)\s+/.exec(value.trim());
  return match ? Number(match[1]) : 10;
}

function mxTarget(value: string): string {
  return value.trim().replace(/^\d+\s+/, "").replace(/\.$/, "");
}

function changedGroups(before: ZoneRow[], after: ZoneRow[]): string[] {
  const keys = new Set([...before, ...after].map((record) => `${record.type}|${record.host}`));
  return [...keys].filter((key) => {
    const [type, host] = key.split("|");
    const left = before.filter((record) => record.type === type && record.host === host).map((record) => record.value).sort();
    const right = after.filter((record) => record.type === type && record.host === host).map((record) => record.value).sort();
    return left.join("\n") !== right.join("\n");
  });
}

export function relativeHost(host: string, zone: string): string {
  const name = host.trim().toLowerCase().replace(/\.$/, "");
  if (name === "" || name === "@" || name === zone) return "@";
  if (name.endsWith(`.${zone}`)) return name.slice(0, -(zone.length + 1));
  return name;
}

function cleanValue(type: string, value: string): string {
  let text = value.trim();
  if ((type === "TXT" || type === "CNAME") && text.length >= 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1).trim();
  if (type === "CNAME") text = text.replace(/\.$/, "");
  return text;
}

function normalizeZone(body: string, zone: string): ZoneRow[] {
  let payload: unknown = {};
  try {
    payload = body.trim() ? JSON.parse(body) : {};
  } catch {
    throw new Error("The DNS provider rejected the record update.");
  }
  return extractRows(payload).flatMap((row) => {
    const type = String(row.type ?? "").toUpperCase();
    if (type !== "TXT" && type !== "CNAME" && type !== "MX") return [];
    const host = relativeHost(String(row.host ?? row.name ?? "@"), zone);
    const raw = String(row.value ?? row.answer ?? row.data ?? row.content ?? "");
    const value = type === "MX" && row.priority !== undefined ? `${row.priority} ${cleanValue("CNAME", raw)}` : cleanValue(type, raw);
    if (!value) return [];
    return [{ id: row.id === undefined ? undefined : String(row.id), type, host, value }];
  });
}

function extractRows(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) return payload.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  if (Array.isArray(root.records)) return root.records.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
  const groups = Array.isArray(root.zone) ? root.zone : [];
  const rows: Array<Record<string, unknown>> = [];
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const item = group as Record<string, unknown>;
    const nested = Array.isArray(item.records) ? item.records : [];
    for (const record of nested) {
      if (!record || typeof record !== "object") continue;
      const content = (record as Record<string, unknown>).content;
      rows.push({ type: item.type, host: item.name, value: content, priority: (record as Record<string, unknown>).priority });
    }
  }
  return rows;
}

async function requestDns(transport: DnsTransport, input: Parameters<DnsTransport>[0]): ReturnType<DnsTransport> {
  try {
    return await transport(input);
  } catch {
    throw new Error("The DNS provider could not be reached.");
  }
}

async function call(transport: DnsTransport, input: Parameters<DnsTransport>[0]): ReturnType<DnsTransport> {
  const response = await requestDns(transport, input);
  if (response.status === 401 || response.status === 403) throw new Error("The DNS provider rejected the credential.");
  if (response.status === 404) throw new Error("The DNS zone was not found.");
  if (response.status < 200 || response.status >= 300) throw new Error("The DNS provider rejected the record update.");
  return response;
}

async function liveDnsTransport(input: {
  method: "GET" | "PUT" | "POST" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  const allowed = input.url.startsWith("https://api.name.com/")
    || input.url.startsWith("https://developers.hostinger.com/")
    || input.url.startsWith("https://api.godaddy.com/")
    || input.url.startsWith("https://api.dynadot.com/");
  if (!allowed) throw new Error("The DNS provider could not be reached.");
  const response = await fetch(input.url, {
    method: input.method,
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: input.headers,
    body: input.body,
  });
  return { status: response.status, body: (await response.text()).slice(0, 200_000) };
}
