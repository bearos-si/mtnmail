import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Resolver } from "node:dns/promises";
import type { FastifyInstance } from "fastify";
import { loadConfig, type Config } from "../src/config.js";
import { deleteAdminAccount, linkIdentityAdmin, resolveUncertainDelivery, retryAccountDeletions, setDiskReader } from "../src/service.js";
import { commitReservation, Refusal, reserve } from "../src/quota.js";
import { createPool, resetDatabase, scoped } from "../src/db.js";
import { buildApp } from "../src/app.js";
import { acceptMail } from "../src/gate.js";
import { applyStripeEvent } from "../src/billing.js";
import { retainData } from "../src/jobs.js";
import type pg from "pg";

const databaseUrl = process.env.MTNMAIL_TEST_DATABASE_URL ?? "";
if (!databaseUrl.includes("mtnmail_test")) {
  throw new Error("Refusing to test without MTNMAIL_TEST_DATABASE_URL pointing at mtnmail_test.");
}

const config: Config = {
  ...loadConfig(),
  databaseUrl,
  devTools: true,
  brevoMode: "fake",
  platformDomain: "mtnmail.test",
  stalwart: null,
  identity: null,
  stripe: null,
};

let pool: pg.Pool;
let app: FastifyInstance;

before(async () => {
  pool = createPool(databaseUrl, true);
  app = await buildApp(pool, config);
});

beforeEach(async () => {
  setDiskReader(null);
  await resetDatabase(pool, config);
  await pool.query("UPDATE platform_settings SET brevo_daily_ceiling = 1000 WHERE id = 1");
});

after(async () => {
  await app.close();
  await pool.end();
});

function json(method: string, url: string, cookie: string, csrf: string, payload?: Record<string, string>) {
  return app.inject({
    method: method as "GET",
    url,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      cookie,
      "x-mtnmail-csrf": csrf,
    },
    payload,
  });
}

async function signUp(email: string): Promise<{ cookie: string; csrf: string }> {
  const response = await app.inject({
    method: "POST",
    url: "/register",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { email, password: "correct-horse" },
  });
  assert.equal(response.statusCode, 200, response.body);
  const cookie = response.cookies.find((item) => item.name === "mtnmail_admin");
  assert.ok(cookie);
  const body = response.json() as { csrf: string };
  return { cookie: `mtnmail_admin=${cookie.value}`, csrf: body.csrf };
}

async function verifiedMailbox(email: string, domain: string, local: string) {
  const auth = await signUp(email);
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: domain });
  assert.equal(created.statusCode, 200, created.body);
  const domainId = (created.json() as { id: string }).id;
  const early = await json("POST", `/domains/${domainId}`, auth.cookie, auth.csrf, { action: "mailbox", local, password: "mailbox-secret" });
  assert.equal(early.statusCode, 400);
  const marked = await json("POST", `/domains/${domainId}`, auth.cookie, auth.csrf, { action: "dev-publish" });
  assert.equal(marked.statusCode, 200, marked.body);
  assert.equal((marked.json() as { state: string }).state, "verified");
  const mailbox = await json("POST", `/domains/${domainId}`, auth.cookie, auth.csrf, { action: "mailbox", local, password: "mailbox-secret" });
  assert.equal(mailbox.statusCode, 200, mailbox.body);
  return { auth, domainId, address: (mailbox.json() as { address: string }).address };
}

test("the landing and sign-up pages reflect whether new accounts are open", async () => {
  const landing = await app.inject({ method: "GET", url: "/" });
  assert.match(landing.body, /href="\/users\?view=signup">Create an account/);
  assert.match(landing.body, /href="\/mtnmail\/">Open an existing mailbox/);
  await pool.query("UPDATE platform_settings SET brevo_daily_ceiling = NULL WHERE id = 1");
  const page = await app.inject({ method: "GET", url: "/users?view=signup" });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /New account sign-ups are paused/);
  assert.doesNotMatch(page.body, /action="\/users\/session"/);
  const closedLanding = await app.inject({ method: "GET", url: "/" });
  assert.doesNotMatch(closedLanding.body, /href="\/users\?view=signup"/);
});

test("an invalid sign-up stays on the sign-up form and keeps the email address", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/users/session",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ mode: "signup", email: "try-again@example.com", password: "short" }).toString(),
  });
  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.body, /<h1>Create an account<\/h1>/);
  assert.match(response.body, /value="try-again@example.com"/);
  assert.match(response.body, /Use a password of at least 8 characters/);
});

