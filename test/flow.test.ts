import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { Resolver } from "node:dns/promises";
import type { FastifyInstance } from "fastify";
import { loadConfig, type Config } from "../src/config.js";
import { cleanupBrevoRegistrations, deleteAdminAccount, linkIdentityAdmin, recheckDueDomains, resolveUncertainDelivery, retryAccountDeletions, setDiskReader } from "../src/service.js";
import { commitReservation, Refusal, reserve } from "../src/quota.js";
import { createPool, resetDatabase, scoped } from "../src/db.js";
import { buildApp, buildSuperadmin } from "../src/app.js";
import { acceptMail } from "../src/gate.js";
import { applyStripeEvent } from "../src/billing.js";
import { retainData } from "../src/jobs.js";
import { readMailboxPasswordPolicy } from "../src/stalwart.js";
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
  googleAnalyticsId: undefined,
  stalwart: null,
  identity: null,
  stripe: null,
  stripeSandbox: null,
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
  assert.match(landing.body, /href="\/mtnmail\/">Webmail/);
  await pool.query("UPDATE platform_settings SET brevo_daily_ceiling = NULL WHERE id = 1");
  const page = await app.inject({ method: "GET", url: "/users?view=signup" });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /New account sign-ups are paused/);
  assert.doesNotMatch(page.body, /action="\/users\/session"/);
  const closedLanding = await app.inject({ method: "GET", url: "/" });
  assert.doesNotMatch(closedLanding.body, /href="\/users\?view=signup"/);
});

test("public discovery uses the configured origin and analytics stays off account and feedback responses", async (t) => {
  const publicOrigin = "https://mail.example";
  const site = await buildApp(pool, { ...config, publicOrigin, googleAnalyticsId: "G-FIXTURE000" });
  t.after(() => site.close());
  const landing = await site.inject({ url: "/", headers: { host: "alternate.example" } });
  assert.equal(landing.statusCode, 200);
  assert.equal(landing.headers["x-robots-tag"], undefined);
  assert.match(landing.body, /rel="canonical" href="https:\/\/mail\.example\/"/);
  assert.match(landing.body, /name="twitter:card" content="summary_large_image"/);
  assert.match(landing.body, /name="twitter:image" content="https:\/\/mail\.example\/mtnmail-social\.png"/);
  assert.match(landing.body, /property="og:image" content="https:\/\/mail\.example\/mtnmail-social\.png"/);
  const preview = await site.inject("/mtnmail-social.png");
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.headers["content-type"], "image/png");
  assert.equal(preview.headers["x-robots-tag"], undefined);
  assert.deepEqual([preview.rawPayload.readUInt32BE(16), preview.rawPayload.readUInt32BE(20)], [1200, 600]);
  const previewHead = await site.inject({ method: "HEAD", url: "/mtnmail-social.png" });
  assert.equal(Number(previewHead.headers["content-length"]), preview.rawPayload.length);
  assert.deepEqual(landing.body.match(/<link rel="icon"[^>]*>/g), [
    '<link rel="icon" href="/favicon.png" type="image/png" sizes="32x32">',
  ]);
  const favicon = await site.inject("/favicon.png");
  assert.equal(favicon.statusCode, 200);
  assert.equal(favicon.headers["content-type"], "image/png");
  assert.equal(favicon.headers["x-robots-tag"], undefined);
  assert.deepEqual([favicon.rawPayload.readUInt32BE(16), favicon.rawPayload.readUInt32BE(20)], [32, 32]);
  assert.deepEqual((await site.inject("/favicon-32.png?v=2")).rawPayload, favicon.rawPayload);
  assert.equal((await site.inject("/favicon.ico")).headers["content-type"], "image/x-icon");
  assert.match(landing.body, /rel="mask-icon" href="\/safari-pinned-tab\.svg" color="#194d3c"/);
  const pinnedIcon = await site.inject("/safari-pinned-tab.svg");
  assert.equal(pinnedIcon.statusCode, 200);
  assert.equal(pinnedIcon.headers["content-type"], "image/svg+xml");
  assert.match(landing.body, /"@type":"WebSite"/);
  assert.match(landing.body, /data-measurement-id="G-FIXTURE000"/);
  assert.match(landing.body, /src="\/assets\/site-analytics\.js"/);
  assert.doesNotMatch(landing.body, /googletagmanager\.com/);
  assert.match(landing.body, /href="\/\?contact=open#contact"/);
  assert.doesNotMatch(landing.body, /action="\/contact#contact"/);
  const feedback = await site.inject("/?contact=open");
  assert.match(feedback.body, /action="\/contact#contact"/);
  assert.doesNotMatch(feedback.body, /G-FIXTURE000|\/assets\/site-analytics\.js/);

  const guide = await site.inject("/agents");
  assert.match(guide.body, /rel="canonical" href="https:\/\/mail\.example\/agents"/);
  assert.match(guide.body, /"@type":"TechArticle"/);
  assert.match(guide.body, /src="\/assets\/site-analytics\.js"/);
  assert.equal((await site.inject("/agents.md")).headers.link, '<https://mail.example/agents>; rel="canonical"');

  const sitemap = await site.inject("/sitemap.xml");
  assert.match(String(sitemap.headers["content-type"]), /^application\/xml/);
  assert.deepEqual([...sitemap.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]), [
    publicOrigin + "/", publicOrigin + "/agents",
  ]);
  assert.match((await site.inject("/robots.txt")).body, /^Sitemap: https:\/\/mail\.example\/sitemap\.xml$/m);
  assert.match((await site.inject("/llms.txt")).body, /https:\/\/mail\.example\/agents\.md/);

  for (const response of [
    await site.inject("/users?view=signup"),
    await site.inject("/mail/login?address=example%40mail.example"),
    await site.inject({ method: "POST", url: "/contact", headers: { origin: "https://other.example" } }),
  ]) {
    assert.equal(response.headers["x-robots-tag"], "noindex");
    assert.doesNotMatch(response.body, /G-FIXTURE000|\/assets\/site-analytics\.js/);
  }
  assert.doesNotMatch((await site.inject("/?contact=sent")).body, /G-FIXTURE000/);
});

test("the public feedback form validates submissions and limits repeated delivery", async () => {
  const support = await verifiedMailbox("contact-owner@example.com", config.platformDomain, "support");
  const landing = await app.inject({ url: "/" });
  assert.match(landing.body, /id="contact-heading">Share your feedback/);
  assert.match(landing.body, />Send feedback<\/button>/);

  const submitted = { name: "Ada Chen", email: "Ada+help@example.com", message: "How can I add a second domain?" };
  const post = (fields: Record<string, string> = submitted, origin = config.publicOrigin) => app.inject({
    method: "POST", url: "/contact", headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams(fields).toString(),
  });
  assert.equal((await post(submitted, "https://elsewhere.example")).statusCode, 403);
  const invalid = await post({ ...submitted, email: "ada@example.com\r\nBcc: third@example.com", message: "<script>leave me here</script>" });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.headers["cache-control"], "no-store");
  assert.match(invalid.body, /Enter a valid email address/);
  assert.match(invalid.body, /&lt;script&gt;leave me here&lt;\/script&gt;/);
  assert.equal((await post({ ...submitted, website: "spam.example" })).statusCode, 303);
  const inbox = () => pool.query<{ from_address: string; recipients: string; subject: string; body_text: string }>(
    `SELECT msg.from_address, msg.recipients, msg.subject, msg.body_text FROM messages msg JOIN mailboxes m ON m.id = msg.mailbox_id
     WHERE m.address = $1 AND msg.folder = 'inbox'`, [support.address],
  );
  assert.equal((await inbox()).rowCount, 0);

  const sent = await post();
  assert.equal(sent.statusCode, 303, sent.body);
  assert.equal(sent.headers.location, "/?contact=sent#contact");
  assert.match((await app.inject({ url: "/?contact=sent" })).body, /Thanks for sharing your feedback/);
  assert.deepEqual((await inbox()).rows, [{ from_address: "website@mtnmail.test", recipients: support.address, subject: "MTNMail website feedback",
    body_text: "Name: Ada Chen\nEmail: ada+help@example.com\n\nHow can I add a second domain?" }]);

  for (let index = 0; index < 5; index++) assert.equal((await post()).statusCode, 303);
  const limited = await post();
  assert.equal(limited.statusCode, 429);
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  assert.match(limited.body, /href="mailto:support@mtnmail\.test">Email your feedback/);
  assert.equal((await inbox()).rowCount, 6);
});

