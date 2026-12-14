import assert from "node:assert/strict";
import { test } from "node:test";
import { detectDnsProvider, publishDnsRecords, type DnsTransport } from "../src/dns-provider.js";
import type { DnsRecord } from "../src/records.js";

test("nameservers identify Name.com, Hostinger, and GoDaddy", () => {
  assert.equal(detectDnsProvider(["ns1.name.com."]), "namecom");
  assert.equal(detectDnsProvider(["ns1.dns-parking.com", "ns2.dns-parking.com"]), "hostinger");
  assert.equal(detectDnsProvider(["ns07.domaincontrol.com"]), "godaddy");
  assert.equal(detectDnsProvider(["ns1.cloudflare.com"]), null);
  assert.equal(detectDnsProvider(["ns1.name.com", "ns1.domaincontrol.com"]), null);
});

test("publishing replaces the old SPF and MX and does not keep the credential", async () => {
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
    credential: { method: "login", provider: "godaddy", username: "api-key", secret: "api-secret" },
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
  assert.doesNotMatch(txt?.body ?? "", /_spf\.example\.net/);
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