test("signup stays closed until the Brevo daily ceiling is set", async () => {
  await pool.query("UPDATE platform_settings SET brevo_daily_ceiling = NULL WHERE id = 1");
  const response = await app.inject({
    method: "POST",
    url: "/register",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { email: "closed@example.com", password: "correct-horse" },
  });
  assert.equal(response.statusCode, 403, response.body);
  assert.match(response.body, /New account sign-ups are paused/);
});

test("a second admin cannot see a domain owned by the first", async () => {
  const first = await verifiedMailbox("ada@example.com", "ada.example", "ada");
  const second = await signUp("bea@example.com");
  const hidden = await app.inject({
    method: "GET",
    url: `/domains/${first.domainId}`,
    headers: { cookie: second.cookie },
  });
  assert.equal(hidden.statusCode, 404);
  assert.match(hidden.body, /not on this account/);
  const owner = (await pool.query<{ admin_id: string }>("SELECT admin_id FROM domains WHERE id = $1", [first.domainId])).rows[0]!;
  assert.equal((await scoped({}, () => pool.query("SELECT id FROM domains"))).rowCount, 0);
  assert.equal((await scoped({ admin: owner.admin_id }, () => pool.query("SELECT id FROM domains"))).rowCount, 1);
  assert.equal((await scoped({ admin: owner.admin_id }, () => pool.query("SELECT id FROM messages"))).rowCount, 0);
});

test("ownership verification allows staging a mailbox before MX changes", async (t) => {
  const owner = await signUp("owner@example.com");
  const other = await signUp("pending@example.com");
  const name = "cutover.example";
  const first = await json("POST", "/domains", owner.cookie, owner.csrf, { name });
  const second = await json("POST", "/domains", other.cookie, other.csrf, { name });
  assert.equal(second.statusCode, 200, second.body);
  const { id } = first.json() as { id: string };
  const token = (await pool.query<{ ownership_token: string }>("SELECT ownership_token FROM domains WHERE id = $1", [id])).rows[0]!.ownership_token;
  let switched = false;
  t.mock.method(Resolver.prototype, "resolveTxt", async (dnsName: string) =>
    dnsName === `_mtnmail-verification.${name}` ? [[`mtnmail=${token}`]] : [["v=spf1 include:spf.brevo.com -all"]],
  );
  t.mock.method(Resolver.prototype, "resolveMx", async () =>
    [{ priority: 10, exchange: switched ? "mx.mtnmail.test" : "previous-mail.example" }],
  );
  const firstCheck = await json("POST", `/domains/${id}`, owner.cookie, owner.csrf, { action: "recheck" });
  assert.equal(firstCheck.json().state, "verifying");
  const staged = await json("POST", `/domains/${id}`, owner.cookie, owner.csrf, { action: "mailbox", local: "hello", password: "test-mailbox-secret" });
  assert.equal(staged.statusCode, 200, staged.body);
  switched = true;
  const finished = await json("POST", `/domains/${id}`, owner.cookie, owner.csrf, { action: "recheck" });
  assert.equal(finished.json().state, "verified");
  const otherCheck = await json("POST", `/domains/${second.json().id}`, other.cookie, other.csrf, { action: "recheck" });
  assert.equal(otherCheck.json().state, "verifying");
});

test("verification shows the DNS task until records are marked", async () => {
  const auth = await signUp("cara@example.com");
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "cara.example" });
  const domainId = (created.json() as { id: string }).id;
  const page = await app.inject({ method: "GET", url: `/domains/${domainId}`, headers: { cookie: auth.cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Waiting for ownership verification/);
  assert.match(page.body, /_mtnmail-verification\.cara\.example/);
  assert.doesNotMatch(page.body, /mx\.mtnmail\.test/);
  assert.match(page.body, /data-copy="dns-records-text"/);
  assert.match(page.body, /Check DNS records/);
  assert.doesNotMatch(page.body, /Create mailbox<\/button>/);
  const status = await app.inject({ method: "GET", url: `/domains/${domainId}/status`, headers: { cookie: auth.cookie, accept: "application/json" } });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal((status.json() as { state: string }).state, "verifying");
});