test("the feedback form imports an unread email into the support inbox with a reply address", async (t) => {
  const support = await verifiedMailbox("native-contact-owner@example.com", config.platformDomain, "support");
  await pool.query("UPDATE mailboxes SET stalwart_id = 'contact-account' WHERE address = $1", [support.address]);
  const native = await buildApp(pool, { ...config, stalwart: { url: "http://127.0.0.1:7777", adminUser: "fixture", adminPassword: "fixture" } });
  t.after(() => native.close());
  let acceptImport = false;
  const calls = t.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit) => {
    const path = new URL(url).pathname;
    const raw = String(options.body);
    if (path === "/jmap/upload/contact-account/") {
      assert.match(raw, /^To: support@mtnmail\.test\r\nReply-To: ada@example\.com\r\n/m);
      const [, encoded] = raw.split("\r\n\r\n");
      assert.equal(Buffer.from(encoded, "base64").toString("utf8"), "Name: Adá\nEmail: ada@example.com\n\nPlease help.");
      return Response.json({ blobId: "contact-blob" });
    }
    assert.equal(path, "/jmap/");
    const [[method, args, tag]] = JSON.parse(raw).methodCalls;
    assert.equal(args.accountId, "contact-account");
    if (method === "Mailbox/get") return Response.json({ methodResponses: [[method, { list: [{ id: "contact-inbox", role: "inbox" }] }, tag]] });
    assert.equal(method, "Email/import");
    assert.deepEqual(args.emails.message, { blobId: "contact-blob", mailboxIds: { "contact-inbox": true }, keywords: {} });
    return Response.json({ methodResponses: [[method, acceptImport ? { created: { message: { id: "contact-message" } } }
      : { notCreated: { message: { type: "overQuota" } } }, tag]] });
  });
  const submit = () => native.inject({ method: "POST", url: "/contact", payload: { name: "Adá", email: "ada@example.com", message: "Please help." } });
  const refused = await submit();
  assert.equal(refused.statusCode, 503);
  assert.match(refused.body, /We couldn’t send your feedback/);
  assert.match(refused.body, /Please help\./);
  acceptImport = true;
  assert.equal((await submit()).statusCode, 303);
  assert.equal(calls.mock.callCount(), 6);
});

test("Stripe test signup opens only on the configured HTTPS test origin", async (t) => {
  const staging: Config = {
    ...config,
    publicOrigin: "https://mail-staging.example",
    publicSignup: true,
    devTools: false,
    brevoMode: "live",
    stalwart: { url: "http://127.0.0.1:8080", adminUser: "fixture", adminPassword: "fixture-secret" },
    gateSecret: "fixture-secret",
    identity: {
      projectId: "fixture-project",
      apiKey: "fixture-key",
      googleClientId: "fixture-client.apps.googleusercontent.com",
      origins: ["https://mail-staging.example"],
      serviceAccount: { clientEmail: "fixture@example.com", privateKey: "fixture", tokenUri: "https://example.com/token" },
    },
    stripe: { mode: "test", secretKey: "fixture", publishableKey: "fixture", priceId: "fixture", webhookSecret: "fixture" },
  };
  const stagingApp = await buildApp(pool, staging);
  t.after(() => stagingApp.close());

  const signupPage = () => stagingApp.inject({ method: "GET", url: "/users?view=signup" });
  assert.match((await signupPage()).body, /New account sign-ups are paused/);
  staging.testSignupOrigin = "https://other-staging.example";
  assert.match((await signupPage()).body, /New account sign-ups are paused/);

  staging.testSignupOrigin = staging.publicOrigin;
  const landing = await stagingApp.inject({ method: "GET", url: "/" });
  assert.match(landing.body, /href="\/users\?view=signup">Create an account/);
  const signup = await signupPage();
  assert.match(signup.body, /action="\/users\/session"/);
  assert.match(signup.body, /Checkout uses test payments/);

  staging.publicSignup = false;
  const blocked = await stagingApp.inject({
    method: "POST",
    url: "/users/session",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: "mode=signup&email=blocked%40example.com&password=correct-horse&passwordConfirmation=correct-horse",
  });
  assert.equal(blocked.statusCode, 403, blocked.body);
});

test("an invalid sign-up stays on the sign-up form and keeps the email address", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/users/session",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ mode: "signup", email: "try-again@example.com", password: "short", passwordConfirmation: "short" }).toString(),
  });
  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.body, /<h1>Create an account<\/h1>/);
  assert.match(response.body, /value="try-again@example.com"/);
  assert.match(response.body, /Use a password of at least 8 characters/);
});

test("email signup requires matching passwords", async () => {
  const email = "confirm@example.com";
  const password = "correct-horse";
  const submit = (passwordConfirmation: string) => app.inject({
    method: "POST",
    url: "/users/session",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ mode: "signup", email, password, passwordConfirmation }).toString(),
  });

  const missing = await submit("");
  assert.equal(missing.statusCode, 400);
  assert.match(missing.body, /Confirm your password/);
  const mismatch = await submit(`${password} `);
  assert.equal(mismatch.statusCode, 400);
  assert.match(mismatch.body, /Passwords must match/);
  assert.match(mismatch.body, /name="passwordConfirmation" type="password" autocomplete="new-password" required/);
  assert.match(mismatch.body, /value="confirm@example.com"/);
  assert.doesNotMatch(mismatch.body, /correct-horse/);
  assert.equal((await pool.query("SELECT id FROM admins WHERE email = $1", [email])).rowCount, 0);

  const accepted = await submit(password);
  assert.equal(accepted.statusCode, 302);
  assert.equal(accepted.headers.location, "/users");
  assert.ok(accepted.cookies.some((item) => item.name === "mtnmail_admin"));
});

test("the mailbox creation form requires matching passwords", async () => {
  const { auth, domainId } = await verifiedMailbox("owner@example.com", "owner.example", "owner");
  const password = "mailbox-secret";
  const submit = (passwordConfirmation: string) => app.inject({
    method: "POST",
    url: `/domains/${domainId}`,
    headers: { cookie: auth.cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      csrf: auth.csrf, action: "mailbox", local: "support", senderName: "Support team", password, passwordConfirmation,
    }).toString(),
  });

  const missing = await submit("");
  assert.equal(missing.statusCode, 400);
  assert.match(missing.body, /Confirm your password/);
  const mismatch = await submit("different-secret");
  assert.equal(mismatch.statusCode, 400);
  assert.match(mismatch.body, /Passwords must match/);
  assert.match(mismatch.body, /name="passwordConfirmation" type="password" autocomplete="new-password" required/);
  assert.match(mismatch.body, /value="support"/);
  assert.match(mismatch.body, /aria-describedby="mailbox-hint" required>/);
  assert.match(mismatch.body, /<ul id="mailbox-hint"[^>]*aria-live="polite"[^>]*>/);
  assert.match(mismatch.body, /<li data-password-length>.*Use at least 8 characters/);
  assert.match(mismatch.body, /<li data-password-match>.*Confirm your password/);
  assert.doesNotMatch(mismatch.body, /<li data-password-strength>/);
  assert.match(mismatch.body, /value="Support team"/);
  assert.doesNotMatch(mismatch.body, /mailbox-secret|different-secret/);
  assert.equal((await pool.query("SELECT id FROM mailboxes WHERE address = $1", ["support@owner.example"])).rowCount, 0);

  const accepted = await submit(password);
  assert.equal(accepted.statusCode, 302);
  assert.match(String(accepted.headers.location), /created=support%40owner\.example/);
});

test("mailbox creation displays the Stalwart policy and explains rejected passwords", async (t) => {
  const { auth, domainId } = await verifiedMailbox("password-policy@example.com", "password.example", "first");
  await pool.query("UPDATE domains SET stalwart_id = 'domain-fixture' WHERE id = $1", [domainId]);

  const responses: [string, Record<string, unknown>][] = [
    ["x:Authentication/get", { list: [{ passwordMinLength: 12, passwordMaxLength: 96, passwordMinStrength: "three" }] }],
    ["x:Domain/query", { ids: ["domain-fixture"] }],
    ["x:Account/query", { ids: [] }],
    ["x:Account/set", { notCreated: { mailbox: {
      type: "invalidProperties", properties: ["secret"],
      description: "Password is too weak. Short keyboard patterns are easy to guess. Use a longer keyboard pattern with more turns.",
    } } }],
    ["x:Domain/query", { ids: ["domain-fixture"] }],
    ["x:Account/query", { ids: [] }],
    ["x:Account/set", { notCreated: { mailbox: {
      type: "invalidProperties", properties: ["secret"],
      description: "Password must be at most 96 characters long.",
    } } }],
  ];
  t.mock.method(globalThis, "fetch", async (_url: string | URL, init: RequestInit) => {
    const { methodCalls: [[method, args, tag]] } = JSON.parse(String(init.body));
    const response = responses.shift();
    assert.ok(response);
    assert.equal(method, response[0]);
    if (method === "x:Authentication/get") assert.deepEqual(args.ids, ["singleton"]);
    return Response.json({ methodResponses: [[method, response[1], tag]] });
  });

  const stalwart = { url: "http://127.0.0.1:8080", adminUser: "fixture", adminPassword: "fixture" };
  const passwordPolicy = await readMailboxPasswordPolicy(stalwart);
  assert.deepEqual(passwordPolicy, { minBytes: 12, maxBytes: 96, minStrength: 3 });
  const liveApp = await buildApp(pool, { ...config, stalwart: { ...stalwart, passwordPolicy } });
  t.after(() => liveApp.close());
  const submit = (password: string) => liveApp.inject({
    method: "POST", url: `/domains/${domainId}`,
    headers: { cookie: auth.cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      csrf: auth.csrf, action: "mailbox", local: "second", password, passwordConfirmation: password,
    }).toString(),
  });
  const rejected = await submit("repeat-fixture");
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.body, /This keyboard pattern is easy to guess\. Try four unrelated words separated by spaces, or generate a random password with a password manager\./);
  assert.match(rejected.body, /data-min-bytes="12" data-max-bytes="96" data-min-strength="3"/);
  assert.match(rejected.body, /<li data-password-length>.*Use at least 12 characters/);
  assert.match(rejected.body, /<li data-password-strength>.*Use a password that’s hard to guess/);
  assert.match(rejected.body, /Try four unrelated words separated by spaces, or use a password manager to generate a password/);
  assert.doesNotMatch(rejected.body, /Use a longer keyboard pattern|invalidProperties|repeat-fixture/);
  const tooLong = await submit("🦦".repeat(25));
  assert.equal(tooLong.statusCode, 400);
  assert.match(tooLong.body, /This password is too long\. Try a shorter one\./);
  assert.equal((await pool.query("SELECT id FROM mailboxes WHERE address = 'second@password.example'")).rowCount, 0);
  assert.equal(responses.length, 0);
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

