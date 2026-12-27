import { readFileSync } from "node:fs";
import MarkdownIt from "markdown-it";
import type { Subscription } from "./billing.js";
import { MAX_DOMAINS, TRIAL_DAYS } from "./config.js";
import { contactLimits, type ContactFields } from "./contact.js";
import { publicPageHead } from "./discovery.js";
import { brandLinks, formFeedback, onboardingHeader, onboardingStyle, setupProgress } from "./onboarding.js";
import { escapeHtml as esc, passwordEye, passwordConfirmationScript } from "./pages.js";

const siteStyle = `
  .landing, .landing-footer, .contact-section, .product-details, .site-footer { max-width: 1200px; margin-inline: auto; padding-inline: clamp(16px, 4vw, 42px); }
  .landing {
    padding-block: clamp(40px, 8vw, 100px) clamp(30px, 7vw, 80px); display: grid; align-items: center;
    grid-template-columns: minmax(0, 1.06fr) minmax(0, .94fr); gap: clamp(25px, 6vw, 76px);
  }
  h1, h2, h3, p { margin-top: 0; }
  .landing h1 { margin-bottom: 19px; font: 400 clamp(48px, 6.4vw, 85px)/.99 var(--display); letter-spacing: -.065em; }
  .lede { color: var(--muted); font-size: clamp(17px, 2vw, 20px); max-width: 37ch; margin-bottom: 24px; text-wrap: pretty; }
  .onboarding .landing .pill { min-height: 48px; padding-inline: 21px; }
  .landing .plan-line { margin: 12px 0 0; font-size: 14px; color: var(--muted); }
  .plan-line strong { color: var(--ink); }
  .sample {
    display: grid; align-items: end; min-height: clamp(268px, 34vw, 408px); margin: 0; position: relative; isolation: isolate;
    overflow: hidden; padding: clamp(16px, 4.1vw, 47px); border-radius: 22px; background: #1b4536;
  }
  .sample::before {
    content: ""; position: absolute; z-index: -1; width: 108%; aspect-ratio: 1; top: -96%; left: 9%; border-radius: 50%;
    background: radial-gradient(circle at 30% 90%, #86a582, #376452 56%, #214d3d 85%);
    box-shadow: 0 0 0 19px #81a28b36, 0 0 0 38px #92b49a3b, 0 0 0 57px #9abb9f25, 0 0 0 76px #abc2ad26, 0 0 0 95px #abc2ad19;
  }
  .sample-book { margin: 0; border-radius: 14px; border: 1px solid #d9dfce; background: #f8faf1; color: #234136; }
  .sample-book figcaption { padding: 13px 17px; border-bottom: 1px solid #dce3d5; color: #4c6658; font-size: 12px; font-weight: 650; }
  .sample-book ul { padding: 0; margin: 0; list-style: none; }
  .sample-book li { display: flex; align-items: center; gap: 11px; padding: 12px 17px; font-weight: 600; overflow-wrap: anywhere; }
  .sample-book li + li { border-top: 1px solid #e4e9dc; }
  .sample-mail { display: grid; place-items: center; width: 32px; height: 32px; flex: none; border-radius: 8px; background: #e7efe2; color: #365b49; font-size: 13px; }
  .landing-footer > div {
    display: grid; grid-template-columns: 1fr 1fr; gap: 22px 38px; border-top: 1px solid var(--border); padding-block: 24px 48px;
  }
  .landing-footer h2 { font-size: 15px; margin: 0 0 4px; letter-spacing: -.015em; }
  .landing-footer p { margin: 0; color: var(--muted); font-size: 14px; }
  .product-details { margin-bottom: clamp(38px, 7vw, 78px); }
  .product-details > div { padding-top: 32px; border-top: 1px solid var(--border); }
  .product-details h2 { font: 400 clamp(30px, 4.5vw, 46px)/1.1 var(--display); letter-spacing: -.04em; }
  .product-details dl { display: grid; grid-template-columns: 1fr 1fr; gap: 22px 38px; margin: 0; }
  .product-details dt { font-weight: 650; }
  .product-details dd { margin: 6px 0 0; color: var(--muted); }
  .site-footer { margin-bottom: 32px; }
  .onboarding .analytics-panel {
    position: fixed; z-index: 5; inset: auto 16px 16px auto; width: min(400px, calc(100% - 32px));
    padding: 16px; box-shadow: 0 8px 32px #1e302822;
  }
  .analytics-panel p { margin: 6px 0 0; }
  .onboarding .analytics-panel .actions { margin-top: 12px; }
  .contact-section { padding-block: 0 clamp(38px, 7vw, 78px); scroll-margin-top: 24px; }
  .contact-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); gap: clamp(18px, 6vw, 76px); border-top: 1px solid var(--border); padding-top: clamp(24px, 5vw, 48px); }
  .contact-intro h2 { margin-bottom: 10px; font: 400 clamp(35px, 4.5vw, 52px)/1.03 var(--display); letter-spacing: -.05em; }
  .contact-intro p { color: var(--muted); max-width: 34ch; margin-bottom: 12px; }
  .contact-intro a { overflow-wrap: anywhere; }
  .contact-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  .contact-layout label { display: block; }
  .onboarding .contact-layout form { margin: 0; }
  .onboarding .contact-layout textarea {
    display: block; width: 100%; min-height: 128px; margin-top: 5px; padding: .65rem .8rem; resize: vertical;
    border: 1px solid var(--input-border); border-radius: 9px; color: var(--ink); background: var(--surface); font: inherit;
    font-size: 16px; font-weight: 400; line-height: 1.4;
  }
  .onboarding .contact-layout textarea:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
  .contact-layout .contact-message { margin-top: 14px; }
  .contact-layout .actions { margin-top: 14px; }
  .onboarding .auth { max-width: 525px; }
  .auth form.stack > button { width: 100%; margin-top: 4px; }
  .auth .hint { display: block; margin-top: 4px; }
  .auth .account-links { margin-top: 20px; }
  .auth .account-links p { margin: 8px 0 0; }
  .auth .webmail-link { margin: 18px 0 0; }
  #google { display: grid; justify-items: center; margin-top: 10px; }
  #google:empty, .divider:has(+ #google:empty) { display: none; }
  .divider { display: flex; align-items: center; gap: 12px; color: var(--muted); font-size: 14px; margin: 16px 0 0; }
  .divider::before, .divider::after { content: ""; flex: 1; border-top: 1px solid var(--border); }
  form.stack { display: grid; gap: 14px; margin-top: 16px; }
  .domain { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 14px; padding: 13px 0; border-bottom: 1px solid var(--border); }
  .domain p { margin: 0; }
  .domain + .domain { margin-top: 2px; }
  .domain:last-child { border-bottom: 0; padding-bottom: 0; }
  .domain-name { overflow-wrap: anywhere; font-weight: 600; }
  .onboarding .domain-add { margin-top: 14px; }
  .status-ready { color: var(--positive); }
  summary { cursor: pointer; font-weight: 600; }
  details[open] summary { margin-bottom: 8px; }
  .onboarding .agent-guide { max-width: 850px; }
  .agent-guide .portal-heading p { max-width: 55ch; }
  .agent-doc h2 { margin-top: 28px; }
  .agent-doc h2:first-child { margin-top: 0; }
  .agent-doc :is(ol, ul) { padding-left: 1.4em; }
  .agent-doc li + li { margin-top: 8px; }
  .agent-doc code { overflow-wrap: anywhere; }
  .agent-doc pre { overflow-x: auto; border-radius: 12px; background: var(--canvas); padding: 14px; }
  .agent-doc pre code { overflow-wrap: normal; }
  .agent-doc table { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
  .agent-doc :is(th, td) { padding: 10px 8px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  @media (max-width: 690px) {
    .landing, .landing-footer > div, .contact-layout, .product-details dl { grid-template-columns: 1fr; }
    .sample { min-height: 245px; }
  }
  @media (max-width: 420px) { .contact-fields { grid-template-columns: 1fr; } }
`;

