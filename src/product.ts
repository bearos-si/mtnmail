import { openSecret, randomToken, sealSecret, sha256 } from "./crypto.js";
import { createHmac } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { acceptStripeEvent, applyStripeEvent, BillingError, hasActiveSubscription, readSubscription, startCheckout } from "./billing.js";
import type { Config, StripeConfig } from "./config.js";
import { createIdentityClient, IdentityError } from "./identity.js";
import { usageForMailbox } from "./quota.js";
import { setCustomerScope } from "./db.js";
import { assertCsrf, openSession, publicCookie, readSession, throttleLogin } from "./sessions.js";
import { usersPage, verificationPage, type AccountView } from "./site.js";
import { escapeHtml } from "./pages.js";
import { sendTransactionalEmail } from "./brevo.js";
import { activeStripe, AppError, authenticateAdmin, authenticateMailbox, mailboxApiKeys, capacity, createApiKey, createDomain, createMailbox, deleteMailbox, getDomain, linkIdentityAdmin, listDomains, listMailboxes, publicDnsObservation, recordsFor, registerAdmin, removeDomain, requireOpenSignup, requirePasswordConfirmation, revokeApiKey, setApiAccess, setMailboxPassword, signupIsOpen } from "./service.js";

function asApp(error: unknown): never {
  if (error instanceof IdentityError || error instanceof BillingError) throw new AppError(error.status, error.message);
  throw error;
}

async function admin(db: pg.Pool, request: FastifyRequest) {
  return readSession(db, "admin", request.cookies.mtnmail_admin);
}

async function keyMailbox(db: pg.Pool, config: Config, request: FastifyRequest): Promise<string> {
  if (!config.stalwart) {
    const session = await readSession(db, "mailbox", request.cookies.mtnmail_mail);
    if (!session?.mailboxId) throw new AppError(401, "Sign in to the mailbox first.");
    if (request.method !== "GET") assertCsrf(session, request.headers["x-mtnmail-csrf"]);
    return session.mailboxId;
  }

  // Webmail already sends these credentials to JMAP. Never take the mailbox ID from the form,
  // an ambient cookie or the domain administrator's session.
  const { authorization, origin, "sec-fetch-site": site } = request.headers;
  const encoded = authorization?.match(/^Basic ([a-z0-9+/]+=*)$/i)?.[1];
  if (!encoded) throw new AppError(401, "Sign in to webmail to manage API keys.");
  if (request.headers["x-mtnmail-webmail"] !== "1" ||
      (origin !== undefined && origin !== new URL(config.publicOrigin).origin) ||
      (site !== undefined && site !== "same-origin")) {
    throw new AppError(403, "Open Settings in MTNMail webmail and try again.");
  }
  const credentials = Buffer.from(encoded, "base64").toString("utf8");
  const separator = credentials.indexOf(":");
  if (separator <= 0 || separator === credentials.length - 1 || credentials.includes("\0")) {
    throw new AppError(401, "Sign in with your full mailbox address and password.");
  }
  const address = credentials.slice(0, separator).trim().toLowerCase();
  if (!(await throttleLogin(db, request.ip, address, "/mail/login"))) {
    throw new AppError(429, "Too many requests. Try again in a minute.");
  }
  const mailbox = await authenticateMailbox(db, address, credentials.slice(separator + 1), config);
  setCustomerScope({ mailbox: mailbox.id });
  return mailbox.id;
}