test("all DNS records must match before the domain can create a mailbox", async (t) => {
  const owner = await signUp("owner@example.com");
  const other = await signUp("pending@example.com");
  const name = "cutover.example";
  const first = await json("POST", "/domains", owner.cookie, owner.csrf, { name });
  const second = await json("POST", "/domains", other.cookie, other.csrf, { name });
  assert.equal(second.statusCode, 200, second.body);
  const { id } = first.json() as { id: string };
  const records = first.json().records as { type: string; host: string; value: string }[];
  let dmarcPublished = false;
  t.mock.method(Resolver.prototype, "resolveTxt", async (host: string) =>
    records.filter((record) => record.type === "TXT" && record.host === host && (dmarcPublished || host !== `_dmarc.${name}`))
      .map((record) => [record.value.slice(0, 180), record.value.slice(180)]));
  t.mock.method(Resolver.prototype, "resolveMx", async () => [{ priority: 10, exchange: "mx.mtnmail.test" }]);
  t.mock.method(Resolver.prototype, "resolveCname", async () => ["b1.dkim.brevo.com."]);
  const firstCheck = await json("POST", `/domains/${id}`, owner.cookie, owner.csrf, { action: "recheck" });
  assert.equal(firstCheck.json().state, "verifying");
  assert.match(firstCheck.json().observed, /DMARC/);
  const staged = await json("POST", `/domains/${id}`, owner.cookie, owner.csrf, { action: "mailbox", local: "hello", password: "test-mailbox-secret" });
  assert.equal(staged.statusCode, 400, staged.body);
  dmarcPublished = true;
  const finished = await json("POST", `/domains/${id}`, owner.cookie, owner.csrf, { action: "recheck" });
  assert.equal(finished.json().state, "verified");
  assert.equal((await json("POST", `/domains/${id}`, owner.cookie, owner.csrf, { action: "mailbox", local: "hello", password: "test-mailbox-secret" })).statusCode, 200);
  const otherCheck = await json("POST", `/domains/${second.json().id}`, other.cookie, other.csrf, { action: "recheck" });
  assert.equal(otherCheck.json().state, "verifying");
  const refused = await json("POST", `/domains/${second.json().id}`, other.cookie, other.csrf, { action: "mailbox", local: "other", password: "test-mailbox-secret" });
  assert.equal(refused.statusCode, 400, refused.body);
});

test("the first DNS checklist includes the sending records and MX", async () => {
  const auth = await signUp("cara@example.com");
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "cara.example" });
  const domainId = (created.json() as { id: string }).id;
  const page = await app.inject({ method: "GET", url: `/domains/${domainId}`, headers: { cookie: auth.cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Looking up your DNS provider/);
  assert.doesNotMatch(page.body, /<summary>Manual<\/summary>/);
  const fragment = await app.inject({ method: "GET", url: `/domains/${domainId}/dns-setup`, headers: { cookie: auth.cookie } });
  assert.equal(fragment.statusCode, 200, fragment.body);
  assert.match(fragment.body, /mtnmail\._domainkey/);
  assert.match(fragment.body, /include:spf\.brevo\.com/);
  assert.match(fragment.body, /brevo-code:mtnmail-dev-cara\.example/);
  assert.match(fragment.body, /brevo\._domainkey/);
  assert.match(fragment.body, /_dmarc/);
  assert.match(fragment.body, /mx\.mtnmail\.test/);
  assert.match(fragment.body, /Finish creating your mailboxes right after the change to avoid bounced mail/);
  assert.equal(created.json().records.length, 6);
  assert.match(fragment.body, /data-copy="dns-records-text"/);
  assert.match(fragment.body, /Verify DNS records/);
  assert.doesNotMatch(page.body, /Create mailbox<\/button>/);
  await pool.query("UPDATE domains SET dns_observed = $2 WHERE id = $1", [
    domainId, "DNS records verified. Waiting for Brevo to confirm your domain.",
  ]);
  const status = await app.inject({ method: "GET", url: `/domains/${domainId}/status`, headers: { cookie: auth.cookie, accept: "application/json" } });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().state, "verifying");
  assert.equal(status.json().observed, "DNS records verified. Waiting for domain verification to finish.");
});

test("changing the default MX host applies to new domain setups", async () => {
  const auth = await signUp("mx-cutover@example.com");
  const existing = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "existing.example" });
  assert.equal(existing.statusCode, 200, existing.body);

  await pool.query("UPDATE platform_settings SET platform_domain = 'mtnemail.org' WHERE id = 1");
  const added = await json("POST", "/v1/domains", auth.cookie, auth.csrf, { name: "added.example" });
  assert.equal(added.statusCode, 200, added.body);
  assert.deepEqual(added.json().records.find((record: { type: string }) => record.type === "MX"), {
    type: "MX", host: "added.example", value: "10 mx.mtnemail.org", source: "mtnmail",
  });

  const manual = await app.inject({
    method: "GET", url: `/domains/${added.json().id}/dns-setup`, headers: { cookie: auth.cookie },
  });
  assert.equal(manual.statusCode, 200, manual.body);
  assert.match(manual.body, /<td role="cell" class="kind">MX<\/td><td role="cell"><code>@<\/code><\/td>[\s\S]*?id="dns-value-\d+">mx\.mtnemail\.org<\/code>[\s\S]*?Priority 10/);

  const existingPlan = await app.inject({
    method: "GET", url: `/v1/domains/${existing.json().id}`, headers: { cookie: auth.cookie },
  });
  assert.equal(existingPlan.statusCode, 200, existingPlan.body);
  assert.equal(existingPlan.json().records.find((record: { type: string }) => record.type === "MX").value, "10 mx.mtnmail.test");
});

