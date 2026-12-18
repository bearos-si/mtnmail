import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { detectDnsProvider, publishDnsRecords, type DnsTransport } from "../src/dns-provider.js";
import type { DnsRecord } from "../src/records.js";

test("nameservers identify Name.com, Hostinger, GoDaddy, and Dynadot", () => {
  assert.equal(detectDnsProvider(["ns1.name.com."]), "namecom");
  assert.equal(detectDnsProvider(["ns1.dns-parking.com", "ns2.dns-parking.com"]), "hostinger");
  assert.equal(detectDnsProvider(["ns07.domaincontrol.com"]), "godaddy");
  assert.equal(detectDnsProvider(["ns1.dyna-ns.net", "NS2.DYNA-NS.NET."]), "dynadot");
  assert.equal(detectDnsProvider(["ns1.dynadot.com", "ns2.cloudflare.com"]), null);
  assert.equal(detectDnsProvider(["ns1.cloudflare.com"]), null);
  assert.equal(detectDnsProvider(["ns1.name.com", "ns1.domaincontrol.com"]), null);
});

const dynadotCredential = { method: "api", provider: "dynadot", token: "production-key", secret: "signing-key" } as const;
const dynadotPlan: DnsRecord[] = [
  { type: "TXT", host: "example.test", value: "v=spf1 include:spf.brevo.com -all", source: "mtnmail" },
  { type: "CNAME", host: "mailkey._domainkey.example.test", value: "verify.example.net", source: "brevo" },
  { type: "MX", host: "example.test", value: "10 mx.mtnemail.org", source: "mtnmail" },
];

test("Dynadot signs requests and merges mail changes into the full zone", async () => {
  const methods: string[] = [];
  const progress: number[][] = [];
  const website = { record_type: "a", record_value1: "192.0.2.20" };
  const mailServer = { ...website, sub_host: "mx" };
  const certificate = { record_type: "caa", record_value1: '0 issue "example.net"' };
  const redirect = { record_type: "forward", sub_host: "old", record_value1: "https://example.net", record_value2: "301" };
  const otherMx = { record_type: "mx", sub_host: "newsletters", record_value1: "old.example.net", record_value2: 0 };
  const mx = { record_type: "mx", record_value1: "mx.mtnemail.org", record_value2: "10" };
  const spf = { record_type: "txt", record_value1: "v=spf1 include:spf.brevo.com include:another.example.net -all" };
  const mailKey = { record_type: "cname", sub_host: "mailkey._domainkey", record_value1: "verify.example.net" };
  const before = {
    glue_type: " Dynadot DNS ", ttl: "3600",
    dns_main_list: [website, certificate, { ...spf, record_value1: "v=spf1 include:another.example.net -all" }, { ...mx, record_value1: "old.example.net" }],
    dns_sub_list: [mailServer, redirect, otherMx] as (typeof redirect | typeof otherMx | typeof mailKey)[],
  };
  const transport: DnsTransport = async ({ method, url, headers, body }) => {
    methods.push(method);
    const path = "/restful/v2/domains/example.test/records";
    assert.equal(url, `https://api.dynadot.com${path}`);
    assert.equal(headers.authorization, "Bearer production-key");
    assert.equal(headers["x-signature"], createHmac("sha256", "signing-key").update(`production-key\n${path}\n\n${body ?? ""}`).digest("base64"));
    if (method === "GET") return { status: 200, body: JSON.stringify({ code: 200, data: { glue_info: before } }) };
    assert.equal(method, "POST");
    assert.deepEqual(JSON.parse(body!), {
      dns_main_list: [website, certificate, spf, mx],
      dns_sub_list: [mailServer, redirect, { ...otherMx, record_value2: "0" }, mailKey],
      ttl: 3600, add_dns_to_current_setting: false,
    });
    return { status: 200, body: JSON.stringify({ code: 200 }) };
  };
  const options = { zone: "example.test", credential: dynadotCredential, records: dynadotPlan, transport,
    onProgress: (completed: number, total: number) => progress.push([completed, total]) };
  assert.deepEqual(await publishDnsRecords(options), { written: 3 });
  assert.deepEqual(methods, ["GET", "POST"]);
  assert.deepEqual(progress, [[0, 3], [3, 3]]);

  before.dns_main_list = [website, certificate, spf, mx];
  before.dns_sub_list = [mailServer, redirect, otherMx, mailKey];
  assert.deepEqual(await publishDnsRecords(options), { written: 0 });
  assert.deepEqual(methods, ["GET", "POST", "GET"]);
});