export const signupPaused = "New account sign-ups are paused.";

function sitePage(page: string | { head: string; measurementId?: string }, body: string, accountLabel: string, signOut = "", links = ""): string {
  const head = typeof page === "string" ? `<title>${esc(page)}</title>` : page.head;
  const measurementId = typeof page === "string" ? undefined : page.measurementId;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#f5f5ef">${brandLinks}${head}<style>${onboardingStyle}${siteStyle}</style></head><body class="onboarding">
    ${onboardingHeader(accountLabel, signOut, links)}
    ${body}${formFeedback}${measurementId ? analyticsPreferences(measurementId) : ""}
  </body></html>`;
}

function analyticsPreferences(measurementId: string): string {
  return `<footer class="site-footer">
    <button id="analytics-settings" class="quiet" type="button" aria-controls="analytics-preferences" aria-expanded="false" hidden>Analytics settings</button>
  </footer>
  <aside id="analytics-preferences" class="card analytics-panel" aria-label="Website analytics" tabindex="-1" data-measurement-id="${esc(measurementId)}" hidden>
    <strong>Website analytics</strong>
    <p class="meta">Allow Google Analytics cookies to help us understand visits to the public site. You can change your choice in Analytics settings. <a href="https://policies.google.com/technologies/partner-sites" rel="noreferrer">How Google uses this data</a></p>
    <div class="actions">
      <button id="analytics-allow" class="secondary" type="button">Allow analytics</button>
      <button id="analytics-decline" class="secondary" type="button">Decline</button>
    </div>
  </aside>
  <script defer src="/assets/site-analytics.js"></script>`;
}

export function verificationPage(state: "confirm" | "verified" | "invalid", code = ""): string {
  const title = state === "verified" ? "Email verified" : state === "confirm" ? "Verify your email" : "Verification link expired or invalid";
  const body = state === "confirm"
    ? `<p>Confirm this email address to finish setting up your MTNMail account.</p><form method="post" action="/users/verify"><input type="hidden" name="code" value="${esc(code)}"><button type="submit">Verify email</button></form>`
    : state === "verified"
      ? '<p>You can now connect a domain and create a mailbox.</p><a class="pill" href="/users">Go to domain setup</a>'
      : '<p>Request a new verification email from your MTNMail account.</p><a class="pill" href="/users">Get a new link</a>';
  return sitePage(`${title} | MTNMail`, `<main class="portal-main auth"><div class="portal-heading"><h1>${title}</h1></div><section class="card">${body}</section></main>`, "Account sign in");
}

const agentGuideSource = readFileSync(new URL("../docs/agent-setup.md", import.meta.url), "utf8");
const markdownRenderer = new MarkdownIt({ html: false });

export function agentGuide(publicOrigin: string, measurementId?: string): { html: string; markdown: string } {
  const markdown = agentGuideSource.replaceAll("https://mtnemail.org", () => publicOrigin);
  const firstSection = markdown.search(/^## /m);
  const intro = markdownRenderer.render(firstSection < 0 ? markdown : markdown.slice(0, firstSection));
  const details = firstSection < 0 ? "" : markdownRenderer.render(markdown.slice(firstSection));
  const html = sitePage({ head: publicPageHead(publicOrigin, "/agents"), measurementId }, `<main class="portal-main agent-guide">
    <div class="portal-heading">
      ${intro}
      <div class="actions">
        <button type="button" id="copy-agent-guide" hidden>Copy guide link</button>
        <a class="pill quiet" href="/agents.md">Open Markdown</a>
        <span id="agent-guide-status" class="note" role="status"></span>
      </div>
    </div>
    <article class="card agent-doc">${details}</article>
    <script>
      if (navigator.clipboard) {
        const copy = document.getElementById("copy-agent-guide");
        const status = document.getElementById("agent-guide-status");
        copy.hidden = false;
        copy.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(new URL("/agents", location.origin).href);
            status.textContent = "Guide link copied.";
          } catch {
            status.textContent = "Copy the link from your address bar.";
          }
        });
      }
    </script>
  </main>`, "Manage domains");
  return { html, markdown };
}

export type LandingContact = { values?: ContactFields; error?: string; open?: boolean; sent?: boolean; offerEmail?: boolean };

export function landingPage(input: {
  publicOrigin: string; measurementId?: string; signupOpen: boolean; signedIn: boolean;
  stripeMode: "test" | "live" | null; supportAddress: string; contact?: LandingContact;
}): string {
  const start = input.signedIn
    ? `<a class="pill" href="/users">Manage domains</a>`
    : input.signupOpen
      ? `<a class="pill" href="/users?view=signup">Create an account</a>`
      : `<a class="pill" href="/users">Sign in</a>`;
  const { values, error, sent, offerEmail } = input.contact ?? {};
  const feedbackUrl = input.measurementId ? "/?contact=open#contact" : "#contact";
  return sitePage({ head: publicPageHead(input.publicOrigin, "/"), measurementId: input.measurementId }, `<main>
    <section class="landing">
      <div>
        <h1>Email hosting for<br> your domain.</h1>
        <p class="lede">MTNMail (Mountain Mail) lets you create email addresses on your own domain. Each mailbox comes with webmail and a calendar.</p>
        ${start}
        ${!input.signedIn && !input.signupOpen ? `<p class="plan-line">${signupPaused}</p>` : ""}
        ${input.stripeMode === "test" ? '<p class="plan-line"><strong>Sandbox preview.</strong> Checkout uses test payments.</p>' : ""}
        ${input.stripeMode === "live" ? `<p class="plan-line"><strong>$1 USD</strong> per mailbox per month after a ${TRIAL_DAYS}-day trial.</p>` : ""}
      </div>
      <div class="sample"><figure class="sample-book">
        <figcaption>Example mailboxes</figcaption>
        <ul><li><span class="sample-mail" aria-hidden="true">@</span>hello@yourdomain.com</li><li><span class="sample-mail" aria-hidden="true">@</span>support@yourdomain.com</li></ul>
      </figure></div>
    </section>
    <div class="landing-footer"><div>
      <section><h2>What you’ll need</h2><p>An existing email address and access to your domain’s DNS settings.</p></section>
      <section><h2>Using an AI agent?</h2><p><a href="/agents">Connect an AI agent to your mailbox</a> using the Model Context Protocol (MCP).</p></section>
    </div></div>
    <section class="product-details" aria-labelledby="product-heading"><div>
      <h2 id="product-heading">How MTNMail works</h2>
      <dl>
        <div><dt>Can I use a domain I already own?</dt><dd>Yes. Add your domain to MTNMail, publish the DNS records shown during setup, and verify them before creating mailboxes. You can keep your domain with your current registrar.</dd></div>
        <div><dt>What comes with each mailbox?</dt><dd>Each mailbox has its own email address, inbox, and calendar. Use webmail to send and receive email, manage events, and respond to calendar invitations.</dd></div>
        <div><dt>What can an AI agent do?</dt><dd>With a mailbox API key, an MCP-compatible agent can search email, prepare drafts, and check your calendar. The <a href="/agents">MTNMail agent setup guide</a> explains the connection and available tools.</dd></div>
        <div><dt>Is an AI agent required?</dt><dd>Agent access is optional. You can use email and calendar directly in your browser.</dd></div>
      </dl>
    </div></section>
    <section class="contact-section" id="contact" aria-labelledby="contact-heading"><div class="contact-layout">
      <div class="contact-intro"><h2 id="contact-heading">Share your feedback</h2>
        <p>Tell the MTNMail team what’s working well and what we could improve.</p>
      </div>
      <div class="card">
        ${sent ? '<p class="banner" role="status">Thanks for sharing your feedback.</p>' : ""}
        ${error ? `<p class="error" role="alert" tabindex="-1" data-focus-error>${esc(error)}${offerEmail ? ` <a href="mailto:${esc(input.supportAddress)}">Email your feedback</a>.` : ""}</p>` : ""}
        ${input.measurementId ? `<a class="pill" href="${feedbackUrl}">Open feedback form</a>` : `<form method="post" action="/contact#contact">
          <div class="contact-fields">
            <label>Name<input type="text" name="name" autocomplete="name" maxlength="${contactLimits.name}" value="${esc(values?.name ?? "")}" required></label>
            <label>Email address<input type="email" name="email" autocomplete="email" maxlength="${contactLimits.email}" value="${esc(values?.email ?? "")}" required></label>
          </div>
          <label class="contact-message">Your feedback<textarea name="message" rows="5" maxlength="${contactLimits.message}" required>${esc(values?.message ?? "")}</textarea></label>
          <div hidden><label>Website<input type="text" name="website" autocomplete="off" tabindex="-1"></label></div>
          <div class="actions"><button type="submit" data-busy="Sending feedback…">Send feedback</button></div>
        </form>`}
      </div>
    </div></section>
  </main>`, input.signedIn ? "Domains" : "Account sign in", "", `<a href="${feedbackUrl}">Feedback</a>`);
}

export type AccountView = "signin" | "signup" | "reset";

type Account = {
  email: string;
  csrf: string;
  needsEmailVerification: boolean;
  domains: { id: string; name: string; state: string }[];
  mailboxCount: number;
  billingReady: boolean;
  subscription: Subscription | null;
};

type UsersPage = {
  account: Account | null;
  view: AccountView;
  email: string;
  stripeEnabled: boolean;
  passwordReset: boolean;
  error: string;
  notice: string;
  signupOpen: boolean;
  stripeTestMode?: boolean;
  googleClientId: string | null;
  nonce: string;
  domainName?: string;
};

export function usersPage(input: UsersPage): string {
  const feedback = `${input.error ? `<p class="error" role="alert" tabindex="-1" data-focus-error>${esc(input.error)}</p>` : ""}${input.notice ? `<p class="notice" role="status">${esc(input.notice)}</p>` : ""}`;
  if (!input.account) {
    return sitePage("MTNMail account", `<main class="portal-main auth">${accountEntry(input, feedback)}</main>`, "Account sign in");
  }

  const account = input.account;
  const signOut = `<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(account.csrf)}"><button class="quiet" type="submit">Sign out</button></form>`;
  if (account.needsEmailVerification) {
    return sitePage("Verify your email | MTNMail", `<main class="portal-main auth">
      ${setupProgress("account", input.stripeEnabled)}
      <div class="portal-heading"><h1>Verify your email</h1></div>
      ${feedback}
      <section class="card"><p>Open the verification link sent to <strong>${esc(account.email)}</strong>. It expires in 24 hours.</p>
        <div class="actions"><form method="post" action="/users/verification/resend"><input type="hidden" name="csrf" value="${esc(account.csrf)}"><button class="secondary" type="submit">Resend email</button></form><a href="/users">Check verification</a></div>
      </section></main>`, "", signOut);
  }
  const firstDomain = account.domains.length === 0;
  const title = firstDomain ? "Add your domain" : "Domains";
  return sitePage(`${title} | MTNMail`, `<main class="portal-main">
    ${firstDomain ? setupProgress("domain", input.stripeEnabled) : ""}
    <div class="portal-heading"><h1>${title}</h1>${firstDomain ? "<p>Enter a domain you own. We’ll prepare the DNS records for your email.</p>" : ""}</div>
    <div class="setup-layout">
      <div class="setup-content">${feedback}${domainSetup(account, input.stripeEnabled, input.domainName ?? "", Boolean(input.error))}</div>
      ${firstDomain ? "" : `<aside class="setup-summary" aria-labelledby="account-summary"><h2 id="account-summary">Account</h2>
        <dl><div><dt>Email</dt><dd>${esc(account.email)}</dd></div>
        <div><dt>Mailboxes</dt><dd>${account.mailboxCount}</dd></div></dl></aside>`}
    </div>
  </main>`, "", signOut);
}

