import { timingSafeEqual } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { freemem, loadavg, totalmem } from "node:os";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type pg from "pg";
import { hasActiveSubscription, readSubscription } from "./billing.js";
import { sandboxSignupAllowed, stripeProfile, type Config } from "./config.js";
import { AppError } from "./service.js";
import { sha256 } from "./crypto.js";
import { asSystem, scoped } from "./db.js";
import { submitMailboxMessage } from "./submission.js";
import { allowContactDelivery, contactLimits, deliverContactMessage } from "./contact.js";
import { envelopeAddress } from "./message.js";
import { Refusal, usageForMailbox } from "./quota.js";
import * as svc from "./service.js";
import { assertCsrf, closeSession, openSession, readSession, publicCookie, throttleLogin, type Session } from "./sessions.js";
import { mailboxCalendar } from "./calendar.js";
import { listMessages } from "./mailstore.js";
import { handleMcp } from "./mcp.js";
import * as pages from "./pages.js";
import { registerProduct } from "./product.js";
import { agentGuide, landingPage, type LandingContact } from "./site.js";
import { llmsTxt, robotsTxt, sitemapXml } from "./discovery.js";
import { detectDnsProvider, lookupNameservers, type DnsCredential, type DnsUpdateProgress } from "./dns-provider.js";

type Form = Record<string, string | undefined>;

function form(request: FastifyRequest): Form {
  const body = request.body;
  if (!body || typeof body !== "object") return {};
  const out: Form = {};
  for (const [key, value] of Object.entries(body)) out[key] = typeof value === "string" ? value : undefined;
  return out;
}

function wantsJson(request: FastifyRequest): boolean {
  return request.url.startsWith("/v1/") || (request.headers.accept ?? "").includes("application/json");
}

async function adminSession(db: pg.Pool, request: FastifyRequest): Promise<Session | null> {
  return readSession(db, "admin", request.cookies.mtnmail_admin);
}

function sendError(reply: FastifyReply, error: unknown, json: boolean): FastifyReply {
  if (!(error instanceof AppError) && !(error instanceof Refusal) && !(error instanceof Error && error.message === "csrf")) {
    console.error(error);
  }
  if (error instanceof Refusal) {
    const status = error.refusal === "temporary" ? 429 : 403;
    return reply.code(status).send({ error: error.message, refusal: error.refusal, smtp: error.refusal === "temporary" ? 452 : 550 });
  }
  const status = error instanceof AppError ? error.status : error instanceof Error && error.message === "csrf" ? 403 : 500;
  const message = status === 500 ? "Something went wrong." : error instanceof Error ? error.message : "Request failed.";
  if (json) return reply.code(status).send({ error: message });
  return reply.code(status).type("text/html").send(pages.guestPage("MTNMail", message, "login"));
}

function brandAsset(file: string, type: string) {
  return { type, image: readFileSync(new URL(`./assets/${file}`, import.meta.url)) };
}

const tabIcon = brandAsset("favicon-32.png", "image/png");
const brandAssets = {
  "/brand.svg": brandAsset("brand.svg", "image/svg+xml"),
  "/favicon.png": tabIcon,
  "/favicon-32.png": tabIcon,
  "/favicon.ico": brandAsset("favicon.ico", "image/x-icon"),
  "/apple-touch-icon.png": brandAsset("apple-touch-icon.png", "image/png"),
  "/safari-pinned-tab.svg": brandAsset("safari-pinned-tab.svg", "image/svg+xml"),
  "/mtnmail-social.png": brandAsset("mtnmail-social.png", "image/png"),
};

function registerBrandAssets(app: FastifyInstance): void {
  for (const [path, { type, image }] of Object.entries(brandAssets)) {
    app.get(path, async (_request, reply) => reply.type(type).send(image));
  }
}