test("Dynadot confirms an alternate zone mode before writing", async (t) => {
  const calls: string[] = [];
  const website = { record_type: "a", record_value1: "192.0.2.20" };
  let delegationMode = "dns";
  const transport: DnsTransport = async ({ method, url, headers, body }) => {
    const path = new URL(url).pathname;
    calls.push(`${method} ${path.split("/").at(-1)}`);
    assert.equal(headers["x-signature"], createHmac("sha256", "signing-key").update(`production-key\n${path}\n\n${body ?? ""}`).digest("base64"));
    if (method === "POST") {
      assert.deepEqual(JSON.parse(body!).dns_main_list[0], website);
      return { status: 200, body: JSON.stringify({ code: 200 }) };
    }
    const data = path.endsWith("/nameservers") ? { glue_type: delegationMode } : {
      glue_info: { glue_type: "name_servers", ttl: 300, dns_main_list: [website], dns_sub_list: [] },
    };
    return { status: 200, body: JSON.stringify({ code: 200, data }) };
  };
  const options = { zone: "example.test", credential: dynadotCredential, records: dynadotPlan, transport };
  assert.deepEqual(await publishDnsRecords(options), { written: 3 });
  assert.deepEqual(calls.splice(0), ["GET records", "GET nameservers", "POST records"]);

  const warning = t.mock.method(console, "warn", () => {});
  delegationMode = "registrar_parking";
  await assert.rejects(publishDnsRecords(options), /Dynadot reports “parking”/);
  assert.deepEqual(calls, ["GET records", "GET nameservers"]);
  assert.deepEqual(warning.mock.calls[0]?.arguments, [
    "Dynadot DNS write skipped", { zone: "example.test", recordsMode: "name_servers", delegationMode: "registrar_parking" },
  ]);
});

test("Dynadot makes no write when the zone snapshot is incomplete", async () => {
  const transport: DnsTransport = async ({ method }) => {
    assert.equal(method, "GET");
    return { status: 200, body: JSON.stringify({ code: 200, data: { glue_info: {
      glue_type: "dns", ttl: "300", dns_main_list: [],
    } } }) };
  };
  await assert.rejects(publishDnsRecords({ zone: "example.test", credential: dynadotCredential, records: dynadotPlan, transport }), /complete DNS zone/);
});

test("publishing merges the existing SPF senders and switches MX", async () => {
  const calls: Array<{ method: string; url: string; authorization: string; body?: string }> = [];
  const transport: DnsTransport = async (input) => {
    calls.push({ method: input.method, url: input.url, authorization: input.headers.authorization ?? "", body: input.body });
    if (input.method === "GET") {
      return { status: 200, body: JSON.stringify([
        { type: "TXT", name: "@", data: "v=spf1 include:_spf.example.net -all" },
        { type: "MX", name: "@", data: "mail.old.example", priority: 10 },
      ]) };
    }
    return { status: 200, body: "" };
  };
  const records: DnsRecord[] = [
    { type: "MX", host: "asdfs.site", value: "10 mx.mtnmail.test", source: "mtnmail" },
    { type: "TXT", host: "asdfs.site", value: "v=spf1 include:spf.brevo.com -all", source: "mtnmail" },
  ];
  const result = await publishDnsRecords({
    zone: "asdfs.site",
    credential: { method: "classic", provider: "godaddy", username: "api-key", secret: "api-secret" },
    records,
    transport,
  });
  assert.equal(result.written, 2);
  assert.equal(calls[0]?.authorization, "sso-key api-key:api-secret");
  const mx = calls.find((call) => call.url.endsWith("/records/MX/%40"));
  const txt = calls.find((call) => call.url.endsWith("/records/TXT/%40"));
  assert.match(mx?.body ?? "", /mx\.mtnmail\.test/);
  assert.doesNotMatch(mx?.body ?? "", /old\.example/);
  assert.match(txt?.body ?? "", /include:spf\.brevo\.com/);
  assert.match(txt?.body ?? "", /_spf\.example\.net/);
});

test("a republish keeps Brevo's DMARC and drops a second DMARC", async () => {
  const calls: Array<{ url: string; body?: string }> = [];
  const transport: DnsTransport = async (input) => {
    calls.push({ url: input.url, body: input.body });
    if (input.method === "GET") {
      return {
        status: 200,
        body: JSON.stringify([
          { type: "TXT", name: "_dmarc", data: "v=DMARC1; p=none; rua=mailto:dmarc@mtnmail.microdetect.xyz" },
          { type: "TXT", name: "_dmarc", data: "v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com" },
        ]),
      };
    }
    return { status: 200, body: "" };
  };
  await publishDnsRecords({
    zone: "asdfs.site",
    credential: { method: "api", provider: "godaddy", token: "pat" },
    records: [
      { type: "TXT", host: "_dmarc.asdfs.site", value: "v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com", source: "brevo" },
    ],
    transport,
  });
  const dmarc = calls.find((call) => call.url.endsWith("/records/TXT/_dmarc"));
  assert.match(dmarc?.body ?? "", /rua@dmarc\.brevo\.com/);
  assert.doesNotMatch(dmarc?.body ?? "", /dmarc@mtnmail/);
});