function accountEntry(input: UsersPage, feedback: string): string {
  const signup = input.view === "signup";
  const reset = input.view === "reset";
  const heading = signup ? "Create an account" : reset ? "Reset your password" : "Sign in to MTNMail";
  const intro = signup
    ? "Use an email address you already have to manage your domains and billing."
    : reset
      ? "Enter the email address you use to manage your domains."
      : "Manage your domains, mailboxes, and billing.";
  const email = `<label>Email address<input name="email" type="email" value="${esc(input.email)}" autocomplete="username" required></label>`;
  const password = `<div><label for="account-password">Password</label><div class="password-control">
    <input id="account-password" name="password" type="password" autocomplete="${signup ? "new-password" : "current-password"}" ${signup ? 'minlength="8" aria-describedby="password-hint"' : ""} required>
    ${passwordEye("account-password", "password")}</div>${signup ? '<span class="hint" id="password-hint">Use at least 8 characters.</span>' : ""}</div>`;
  const confirmation = `<div data-password-field><label for="account-confirm-password">Confirm password</label><div class="password-control">
    <input id="account-confirm-password" name="passwordConfirmation" type="password" autocomplete="new-password" required>
    ${passwordEye("account-confirm-password", "confirmation password")}</div></div>`;
  const google = !reset && (!signup || input.signupOpen) && input.googleClientId
    ? `<p id="auth-error" class="error" role="alert" hidden></p><p class="divider">or</p><div id="google"></div>
       <script src="https://accounts.google.com/gsi/client" async defer></script>
       <script>
       window.addEventListener("load", () => {
         if (!window.google) return;
         const container = document.getElementById("google");
         const error = document.getElementById("auth-error");
         google.accounts.id.initialize({
           client_id: ${JSON.stringify(input.googleClientId)}, nonce: ${JSON.stringify(input.nonce)},
           callback: async ({ credential }) => {
             try {
               const response = await fetch("/admin/google", {
                 method: "POST", credentials: "same-origin",
                 headers: { "content-type": "application/json" }, body: JSON.stringify({ credential }),
               });
               if (response.ok) { location.href = "/users"; return; }
               const details = await response.json().catch(() => ({}));
               error.textContent = details.error || "Could not sign in with Google. Try again.";
             } catch {
               error.textContent = "Could not sign in with Google. Try again.";
             }
           error.hidden = false;
           },
         });
         google.accounts.id.renderButton(container, { theme: "outline", size: "large", text: "continue_with", width: Math.min(320, container.clientWidth) });
       });
       </script>`
    : "";
  const other = signup || reset
    ? `<p class="note">${signup ? 'Already have an account? <a href="/users?view=signin">Sign in</a>' : '<a href="/users">Back to account sign in</a>'}</p>`
    : input.signupOpen
      ? `<p class="note">New to MTNMail? <a href="/users?view=signup">Create an account</a></p>`
      : `<p class="note">${signupPaused}</p>`;

  const form = signup && !input.signupOpen
    ? `<p class="notice">${signupPaused} Existing users can sign in.</p>`
    : `<form class="stack" method="post" action="${reset ? "/users/reset" : "/users/session"}">
        ${reset ? "" : `<input type="hidden" name="mode" value="${input.view}">`}
        ${email}${reset ? "" : password}
        ${signup ? confirmation : ""}${reset ? "" : passwordConfirmationScript}
        <button class="pill" type="submit" data-busy="${signup ? "Creating account…" : reset ? "Sending reset link…" : "Signing in…"}">${signup ? "Create account" : reset ? "Send reset link" : "Sign in"}</button>
      </form>${google}`;
  return `${signup && input.signupOpen ? setupProgress("account", input.stripeEnabled) : ""}
  <div class="portal-heading"><h1>${heading}</h1><p>${intro}</p></div>
  <div class="card">
    ${signup && input.signupOpen && input.stripeTestMode ? '<p class="notice">Sandbox preview. Checkout uses test payments.</p>' : ""}
    ${feedback}${form}
    <div class="account-links">
      ${input.view === "signin" && input.passwordReset ? `<p class="note"><a href="/users?view=reset">Forgot your password?</a></p>` : ""}
      ${other}
    </div>
  </div>
  <p class="note webmail-link">Already have a mailbox? <a href="/mtnmail/">Open webmail</a>.</p>`;
}