test("the account page walks a new admin through setup", async () => {
  const auth = await signUp("new@example.com");
  const page = await app.inject({ method: "GET", url: "/users", headers: { cookie: auth.cookie } });
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /<h2>Add your domain<\/h2>/);
  assert.match(page.body, /name="name".*placeholder="example.com"/);
  assert.doesNotMatch(page.body, /Set up your first mailbox/);

  const added = await app.inject({
    method: "POST",
    url: "/domains",
    headers: { cookie: auth.cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: `csrf=${encodeURIComponent(auth.csrf)}&next=users&name=flow.example`,
  });
  assert.equal(added.statusCode, 302, added.body);
  const domainId = String(added.headers.location).split("/").pop();
  assert.ok(domainId);

  const status = await app.inject({ method: "GET", url: `/domains/${domainId}/status`, headers: { cookie: auth.cookie, accept: "application/json" } });
  assert.equal((status.json() as { state: string }).state, "verifying");
  const waiting = await app.inject({ method: "GET", url: "/users", headers: { cookie: auth.cookie } });
  assert.match(waiting.body, /View DNS records/);

  const marked = await json("POST", `/domains/${domainId}`, auth.cookie, auth.csrf, { action: "dev-publish" });
  assert.equal((marked.json() as { state: string }).state, "verified", marked.body);
  const afterVerify = await app.inject({ method: "GET", url: "/users", headers: { cookie: auth.cookie } });
  assert.match(afterVerify.body, /Set up your first mailbox/);

  const mailbox = await json("POST", `/domains/${domainId}`, auth.cookie, auth.csrf, { action: "mailbox", local: "new", password: "mailbox-secret" });
  assert.equal(mailbox.statusCode, 200, mailbox.body);
  const done = await app.inject({ method: "GET", url: "/users", headers: { cookie: auth.cookie } });
  assert.match(done.body, /Your domains/);
  assert.doesNotMatch(done.body, /Set up your first mailbox/);
});

test("live DNS verification does not offer the development shortcut", async () => {
  const auth = await signUp("live-dns@example.com");
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "live-dns.example" });
  const domainPath = `/domains/${created.json().id}`;
  const liveApp = await buildApp(pool, { ...config, brevoMode: "live" });
  try {
    const page = await liveApp.inject({ url: domainPath, headers: { cookie: auth.cookie } });
    assert.doesNotMatch(page.body, /Mark records published/);
    const denied = await liveApp.inject({
      method: "POST", url: domainPath,
      headers: { cookie: auth.cookie, accept: "application/json", "x-mtnmail-csrf": auth.csrf },
      payload: { action: "dev-publish" },
    });
    assert.equal(denied.statusCode, 404, denied.body);
  } finally {
    await liveApp.close();
  }
});

test("an unverified admin gets verification instructions before the domain form", async () => {
  const email = "verify@example.com";
  const auth = await signUp(email);
  await pool.query("UPDATE admins SET identity_subject = $2 WHERE email = $1", [email, "identity-verify"]);
  const identityApp = await buildApp(pool, {
    ...config,
    identity: { projectId: "mtnmail-test", apiKey: "unused", googleClientId: "test.apps.googleusercontent.com", origins: [], serviceAccount: null },
  });
  try {
    const waiting = await identityApp.inject({ url: "/users", headers: { cookie: auth.cookie } });
    assert.match(waiting.body, /<h2>Verify your email<\/h2>/);
    assert.doesNotMatch(waiting.body, /action="\/domains"/);
    const signIn = await identityApp.inject({ url: "/users?view=signin", headers: { cookie: auth.cookie } });
    assert.match(signIn.body, /value="verify@example.com"/);

    await pool.query("UPDATE platform_settings SET brevo_daily_ceiling = NULL WHERE id = 1");
    await linkIdentityAdmin(pool, { email, sub: "identity-verify", emailVerified: true }, config);
    const verified = await identityApp.inject({ url: "/users", headers: { cookie: auth.cookie } });
    assert.match(verified.body, /<h2>Add your domain<\/h2>/);
  } finally {
    await identityApp.close();
  }
});