test("API setup publishes MX last and starts Brevo verification only once DNS matches", async (t) => {
  const auth = await signUp("dns-api@example.com");
  const name = "hosted-dns.example";
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name });
  const { id, records: plan } = created.json() as { id: string; records: { type: string; host: string; value: string }[] };
  const liveConfig: Config = {
    ...config, brevoMode: "live",
    brevo: { accountEmail: "", apiKey: "fixture", smtpLogin: "fixture", smtpKey: "fixture" },
  };
  const liveApp = await buildApp(pool, liveConfig);
  t.after(() => liveApp.close());
  let published = false;
  let authenticated = false;
  t.mock.method(Resolver.prototype, "resolveNs", async () => ["ns1.name.com", "ns2.name.com"]);
  t.mock.method(Resolver.prototype, "resolveTxt", async (host: string) =>
    published ? plan.filter((row) => row.type === "TXT" && row.host === host).map((row) => [row.value]) : []);
  t.mock.method(Resolver.prototype, "resolveMx", async function (this: Resolver) {
    return published && this.getServers()[0] === "1.1.1.1" ? [{ priority: 10, exchange: "mx.mtnmail.test" }] : [];
  });
  t.mock.method(Resolver.prototype, "resolveCname", async () => published ? ["b1.dkim.brevo.com."] : []);
  const records: { type: string; host: string }[] = [];
  const brevoCalls: string[] = [];
  let reportDkimWrite!: () => void;
  let releaseDkimWrite!: () => void;
  const writingDkim = new Promise<void>((resolve) => { reportDkimWrite = resolve; });
  const finishDkim = new Promise<void>((resolve) => { releaseDkimWrite = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit) => {
    const endpoint = new URL(url);
    if (endpoint.origin === "https://api.brevo.com") {
      assert.equal((await pool.query("SELECT dns_verified FROM domains WHERE id = $1", [id])).rows[0]!.dns_verified, true);
      brevoCalls.push(options.method ?? "");
      if (options.method === "PUT") return Response.json({}, { status: authenticated ? 200 : 400 });
      return Response.json({ authenticated, verified: authenticated });
    }
    assert.equal(endpoint.origin, "https://api.name.com");
    assert.equal(endpoint.pathname, `/v4/domains/${name}/records`);
    if (options.method === "GET") return Response.json({ records: [] });
    assert.equal(options.method, "POST");
    const { type, host } = JSON.parse(String(options.body));
    records.push({ type, host });
    if (host === "mtnmail._domainkey") {
      reportDkimWrite();
      await finishDkim;
    }
    if (type === "MX") published = true;
    return Response.json({});
  });
  const request = (payload: Record<string, string>) => liveApp.inject({
    method: "POST", url: `/domains/${id}`, payload,
    headers: { cookie: auth.cookie, accept: "application/json", "x-mtnmail-csrf": auth.csrf },
  });
  assert.equal(await recheckDueDomains(pool, liveConfig), 0);
  const early = await request({ action: "recheck" });
  assert.equal(early.json().dnsVerified, false);
  assert.deepEqual(brevoCalls, []);
  const updating = request({
    action: "dns-api", provider: "namecom", username: "sample-user", token: "sample-token",
  });
  try {
    await Promise.race([writingDkim, updating.then((response) => assert.fail(response.body))]);
    const status = await liveApp.inject({ url: `/domains/${id}/status`, headers: { cookie: auth.cookie } });
    assert.deepEqual(status.json().dnsUpdate, { stage: "publishing", completed: 1, total: 5 });
    assert.equal(status.json().dnsApiPublished, false);
  } finally {
    releaseDkimWrite();
  }
  const response = await updating;
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(records, [
    { type: "TXT", host: "" }, { type: "TXT", host: "" },
    { type: "TXT", host: "mtnmail._domainkey" }, { type: "CNAME", host: "brevo._domainkey" },
    { type: "TXT", host: "_dmarc" }, { type: "MX", host: "" },
  ]);
  assert.deepEqual(brevoCalls, ["PUT", "GET"]);
  assert.equal(response.json().dnsVerified, true);
  assert.equal(response.json().dnsApiPublished, true);
  assert.equal(response.json().state, "verifying");
  assert.match(response.json().observed, /Waiting for confirmation that your domain can send email/);
  const status = await liveApp.inject({ url: `/domains/${id}/status`, headers: { cookie: auth.cookie } });
  assert.equal(status.json().dnsUpdate, null);
  assert.equal(status.json().dnsApiPublished, true);
  const blocked = await request({ action: "mailbox", local: "hello", password: "test-mailbox-secret" });
  assert.equal(blocked.statusCode, 400, blocked.body);
  assert.equal(await recheckDueDomains(pool, liveConfig), 0);
  authenticated = true;
  await pool.query("UPDATE domains SET checked_at = now() - interval '12 seconds' WHERE id = $1", [id]);
  assert.equal(await recheckDueDomains(pool, liveConfig), 1);
  assert.deepEqual(brevoCalls, ["PUT", "GET", "PUT", "GET"]);
  const verified = await liveApp.inject({ url: `/domains/${id}/status`, headers: { cookie: auth.cookie } });
  assert.equal(verified.json().state, "verified");
  const ready = await liveApp.inject({ url: `/domains/${id}`, headers: { cookie: auth.cookie } });
  assert.match(ready.body, /class="status-ready">Domain verified/);
  assert.doesNotMatch(ready.body, /\bBrevo\b/);
  const mailbox = await request({ action: "mailbox", local: "hello", password: "test-mailbox-secret" });
  assert.equal(mailbox.statusCode, 200, mailbox.body);
});

test("Dynadot API setup publishes a compact DKIM key for a pending domain", async (t) => {
  const auth = await signUp("dynadot@example.com");
  let detect = false;
  const zone = "dynadot.example";
  t.mock.method(Resolver.prototype, "resolveNs", async () => detect ? ["ns1.dyna-ns.net", "ns2.dyna-ns.net"] : []);
  const pending = await json("POST", "/domains", auth.cookie, auth.csrf, { name: zone });
  assert.equal(pending.statusCode, 200, pending.body);
  assert.match(pending.body, /k=rsa/);
  const id = pending.json().id as string;
  detect = true;
  const added = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "new-dynadot.example" });
  assert.match(added.body, /k=ed25519/);

  type Row = { record_type: string; record_value1: string; record_value2?: string; sub_host?: string };
  let records: Row[] = [];
  const rowsAt = (host: string, type: string) => records.filter((row) => row.record_type === type &&
    (row.sub_host ? `${row.sub_host}.${zone}` : zone) === host);
  t.mock.method(Resolver.prototype, "resolveTxt", async (host: string) => rowsAt(host, "txt").map((row) => [row.record_value1]));
  t.mock.method(Resolver.prototype, "resolveCname", async (host: string) => rowsAt(host, "cname").map((row) => row.record_value1));
  t.mock.method(Resolver.prototype, "resolveMx", async (host: string) => rowsAt(host, "mx").map((row) => ({
    priority: Number(row.record_value2), exchange: row.record_value1,
  })));
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    assert.equal(String(url), `https://api.dynadot.com/restful/v2/domains/${zone}/records`);
    assert.ok(new Headers(init.headers).get("x-signature"));
    if (init.method === "GET") return Response.json({ code: 200, data: { glue_info: {
      glue_type: "dns", dns_main_list: [], dns_sub_list: [], ttl: "300",
    } } });
    assert.equal(init.method, "POST");
    const written = JSON.parse(String(init.body));
    records = [...written.dns_main_list, ...written.dns_sub_list];
    const key = rowsAt(`mtnmail._domainkey.${zone}`, "txt")[0]?.record_value1 ?? "";
    assert.match(key, /^v=DKIM1; k=ed25519; p=[A-Za-z0-9+/]{43}=$/);
    assert.ok(records.filter((row) => row.record_type === "txt").every((row) => row.record_value1.length < 255));
    return Response.json({ code: 200 });
  });

  const published = await json("POST", `/domains/${id}`, auth.cookie, auth.csrf, {
    action: "dns-api", provider: "dynadot", token: "fixture-key", secret: "fixture-secret",
  });
  assert.equal(published.statusCode, 200, published.body);
  assert.equal(published.json().state, "verified");
  assert.equal(records.length, 6);
});

test("live DNS setup shares one Brevo registration and removes it after the last pending setup expires", async (t) => {
  const first = await signUp("first-brevo@example.com");
  const second = await signUp("second-brevo@example.com");
  const name = "shared-brevo.example";
  const live: Config = {
    ...config, brevoMode: "live",
    brevo: { accountEmail: "", apiKey: "fixture", smtpLogin: "fixture", smtpKey: "fixture" },
  };
  const liveApp = await buildApp(pool, live);
  t.after(() => liveApp.close());
  t.mock.method(Resolver.prototype, "resolveTxt", async () => []);
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.origin, "https://api.brevo.com");
    methods.push(options.method ?? "");
    if (options.method === "POST") {
      assert.equal(url.pathname, "/v3/senders/domains");
      assert.deepEqual(JSON.parse(String(options.body)), { name });
      return Response.json({ dns_records: {
        brevo_code: { type: "TXT", value: "brevo-code:fixture", host_name: "@" },
        dkim_record: { type: "TXT", value: "k=rsa; p=fixture", host_name: "mail._domainkey" },
        dmarc_record: { type: "TXT", value: "v=DMARC1; p=none", host_name: "_dmarc" },
      } });
    }
    assert.equal(options.method, "DELETE");
    assert.equal(url.pathname, `/v3/senders/domains/${name}`);
    return new Response(null, { status: 204 });
  });
  const request = (auth: typeof first, url: string, payload: Record<string, string>) => liveApp.inject({
    method: "POST",
    url,
    headers: { cookie: auth.cookie, accept: "application/json", "x-mtnmail-csrf": auth.csrf },
    payload,
  });
  const [addedFirst, addedSecond] = await Promise.all([
    request(first, "/domains", { name }),
    request(second, "/domains", { name }),
  ]);
  assert.equal(addedFirst.statusCode, 200, addedFirst.body);
  assert.equal(addedSecond.statusCode, 200, addedSecond.body);
  assert.equal(addedFirst.json().records.length, 6);
  assert.equal(addedSecond.json().records.length, 6);
  assert.deepEqual(methods, ["POST"]);
  const removed = await request(first, `/domains/${addedFirst.json().id}`, { action: "remove" });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(methods, ["POST"]);
  await pool.query("UPDATE domains SET created_at = now() - interval '8 days' WHERE id = $1", [addedSecond.json().id]);
  await retainData(pool);
  await cleanupBrevoRegistrations(pool, live);
  assert.deepEqual(methods, ["POST", "DELETE"]);
  assert.equal((await pool.query("SELECT 1 FROM brevo_domain_registrations WHERE name = $1", [name])).rowCount, 0);
});