function domainSetup(account: Account, stripeEnabled: boolean, name: string, reopen: boolean): string {
  const addForm = `<form class="stack" method="post" action="/domains">
      <input type="hidden" name="csrf" value="${esc(account.csrf)}">
      <input type="hidden" name="next" value="users">
      <label>Domain name <input type="text" name="name" value="${esc(name)}" placeholder="example.com" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>
      <div><button type="submit" data-busy="Adding domain…">Add domain</button></div>
    </form>`;
  if (!account.domains.length) return `<section class="card">${addForm}</section>`;

  const domains = account.domains.map((domain) => {
    const verified = domain.state === "verified";
    const removing = domain.state === "removing";
    const label = removing ? "View status" : verified ? (account.mailboxCount ? "Manage" : account.billingReady ? "Create mailbox" : "Set up billing") : "Set up DNS";
    return `<div class="domain"><div><p class="domain-name">${esc(domain.name)}</p><p class="note${verified ? " status-ready" : ""}">${verified ? "Domain verified" : removing ? "Removal in progress" : "DNS setup needed"}</p></div>
      <a class="pill quiet" href="/domains/${esc(domain.id)}" aria-label="${label} for ${esc(domain.name)}">${label}</a></div>`;
  }).join("");
  const more = account.domains.length < MAX_DOMAINS
    ? `<details class="card domain-add"${reopen ? " open" : ""}><summary>Add domain</summary>${addForm}</details>`
    : `<p class="note">You’ve reached the limit of ${MAX_DOMAINS} domains.</p>`;
  const subscription = stripeEnabled && account.subscription?.stripe_subscription_id;
  const trialEndsAt = account.subscription?.trial_ends_at;
  const billing = subscription
    ? `<details class="card domain-add"><summary>Billing</summary><p>${account.subscription?.status === "trialing" && trialEndsAt
      ? `Your trial ends on ${new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(trialEndsAt)}. `
      : ""}$1 USD per mailbox per month.</p></details>`
    : "";
  return `<section class="card" aria-label="Your domains">${domains}</section>${more}${billing}`;
}