test("Checkout returns to the verified domain before showing the mailbox form", async (t) => {
  const auth = await signUp("billing@example.com");
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "billing.example" });
  const domainId = created.json().id as string;
  const domainPath = `/domains/${domainId}`;
  await json("POST", domainPath, auth.cookie, auth.csrf, { action: "dev-publish" });
  const billingApp = await buildApp(pool, {
    ...config,
    publicOrigin: "https://mtnmail.test",
    stripe: { secretKey: "sk_test_mock", publishableKey: "pk_test_mock", priceId: "price_mock", webhookSecret: "whsec_mock" },
  });
  try {
    const open = await billingApp.inject({ url: domainPath, headers: { cookie: auth.cookie } });
    assert.match(open.body, /Continue to Checkout/);
    assert.doesNotMatch(open.body, /Create mailbox<\/button>/);
    const fetchMock = t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
      const form = options.body as URLSearchParams;
      assert.equal(form.get("success_url"), `https://mtnmail.test${domainPath}?billing=success`);
      assert.equal(form.get("cancel_url"), `https://mtnmail.test${domainPath}?billing=canceled`);
      return Response.json({ url: "https://checkout.stripe.test" });
    });
    const checkout = await billingApp.inject({
      method: "POST", url: "/admin/checkout",
      headers: { cookie: auth.cookie, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ domainId, csrf: auth.csrf }).toString(),
    });
    assert.equal(checkout.headers.location, "https://checkout.stripe.test");
    fetchMock.mock.restore();

    const pending = await billingApp.inject({ url: `${domainPath}?billing=success`, headers: { cookie: auth.cookie } });
    assert.match(pending.body, /Confirming billing setup/);
    assert.doesNotMatch(pending.body, /Continue to Checkout/);
    await pool.query(
      `INSERT INTO subscriptions (admin_id, quantity, status, stripe_subscription_id)
       SELECT id, 1, 'trialing', 'sub_test' FROM admins WHERE email = 'billing@example.com'`,
    );
    const status = await billingApp.inject({ url: `${domainPath}/status?billing=1`, headers: { cookie: auth.cookie } });
    assert.deepEqual(status.json(), { billingReady: true });
    const ready = await billingApp.inject({ url: `${domainPath}?billing=success`, headers: { cookie: auth.cookie } });
    assert.match(ready.body, /Create your first mailbox/);
  } finally {
    await billingApp.close();
  }
});

test("creating an address returns to the domain page with a share reminder", async () => {
  const auth = await signUp("remind@example.com");
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "remind.example" });
  const domainId = (created.json() as { id: string }).id;
  await json("POST", `/domains/${domainId}`, auth.cookie, auth.csrf, { action: "dev-publish" });
  const createdMailbox = await app.inject({
    method: "POST",
    url: `/domains/${domainId}`,
    headers: { cookie: auth.cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: `csrf=${encodeURIComponent(auth.csrf)}&action=mailbox&local=remind&password=mailbox-secret`,
  });
  assert.equal(createdMailbox.statusCode, 302, createdMailbox.body);
  assert.match(String(createdMailbox.headers.location), /created=/);
  const page = await app.inject({ method: "GET", url: String(createdMailbox.headers.location), headers: { cookie: auth.cookie } });
  assert.match(page.body, /Mailbox created/);
  assert.match(page.body, /share this address and the password you chose securely/);
  assert.match(page.body, /id="created-address">remind@remind\.example/);
  assert.match(page.body, /href="\/mtnmail\/">Open webmail/);
});

test("the public mailbox link redirects to mailbox sign-in", async () => {
  const response = await app.inject({ method: "GET", url: "/mtnmail/" });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, "/mail");
});

test("internal quota operations have no public HTTP routes", async () => {
  for (const prefix of ["/v1/quota", "/internal/quota"]) {
    for (const action of ["dry-run", "reserve", "commit"]) {
      const result = await app.inject({ method: "POST", url: `${prefix}/${action}`, payload: {} });
      assert.equal(result.statusCode, 404);
    }
  }
});

test("external sends stop at 5 a day and internal mail does not spend that cap", async () => {
  const { address } = await verifiedMailbox("dora@example.com", "dora.example", "dora");
  for (let i = 0; i < 5; i += 1) {
    const queueId = `ext-${i}`;
    await reserve(pool, { queueId, mailboxAddress: address, externalRecipients: 1 });
    await commitReservation(pool, queueId, "spent");
  }
  const internal = await reserve(pool, { queueId: "local-1", mailboxAddress: address, externalRecipients: 0 });
  assert.equal(internal.channel, "internal");
  await assert.rejects(reserve(pool, { queueId: "ext-extra", mailboxAddress: address, externalRecipients: 1 }),
    (error) => error instanceof Refusal && error.refusal === "temporary");
  await assert.rejects(reserve(pool, { queueId: "fanout", mailboxAddress: address, externalRecipients: 6 }),
    (error) => error instanceof Refusal && error.refusal === "permanent");
});

test("a retry of the same queue id does not spend a second credit", async () => {
  const { address } = await verifiedMailbox("erin@example.com", "erin.example", "erin");
  const input = { queueId: "same", mailboxAddress: address, externalRecipients: 1 };
  await reserve(pool, input);
  const second = await reserve(pool, input);
  assert.equal(second.alreadyReserved, true);
  const count = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM usage_reservations");
  assert.equal(count.rows[0]?.n, 1);
});