test("the account page walks a new admin through setup", async () => {
  const auth = await signUp("new@example.com");
  const page = await app.inject({ method: "GET", url: "/users", headers: { cookie: auth.cookie } });
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /<h1>Add your domain<\/h1>/);
  assert.match(page.body, /aria-current="step">\s*<span[^>]+><\/span><span>Domain<\/span>/);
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
  assert.match(waiting.body, /Set up DNS for flow.example/);
  const pendingDomain = await app.inject({ url: `/domains/${domainId}`, headers: { cookie: auth.cookie } });
  assert.match(pendingDomain.body, /<h1>Connect your domain<\/h1>/);
  assert.match(pendingDomain.body, /aria-current="step">\s*<span[^>]+><\/span><span>DNS<\/span>/);

  const marked = await json("POST", `/domains/${domainId}`, auth.cookie, auth.csrf, { action: "dev-publish" });
  assert.equal((marked.json() as { state: string }).state, "verified", marked.body);
  const afterVerify = await app.inject({ method: "GET", url: "/users", headers: { cookie: auth.cookie } });
  assert.match(afterVerify.body, /Create mailbox for flow.example/);
  const createMailbox = await app.inject({ url: `/domains/${domainId}`, headers: { cookie: auth.cookie } });
  assert.match(createMailbox.body, /<h1>Create your first mailbox<\/h1>/);
  assert.match(createMailbox.body, /aria-current="step">\s*<span[^>]+><\/span><span>Mailbox<\/span>/);

  const mailbox = await json("POST", `/domains/${domainId}`, auth.cookie, auth.csrf, { action: "mailbox", local: "new", password: "mailbox-secret", senderName: "  José, Support  " });
  assert.equal(mailbox.statusCode, 200, mailbox.body);
  assert.equal(mailbox.json().senderName, "José, Support");
  const mailboxPage = await app.inject({ method: "GET", url: `/domains/${domainId}`, headers: { cookie: auth.cookie } });
  assert.match(mailboxPage.body, /José, Support/);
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

test("a branded verification email can be resent and confirmed without replacing the admin session", async (t) => {
  const email = "verify@example.com";
  const auth = await signUp(email);
  await pool.query("UPDATE admins SET identity_subject = $2 WHERE email = $1", [email, "identity-verify"]);
  const identityApp = await buildApp(pool, {
    ...config,
    brevoMode: "live",
    brevo: { apiKey: "fixture", smtpKey: "fixture", smtpLogin: "fixture", accountEmail: "" },
    identity: { projectId: "mtnmail-test", apiKey: "unused", googleClientId: "test.apps.googleusercontent.com", origins: [], serviceAccount: null },
  });
  let link: URL | undefined;
  const delivery = t.mock.method(globalThis, "fetch", async (url: URL, request: RequestInit) => {
    assert.equal(url.href, "https://api.brevo.com/v3/smtp/email");
    const message = JSON.parse(String(request.body));
    assert.deepEqual(message.sender, { email: "verify@mtnmail.test", name: "MTNMail" });
    assert.deepEqual(message.to, [{ email }]);
    link = new URL(message.textContent.split("\n\n")[1]);
    return Response.json({ messageId: "fixture" }, { status: 201 });
  });
  try {
    const waiting = await identityApp.inject({ url: "/users", headers: { cookie: auth.cookie } });
    assert.match(waiting.body, /<h1>Verify your email<\/h1>/);
    assert.doesNotMatch(waiting.body, /action="\/domains"/);
    const signIn = await identityApp.inject({ url: "/users?view=signin", headers: { cookie: auth.cookie } });
    assert.match(signIn.body, /value="verify@example.com"/);

    const resend = () => identityApp.inject({ url: "/users/verification/resend", method: "POST", headers: { cookie: auth.cookie }, payload: { csrf: auth.csrf } });
    assert.match((await resend()).headers.location ?? "", /verification=sent/);
    assert.match((await resend()).headers.location ?? "", /verification=wait/);
    assert.equal(delivery.mock.callCount(), 1);
    assert.equal(link?.pathname, "/users/verify");
    const code = link?.searchParams.get("code");
    assert.ok(code);
    const confirmation = await identityApp.inject({ url: `/users/verify?code=${encodeURIComponent(code)}` });
    assert.equal(confirmation.statusCode, 200);
    assert.equal(confirmation.headers["referrer-policy"], "no-referrer");
    assert.match((await identityApp.inject({ url: "/users", headers: { cookie: auth.cookie } })).body, /Verify your email/);
    const forged = await identityApp.inject({ url: "/users/verify", method: "POST", payload: {
      code: JSON.stringify({ id: (await pool.query("SELECT id FROM admins WHERE email = $1", [email])).rows[0].id,
        email, expires: Date.now() + 1000, purpose: "verify-email" }),
    } });
    assert.equal(forged.statusCode, 400);
    const confirmed = await identityApp.inject({ url: "/users/verify", method: "POST", payload: { code } });
    assert.equal(confirmed.statusCode, 200);
    assert.match(confirmed.body, /Email verified/);
    await pool.query("UPDATE platform_settings SET brevo_daily_ceiling = NULL WHERE id = 1");
    await linkIdentityAdmin(pool, { email, sub: "identity-verify", emailVerified: false }, config);
    const verified = await identityApp.inject({ url: "/users", headers: { cookie: auth.cookie } });
    assert.match(verified.body, /<h1>Add your domain<\/h1>/);
  } finally {
    await identityApp.close();
  }
});

test("Checkout returns to the verified domain before showing the mailbox form", async (t) => {
  const auth = await signUp("billing@example.com");
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "billing.example" });
  const domainId = created.json().id as string;
  const domainPath = `/domains/${domainId}`;
  const billingApp = await buildApp(pool, {
    ...config,
    publicOrigin: "https://mtnmail.test",
    stripe: { secretKey: "sk_test_mock", publishableKey: "pk_test_mock", priceId: "price_mock", webhookSecret: "whsec_mock" },
  });
  try {
    const waiting = await billingApp.inject({ url: domainPath, headers: { cookie: auth.cookie } });
    assert.doesNotMatch(waiting.body, /Start trial in Stripe/);
    const early = await billingApp.inject({
      method: "POST", url: "/admin/checkout", headers: { cookie: auth.cookie }, payload: { domainId, csrf: auth.csrf },
    });
    assert.equal(early.headers.location, domainPath);
    await json("POST", domainPath, auth.cookie, auth.csrf, { action: "dev-publish" });
    const open = await billingApp.inject({ url: domainPath, headers: { cookie: auth.cookie } });
    assert.match(open.body, /Start trial in Stripe/);
    assert.match(open.body, /Use a promo code/);
    assert.match(open.body, /aria-current="step">\s*<span[^>]+><\/span><span>Billing<\/span>/);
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
    assert.doesNotMatch(pending.body, /Start trial in Stripe/);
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

test("a dated promo code covers a mailbox without adding or removing Stripe seats", async (t) => {
  const stripeConfig: Config = { ...config, stripe: {
    secretKey: "sk_test_mock", publishableKey: "pk_test_mock", priceId: "price_mock", webhookSecret: "whsec_mock",
  } };
  const [billingApp, superApp] = await Promise.all([buildApp(pool, stripeConfig), buildSuperadmin(pool, "fixture-agent", stripeConfig)]);
  t.after(async () => { await Promise.all([billingApp.close(), superApp.close()]); });
  const stripeRequests = t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    assert.equal(new URL(url).pathname, "/v1/subscriptions/sub_promo_test");
    if (init.method === "GET") return Response.json({ items: { data: [{ id: "seat_item" }] } });
    assert.equal(init.method, "POST");
    assert.equal((init.body as URLSearchParams).get("items[0][quantity]"), "2");
    return Response.json({ id: "sub_promo_test" });
  });
  const utcDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const today = utcDay(0);
  const login = await superApp.inject({ method: "POST", url: "/login", payload: { password: config.superadminPassword } });
  const cookie = login.cookies.find((item) => item.name === "mtnmail_super");
  assert.ok(cookie);
  const operatorHeaders = { cookie: `mtnmail_super=${cookie.value}` };
  const dashboard = await superApp.inject({ url: "/", headers: operatorHeaders });
  const save = (code: string, startsOn: string, endsOn: string, csrf = /name="csrf" value="([^"]+)"/.exec(dashboard.body)![1]) =>
    superApp.inject({ method: "POST", url: "/promo-codes", headers: operatorHeaders, payload: { code, startsOn, endsOn, csrf } });
  assert.notEqual((await save("BLOCKED", today, today, "wrong")).statusCode, 302);
  assert.equal((await save("BADDATE", "2026-02-30", today)).statusCode, 400);
  assert.equal((await save("FUTURE", utcDay(1), utcDay(2))).headers.location, "/#promo-codes");
  assert.equal((await save("WELCOME", today, today)).headers.location, "/#promo-codes");
  assert.equal((await scoped({ admin: "fixture" }, () => pool.query("SELECT code FROM promo_codes"))).rowCount, 0);

  const auth = await signUp("promo@example.com");
  const created = await json("POST", "/domains", auth.cookie, auth.csrf, { name: "promo.example" });
  const id = created.json().id as string;
  const apiHeaders = { cookie: auth.cookie, accept: "application/json", "x-mtnmail-csrf": auth.csrf };
  const createViaApi = (local: string, promoCode = "") => billingApp.inject({ method: "POST", url: `/v1/domains/${id}/mailboxes`,
    headers: apiHeaders, payload: { local, promoCode, password: "mailbox-secret" } });
  assert.equal((await createViaApi("early", "WELCOME")).statusCode, 400);
  await json("POST", `/domains/${id}`, auth.cookie, auth.csrf, { action: "dev-publish" });
  assert.equal((await createViaApi("regular")).statusCode, 402);
  assert.equal((await createViaApi("future", "FUTURE")).statusCode, 400);

  const domainPath = `/domains/${id}`;
  const billingPage = (url = domainPath, session = auth) => billingApp.inject({ url, headers: { cookie: session.cookie } });
  const submitForm = (fields: Record<string, string>, session = auth) => billingApp.inject({
    method: "POST", url: domainPath,
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ csrf: session.csrf, ...fields }).toString(),
  });
  const billing = await billingPage();
  assert.match(billing.body, /href="\?billing=promo">Use a promo code/);
  assert.doesNotMatch(billing.body, /name="promoCode"|id="mailbox-password"/);
  assert.match((await billingPage(`${domainPath}?billing=promo`)).body, /name="promoCode"/);
  const invalid = await submitForm({ action: "verify-promo", promoCode: "FUTURE" });
  assert.equal(invalid.statusCode, 400);
  assert.doesNotMatch(invalid.body, /id="mailbox-password"/);
  const mailbox = { action: "mailbox", local: "sponsored", password: "mailbox-secret", passwordConfirmation: "mailbox-secret" };
  assert.equal((await submitForm({ ...mailbox, promoCode: "WELCOME" })).statusCode, 402);

  const verified = await submitForm({ action: "verify-promo", promoCode: " welcome " });
  const readyPath = `${domainPath}?billing=promo-ready`;
  assert.equal(verified.statusCode, 303, verified.body);
  assert.equal(verified.headers.location, readyPath);
  const ready = await billingPage(readyPath);
  assert.doesNotMatch(ready.body, /name="promoCode"/);
  assert.match(ready.body, /class="mailbox-passwords"/);
  assert.match(ready.body, /aria-controls="mailbox-password"/);
  assert.match(ready.body, /aria-controls="mailbox-confirm-password"/);
  const promoGrant = /name="promoGrant" value="([^"]+)"/.exec(ready.body)?.[1];
  assert.ok(promoGrant);
  const anotherLogin = await billingApp.inject({ method: "POST", url: "/login", headers: { accept: "application/json" },
    payload: { email: "promo@example.com", password: "correct-horse" } });
  assert.equal(anotherLogin.statusCode, 200);
  const anotherCookie = anotherLogin.cookies.find((item) => item.name === "mtnmail_admin");
  assert.ok(anotherCookie);
  const anotherSession = { cookie: `mtnmail_admin=${anotherCookie.value}`, csrf: anotherLogin.json().csrf as string };
  assert.doesNotMatch((await billingPage(readyPath, anotherSession)).body, /id="mailbox-password"/);
  assert.equal((await submitForm({ ...mailbox, promoGrant }, anotherSession)).statusCode, 400);
  assert.equal((await submitForm({ ...mailbox, promoGrant, passwordConfirmation: "wrong-password" })).statusCode, 400);
  assert.match((await billingPage(readyPath)).body, /name="promoGrant"/);

  const promo = await submitForm({ ...mailbox, promoGrant });
  assert.equal(promo.statusCode, 302, promo.body);
  assert.match((await billingPage(String(promo.headers.location))).body, /Your promo code covers this mailbox/);
  assert.equal((await submitForm({ ...mailbox, local: "replay", promoGrant })).statusCode, 400);
  assert.doesNotMatch((await billingPage(readyPath)).body, /id="mailbox-password"/);
  assert.equal((await pool.query("SELECT id FROM admins a JOIN subscriptions s ON s.admin_id = a.id WHERE a.email = 'promo@example.com'")).rowCount, 0);
  assert.equal(stripeRequests.mock.callCount(), 0);

  assert.equal((await submitForm({ action: "verify-promo", promoCode: "WELCOME" })).statusCode, 303);
  await pool.query("UPDATE mailbox_promo_grants SET expires_at = now() - interval '1 second' WHERE domain_id = $1", [id]);
  assert.doesNotMatch((await billingPage(readyPath)).body, /id="mailbox-password"/);
  assert.equal((await save("WELCOME", utcDay(-2), utcDay(-1))).statusCode, 302);
  assert.equal((await createViaApi("expired", "WELCOME")).statusCode, 400);
  assert.equal((await reserve(pool, { queueId: "promo-send", mailboxAddress: "sponsored@promo.example", externalRecipients: 1, stripeMode: "test" })).ok, true);
  const adminId = (await pool.query<{ id: string }>("SELECT id FROM admins WHERE email = 'promo@example.com'")).rows[0]!.id;
  await pool.query("UPDATE admins SET status = 'suspended' WHERE id = $1", [adminId]);
  await assert.rejects(reserve(pool, { queueId: "suspended-promo-send", mailboxAddress: "sponsored@promo.example", externalRecipients: 1, stripeMode: "test" }), /paused for this account/);
  await pool.query("UPDATE admins SET status = 'active' WHERE id = $1", [adminId]);

  await pool.query("INSERT INTO subscriptions (admin_id, quantity, status, stripe_subscription_id) VALUES ($1, 1, 'active', 'sub_promo_test')", [adminId]);
  const paid = await billingPage();
  assert.match(paid.body, /id="mailbox-password"/);
  assert.doesNotMatch(paid.body, /name="promoCode"/);
  assert.match(paid.body, /\?billing=promo">Billing options/);
  const paidPromoStep = await billingPage(`${domainPath}?billing=promo`);
  assert.match(paidPromoStep.body, /name="promoCode"/);
  assert.doesNotMatch(paidPromoStep.body, /id="mailbox-password"/);
  assert.equal((await createViaApi("firstpaid")).statusCode, 200);
  assert.equal(stripeRequests.mock.callCount(), 0);
  assert.equal((await createViaApi("secondpaid")).statusCode, 200);
  assert.equal(stripeRequests.mock.callCount(), 2);
  const sponsored = (await pool.query<{ id: string }>("SELECT id FROM mailboxes WHERE address = 'sponsored@promo.example'")).rows[0]!;
  assert.equal((await billingApp.inject({ method: "DELETE", url: `/v1/mailboxes/${sponsored.id}`, headers: apiHeaders })).statusCode, 200);
  assert.equal(stripeRequests.mock.callCount(), 2);
  assert.equal((await pool.query("SELECT quantity FROM subscriptions WHERE admin_id = $1", [adminId])).rows[0]!.quantity, 2);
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
    payload: `csrf=${encodeURIComponent(auth.csrf)}&action=mailbox&local=remind&password=mailbox-secret&passwordConfirmation=mailbox-secret`,
  });
  assert.equal(createdMailbox.statusCode, 302, createdMailbox.body);
  assert.match(String(createdMailbox.headers.location), /created=/);
  const page = await app.inject({ method: "GET", url: String(createdMailbox.headers.location), headers: { cookie: auth.cookie } });
  assert.match(page.body, /Mailbox created/);
  assert.match(page.body, /share this address and the password you chose securely/);
  assert.match(page.body, /id="created-address">remind@remind\.example/);
  assert.match(page.body, /href="\/mtnmail\/\?address=remind%40remind\.example">Open webmail/);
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