export async function buildApp(db: pg.Pool, config: Config): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, trustProxy: ["127.0.0.1", "::1"] });
  const dnsUpdates = new Map<string, DnsUpdateProgress>();
  const publicPaths = new Set(["/", "/agents", "/agents.md", "/llms.txt", "/robots.txt", "/sitemap.xml", ...Object.keys(brandAssets)]);
  app.addHook("onRequest", (_request, _reply, done) => scoped({}, done));
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.cookies?.mtnmail_admin || request.cookies?.mtnmail_mail || request.headers.authorization || reply.hasHeader("set-cookie")) {
      reply.header("cache-control", "no-store");
    }
    if (reply.statusCode >= 400 || !publicPaths.has(request.routeOptions.url ?? "") || (request.method !== "GET" && request.method !== "HEAD")) {
      reply.header("x-robots-tag", "noindex");
    }
    return payload;
  });
  await app.register(cookie);
  await app.register(formbody);

  const loginPaths = new Map([
    ["/login", "email"], ["/register", "email"],
    ["/admin/password", "email"], ["/admin/reset", "email"],
    ["/admin/google", ""], ["/mail/login", "address"],
  ]);
  app.addHook("preHandler", async (request, reply) => {
    if (request.method !== "POST") return;
    const field = loginPaths.get(request.routeOptions.url ?? "");
    if (field === undefined) return;
    const allowed = await throttleLogin(db, request.ip, field ? form(request)[field] ?? "" : "", request.routeOptions.url ?? "");
    if (!allowed) return reply.header("retry-after", "60").code(429).send({ error: "Too many attempts. Try again in a minute." });
  });

  app.setErrorHandler((error, request, reply) => {
    if (!(error instanceof AppError) && !(error instanceof Refusal) && !(error instanceof Error && error.message === "csrf")) {
      console.error(error);
    }
    sendError(reply, error, wantsJson(request));
  });

  app.get("/health", async () => ({ ok: true }));
  registerBrandAssets(app);
  app.get("/assets/mailbox-password-worker.js", async (_request, reply) =>
    reply.type("text/javascript; charset=utf-8").send(createReadStream(new URL("./assets/mailbox-password-worker.js", import.meta.url))));
  app.get("/assets/mailbox-password-score.wasm", async (_request, reply) =>
    reply.type("application/wasm").send(createReadStream(new URL("./assets/mailbox-password-score.wasm", import.meta.url))));

  if (config.googleAnalyticsId) {
    app.get("/assets/site-analytics.js", async (_request, reply) =>
      reply.type("text/javascript; charset=utf-8").send(createReadStream(new URL("./assets/site-analytics.js", import.meta.url))));
  }
  const robots = robotsTxt(config.publicOrigin);
  const sitemap = sitemapXml(config.publicOrigin);
  const llms = llmsTxt(config.publicOrigin);
  app.get("/robots.txt", async (_request, reply) => reply.type("text/plain; charset=utf-8").send(robots));
  app.get("/sitemap.xml", async (_request, reply) => reply.type("application/xml; charset=utf-8").send(sitemap));
  app.get("/llms.txt", async (_request, reply) => reply.type("text/plain; charset=utf-8").send(llms));
  const guide = agentGuide(config.publicOrigin, config.googleAnalyticsId);
  app.get("/agents", async (_request, reply) => reply.type("text/html").send(guide.html));
  const guideCanonical = new URL("/agents", config.publicOrigin).href;
  app.get("/agents.md", async (_request, reply) =>
    reply.header("link", `<${guideCanonical}>; rel="canonical"`).type("text/markdown; charset=utf-8").send(guide.markdown));

  const renderLanding = async (request: FastifyRequest, reply: FastifyReply, contact?: LandingContact) => {
    const [stripe, session] = await Promise.all([svc.activeStripe(db, config), adminSession(db, request)]);
    return reply.type("text/html").send(landingPage({
      publicOrigin: config.publicOrigin,
      measurementId: !session && request.method === "GET" && !contact?.open && !contact?.sent ? config.googleAnalyticsId : undefined,
      signupOpen: await svc.signupIsOpen(db, config, stripe),
      signedIn: Boolean(session),
      stripeMode: stripe ? stripe.mode ?? "test" : null,
      supportAddress: `support@${config.platformDomain}`,
      contact,
    }));
  };
  app.get<{ Querystring: { contact?: string } }>("/", (request, reply) =>
    renderLanding(request, reply, { open: request.query.contact === "open", sent: request.query.contact === "sent" }));

  const contactSent = "/?contact=sent#contact";
  const contactOrigin = new URL(config.publicOrigin).origin;
  app.post("/contact", { bodyLimit: 48 * 1024, errorHandler: async (error, request, reply) => {
    if (error.statusCode !== 413) throw error;
    return renderLanding(request, reply.code(413).header("cache-control", "no-store"), { error: "Use 4,000 characters or fewer for your feedback." });
  } }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const origin = request.headers.origin;
    if ((origin && origin !== contactOrigin) || request.headers["sec-fetch-site"] === "cross-site") {
      return renderLanding(request, reply.code(403), { error: "Open the MTNMail landing page and send your feedback from there." });
    }
    const body = form(request);
    if (body.website) return reply.redirect(contactSent, 303);
    const name = body.name?.trim() ?? "";
    const email = body.email?.trim() ?? "";
    const message = body.message?.replace(/\r\n?/g, "\n").trim() ?? "";
    const values = {
      name: name.slice(0, contactLimits.name),
      email: email.slice(0, contactLimits.email),
      message: message.slice(0, contactLimits.message),
    };
    const normalizedEmail = envelopeAddress(body.email ?? "");
    const error = !name || name.length > contactLimits.name || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ? "Enter your name on one line, using 100 characters or fewer."
      : !normalizedEmail ? "Enter a valid email address."
        : !message || message.length > contactLimits.message || /[\x00-\x08\x0b-\x1f\x7f]/.test(message) ? "Enter feedback of up to 4,000 characters." : "";
    if (error || !normalizedEmail) return renderLanding(request, reply.code(400), { values, error });
    if (!(await allowContactDelivery(db, request.ip))) {
      reply.header("retry-after", String(3600 - Math.floor(Date.now() / 1000) % 3600));
      return renderLanding(request, reply.code(429), { values, error: "Too many submissions right now. Try again later.", offerEmail: true });
    }
    try {
      await deliverContactMessage(db, config, { name, email: normalizedEmail, message });
    } catch {
      console.error("MTNMail could not deliver website feedback to the support inbox.");
      return renderLanding(request, reply.code(503), { values, error: "We couldn’t send your feedback. Try again.", offerEmail: true });
    }
    return reply.redirect(contactSent, 303);
  });
  if (config.stalwart) {
    // Caddy serves the hosted client. Keep old bookmarks working without a second mailbox session.
    for (const path of ["/mail", "/mail/", "/mail/login", "/mail/login/"]) {
      app.get<{ Querystring: { address?: string } }>(path, async (request, reply) => {
        const address = typeof request.query.address === "string" ? request.query.address.slice(0, 254) : "";
        return reply.redirect(address ? `/mtnmail/?address=${encodeURIComponent(address)}` : "/mtnmail/");
      });
    }
    for (const path of ["/mail/login", "/mail/api-keys", "/mail/send", "/mail/events", "/mail/logout"]) {
      app.post(path, async (_request, reply) => reply.redirect(path === "/mail/api-keys" ? "/mtnmail/settings" : "/mtnmail/", 303));
    }
  } else {
    registerFallbackMail(app, db, config);
  }

  app.get("/login", async (_request, reply) => reply.redirect("/users?view=signin"));
  app.get("/register", async (_request, reply) => reply.redirect("/users?view=signup"));

  app.post("/register", async (request, reply) => {
    if (config.identity && config.brevoMode === "live") {
      if (wantsJson(request)) return reply.code(403).send({ error: "Create an account through /users." });
      return reply.redirect("/users?view=signup");
    }
    const body = form(request);
    try {
      if (!wantsJson(request)) svc.requirePasswordConfirmation(body.password ?? "", body.passwordConfirmation);
      const admin = await svc.registerAdmin(db, body.email ?? "", body.password ?? "", config);
      const session = await openSession(db, "admin", { adminId: admin.id });
      reply.setCookie("mtnmail_admin", session.token, publicCookie(config.publicOrigin));
      if (wantsJson(request)) return { email: admin.email, csrf: session.csrf };
      return reply.redirect("/users");
    } catch (error) {
      if (wantsJson(request)) return sendError(reply, error, true);
      const message = error instanceof AppError ? error.message : "Could not create the account.";
      return reply.code(400).type("text/html").send(pages.guestPage("Create an account", message, "register"));
    }
  });

  app.post("/login", async (request, reply) => {
    const body = form(request);
    try {
      const admin = await svc.authenticateAdmin(db, body.email ?? "", body.password ?? "");
      const session = await openSession(db, "admin", { adminId: admin.id });
      reply.setCookie("mtnmail_admin", session.token, publicCookie(config.publicOrigin));
      if (wantsJson(request)) return { email: admin.email, csrf: session.csrf };
      return reply.redirect("/users");
    } catch (error) {
      if (wantsJson(request)) return sendError(reply, error, true);
      const message = error instanceof AppError ? error.message : "Could not sign in.";
      return reply.code(401).type("text/html").send(pages.guestPage("Admin sign in", message, "login"));
    }
  });

  app.post("/logout", async (request, reply) => {
    const session = await adminSession(db, request);
    if (session) assertCsrf(session, form(request).csrf);
    await closeSession(db, request.cookies.mtnmail_admin);
    reply.clearCookie("mtnmail_admin", { path: "/" });
    return reply.redirect("/users");
  });

  app.get("/domains", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const domains = await svc.listDomains(db, session.adminId!);
    const room = await svc.capacity(db);
    const banner = room.full
      ? "New addresses are paused because the server is full."
      : room.tight
        ? "Mtnmail is close to capacity. New addresses may be paused."
        : null;
    return reply.type("text/html").send(
      pages.domainListPage({
        email: await adminEmail(db, session.adminId!),
        csrf: session.csrf,
        domains,
        banner,
        error: "",
      }),
    );
  });

  app.post("/domains", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const body = form(request);
    if (!wantsJson(request)) assertCsrf(session, body.csrf);
    else assertCsrf(session, request.headers["x-mtnmail-csrf"]);
    try {
      const domain = await svc.createDomain(db, session.adminId!, body.name ?? "", config);
      if (wantsJson(request)) return { id: domain.id, name: domain.name, state: domain.state, records: await svc.recordsFor(db, domain) };
      return reply.redirect(`/domains/${domain.id}`);
    } catch (error) {
      if (wantsJson(request)) return sendError(reply, error, true);
      const message = error instanceof AppError ? error.message : "Could not add that domain.";
      if (body.next === "users") {
        const query = new URLSearchParams({ error: message, domain: (body.name ?? "").slice(0, 253) });
        return reply.redirect(`/users?${query}`);
      }
      const domains = await svc.listDomains(db, session.adminId!);
      const status = error instanceof AppError ? error.status : 400;
      return reply.code(status).type("text/html").send(
        pages.domainListPage({
          email: await adminEmail(db, session.adminId!),
          csrf: session.csrf,
          domains,
          banner: null,
          error: message,
        }),
      );
    }
  });

  app.get("/domains/:id", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const params = request.params as { id: string };
    const query = request.query as { created?: string; billing?: string; dns?: string };
    return reply.type("text/html").send(await renderDomain(db, config, session, params.id, null, "", {
      ...query, promoSessionHash: query.billing === "promo-ready" ? sha256(request.cookies.mtnmail_admin!) : undefined,
    }));
  });

  app.get("/domains/:id/dns-setup", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const { id } = request.params as { id: string };
    const domain = await svc.getDomain(db, session.adminId!, id);
    const [records, nameservers] = await Promise.all([svc.recordsFor(db, domain), lookupNameservers(domain.name)]);
    return reply.type("text/html").send(pages.domainDnsSetup({
      csrf: session.csrf, name: domain.name, records, nameservers,
      provider: detectDnsProvider(nameservers), dnsVerified: domain.dns_verified, observed: svc.publicDnsObservation(domain.dns_observed),
      recordChecks: domain.dns_record_checks,
      apiSelected: Boolean(dnsUpdates.has(id) || domain.dns_api_published_at),
      dnsEgressIp: config.dnsEgressIp,
    }));
  });

  app.get("/domains/:id/status", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const params = request.params as { id: string };
    const domain = await svc.getDomain(db, session.adminId!, params.id);
    const query = request.query as { billing?: string };
    if (query.billing === "1") {
      const stripe = await svc.activeStripe(db, config);
      return { billingReady: !stripe || hasActiveSubscription(await readSubscription(db, session.adminId!, stripe.mode ?? "test"), stripe.mode) };
    }
    return {
      ...domainVerificationStatus(domain),
      ownershipVerified: Boolean(domain.ownership_verified_at),
      dnsUpdate: dnsUpdates.get(domain.id) ?? null,
    };
  });

  app.post("/domains/:id", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const params = request.params as { id: string };
    const body = form(request);
    const json = wantsJson(request);
    assertCsrf(session, body.csrf ?? request.headers["x-mtnmail-csrf"]);
    try {
      if (body.action === "dev-publish") await svc.markDevDns(db, session.adminId!, params.id, svc.canSimulateDns(config));
      if (body.action === "dev-publish" || body.action === "recheck") {
        if (dnsUpdates.has(params.id)) throw new AppError(409, "DNS updates are still in progress. We’ll verify after they finish.");
        const domain = await svc.recheckDomain(db, session.adminId!, params.id, config);
        if (wantsJson(request)) return domainVerificationStatus(domain);
        if (domain.state !== "verified") return reply.redirect(`/domains/${params.id}?dns=1`);
      }
      if (body.action === "remove") {
        await svc.removeDomain(db, session.adminId!, params.id, config);
        if (wantsJson(request)) return { ok: true };
        return reply.redirect("/users");
      }
      if (body.action === "dns-api" || body.action === "dns-api-classic") {
        const { id } = await svc.getDomain(db, session.adminId!, params.id);
        if (dnsUpdates.has(id)) throw new AppError(409, "A DNS update is already in progress.");
        const credential = dnsCredential(body);
        dnsUpdates.set(id, { stage: "connecting" });
        try {
          const domain = await svc.connectDomainDns(db, session.adminId!, id, config, credential, (progress) => {
            dnsUpdates.set(id, progress);
          });
          if (wantsJson(request)) return { ok: true, ...domainVerificationStatus(domain) };
          if (domain.state !== "verified") return reply.redirect(`/domains/${id}?dns=1`);
        } finally {
          dnsUpdates.delete(id);
        }
      }
      if (body.action === "verify-promo" || (body.action === "mailbox" && json && body.promoCode?.trim())) {
        if (!(await throttleLogin(db, request.ip, session.adminId!, "promo"))) {
          throw new AppError(429, "Too many promo code attempts. Try again in a minute.");
        }
      }
      if (body.action === "verify-promo") {
        await svc.verifyMailboxPromo(db, session.adminId!, params.id, sha256(request.cookies.mtnmail_admin!), body.promoCode ?? "");
        return reply.redirect(`/domains/${params.id}?billing=promo-ready`, 303);
      }
      if (body.action === "mailbox") {
        if (!json) svc.requirePasswordConfirmation(body.password ?? "", body.passwordConfirmation);
        const promo = body.promoGrant !== undefined
          ? { id: body.promoGrant, sessionHash: sha256(request.cookies.mtnmail_admin!) }
          : json ? body.promoCode : undefined;
        const mailbox = await svc.createMailbox(db, session.adminId!, params.id, body.local ?? "", body.password ?? "", config,
          body.senderName, promo, config.stripeSandbox && !json ? body.stripeMode ?? "" : body.stripeMode);
        if (json) return { id: mailbox.id, address: mailbox.address, senderName: mailbox.sender_name, promoApplied: mailbox.promo_applied };
        return reply.redirect(`/domains/${params.id}?created=${encodeURIComponent(mailbox.address)}`);
      }
      return reply.redirect(`/domains/${params.id}`);
    } catch (error) {
      if (json) return sendError(reply, error, true);
      const message = error instanceof AppError ? error.message : "That action failed.";
      if (body.next === "users") return reply.redirect(`/users?error=${encodeURIComponent(message)}`);
      return reply.code(error instanceof AppError ? error.status : 400).type("text/html").send(
        await renderDomain(db, config, session, params.id, null, message, {
          local: body.local, senderName: body.senderName, dns: "1",
          billing: body.promoGrant !== undefined ? "promo-ready" : body.action === "verify-promo" ? "promo" : undefined,
          promoSessionHash: body.promoGrant !== undefined ? sha256(request.cookies.mtnmail_admin!) : undefined,
        }),
      );
    }
  });

  app.post("/mailboxes/:id/api-keys", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const params = request.params as { id: string };
    assertCsrf(session, form(request).csrf ?? request.headers["x-mtnmail-csrf"]);
    const mailbox = await db.query<{ domain_id: string }>("SELECT domain_id FROM mailboxes WHERE id = $1 AND admin_id = $2", [
      params.id,
      session.adminId,
    ]);
    const domainId = mailbox.rows[0]?.domain_id;
    if (!domainId) throw new AppError(404, "That mailbox does not exist.");
    const key = await svc.createApiKey(db, { adminId: session.adminId! }, params.id);
    if (wantsJson(request)) return { id: key.id, secret: key.secret, prefix: key.prefix };
    return reply.type("text/html").send(await renderDomain(db, config, session, domainId, key.secret, ""));
  });

  app.post("/mailboxes/:id/api-access", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const params = request.params as { id: string };
    const body = form(request);
    assertCsrf(session, body.csrf);
    const access = body.access === "locked" ? "locked" : "allowed";
    await svc.setApiAccess(db, session.adminId!, params.id, access);
    const mailbox = await db.query<{ domain_id: string }>("SELECT domain_id FROM mailboxes WHERE id = $1", [params.id]);
    return reply.redirect(`/domains/${mailbox.rows[0]?.domain_id ?? ""}`);
  });

  app.post("/mailboxes/:id/password", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const params = request.params as { id: string };
    const body = form(request);
    assertCsrf(session, body.csrf);
    const mailbox = await db.query<{ domain_id: string }>("SELECT domain_id FROM mailboxes WHERE id = $1 AND admin_id = $2", [params.id, session.adminId]);
    try {
      await svc.setMailboxPassword(db, session.adminId!, params.id, body.password ?? "", config);
      if (wantsJson(request)) return { ok: true };
      return reply.redirect(`/domains/${mailbox.rows[0]?.domain_id ?? ""}`);
    } catch (error) {
      if (wantsJson(request)) return sendError(reply, error, true);
      const message = error instanceof AppError ? error.message : "Could not change the password.";
      return reply.code(400).type("text/html").send(await renderDomain(db, config, session, mailbox.rows[0]?.domain_id ?? "", null, message));
    }
  });

  app.post("/mailboxes/:id/delete", async (request, reply) => {
    const session = await requireAdmin(db, request);
    const params = request.params as { id: string };
    assertCsrf(session, form(request).csrf ?? request.headers["x-mtnmail-csrf"]);
    const mailbox = await db.query<{ domain_id: string }>("SELECT domain_id FROM mailboxes WHERE id = $1 AND admin_id = $2", [params.id, session.adminId]);
    await svc.deleteMailbox(db, session.adminId!, params.id, config);
    if (wantsJson(request)) return { ok: true };
    return reply.redirect(`/domains/${mailbox.rows[0]?.domain_id ?? ""}`);
  });

  app.post("/mcp", async (request, reply) => {
    const body = (request.body ?? {}) as { jsonrpc?: string; id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    try {
      const result = await handleMcp(db, config, request.headers.authorization, body);
      return { jsonrpc: "2.0", id: body.id ?? null, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Request failed.";
      return reply.code(200).send({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32000, message } });
    }
  });

  app.post("/v1/brevo/events/:secret", async (request) => {
    const params = request.params as { secret: string };
    const body = (request.body ?? {}) as { id?: unknown; event?: unknown; sender_email?: unknown; email?: unknown };
    return asSystem(() => svc.acceptBrevoEvent(db, params.secret, body));
  });

  await registerProduct(app, db, config);
  return app;
}

