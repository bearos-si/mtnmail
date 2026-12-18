import assert from "node:assert/strict";
import { test } from "node:test";
import { superPage } from "../src/pages.js";

const now = new Date("2026-12-14T00:00:00Z");

test("the superadmin sign-in page explains what the portal controls", () => {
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
  assert.match(page, /Local only/);
  assert.match(page, /agent API/);
  assert.match(page, /name="password"/);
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
    admins: [{ id: "admin-1", email: "ada@example.com", status: "active", deleting: false, domains: 1, mailboxes: 2, created_at: now }],
    events: [{ event_type: "spam", sender: "ada@example.com", created_at: now }],
    audit: [{ actor: "superadmin", action: "admin.suspend", object_id: "admin-1", detail: "test hold", created_at: now }],
  });
  assert.match(page, /MTNMail operations/);
  assert.match(page, /Close to disk capacity/);
  assert.match(page, /2 domains verifying/);
  assert.match(page, /Sending controls/);
  assert.match(page, /<h2>Promo codes<\/h2>/);
  assert.match(page, /WELCOME.*2026-12-14 through 2026-12-21/);
  assert.match(page, /Brevo webhook path/);
  assert.match(page, /joined 2026-12-14 00:00 UTC/);
  assert.match(page, /name="reason"/);
  assert.match(page, /Recent Brevo events/);
  assert.match(page, /Recent admin actions/);
  assert.match(page, /admin\.suspend/);
  assert.match(page, /action="\/logout"/);
  assert.match(page, /action="\/admins\/admin-1\/delete"/);
  assert.match(page, /Delete/);
});
