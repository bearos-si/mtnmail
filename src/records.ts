import { dkimAlgorithm } from "./crypto.js";

export type DnsRecord = {
  type: "MX" | "TXT" | "CNAME";
  host: string;
  value: string;
  source: "mtnmail" | "brevo";
};

export function fakeBrevoRecords(domain: string): DnsRecord[] {
  return [
    { type: "TXT", host: "@", value: `brevo-code:mtnmail-dev-${domain}`, source: "brevo" },
    { type: "CNAME", host: "brevo._domainkey", value: "b1.dkim.brevo.com", source: "brevo" },
    { type: "TXT", host: "_dmarc", value: "v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com", source: "brevo" },
  ];
}

function qualify(host: string, domain: string): string {
  if (host === "@" || host === "") return domain;
  if (host.endsWith(`.${domain}`) || host === domain) return host;
  return `${host}.${domain}`;
}

export function mergeSpf(existing: string): string {
  const parts = existing.trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
  if (parts[0]?.toLowerCase() !== "v=spf1") return "v=spf1 include:spf.brevo.com -all";
  const mechanisms = parts.slice(1).filter((part) => part !== "include:spf.brevo.com");
  const all = mechanisms.findIndex((part) => part === "-all" || part === "~all" || part === "+all" || part === "?all");
  const kept = all >= 0 ? mechanisms.slice(0, all) : mechanisms.filter((part) => !part.startsWith("-all"));
  return `v=spf1 include:spf.brevo.com ${kept.join(" ")} -all`.replace(/\s+/g, " ").trim();
}

export function dkimRecord(domain: string, publicKey: string): DnsRecord {
  return { type: "TXT", host: `mtnmail._domainkey.${domain}`, value: `v=DKIM1; k=${dkimAlgorithm(publicKey)}; p=${publicKey}`, source: "mtnmail" };
}

export function dnsPlan(input: {
  domain: string;
  mxHost: string;
  dkimPublic: string;
  brevoRecords: DnsRecord[];
}): DnsRecord[] {
  const { domain, mxHost, dkimPublic, brevoRecords } = input;
  return [
    { type: "TXT", host: domain, value: "v=spf1 include:spf.brevo.com -all", source: "mtnmail" },
    dkimRecord(domain, dkimPublic),
    ...brevoRecords.map((record) => ({
      ...record,
      host: qualify(record.host, domain),
      source: "brevo" as const,
    })),
    { type: "MX", host: domain, value: `10 ${mxHost}`, source: "mtnmail" },
  ];
}

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeDomain(raw: string): string | null {
  const name = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!DOMAIN_RE.test(name)) return null;
  return name;
}

const LOCAL_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const RESERVED = new Set(["postmaster", "abuse", "dmarc", "noreply"]);

export function normalizeLocalPart(raw: string): string | null {
  const local = raw.trim().toLowerCase();
  if (!LOCAL_RE.test(local) || RESERVED.has(local)) return null;
  return local;
}

export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const local = normalizeLocalPart(email.slice(0, at)) ?? email.slice(0, at);
  const domain = normalizeDomain(email.slice(at + 1));
  if (!domain || !/^[a-z0-9._+-]{1,64}$/.test(local)) return null;
  return `${local}@${domain}`;
}