function bearerMatches(header: string | undefined, token: string): boolean {
  const given = header?.replace(/^Bearer\s+/i, "").trim() ?? "";
  const left = Buffer.from(given);
  const right = Buffer.from(token);
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function isLoopback(request: FastifyRequest): boolean {
  const ip = request.ip;
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

async function requireAdmin(db: pg.Pool, request: FastifyRequest): Promise<Session> {
  const session = await adminSession(db, request);
  if (!session?.adminId) throw new AppError(401, "Sign in as an admin.");
  return session;
}

async function adminEmail(db: pg.Pool, adminId: string): Promise<string> {
  const result = await db.query<{ email: string }>("SELECT email FROM admins WHERE id = $1", [adminId]);
  return result.rows[0]?.email ?? "";
}

function registerFallbackMail(app: FastifyInstance, db: pg.Pool, config: Config) {
  for (const path of ["/mtnmail", "/mtnmail/"]) {
    app.get<{ Querystring: { address?: string } }>(path, async (request, reply) => {
      const address = typeof request.query.address === "string" ? request.query.address.slice(0, 254) : "";
      return reply.redirect(address ? `/mail/login?address=${encodeURIComponent(address)}` : "/mail");
    });
  }

  app.get<{ Querystring: { address?: string } }>("/mail/login", async (request, reply) => {
    const address = typeof request.query.address === "string" ? request.query.address.slice(0, 254) : "";
    return reply.type("text/html").send(pages.mailLoginPage("", address));
  });

  app.post("/mail/login", async (request, reply) => {
    const body = form(request);
    try {
      const mailbox = await svc.authenticateMailbox(db, body.address ?? "", body.password ?? "", config);
      const session = await openSession(db, "mailbox", { mailboxId: mailbox.id });
      reply.setCookie("mtnmail_mail", session.token, publicCookie(config.publicOrigin));
      if (wantsJson(request)) return { address: mailbox.address, csrf: session.csrf };
      return reply.redirect("/mail");
    } catch (error) {
      if (wantsJson(request)) return sendError(reply, error, true);
      const message = error instanceof AppError ? error.message : "Could not sign in.";
      return reply.code(401).type("text/html").send(pages.mailLoginPage(message, (body.address ?? "").slice(0, 254)));
    }
  });

  app.get("/mail", async (request, reply) => {
    const session = await readSession(db, "mailbox", request.cookies.mtnmail_mail);
    if (!session?.mailboxId) return reply.redirect("/mail/login");
    return reply.type("text/html").send(await renderMail(db, config, session, "", "", null));
  });

  app.post("/mail/api-keys", async (request, reply) => {
    const session = await readSession(db, "mailbox", request.cookies.mtnmail_mail);
    if (!session?.mailboxId) return reply.redirect("/mail/login");
    assertCsrf(session, form(request).csrf ?? request.headers["x-mtnmail-csrf"]);
    try {
      const key = await svc.createApiKey(db, { mailboxId: session.mailboxId }, session.mailboxId);
      if (wantsJson(request)) return { secret: key.secret, prefix: key.prefix };
      return reply.type("text/html").send(
        await renderMail(db, config, session, "", "", key.secret),
      );
    } catch (error) {
      if (wantsJson(request)) return sendError(reply, error, true);
      const message = error instanceof AppError ? error.message : "Could not create a key.";
      return reply.code(400).type("text/html").send(await renderMail(db, config, session, message, "", null));
    }
  });

  app.post("/mail/send", async (request, reply) => {
    const session = await readSession(db, "mailbox", request.cookies.mtnmail_mail);
    if (!session?.mailboxId) return reply.redirect("/mail/login");
    const body = form(request);
    assertCsrf(session, body.csrf);
    const address = await mailboxAddress(db, session.mailboxId);
    const recipients = (body.to ?? "").split(/[, ]+/).filter(Boolean);
    const result = await submitMailboxMessage(db, config, { id: session.mailboxId, address }, recipients, body.subject ?? "", body.text ?? "");
    const failed = result.smtp !== 250;
    return reply.code(failed ? 400 : 200).type("text/html").send(
      await renderMail(db, config, session, failed ? result.message : "", failed ? "" : result.message, null),
    );
  });

  app.post("/mail/events", async (request, reply) => {
    const session = await readSession(db, "mailbox", request.cookies.mtnmail_mail);
    if (!session?.mailboxId) return reply.redirect("/mail/login");
    const body = form(request);
    assertCsrf(session, body.csrf);
    try {
      const calendar = await mailboxCalendar(db, config, session.mailboxId, await mailboxAddress(db, session.mailboxId));
      await calendar.create(body.title ?? "", body.starts ?? "", body.ends ?? "");
      return reply.redirect("/mail");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not add the event.";
      return reply.code(400).type("text/html").send(await renderMail(db, config, session, message, "", null));
    }
  });

  app.post("/mail/logout", async (request, reply) => {
    const session = await readSession(db, "mailbox", request.cookies.mtnmail_mail);
    if (session) assertCsrf(session, form(request).csrf);
    await closeSession(db, request.cookies.mtnmail_mail);
    reply.clearCookie("mtnmail_mail", { path: "/" });
    return reply.redirect("/mail/login");
  });
}

async function renderMail(db: pg.Pool, config: Config, session: Session, error: string, notice: string, revealedKey: string | null) {
  const address = await mailboxAddress(db, session.mailboxId!);
  const usage = await usageForMailbox(db, session.mailboxId!);
  const calendar = await mailboxCalendar(db, config, session.mailboxId!, address);
  const [inbox, sent, events] = await Promise.all([
    listMessages(db, session.mailboxId!, "inbox", config),
    listMessages(db, session.mailboxId!, "sent", config),
    calendar.list(),
  ]);
  return pages.mailHomePage({
    address,
    csrf: session.csrf,
    ...usage,
    error,
    notice,
    revealedKey,
    inbox,
    sent,
    events,
  });
}

async function mailboxAddress(db: pg.Pool, mailboxId: string): Promise<string> {
  const result = await db.query<{ address: string }>("SELECT address FROM mailboxes WHERE id = $1", [mailboxId]);
  return result.rows[0]?.address ?? "";
}

async function renderDomain(
  db: pg.Pool, config: Config, session: Session, domainId: string, revealedKey: string | null, error: string,
  options: { created?: string; billing?: string; local?: string; senderName?: string; dns?: string; promoSessionHash?: string } = {},
) {
  const domain = await svc.getDomain(db, session.adminId!, domainId);
  const stripe = await svc.activeStripe(db, config);
  const renderDns = options.dns === "1" && domain.state !== "verified";
  const [records, mailboxes, subscription, nameservers, promoGrant] = await Promise.all([
    renderDns || domain.state === "verified" ? svc.recordsFor(db, domain) : [],
    svc.listMailboxes(db, session.adminId!, domain.id),
    stripe && domain.state === "verified" ? readSubscription(db, session.adminId!, stripe.mode ?? "test") : null,
    renderDns ? lookupNameservers(domain.name) : [],
    options.promoSessionHash && domain.state === "verified"
      ? svc.mailboxPromoGrantId(db, session.adminId!, domain.id, options.promoSessionHash) : undefined,
  ]);
  const withUsage = await Promise.all(mailboxes.map(async (mailbox) => ({ ...mailbox, ...await usageForMailbox(db, mailbox.id) })));
  const billingReady = !stripe || hasActiveSubscription(subscription, stripe.mode);
  return pages.domainPage({
    id: domain.id,
    csrf: session.csrf,
    name: domain.name,
    state: domain.state,
    dnsVerified: domain.dns_verified,
    dnsStarted: Boolean(domain.dns_record_checks.length || domain.dns_api_published_at || domain.dns_verified),
    recordChecks: domain.dns_record_checks,
    mailboxPasswordPolicy: config.stalwart?.passwordPolicy,
    billingEnabled: Boolean(stripe),
    apiSelected: Boolean(domain.dns_api_published_at),
    billingTestMode: stripe?.mode !== "live",
    observed: svc.publicDnsObservation(domain.dns_observed),
    records,
    devTools: svc.canSimulateDns(config),
    mailboxes: withUsage,
    revealedKey,
    error,
    createdAddress: mailboxes.find((mailbox) => mailbox.address === options.created)?.address,
    billingReady,
    promoGrant,
    billingReturn: options.billing,
    local: options.local,
    senderName: options.senderName,
    dns: renderDns ? { provider: detectDnsProvider(nameservers), nameservers, dnsEgressIp: config.dnsEgressIp } : null,
  });
}

function domainVerificationStatus(domain: svc.DomainRow) {
  return {
    state: domain.state,
    observed: svc.publicDnsObservation(domain.dns_observed),
    dnsVerified: domain.dns_verified || domain.state === "verified",
    dnsApiPublished: Boolean(domain.dns_api_published_at),
    dnsStarted: Boolean(domain.dns_record_checks.length || domain.dns_api_published_at || domain.dns_verified),
    recordChecks: domain.dns_record_checks,
    dnsRecordsReady: domain.brevo_records.length > 0,
  };
}

function dnsCredential(body: Form): DnsCredential {
  const provider = body.provider;
  if (provider !== "namecom" && provider !== "hostinger" && provider !== "godaddy" && provider !== "dynadot") {
    throw new AppError(400, "Choose Name.com, Hostinger, GoDaddy, or Dynadot.");
  }
  if (body.action === "dns-api-classic") {
    if (provider !== "godaddy") throw new AppError(400, "Classic API keys are available for GoDaddy.");
    return { method: "classic", provider, username: body.username ?? "", secret: body.secret ?? "" };
  }
  if (provider === "namecom") return { method: "api", provider, username: body.username ?? "", token: body.token ?? "" };
  if (provider === "dynadot") return { method: "api", provider, token: body.token?.trim() ?? "", secret: body.secret?.trim() ?? "" };
  return { method: "api", provider, token: body.token ?? "" };
}

export async function buildSuperadmin(db: pg.Pool, agentToken: string, config: Config): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", (_request, _reply, done) => asSystem(done));
  await app.register(cookie);
  await app.register(formbody);
  registerBrandAssets(app);
  app.setErrorHandler(async (error, request, reply) => {
    const message = error instanceof AppError ? error.message : "Something went wrong.";
    const status = error instanceof AppError ? error.status : 500;
    if (request.url.startsWith("/v1/")) return reply.code(status).send({ error: message });
    if (error instanceof AppError && request.cookies.mtnmail_super) {
      const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
      if (session) return reply.code(status).type("text/html").send(renderSuper(await svc.dashboard(db), session, message, config));
    }
    return reply.code(status).type("text/html").send(pages.superPage(emptySuper(message)));
  });

  app.get("/", async (request, reply) => {
    const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
    if (!session) return reply.type("text/html").send(pages.superPage(emptySuper("")));
    const data = await svc.dashboard(db);
    return reply.type("text/html").send(renderSuper(data, session, "", config));
  });

  app.post("/login", async (request, reply) => {
    const password = form(request).password ?? "";
    if (!(await throttleLogin(db, request.ip, "", "superadmin"))) {
      return reply.header("retry-after", "60").code(429).type("text/html").send(pages.superPage(emptySuper("Too many attempts. Try again in a minute.")));
    }
    const row = await db.query<{ password_hash: string }>("SELECT password_hash FROM superadmins WHERE id = 1");
    const { verifyPassword } = await import("./crypto.js");
    if (!row.rows[0] || !(await verifyPassword(password, row.rows[0].password_hash))) {
      return reply.code(401).type("text/html").send(pages.superPage(emptySuper("The password is wrong.")));
    }
    const session = await openSession(db, "superadmin", {});
    reply.setCookie("mtnmail_super", session.token, { httpOnly: true, sameSite: "lax", path: "/" });
    return reply.redirect("/");
  });

  app.post("/logout", async (request, reply) => {
    const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
    if (session) assertCsrf(session, form(request).csrf);
    await closeSession(db, request.cookies.mtnmail_super);
    reply.clearCookie("mtnmail_super", { path: "/" });
    return reply.redirect("/");
  });

  app.post("/ceiling", async (request, reply) => {
    const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
    if (!session) return reply.redirect("/");
    const body = form(request);
    assertCsrf(session, body.csrf);
    await svc.setBrevoCeiling(db, Number(body.ceiling));
    return reply.redirect("/#sending");
  });

  app.post("/circuit", async (request, reply) => {
    const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
    if (!session) return reply.redirect("/");
    assertCsrf(session, form(request).csrf);
    await svc.setCircuit(db, form(request).open === "1");
    return reply.redirect("/#sending");
  });

  app.post("/promo-codes", async (request, reply) => {
    const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
    if (!session) return reply.redirect("/");
    const body = form(request);
    assertCsrf(session, body.csrf);
    try {
      await svc.savePromoCode(db, body.code ?? "", body.startsOn ?? "", body.endsOn ?? "");
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return reply.code(error.status).type("text/html").send(renderSuper(await svc.dashboard(db), session, error.message, config));
    }
    return reply.redirect("/#promo-codes");
  });

  app.post("/stripe-mode", async (request, reply) => {
    const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
    if (!session) return reply.redirect("/");
    const body = form(request);
    if (body.csrf !== session.csrf) throw new AppError(403, "The form expired. Reload the page.");
    await svc.setStripeMode(db, config, body.mode);
    return reply.redirect("/#stripe-mode");
  });

  app.post("/v1/agent", async (request, reply) => {
    if (!isLoopback(request)) return reply.code(403).send({ error: "Local only." });
    if (!bearerMatches(request.headers.authorization, agentToken)) return reply.code(401).send({ error: "Unauthorized." });
    const body = (request.body ?? {}) as Record<string, unknown>;
    const action = typeof body.action === "string" ? body.action : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const view = await svc.superadminView(db);
    if (action === "get_capacity") {
      const room = await svc.capacity(db);
      return { used: room.used.toString(), total: room.total.toString(), full: room.full, tight: room.tight, memoryFree: freemem(), memoryTotal: totalmem(), load: loadavg() };
    }
    if (action === "list_admins") return { admins: view.admins };
    if (action === "list_domains") return { domains: view.domains };
    if (action === "list_mailboxes") return { mailboxes: view.mailboxes };
    if (action === "get_usage") return { usage: view.usage };
    if (action === "get_queue") return { queue: view.queue };
    if (action === "get_audit") return { audit: view.audit };
    if (action === "get_brevo_health") {
      return { circuitOpen: view.circuitOpen, ceiling: view.brevoDailyCeiling, lastWebhookAt: view.lastWebhookAt, gate: view.gate };
    }
    if (action === "suspend_admin" || action === "unsuspend_admin") {
      if (!reason) throw new AppError(400, "A reason is required.");
      await svc.setAdminStatus(db, String(body.adminId ?? ""), action === "suspend_admin" ? "suspended" : "active", reason);
      return { ok: true };
    }
    if (action === "delete_admin") {
      await svc.deleteAdminAccount(db, String(body.adminId ?? ""), reason, config);
      return { ok: true };
    }
    if (action === "disable_mailbox") {
      if (!reason) throw new AppError(400, "A reason is required.");
      await svc.disableMailbox(db, String(body.mailboxId ?? ""), reason, config);
      return { ok: true };
    }
    if (action === "revoke_api_key") {
      if (!reason) throw new AppError(400, "A reason is required.");
      await svc.revokeAnyApiKey(db, String(body.keyId ?? ""), reason);
      return { ok: true };
    }
    if (action === "resolve_delivery") {
      if (typeof body.accepted !== "boolean") throw new AppError(400, "Confirm whether the provider accepted the message.");
      await svc.resolveUncertainDelivery(db, String(body.queueId ?? ""), body.accepted, reason);
      return { ok: true };
    }
    if (action === "set_circuit_breaker") {
      await svc.setCircuit(db, body.open === true || body.open === "1");
      return { ok: true };
    }
    if (action === "set_brevo_ceiling") {
      if (!reason) throw new AppError(400, "A reason is required.");
      await svc.setBrevoCeiling(db, Number(body.ceiling));
      return { ok: true };
    }
    throw new AppError(404, "Unknown action.");
  });

  app.post("/admins/:id", async (request, reply) => {
    const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
    if (!session) return reply.redirect("/");
    const body = form(request);
    assertCsrf(session, body.csrf);
    const params = request.params as { id: string };
    await svc.setAdminStatus(db, params.id, body.status === "suspended" ? "suspended" : "active", body.reason ?? "");
    return reply.redirect("/#superadmin-accounts");
  });

  app.post("/admins/:id/delete", async (request, reply) => {
    const session = await readSession(db, "superadmin", request.cookies.mtnmail_super);
    if (!session) return reply.redirect("/");
    const body = form(request);
    assertCsrf(session, body.csrf);
    const params = request.params as { id: string };
    await svc.deleteAdminAccount(db, params.id, body.reason ?? "", config);
    return reply.redirect("/#superadmin-accounts");
  });

  return app;
}

function emptySuper(error: string): Parameters<typeof pages.superPage>[0] {
  return {
    error,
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
  };
}

function renderSuper(data: Awaited<ReturnType<typeof svc.dashboard>>, session: Session | null, error: string, config: Config) {
  const gib = 1024n * 1024n * 1024n;
  const format = (value: bigint) => `${Number(value / gib)} GiB`;
  return pages.superPage({
    error,
    signedIn: Boolean(session),
    csrf: session?.csrf ?? "",
    circuitOpen: data.circuitOpen,
    tight: data.capacity.tight,
    used: format(data.capacity.used),
    total: format(data.capacity.total),
    full: data.capacity.full,
    ceiling: data.ceiling === null ? "not set" : String(data.ceiling),
    webhookPath: `/v1/brevo/events/${data.webhookSecret}`,
    verifyingDomains: data.verifyingDomains,
    promoCodes: data.promoCodes,
    stripe: {
      mode: data.stripeMode ?? (config.stripe ? config.stripe.mode ?? "test" : null),
      liveConfigured: Boolean(stripeProfile(config, "live")),
      sandboxConfigured: Boolean(stripeProfile(config, "test")),
      sandboxSignupAllowed: sandboxSignupAllowed(config),
    },
    admins: data.admins,
    events: data.events,
    audit: data.audit,
  });
}