test("the superadmin switches new Checkout sessions while both Stripe environments keep their subscriptions", async (t) => {
  const email = "switch-billing@example.com";
  const { auth, domainId } = await verifiedMailbox(email, "switch-billing.example", "a");
  const owner = (await pool.query<{ id: string }>("SELECT id FROM admins WHERE email = $1", [email])).rows[0]!;
  const live = { mode: "live", secretKey: "sk_live_switch", priceId: "price_live", webhookSecret: "whsec_live_switch" } as const;
  const sandbox = { mode: "test", secretKey: "sk_test_switch", priceId: "price_test", webhookSecret: "whsec_test_switch" } as const;
  const dual: Config = { ...config, stripe: live, stripeSandbox: sandbox };
  const billingApp = await buildApp(pool, dual);
  const superApp = await buildSuperadmin(pool, "fixture-agent", dual);
  t.after(async () => { await billingApp.close(); await superApp.close(); });
  const checkouts: Array<{ mode: string; idempotencyKey: string | null }> = [];
  let sandboxReady = false;
  t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
    const path = new URL(url).pathname;
    const headers = new Headers(request.headers);
    const stripe = headers.get("authorization") === "Bearer " + live.secretKey ? live : sandbox;
    assert.equal(headers.get("authorization"), "Bearer " + stripe.secretKey);
    const mode = stripe.mode;
    const livemode = mode === "live";
    if (path === "/v1/prices/" + stripe.priceId) {
      return Response.json({ livemode, active: livemode || sandboxReady, currency: "usd", unit_amount: 100, recurring: { interval: "month", interval_count: 1 } });
    }
    if (path === "/v1/webhook_endpoints") {
      return Response.json({ data: [{ livemode, status: "enabled", enabled_events: ["*"],
        url: dual.publicOrigin + (livemode ? "/webhooks/stripe" : "/webhooks/stripe/sandbox") }] });
    }
    if (path === "/v1/checkout/sessions") {
      const params = request.body as URLSearchParams;
      assert.equal(params.get("line_items[0][price]"), stripe.priceId);
      checkouts.push({ mode, idempotencyKey: headers.get("idempotency-key") });
      return Response.json({ url: "https://checkout.stripe.com/pay/" + mode });
    }
    assert.equal(path, "/v1/subscriptions/sub_" + mode);
    return Response.json({ id: "sub_" + mode, customer: "cus_" + mode, status: "active", livemode,
      metadata: { admin_id: owner.id }, items: { data: [{ quantity: 1, price: { id: stripe.priceId } }] } });
  });

  const checkout = (stripeMode: "live" | "test") => billingApp.inject({
    method: "POST", url: "/admin/checkout", headers: { cookie: auth.cookie }, payload: { csrf: auth.csrf, domainId, stripeMode },
  });
  assert.equal((await checkout("live")).headers.location, "https://checkout.stripe.com/pay/live");
  assert.equal((await superApp.inject({ method: "POST", url: "/stripe-mode", payload: { mode: "test" } })).statusCode, 302);
  const login = await superApp.inject({ method: "POST", url: "/login", payload: { password: config.superadminPassword } });
  const token = login.cookies.find((cookie) => cookie.name === "mtnmail_super");
  assert.ok(token);
  const headers = { cookie: `mtnmail_super=${token.value}` };
  const dashboard = await superApp.inject({ url: "/", headers });
  assert.match(dashboard.body, /Current mode<\/span> <strong class="pill ready">Live<\/strong>/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(dashboard.body)?.[1];
  assert.ok(csrf);
  const switchMode = (mode: string, token = csrf) => superApp.inject({
    method: "POST", url: "/stripe-mode", headers, payload: { csrf: token, mode },
  });
  assert.equal((await switchMode("test", "invalid")).statusCode, 403);
  assert.equal((await switchMode("test")).statusCode, 503);
  sandboxReady = true;
  assert.equal((await switchMode("test")).statusCode, 302);
  assert.match((await superApp.inject({ url: "/", headers })).body, /Current mode<\/span> <strong class="pill [^"]*">Sandbox<\/strong>/);
  assert.match((await checkout("live")).headers.location ?? "", /billing=mode-changed/);
  assert.equal((await checkout("test")).headers.location, "https://checkout.stripe.com/pay/test");
  assert.deepEqual(checkouts.map((entry) => entry.mode), ["live", "test"]);
  assert.notEqual(checkouts[0]!.idempotencyKey, checkouts[1]!.idempotencyKey);

  const webhook = (stripe: typeof live | typeof sandbox, url: string) => {
    const payload = JSON.stringify({ id: "evt_" + stripe.mode, type: "customer.subscription.created",
      livemode: stripe.mode === "live", data: { object: { id: "sub_" + stripe.mode } } });
    const time = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", stripe.webhookSecret).update(`${time}.${payload}`).digest("hex");
    return billingApp.inject({ method: "POST", url, payload, headers: {
      "stripe-signature": `t=${time},v1=${signature}`, "content-type": "application/json",
    } });
  };
  assert.equal((await webhook(sandbox, "/webhooks/stripe")).statusCode, 400);
  assert.equal((await webhook(live, "/webhooks/stripe")).statusCode, 200);
  assert.equal((await webhook(sandbox, "/webhooks/stripe/sandbox")).statusCode, 200);
  const subscriptions = await pool.query("SELECT stripe_mode, status FROM subscriptions WHERE admin_id = $1 ORDER BY stripe_mode", [owner.id]);
  assert.deepEqual(subscriptions.rows, [{ stripe_mode: "live", status: "active" }, { stripe_mode: "test", status: "active" }]);
  assert.equal((await switchMode("live")).statusCode, 302);
  await assert.rejects(reserve(pool, { queueId: "sandbox-while-live", mailboxAddress: "a@switch-billing.example", externalRecipients: 0 }), /Sandbox mailboxes/);
  await pool.query("UPDATE mailboxes SET stripe_mode = 'live' WHERE admin_id = $1", [owner.id]);
  assert.equal((await switchMode("test")).statusCode, 302);
  assert.equal((await reserve(pool, { queueId: "live-while-sandbox", mailboxAddress: "a@switch-billing.example", externalRecipients: 0 })).ok, true);
});

