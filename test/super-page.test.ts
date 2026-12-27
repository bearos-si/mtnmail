import assert from "node:assert/strict";
import { test } from "node:test";
import { superPage } from "../src/pages.js";

const now = new Date("2026-12-14T00:00:00Z");

test("the local superadmin sign-in uses the MTNMail portal header", () => {
  const page = superPage({
    error: "",
    signedIn: false,
    csrf: "",
    circuitOpen: false,
    tight: false,
    used: "0",
    total: "0",
    full: false,
    ceiling: "not set",
    webhookPath: "",
    verifyingDomains: 0,
    promoCodes: [],
    admins: [],
    events: [],
    audit: [],
  });
  assert.match(page, /Local access only/);
  assert.match(page, /class="portal-brand" href="\/"[^>]*><img src="\/brand\.svg"/);
  assert.match(page, /<label for="superadmin-password">Password<\/label>/);
  assert.match(page, /name="password" autocomplete="current-password"/);
  assert.doesNotMatch(page, /href="\/mtnmail\//);
});

test("the signed-in portal shows metrics, controls, accounts, events, audit, and sign-out", () => {
  const page = superPage({
    error: "",
    signedIn: true,
    csrf: "csrf-token",
    circuitOpen: false,
    tight: true,
    used: "1",
    total: "10",
    full: false,
    ceiling: "1000",
    webhookPath: "/v1/brevo/events/secret",
    verifyingDomains: 2,
    promoCodes: [{ code: "WELCOME", starts_on: "2026-12-14", ends_on: "2026-12-21", status: "Active" }],
    admins: [{
      id: "admin-1", email: "ada@example.com", status: "active", deleting: false, domains: 2, mailboxes: 1, created_at: now,
      domain_details: [
        { name: "ada.example", mailboxes: [{ address: "hi@ada.example", status: "active" }, { address: "old@ada.example", status: "disabled" }] },
        { name: "waiting.example", mailboxes: [] },
      ],
    }],
    events: [{ event_type: "spam", sender: "ada@example.com", created_at: now }],
    audit: [{ actor: "superadmin", action: "admin.suspend", object_id: "admin-1", detail: "test hold", created_at: now }],
  });
  assert.match(page, /MTNMail operations/);
  assert.match(page, /<nav[^>]*aria-label="Dashboard sections"/);
  assert.match(page, /Close to disk capacity/);
  assert.match(page, /2 domains verifying/);
  assert.match(page, /Sending controls/);
  assert.match(page, /<h2>Promo codes<\/h2>/);
  assert.match(page, /WELCOME.*2026-12-14 through 2026-12-21/);
  assert.match(page, /Brevo webhook path/);
  assert.match(page, /joined 2026-12-14 00:00 UTC/);
  assert.match(page, /aria-expanded="false" aria-controls="account-domains-admin-1">\+<\/button>/);
  assert.match(page, /id="account-domains-admin-1" hidden/);
  assert.match(page, /hi@ada\.example/);
  assert.match(page, /old@ada\.example <span class="meta">\(disabled\)<\/span>/);
  assert.match(page, /waiting\.example[\s\S]*?No mailbox addresses/);
  assert.match(page, /name="reason"/);
  assert.match(page, /<details class="account-management">\s*<summary>Manage account/);
  assert.match(page, /Pause outbound mail/);
  assert.match(page, /Recent Brevo events/);
  assert.match(page, /Recent admin actions/);
  assert.match(page, /admin\.suspend/);
  assert.match(page, /action="\/logout"/);
  assert.match(page, /action="\/admins\/admin-1\/delete"/);
  assert.match(page, /Delete account/);
  assert.match(page, /Local agent API/);
});
