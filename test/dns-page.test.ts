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
    ownershipVerified: true,
    observed: "",
    records,
    devTools: false,
    mailboxes: [{ id: "mailbox", address: "hello@asdfs.site", api_access: "allowed", today: 0, week: 0 }],
    revealedKey: null,
    error: "",
    billingReady: true,
    dns: { provider, nameservers },
  });
}

test("a Name.com domain offers manual publish, the API username and token, and a Name.com sign-in", () => {
  const page = html("namecom", ["ns1.name.com", "ns2.name.com"]);
  assert.match(page, /Open the DNS settings in Name\.com/);
  assert.match(page, /<h2>Connect mail delivery<\/h2>/);
  assert.match(page, /<summary>Add records with a Name\.com API credential<\/summary>/);
  assert.match(page, /Sign in at Name\.com to get a credential/);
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
  assert.match(page, /location\.pathname \+ "\/status"/);
  assert.doesNotMatch(page, /name="action" value="dns-login"/);
  assert.match(page, /website password stays at Name\.com/);
  assert.match(page, /Mailbox password/);
});

test("Hostinger asks for a bearer token and links the dashboard token guide", () => {
  const page = html("hostinger", ["ns1.dns-parking.com"]);
  assert.match(page, /Sign in at Hostinger/);
  assert.match(page, /https:\/\/www\.hostinger\.com\/support\/10840865-what-is-hostinger-api\//);
  assert.match(page, /https:\/\/hpanel\.hostinger\.com\//);
  assert.match(page, /Dev tools/);
  assert.match(page, /name="token"/);
  assert.doesNotMatch(page, /name="secret"/);
  assert.doesNotMatch(page, /name="action" value="dns-login"/);
});

test("GoDaddy offers a personal access token and the classic key pair", () => {
  const page = html("godaddy", ["ns07.domaincontrol.com"]);
  assert.match(page, /Personal access token/);
  assert.match(page, /domains\.domain:read/);
  assert.match(page, /domains\.dns:update/);
  assert.match(page, /https:\/\/developer\.godaddy\.com\/en\/docs\/api-users\/auth\/how-to/);
  assert.match(page, /https:\/\/developer\.godaddy\.com\/en\/personal-access-token/);
  assert.match(page, /Classic key and secret/);
  assert.match(page, /name="action" value="dns-login"/);
  assert.match(page, /name="secret"/);
  assert.match(page, /Sign in at GoDaddy to get a credential/);
});

test("an unknown DNS host keeps the manual check and hides API forms", () => {
  const page = html(null, ["ns1.cloudflare.com"]);
  assert.match(page, /Open your domain’s DNS settings/);
  assert.match(page, /ns1\.cloudflare\.com/);
  assert.match(page, /Check DNS records/);
  assert.doesNotMatch(page, /name="action" value="dns-api"/);
  assert.doesNotMatch(page, /Sign in at/);
});