test("account deletion disables access during a provider outage and resumes from its durable job", async (t) => {
  const email = "cleanup@example.com";
  const { auth } = await verifiedMailbox(email, "cleanup.example", "a");
  const adminId = (await pool.query<{ id: string }>("SELECT id FROM admins WHERE email = $1", [email])).rows[0]!.id;
  await pool.query(
    "INSERT INTO brevo_domain_registrations (name, records, managed) SELECT name, brevo_records, true FROM domains WHERE admin_id = $1",
    [adminId],
  );
  const live: Config = { ...config, brevoMode: "live", brevo: { apiKey: "unused", smtpLogin: "unused", smtpKey: "unused", accountEmail: "" } };
  let healthy = false;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: healthy ? 204 : 503 }));
  await assert.rejects(deleteAdminAccount(pool, adminId, "Test cleanup", live), /Cleanup will retry/);
  const closed = await app.inject({ url: "/users", headers: { cookie: auth.cookie } });
  assert.match(closed.body, /Sign in to MTNMail/);
  const job = (await pool.query("SELECT stage, attempts FROM account_deletions WHERE admin_id = $1", [adminId])).rows[0];
  assert.deepEqual(job, { stage: "brevo", attempts: 1 });
  await pool.query("UPDATE account_deletions SET next_attempt_at = now() WHERE admin_id = $1", [adminId]);
  healthy = true;
  await retryAccountDeletions(pool, live);
  assert.equal((await pool.query("SELECT id FROM admins WHERE id = $1", [adminId])).rowCount, 0);
});

test("the superadmin dashboard groups mailbox addresses under each account’s domains", async (t) => {
  const primary = await verifiedMailbox("primary@example.com", "primary.example", "hello");
  const other = await verifiedMailbox("other@example.com", "other.example", "mail");
  const add = (local: string) => json("POST", `/domains/${primary.domainId}`, primary.auth.cookie, primary.auth.csrf,
    { action: "mailbox", local, password: "mailbox-secret" });
  assert.equal((await add("paused")).statusCode, 200);
  assert.equal((await add("retired")).statusCode, 200);
  await pool.query("UPDATE mailboxes SET status = 'disabled' WHERE address = 'paused@primary.example'");
  await pool.query("UPDATE mailboxes SET status = 'deleted' WHERE address = 'retired@primary.example'");

  const superApp = await buildSuperadmin(pool, "fixture-agent", config);
  t.after(() => superApp.close());
  const signedOut = await superApp.inject("/");
  assert.ok(!signedOut.body.includes(primary.address));
  const logo = await superApp.inject("/brand.svg");
  assert.equal(logo.statusCode, 200);
  assert.match(String(logo.headers["content-type"]), /^image\/svg\+xml/);
  const login = await superApp.inject({ method: "POST", url: "/login", payload: { password: config.superadminPassword } });
  const token = login.cookies.find(({ name }) => name === "mtnmail_super");
  assert.ok(token);
  const page = await superApp.inject({ url: "/", headers: { cookie: `mtnmail_super=${token.value}` } });
  assert.equal(page.statusCode, 200);
  const result = await pool.query<{ id: string; email: string }>("SELECT id, email FROM admins");
  const ids = new Map(result.rows.map(({ email, id }) => [email, id]));
  const panel = (email: string) => page.body.split(`id="account-domains-${ids.get(email)}" hidden>`)[1]?.split("</div>", 1)[0] ?? "";
  assert.match(panel("primary@example.com"), /<strong>primary\.example<\/strong>/);
  assert.ok(panel("primary@example.com").includes(primary.address));
  assert.ok(panel("primary@example.com").includes("paused@primary.example"));
  assert.ok(!panel("primary@example.com").includes(other.address));
  assert.ok(!panel("primary@example.com").includes("retired@primary.example"));
  assert.ok(panel("other@example.com").includes(other.address));
});