test("the global cap is atomic across mailboxes and an in-flight retry waits", async () => {
  const a = await verifiedMailbox("a@example.com", "quota-a.example", "a");
  const b = await verifiedMailbox("b@example.com", "quota-b.example", "b");
  await pool.query("UPDATE platform_settings SET brevo_daily_ceiling = 2 WHERE id = 1");
  const inputs = [a, b].map(({ address }, index) =>
    ({ recipients: ["outside@example.net"], queueId: `concurrent-${index}`, mailboxAddress: address, externalRecipients: 1 }),
  );
  const attempts = await Promise.allSettled(inputs.map((input) => reserve(pool, input)));
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
  const accepted = inputs[attempts.findIndex((attempt) => attempt.status === "fulfilled")]!;
  const mail = { from: accepted.mailboxAddress, queueId: accepted.queueId, recipients: accepted.recipients, raw: "Subject: Test\r\n\r\nPending" };
  assert.equal((await acceptMail(pool, config, mail)).smtp, 452);
  await commitReservation(pool, accepted.queueId, "uncertain");
  assert.equal((await acceptMail(pool, config, mail)).smtp, 452);
  await resolveUncertainDelivery(pool, accepted.queueId, true, "The provider confirmed acceptance.");
  assert.equal((await acceptMail(pool, config, mail)).smtp, 250);
});

test("Stripe uses current subscription state, deduplicates events, and preserves an operator freeze", async (t) => {
  const { address } = await verifiedMailbox("stripe-state@example.com", "stripe-state.example", "a");
  const owner = (await pool.query<{ admin_id: string }>("SELECT admin_id FROM mailboxes WHERE address = $1", [address])).rows[0]!;
  await pool.query("UPDATE mailboxes SET status = 'disabled' WHERE address = $1", [address]);
  const stripe = { secretKey: "sk_test_mock", publishableKey: "pk_test_mock", priceId: "price_mock", webhookSecret: "whsec_mock" };
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({
    id: "sub_current", customer: "cus_current", status: "active", livemode: false,
    metadata: { admin_id: owner.admin_id }, items: { data: [{ quantity: 1, price: { id: stripe.priceId } }] },
  }));
  await applyStripeEvent(pool, stripe, { id: "evt_late", type: "invoice.payment_failed", data: { object: { subscription: "sub_current" } } });
  await applyStripeEvent(pool, stripe, { id: "evt_late", type: "invoice.payment_failed", data: { object: { subscription: "sub_current" } } });
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal((await pool.query("SELECT status FROM subscriptions WHERE admin_id = $1", [owner.admin_id])).rows[0]?.status, "active");
  assert.equal((await pool.query("SELECT status FROM mailboxes WHERE address = $1", [address])).rows[0]?.status, "disabled");
});

test("account deletion disables access during a provider outage and resumes from its durable job", async (t) => {
  const email = "cleanup@example.com";
  const { auth } = await verifiedMailbox(email, "cleanup.example", "a");
  const adminId = (await pool.query<{ id: string }>("SELECT id FROM admins WHERE email = $1", [email])).rows[0]!.id;
  const live: Config = { ...config, brevoMode: "live", brevo: { apiKey: "unused", smtpLogin: "unused", smtpKey: "unused", accountEmail: "" } };
  let healthy = false;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: healthy ? 204 : 503 }));
  await assert.rejects(deleteAdminAccount(pool, adminId, "Test cleanup", live), /Cleanup will retry/);
  const closed = await app.inject({ url: "/users", headers: { cookie: auth.cookie } });
  assert.match(closed.body, /Sign in to your account/);
  const job = (await pool.query("SELECT stage, attempts FROM account_deletions WHERE admin_id = $1", [adminId])).rows[0];
  assert.deepEqual(job, { stage: "brevo", attempts: 1 });
  await pool.query("UPDATE account_deletions SET next_attempt_at = now() WHERE admin_id = $1", [adminId]);
  healthy = true;
  await retryAccountDeletions(pool, live);
  assert.equal((await pool.query("SELECT id FROM admins WHERE id = $1", [adminId])).rowCount, 0);
});

