import assert from "node:assert/strict";
import { test } from "node:test";
import { domainPage } from "../src/pages.js";
import type { DnsRecord } from "../src/records.js";

const records: DnsRecord[] = [
  { type: "MX", host: "asdfs.site", value: "10 mx.mtnmail.test", source: "mtnmail" },
  { type: "TXT", host: "asdfs.site", value: "v=spf1 include:spf.brevo.com -all", source: "mtnmail" },
];

function html(provider: "namecom" | "hostinger" | "godaddy" | null, nameservers: string[]): string {
  return domainPage({
    id: "sample-domain",
    csrf: "csrf-token",
    name: "asdfs.site",
    state: "verifying",
    dnsVerified: false,
    billingEnabled: false,
    observed: "",
    records,
    devTools: false,
    mailboxes: [{ id: "mailbox", address: "hello@asdfs.site", sender_name: "Support", api_access: "allowed", today: 0, week: 0 }],
    revealedKey: null,
    error: "",
    billingReady: true,
    dns: { provider, nameservers },
  });
}

test("a Name.com domain offers manual setup and API credentials", () => {
  const page = html("namecom", ["ns1.name.com", "ns2.name.com"]);
  assert.match(page, /Open My Domains, select your domain, then open Manage DNS Records/);
  assert.match(page, /<h2>Set up DNS<\/h2>/);
  assert.match(page, /<label for="dns-manual">Manual<\/label>/);
  assert.match(page, /<label for="dns-api">API<\/label>/);
  assert.match(page, /id="dns-manual" name="dns-method" aria-controls="dns-manual-panel" checked/);
  assert.match(page, /<progress id="dns-activity-progress"/);
  assert.doesNotMatch(page, /<summary>Provider login<\/summary>/);
  assert.match(page, /We’ll check your DNS and verify your domain for email/);
  assert.match(page, /<summary>What we verify<\/summary>/);
  assert.match(page, /<strong>Email sending authentication\.<\/strong>/);
  assert.match(page, /Check verification now/);
  assert.doesNotMatch(page, /\bBrevo\b/);
  assert.match(page, /Get a Name\.com API credential/);
  assert.match(page, /https:\/\/docs\.name\.com\/guides\/getting-started/);
  assert.match(page, /https:\/\/www\.name\.com\/account\/settings\/api/);
  assert.match(page, /name="username"/);
  assert.match(page, /name="token"/);
  assert.match(page, /name="action" value="dns-api"/);
  assert.match(page, /name="action" value="recheck"/);
  assert.match(page, /mx\.mtnmail\.test/);
  assert.match(page, /Priority 10/);
  assert.match(page, /data-copy="dns-records-text"/);
  assert.match(page, /dns-records-text/);
  assert.match(page, /domainPath \+ "\/status"/);
  assert.match(page, /website password stays at Name\.com/);
  assert.doesNotMatch(page, /name="senderName"/);
});

test("Hostinger asks for a bearer token and links the dashboard token guide", () => {
  const page = html("hostinger", ["ns1.dns-parking.com"]);
  assert.match(page, /Sign in at Hostinger/);
  assert.match(page, /https:\/\/www\.hostinger\.com\/support\/10840865-what-is-hostinger-api\//);
  assert.match(page, /https:\/\/hpanel\.hostinger\.com\//);
  assert.match(page, /Dev tools/);
  assert.match(page, /name="token"/);
  assert.doesNotMatch(page, /name="secret"/);
  assert.match(page, /name="action" value="dns-api"/);
});

test("GoDaddy offers a personal access token and the classic key pair", () => {
  const page = html("godaddy", ["ns07.domaincontrol.com"]);
  assert.match(page, /Personal access token/);
  assert.match(page, /domains\.domain:read/);
  assert.match(page, /domains\.dns:update/);
  assert.match(page, /https:\/\/developer\.godaddy\.com\/en\/docs\/api-users\/auth\/how-to/);
  assert.match(page, /https:\/\/developer\.godaddy\.com\/en\/personal-access-token/);
  assert.match(page, /Classic key and secret/);
  assert.match(page, /name="action" value="dns-api-classic"/);
  assert.match(page, /name="secret"/);
  assert.match(page, /Get a GoDaddy API credential/);
});

test("an unknown DNS host keeps the manual check and hides API forms", () => {
  const page = html(null, ["ns1.cloudflare.com"]);
  assert.match(page, /Open your domain’s DNS settings/);
  assert.match(page, /ns1\.cloudflare\.com/);
  assert.match(page, /Verify DNS records/);
  assert.doesNotMatch(page, /class="dns-segments"/);
  assert.doesNotMatch(page, /name="action" value="dns-api"/);
  assert.doesNotMatch(page, /Sign in at/);
});