test("superadmin stays signed in while a sandbox account waits for its cleanup key", async (t) => {
  const email = "sandbox-cleanup@example.com";
  await verifiedMailbox(email, "sandbox-cleanup.example", "a");
  const adminId = (await pool.query<{ id: string }>("SELECT id FROM admins WHERE email = $1", [email])).rows[0]!.id;
  await pool.query(
    "UPDATE subscriptions SET stripe_customer_id = 'cus_sandbox', stripe_subscription_id = 'sub_sandbox' WHERE admin_id = $1",
    [adminId],
  );
  const live: Config = {
    ...config,
    stripe: { mode: "live", secretKey: "sk_live_mock", publishableKey: "pk_live_mock", priceId: "price_mock", webhookSecret: "whsec_mock" },
    stripeTestCleanupSecretKey: undefined,
  };
  const calls: string[] = [];
  let deleted = false;
  t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
    assert.equal(url, "https://api.stripe.com/v1/customers/cus_sandbox");
    assert.equal(new Headers(request.headers).get("authorization"), "Bearer rk_test_cleanup");
    calls.push(request.method!);
    if (request.method === "DELETE") deleted = true;
    return Response.json({ id: "cus_sandbox", deleted });
  });
  const superApp = await buildSuperadmin(pool, "fixture-agent", live);
  t.after(() => superApp.close());
  const login = await superApp.inject({
    method: "POST", url: "/login", payload: { password: config.superadminPassword },
  });
  const token = login.cookies.find((cookie) => cookie.name === "mtnmail_super");
  assert.ok(token);
  const headers = { cookie: `mtnmail_super=${token.value}` };
  const dashboard = await superApp.inject({ url: "/", headers });
  const csrf = /name="csrf" value="([^"]+)"/.exec(dashboard.body)?.[1];
  assert.ok(csrf);
  const response = await superApp.inject({
    method: "POST", url: `/admins/${adminId}/delete`, headers, payload: { csrf, reason: "Test cleanup after going live" },
  });
  assert.equal(response.statusCode, 503, response.body);
  assert.match(response.body, /Cleanup will retry when a Stripe sandbox key is configured/);
  assert.match(response.body, /Deletion pending/);
  assert.match(response.body, /action="\/logout"/);
  assert.doesNotMatch(response.body, /action="\/login"/);
  assert.doesNotMatch(response.body, new RegExp(`action="/admins/${adminId}/delete"`));
  assert.equal((await pool.query("SELECT stage FROM account_deletions WHERE admin_id = $1", [adminId])).rows[0]?.stage, "billing");
  assert.deepEqual(calls, []);

  await pool.query("UPDATE account_deletions SET next_attempt_at = now() WHERE admin_id = $1", [adminId]);
  await retryAccountDeletions(pool, { ...live, stripeTestCleanupSecretKey: "rk_test_cleanup" });
  assert.deepEqual(calls, ["GET", "DELETE"]);
  assert.equal((await pool.query("SELECT id FROM admins WHERE id = $1", [adminId])).rowCount, 0);
  assert.equal((await pool.query("SELECT admin_id FROM account_deletions WHERE admin_id = $1", [adminId])).rowCount, 0);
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

test("hosted webmail uses one sign-in and issues mailbox-scoped, revocable MCP keys", async (t) => {
  const first = await verifiedMailbox("first@example.com", "first.example", "alex");
  const second = await verifiedMailbox("second@example.com", "second.example", "alex");
  const fixture = { url: "http://127.0.0.1:7777", adminUser: "fixture", adminPassword: "fixture" };
  const hosted = await buildApp(pool, { ...config, stalwart: fixture });
  t.after(() => hosted.close());
  for (const path of ["/mail", "/mail/", "/mail/login", "/mail/login/"]) {
    const response = await hosted.inject(path + "?address=alex%40first.example&other=discard");
    assert.equal(response.headers.location, "/mtnmail/?address=alex%40first.example");
  }
  const old = await hosted.inject({ method: "POST", url: "/mail/login", payload: { address: first.address, password: "discard" } });
  assert.equal(old.statusCode, 303);
  assert.equal(old.headers.location, "/mtnmail/");
  assert.equal(old.cookies.length, 0);

  const basic = (address: string) => "Basic " + Buffer.from(address + ":tést:pass").toString("base64");
  const primary = (id: string) => Response.json({ primaryAccounts: { "urn:ietf:params:jmap:mail": id } });
  const { rows: [mailbox] } = await pool.query("UPDATE mailboxes SET stalwart_id='one' WHERE address=$1 RETURNING id", [first.address]);
  await pool.query("UPDATE mailboxes SET stalwart_id='two' WHERE address=$1", [second.address]);
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(input, fixture.url + "/jmap/session");
    const header = new Headers(init.headers).get("authorization");
    if (header === basic(first.address)) return primary("one");
    if (header === basic(second.address)) return primary("two");
    return new Response(null, { status: 401 });
  });
  const url = "/v1/me/api-keys";
  const headers = { authorization: basic(first.address), "x-mtnmail-webmail": "1", origin: new URL(config.publicOrigin).origin };
  const other = { ...headers, authorization: basic(second.address) };
  const create = (description: string) => hosted.inject({ method: "POST", url, headers, payload: { description } });
  const whoami = async (secret: string) => (await hosted.inject({
    method: "POST", url: "/mcp", headers: { authorization: "Bearer " + secret },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } },
  })).json();
  const anon = await hosted.inject({ url, headers: { cookie: first.auth.cookie } });
  assert.equal(anon.statusCode, 401);
  assert.equal(anon.headers["www-authenticate"], undefined);
  assert.equal((await hosted.inject({ url, headers: { authorization: headers.authorization } })).statusCode, 403);
  assert.equal((await hosted.inject({ url, headers: { ...headers, origin: "https://other.example" } })).statusCode, 403);
  const rejected = "Basic " + Buffer.from(second.address + ":expired").toString("base64");
  assert.equal((await hosted.inject({ url, headers: { ...headers, authorization: rejected } })).statusCode, 401);
  await pool.query("UPDATE mailboxes SET stalwart_id='wrong' WHERE address=$1", [second.address]);
  assert.equal((await hosted.inject({ url, headers: other })).statusCode, 401);
  await pool.query("UPDATE mailboxes SET stalwart_id='two' WHERE address=$1", [second.address]);
  assert.equal((await create("  ")).statusCode, 400);
  assert.equal((await create("a".repeat(201))).statusCode, 400);
  const created = await create("  Planner  ");
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.headers["cache-control"], "no-store");
  assert.equal(created.cookies.length, 0);
  const { id, secret } = created.json();
  assert.match(secret, /^mtn_/);
  assert.equal(JSON.parse((await whoami(secret)).result.content[0].text).address, first.address);
  const list = await hosted.inject({ url, headers });
  assert.equal(list.json().keys[0].description, "Planner");
  assert.deepEqual(Object.keys(list.json().keys[0]).sort(), ["createdAt", "creator", "description", "id"]);
  assert.ok(!list.body.includes(secret));
  assert.deepEqual((await hosted.inject({ url, headers: other })).json(), { keys: [], locked: false });
  assert.equal((await hosted.inject({ method: "DELETE", url: url + "/" + id, headers: other })).statusCode, 404);
  assert.equal((await hosted.inject({ method: "DELETE", url: url + "/" + id, headers })).statusCode, 200);
  assert.ok((await whoami(secret)).error);
  const adminKey = await json("POST", `/mailboxes/${mailbox.id}/api-keys`, first.auth.cookie, first.auth.csrf, {});
  assert.equal((await hosted.inject({ url, headers })).json().keys[0].creator, "admin");
  assert.equal((await hosted.inject({ method: "DELETE", url: url + "/" + adminKey.json().id, headers })).statusCode, 403);
  const locked = await json("POST", `/mailboxes/${mailbox.id}/api-access`, first.auth.cookie, first.auth.csrf,
    { access: "locked", csrf: first.auth.csrf });
  assert.equal(locked.statusCode, 302);
  assert.deepEqual((await hosted.inject({ url, headers })).json(), { keys: [], locked: true });
  assert.equal((await create("Locked")).statusCode, 403);
  assert.ok((await whoami(adminKey.json().secret)).error);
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
  const missingCsrf = await json("POST", "/v1/me/api-keys", `mtnmail_mail=${mailCookie.value}`, "", {});
  assert.equal(missingCsrf.statusCode, 403);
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