function field(body: unknown, key: string): string {
  if (!body || typeof body !== "object") return "";
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

export async function registerProduct(app: FastifyInstance, db: pg.Pool, config: Config): Promise<void> {
  const verificationKey = createHmac("sha256", config.dataKey).update("mtnmail/email-verification/v1").digest();
  await app.register(async (scoped) => {
    scoped.removeContentTypeParser("application/json");
    scoped.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    scoped.post("/webhooks/stripe", async (request, reply) => receiveStripe(db, config.stripe, request, reply));
    scoped.post("/webhooks/stripe/sandbox", async (request, reply) => receiveStripe(db, config.stripeSandbox, request, reply));
    scoped.post("/internal/stripe/webhook", async (request, reply) => receiveStripe(db, config.stripe, request, reply));
  });

  const sendVerification = async (account: { id: string; email: string }) => {
    if (config.brevoMode !== "live" || !config.brevo) return;
    const result = await db.query<{ attempts: number; kind: string }>(
      `INSERT INTO login_limits (bucket, window_at, attempts)
       VALUES ($1, date_trunc('minute', now()), 1), ($2, date_trunc('hour', now()), 1)
       ON CONFLICT (bucket, window_at) DO UPDATE SET attempts = login_limits.attempts + 1
       RETURNING attempts, CASE WHEN bucket = $1 THEN 'minute' ELSE 'hour' END AS kind`,
      [sha256(`email-verification:minute:${account.id}`), sha256(`email-verification:hour:${account.id}`)],
    );
    if (result.rows.some(({ attempts, kind }) => attempts > (kind === "minute" ? 1 : 5))) {
      throw new AppError(429, "Please wait before requesting another verification email.");
    }
    const url = new URL("/users/verify", config.publicOrigin);
    url.searchParams.set("code", sealSecret(verificationKey, JSON.stringify({
      purpose: "verify-email", id: account.id, email: account.email, expires: Date.now() + 86_400_000,
    })));
    await sendTransactionalEmail(config.brevo.apiKey, {
      from: `verify@${config.platformDomain}`, to: account.email, subject: "Verify your email for MTNMail",
      text: `Confirm your email to finish setting up MTNMail. This link expires in 24 hours.\n\n${url.href}\n\nIf you didn’t create an account, you can ignore this email.`,
      html: `<main style="font:16px system-ui;color:#1e3028;max-width:520px;margin:32px auto"><p><strong>MTNMail</strong></p><h1 style="font:36px Georgia,serif">Verify your email</h1><p>Confirm your email to finish setting up MTNMail. This link expires in 24 hours.</p><p><a style="display:inline-block;padding:12px 18px;background:#215440;color:white;border-radius:9px" href="${escapeHtml(url.href)}">Verify email</a></p><p>If you didn’t create an account, you can ignore this email.</p></main>`,
    });
  };
  const authPage = async (reply: FastifyReply, view: AccountView, email: string, error: string, notice: string, status = 200) => {
    const nonce = randomToken(16);
    if (config.identity) reply.setCookie("mtnmail_nonce", nonce, { ...publicCookie(config.publicOrigin), maxAge: 600 });
    const stripe = await activeStripe(db, config);
    return reply.code(status).type("text/html").send(usersPage({
      account: null,
      view,
      email,
      stripeEnabled: Boolean(stripe),
      passwordReset: Boolean(config.identity),
      error,
      notice,
      signupOpen: await signupIsOpen(db, config, stripe),
      stripeTestMode: stripe?.mode === "test",
      googleClientId: config.identity?.googleClientId ?? null,
      nonce,
    }));
  };
  const rateLimited = (request: FastifyRequest, reply: FastifyReply, view: AccountView, email: string) => {
    const message = "Too many attempts. Wait a minute, then try again.";
    reply.header("retry-after", "60");
    if (request.headers.accept?.includes("application/json")) return reply.code(429).send({ error: message });
    return authPage(reply, view, email, message, "", 429);
  };

  app.get("/admin", async (_request, reply) => reply.redirect("/users"));

  app.get("/users", async (request, reply) => {
    const session = await admin(db, request);
    const params = new URL(request.url, config.publicOrigin).searchParams;
    const error = params.get("error")?.slice(0, 300) ?? "";
    const resetSent = params.get("reset") === "sent" || params.get("billing") === "reset";
    const account = session?.adminId
      ? (await db.query<{ email: string; identity_subject: string | null; email_verified: boolean }>(
          "SELECT email, identity_subject, email_verified FROM admins WHERE id = $1", [session.adminId],
        )).rows[0]
      : undefined;
    const needsEmailVerification = Boolean(config.identity && account?.identity_subject && !account.email_verified);
    if (!session?.adminId || !account || (needsEmailVerification && params.get("view") === "signin")) {
      const view = params.get("view") === "signup" ? "signup" : params.get("view") === "reset" && config.identity ? "reset" : "signin";
      const notice = resetSent
        ? "If an account uses that email address, we’ve sent a password reset link."
        : needsEmailVerification ? "After opening the verification link, sign in to finish setting up your account." : "";
      return authPage(reply, view, account?.email ?? "", error, notice);
    }

    const stripe = await activeStripe(db, config);
    const [domains, mailboxes, subscription] = await Promise.all([
      listDomains(db, session.adminId),
      db.query<{ n: number }>("SELECT count(*)::int AS n FROM mailboxes WHERE admin_id = $1 AND status = 'active'", [session.adminId]),
      stripe ? readSubscription(db, session.adminId, stripe.mode ?? "test") : null,
    ]);
    const notice = params.get("verification") === "sent" ? "A new verification email is on its way."
      : params.get("verification") === "failed" ? "We couldn’t send the verification email. Request another link below."
      : params.get("verification") === "wait" ? "Please wait before requesting another verification email."
      : params.get("billing") === "success"
      ? hasActiveSubscription(subscription, stripe?.mode) ? "Your billing setup is complete. You can create a mailbox." : "We’re waiting for payment setup to be confirmed. Refresh this page in a moment."
      : params.get("billing") === "canceled" ? "Checkout was canceled. You can restart it from your domain page."
        : params.get("billing") === "error" ? "Could not open Checkout. Try again from your domain page." : "";
    return reply.type("text/html").send(usersPage({
      account: {
        email: account.email, csrf: session.csrf, domains, mailboxCount: mailboxes.rows[0]?.n ?? 0,
        billingReady: !stripe || hasActiveSubscription(subscription, stripe.mode), subscription, needsEmailVerification,
      },
      view: "signin",
      email: "",
      stripeEnabled: Boolean(stripe),
      passwordReset: Boolean(config.identity),
      error,
      notice,
      signupOpen: false,
      googleClientId: null,
      nonce: "",
      domainName: params.get("domain")?.slice(0, 253),
    }));
  });

  app.get("/users/verify", async (request, reply) => {
    const code = field(request.query, "code");
    const valid = code.length > 0 && code.length <= 2048;
    return reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer")
      .code(valid ? 200 : 400).type("text/html").send(verificationPage(valid ? "confirm" : "invalid", code));
  });

  app.post("/users/verify", async (request, reply) => {
    const code = field(request.body, "code");
    let claim: { purpose?: string; id?: string; email?: string; expires?: number } | null = null;
    try {
      if (code.length <= 2048 && /^v1\.(?:[\w-]+\.){2}[\w-]+$/.test(code)) claim = JSON.parse(openSecret(verificationKey, code));
    } catch { /* Invalid code. */ }
    const result = claim?.purpose === "verify-email" && typeof claim.id === "string" && /^[\da-f-]{36}$/i.test(claim.id)
      && typeof claim.email === "string" && typeof claim.expires === "number" && claim.expires > Date.now()
      ? await db.query(
        "UPDATE admins SET email_verified = true WHERE id = $1 AND email = $2 AND identity_subject IS NOT NULL AND status <> 'disabled' RETURNING id",
        [claim.id, claim.email],
      )
      : null;
    return reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer")
      .code(result?.rowCount ? 200 : 400).type("text/html").send(verificationPage(result?.rowCount ? "verified" : "invalid"));
  });

  app.post("/users/verification/resend", async (request, reply) => {
    const session = await admin(db, request);
    if (!session?.adminId) return reply.redirect("/users");
    if (field(request.body, "csrf") !== session.csrf) throw new AppError(403, "The form expired. Reload the page.");
    const account = (await db.query<{ id: string; email: string }>(
      "SELECT id, email FROM admins WHERE id = $1 AND identity_subject IS NOT NULL AND NOT email_verified",
      [session.adminId],
    )).rows[0];
    if (!account) return reply.redirect("/users");
    try {
      await sendVerification(account);
      return reply.redirect("/users?verification=sent");
    } catch (error) {
      return reply.redirect(error instanceof AppError && error.status === 429 ? "/users?verification=wait" : "/users?verification=failed");
    }
  });

  app.post("/users/session", async (request, reply) => {
    const email = field(request.body, "email");
    const password = field(request.body, "password");
    const signup = field(request.body, "mode") === "signup";
    if (!(await throttleLogin(db, request.ip, email, "/users/session"))) {
      return rateLimited(request, reply, signup ? "signup" : "signin", email);
    }
    try {
      if (signup) {
        requirePasswordConfirmation(password, field(request.body, "passwordConfirmation"));
        if (config.identity) {
          await requireOpenSignup(db, config);
          const identity = createIdentityClient(config.identity);
          const tokens = await identity.password(email, password, true);
          const claim = await identity.claims(tokens.idToken);
          const account = await linkIdentityAdmin(db, claim, config);
          const session = await openSession(db, "admin", { adminId: account.id });
          reply.setCookie("mtnmail_admin", session.token, publicCookie(config.publicOrigin));
          if (!claim.emailVerified) {
            try { await sendVerification(account); }
            catch { return reply.redirect("/users?verification=failed"); }
          }
          return reply.redirect("/users");
        }
        const created = await registerAdmin(db, email, password, config);
        const session = await openSession(db, "admin", { adminId: created.id });
        reply.setCookie("mtnmail_admin", session.token, publicCookie(config.publicOrigin));
        return reply.redirect("/users");
      }
      try {
        const existing = await authenticateAdmin(db, email, password);
        const session = await openSession(db, "admin", { adminId: existing.id });
        reply.setCookie("mtnmail_admin", session.token, publicCookie(config.publicOrigin));
        return reply.redirect("/users");
      } catch (localError) {
        if (!config.identity) throw localError;
        const identity = createIdentityClient(config.identity);
        const tokens = await identity.password(email, password, false);
        const claim = await identity.claims(tokens.idToken);
        const account = await linkIdentityAdmin(db, claim, config);
        const session = await openSession(db, "admin", { adminId: account.id });
        reply.setCookie("mtnmail_admin", session.token, publicCookie(config.publicOrigin));
        return reply.redirect("/users");
      }
    } catch (error) {
      const known = error instanceof AppError || error instanceof IdentityError;
      const message = known ? error.message : signup ? "Could not create your account. Try again." : "Could not sign in. Try again.";
      return authPage(reply, signup ? "signup" : "signin", email, message, "", known ? error.status : 500);
    }
  });

  app.post("/users/reset", async (request, reply) => {
    if (!config.identity) return reply.redirect("/users");
    const email = field(request.body, "email");
    if (!(await throttleLogin(db, request.ip, email, "/users/reset"))) return rateLimited(request, reply, "reset", email);
    try {
      await createIdentityClient(config.identity).resetPassword(email, config.publicOrigin);
    } catch (error) {
      const message = error instanceof IdentityError ? error.message : "Could not send a password reset link. Try again.";
      return authPage(reply, "reset", email, message, "", error instanceof IdentityError ? error.status : 500);
    }
    return reply.redirect("/users?reset=sent");
  });

  app.post("/admin/password", async (request, reply) => {
    if (!config.identity) throw new AppError(503, "Google sign-in is not configured.");
    const identity = createIdentityClient(config.identity);
    const email = field(request.body, "email");
    const password = field(request.body, "password");
    const signup = field(request.body, "mode") === "signup";
    try {
      if (signup) await requireOpenSignup(db, config);
      const tokens = await identity.password(email, password, signup);
      const claim = await identity.claims(tokens.idToken);
      const account = await linkIdentityAdmin(db, claim, config);
      const session = await openSession(db, "admin", { adminId: account.id });
      reply.setCookie("mtnmail_admin", session.token, publicCookie(config.publicOrigin));
      if (signup && !claim.emailVerified) {
        try { await sendVerification(account); }
        catch { return reply.redirect("/users?verification=failed"); }
      }
      return reply.redirect("/users");
    } catch (error) {
      asApp(error);
    }
  });

  app.post("/admin/google", async (request, reply) => {
    if (!config.identity) return reply.code(503).send({ error: "Google sign-in is not configured." });
    const nonce = request.cookies.mtnmail_nonce ?? "";
    const identity = createIdentityClient(config.identity);
    try {
      const tokens = await identity.google(field(request.body, "credential"), nonce, config.publicOrigin);
      const claim = await identity.claims(tokens.idToken);
      const account = await linkIdentityAdmin(db, claim, config);
      const session = await openSession(db, "admin", { adminId: account.id });
      reply.setCookie("mtnmail_admin", session.token, publicCookie(config.publicOrigin));
      return { ok: true };
    } catch (error) {
      const status = error instanceof AppError || error instanceof IdentityError ? error.status : 500;
      const message = status === 500 ? "Google sign-in could not be completed." : error instanceof Error ? error.message : "Google sign-in could not be completed.";
      return reply.code(status).send({ error: message });
    }
  });

  app.post("/admin/reset", async (request, reply) => {
    if (!config.identity) throw new AppError(503, "Google sign-in is not configured.");
    try {
      await createIdentityClient(config.identity).resetPassword(field(request.body, "email"), config.publicOrigin);
    } catch (error) {
      asApp(error);
    }
    return reply.redirect("/admin?billing=reset");
  });

  app.post("/admin/checkout", async (request, reply) => {
    const session = await admin(db, request);
    if (!session?.adminId) return reply.redirect("/users");
    if (field(request.body, "csrf") !== session.csrf) throw new AppError(403, "The form expired. Reload the page.");
    const stripe = await activeStripe(db, config);
    if (!stripe) throw new AppError(503, "Billing is unavailable.");
    const domainId = field(request.body, "domainId");
    const domain = domainId ? await getDomain(db, session.adminId, domainId) : null;
    if (domain && domain.state !== "verified") return reply.redirect(`/domains/${domain.id}`);
    if (!domain && !(await listDomains(db, session.adminId)).some((domain) => domain.state === "verified")) {
      return reply.redirect("/users");
    }
    const returnPath = domain ? `/domains/${domain.id}` : "/users";
    if (config.stripeSandbox && field(request.body, "stripeMode") !== (stripe.mode ?? "test")) {
      return reply.redirect(`${returnPath}?billing=mode-changed`);
    }
    const row = await db.query<{ email: string }>("SELECT email FROM admins WHERE id = $1", [session.adminId]);
    try {
      const url = await startCheckout(db, stripe, config.publicOrigin, session.adminId, row.rows[0]?.email ?? "", returnPath);
      return reply.redirect(url);
    } catch (error) {
      if (!(error instanceof BillingError)) throw error;
      return reply.redirect(`${returnPath}?billing=error`);
    }
  });

  app.post("/v1/domains", async (request) => {
    const session = await requireJsonAdmin(db, request);
    const domain = await createDomain(db, session.adminId!, field(request.body, "name"), config);
    return { id: domain.id, name: domain.name, state: domain.state, records: await recordsFor(db, domain) };
  });

  app.get("/v1/domains/:id", async (request) => {
    const session = await requireAdminSession(db, request);
    const domain = await getDomain(db, session.adminId!, (request.params as { id: string }).id);
    const role = await db.query("SELECT recipient, from_address, subject, created_at FROM service_messages WHERE domain_id = $1 ORDER BY created_at DESC LIMIT 20", [domain.id]);
    return {
      ...domain,
      dns_observed: publicDnsObservation(domain.dns_observed),
      records: await recordsFor(db, domain),
      mailboxes: await listMailboxes(db, session.adminId!, domain.id),
      roleMail: role.rows,
    };
  });

  app.delete("/v1/domains/:id", async (request) => {
    const session = await requireJsonAdmin(db, request);
    await removeDomain(db, session.adminId!, (request.params as { id: string }).id, config);
    return { ok: true };
  });

  app.post("/v1/domains/:id/mailboxes", async (request) => {
    const session = await requireJsonAdmin(db, request);
    const promoCode = field(request.body, "promoCode");
    if (promoCode.trim() && !(await throttleLogin(db, request.ip, session.adminId!, "promo"))) {
      throw new AppError(429, "Too many promo code attempts. Try again in a minute.");
    }
    const mailbox = await createMailbox(db, session.adminId!, (request.params as { id: string }).id, field(request.body, "local"), field(request.body, "password"), config, field(request.body, "senderName"), promoCode);
    return mailbox;
  });

  app.post("/v1/mailboxes/:id/password", async (request) => {
    const session = await requireJsonAdmin(db, request);
    await setMailboxPassword(db, session.adminId!, (request.params as { id: string }).id, field(request.body, "password"), config);
    return { ok: true };
  });

  app.delete("/v1/mailboxes/:id", async (request) => {
    const session = await requireJsonAdmin(db, request);
    await deleteMailbox(db, session.adminId!, (request.params as { id: string }).id, config);
    return { ok: true };
  });

  app.post("/v1/mailboxes/:id/api-keys", async (request) => {
    const session = await requireJsonAdmin(db, request);
    return createApiKey(db, { adminId: session.adminId! }, (request.params as { id: string }).id);
  });

  app.post("/v1/mailboxes/:id/api-access", async (request) => {
    const session = await requireJsonAdmin(db, request);
    const access = field(request.body, "access") === "locked" ? "locked" : "allowed";
    await setApiAccess(db, session.adminId!, (request.params as { id: string }).id, access);
    return { access };
  });

  app.delete("/v1/api-keys/:id", async (request) => {
    const session = await requireJsonAdmin(db, request);
    await revokeApiKey(db, { adminId: session.adminId! }, (request.params as { id: string }).id);
    return { ok: true };
  });

  app.get("/v1/me/api-keys", async (request) => {
    return mailboxApiKeys(db, await keyMailbox(db, config, request));
  });

  app.post("/v1/me/api-keys", async (request) => {
    const mailboxId = await keyMailbox(db, config, request);
    const description = field(request.body, "description");
    return createApiKey(db, { mailboxId }, mailboxId, config.stalwart ? description : description || undefined);
  });

  app.delete("/v1/me/api-keys/:id", async (request) => {
    const mailboxId = await keyMailbox(db, config, request);
    const { id } = request.params as { id: string };
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new AppError(404, "That key does not exist.");
    await revokeApiKey(db, { mailboxId }, id);
    return { ok: true };
  });

  app.get("/v1/usage", async (request) => {
    const session = await requireAdminSession(db, request);
    const boxes = await db.query<{ id: string; address: string }>("SELECT id, address FROM mailboxes WHERE admin_id = $1 AND status = 'active'", [session.adminId]);
    const rows = [];
    for (const box of boxes.rows) rows.push({ address: box.address, ...(await usageForMailbox(db, box.id)) });
    return { mailboxes: rows };
  });

  app.get("/v1/capacity", async (request) => {
    await requireAdminSession(db, request);
    const room = await capacity(db);
    return {
      tight: room.tight,
      full: room.full,
      notice: room.full ? "New addresses are paused because the server is full." : room.tight ? "Mtnmail is close to capacity. New addresses may be paused." : null,
    };
  });
}

async function receiveStripe(db: pg.Pool, stripe: StripeConfig | null | undefined, request: FastifyRequest, reply: FastifyReply) {
  if (!stripe) return reply.code(503).send({ error: "Stripe is not configured." });
  const payload = request.body instanceof Buffer ? request.body : Buffer.from("");
  try {
    const event = acceptStripeEvent(stripe.webhookSecret, payload, request.headers["stripe-signature"] as string | undefined, stripe.mode);
    await applyStripeEvent(db, stripe, event);
    return { received: true };
  } catch (error) {
    asApp(error);
  }
}

async function requireAdminSession(db: pg.Pool, request: FastifyRequest) {
  const session = await admin(db, request);
  if (!session?.adminId) throw new AppError(401, "Sign in to the admin account first.");
  return session;
}

async function requireJsonAdmin(db: pg.Pool, request: FastifyRequest) {
  const session = await requireAdminSession(db, request);
  const header = request.headers["x-mtnmail-csrf"];
  if (header !== session.csrf && field(request.body, "csrf") !== session.csrf) throw new AppError(403, "The form expired. Reload the page.");
  return session;
}

