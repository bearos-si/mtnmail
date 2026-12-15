import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { openSecret, sealSecret, stripeSignatureMatches } from "../src/crypto.js";
import { mergeSpf } from "../src/records.js";
import { composeMail } from "../src/message.js";
import { brevoEventName } from "../src/service.js";

test("DKIM private keys seal and open with AES-256-GCM", () => {
  const key = randomBytes(32);
  const pem = "-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----\n";
  const stored = sealSecret(key, pem);
  assert.equal(stored.startsWith("v1."), true);
  assert.equal(openSecret(key, stored), pem);
  assert.equal(openSecret(key, pem), pem);
});

test("an existing SPF record keeps its mechanisms and includes Brevo once", () => {
  assert.equal(mergeSpf("v=spf1 include:_spf.example.com ~all"), "v=spf1 include:spf.brevo.com include:_spf.example.com -all");
  assert.equal(mergeSpf("v=spf1 include:spf.brevo.com -all"), "v=spf1 include:spf.brevo.com -all");
});

test("Brevo event names map onto the suspension rules", () => {
  assert.equal(brevoEventName("hardBounce"), "hard_bounce");
  assert.equal(brevoEventName("invalid"), "invalid_email");
  assert.equal(brevoEventName("spam"), "spam");
});

test("the sender name is encoded in From and leaves the SMTP sender address intact", () => {
  const sender = "hello@example.com";
  const recipients = ["team@example.net"];
  const name = "José, Support";
  const named = composeMail(sender, recipients, "Hello", "Hello", { senderName: name });
  assert.equal(named.from, sender);
  const header = named.raw.split("\r\nTo:")[0]!.replace(/\r\n /g, " ");
  const decoded = header.replace(/\?= =\?UTF-8/g, "?==?UTF-8")
    .replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, value) => Buffer.from(value, "base64").toString());
  assert.equal(decoded, `From: ${name} <${sender}>`);
  assert.match(composeMail(sender, recipients, "Hello", "Hello").raw, /^From: hello@example\.com\r\n/);
});

test("Stripe signatures accept the current test header and reject a stale one", () => {
  const payload = '{"id":"evt_test"}';
  const secret = "whsec_test_secret";
  const now = 1_700_000_000_000;
  const signature = createHmac("sha256", secret).update(`${now / 1000}.${payload}`).digest("hex");
  assert.equal(stripeSignatureMatches(secret, payload, `t=${now / 1000},v1=${signature}`, now), true);
  assert.equal(stripeSignatureMatches(secret, payload, `t=${now / 1000 - 1000},v1=${signature}`, now), false);
});