test("retention purges expired mailbox mail and calendar items without a restart", async () => {
  const { address } = await verifiedMailbox("retention@example.com", "retention.example", "a");
  const mailbox = (await pool.query<{ id: string }>("SELECT id FROM mailboxes WHERE address = $1", [address])).rows[0]!;
  await pool.query("INSERT INTO messages (mailbox_id, folder, from_address, recipients) VALUES ($1, 'inbox', $2, $2)", [mailbox.id, address]);
  await pool.query("INSERT INTO events (mailbox_id, title, starts_at, ends_at) VALUES ($1, 'Event', now(), now())", [mailbox.id]);
  await pool.query("UPDATE mailboxes SET status='deleted', purge_at=now() - interval '1 hour' WHERE id=$1", [mailbox.id]);
  await retainData(pool);
  assert.equal((await pool.query("SELECT id FROM messages WHERE mailbox_id = $1", [mailbox.id])).rowCount, 0);
  assert.equal((await pool.query("SELECT id FROM events WHERE mailbox_id = $1", [mailbox.id])).rowCount, 0);
});

test("a spam webhook suspends the sending admin and ignores a repeat", async () => {
  const { address } = await verifiedMailbox("fay@example.com", "fay.example", "fay");
  const secret = await pool.query<{ webhook_secret: string }>("SELECT webhook_secret FROM platform_settings WHERE id = 1");
  const path = `/v1/brevo/events/${secret.rows[0]!.webhook_secret}`;
  const payload = { id: "evt-1", event: "spam", sender_email: address, email: "person@gmail.com" };
  const first = await app.inject({ method: "POST", url: path, headers: { "content-type": "application/json" }, payload });
  const second = await app.inject({ method: "POST", url: path, headers: { "content-type": "application/json" }, payload });
  assert.equal((first.json() as { action: string }).action, "suspended");
  assert.equal((second.json() as { action: string }).action, "duplicate");
  await assert.rejects(reserve(pool, { queueId: "after-spam", mailboxAddress: address, externalRecipients: 1 }),
    (error) => error instanceof Refusal && error.refusal === "permanent");
  const stranger = await app.inject({
    method: "POST",
    url: path,
    headers: { "content-type": "application/json" },
    payload: { id: "evt-2", event: "spam", sender_email: "nobody@unknown.test" },
  });
  assert.equal((stranger.json() as { action: string }).action, "recorded");
});

test("the mailbox user can create a key and the admin can revoke it", async () => {
  const setup = await verifiedMailbox("gia@example.com", "gia.example", "gia");
  const login = await app.inject({
    method: "POST",
    url: "/mail/login",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { address: setup.address, password: "mailbox-secret" },
  });
  assert.equal(login.statusCode, 200, login.body);
  const mailCookie = login.cookies.find((item) => item.name === "mtnmail_mail");
  assert.ok(mailCookie);
  const csrf = (login.json() as { csrf: string }).csrf;
  const created = await json("POST", "/mail/api-keys", `mtnmail_mail=${mailCookie.value}`, csrf, {});
  assert.equal(created.statusCode, 200, created.body);
  assert.match((created.json() as { secret: string }).secret, /^mtn_/);
  const key = await pool.query<{ mailbox_id: string }>("SELECT mailbox_id FROM api_keys WHERE revoked_at IS NULL");
  const locked = await json("POST", `/mailboxes/${key.rows[0]!.mailbox_id}/api-access`, setup.auth.cookie, setup.auth.csrf, {
    access: "locked",
    csrf: setup.auth.csrf,
  });
  assert.equal(locked.statusCode, 302, locked.body);
  const row = await pool.query("SELECT revoked_at FROM api_keys WHERE mailbox_id = $1", [key.rows[0]!.mailbox_id]);
  assert.ok(row.rows[0]?.revoked_at);
});

test("mailbox creation stops when the disk is 70 percent used", async () => {
  setDiskReader(async () => ({ total: 1000n, used: 699n }));
  const setup = await verifiedMailbox("hoa@example.com", "hoa.example", "one");
  setDiskReader(async () => ({ total: 1000n, used: 700n }));
  const second = await json("POST", `/domains/${setup.domainId}`, setup.auth.cookie, setup.auth.csrf, {
    action: "mailbox",
    local: "two",
    password: "mailbox-secret",
  });
  assert.equal(second.statusCode, 409, second.body);
});

test("an account cannot register a sixth domain", async () => {
  const auth = await signUp("ida@example.com");
  for (let i = 0; i < 5; i += 1) {
    const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: `project${i}.example` });
    assert.equal(created.statusCode, 200, created.body);
  }
  const sixth = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "project5.example" });
  assert.equal(sixth.statusCode, 400);
});
