import type { Subscription } from "./billing.js";
import { EXTERNAL_PER_DAY, EXTERNAL_PER_WEEK, MAX_DOMAINS, MAX_MAILBOXES_PER_DOMAIN, TRIAL_DAYS } from "./config.js";
import { escapeHtml as esc, passwordConfirmationInput, passwordConfirmationScript } from "./pages.js";

const style = `<style>
:root { color-scheme: light; --ink:#17253a; --muted:#4f5e73; --blue:#0754bf; --canvas:#f3f6fa; --line:#d8e2ef; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: var(--ink); background: #fff; }
a { color: var(--blue); text-underline-offset: 3px; }
a:hover { text-decoration-thickness: 2px; }
a:focus-visible, button:focus-visible, summary:focus-visible, input:focus-visible { outline: 3px solid #5789d1; outline-offset: 3px; }
.nav, .landing, .steps, .sheet { max-width: 1080px; margin-inline: auto; padding-inline: 24px; }
.nav { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 64px; border-bottom: 1px solid var(--line); }
.mark { color: var(--ink); font-size: 22px; font-weight: 700; letter-spacing: -.045em; text-decoration: none; }
.nav nav { display: flex; flex-wrap: wrap; gap: 8px 22px; font-size: .9rem; }
.nav nav a { color: var(--ink); }
.landing { min-height: 490px; padding-block: 72px; display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, .75fr); gap: clamp(28px, 7vw, 96px); align-items: center; }
h1, h2, h3, p { margin-top: 0; }
.landing h1 { margin-bottom: 20px; font-size: clamp(44px, 6vw, 76px); letter-spacing: -.065em; line-height: 1.02; }
.lede { color: var(--muted); font-size: clamp(18px, 2.3vw, 22px); max-width: 34rem; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 18px; margin-top: 22px; }
.pill { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; border: 1px solid transparent; border-radius: 10px; padding: .58rem 1rem; background: var(--blue); color: #fff; font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
.pill:hover { background: #06469f; }
.pill.quiet { border-color: var(--line); background: #fff; color: var(--blue); }
.pill.quiet:hover { background: var(--canvas); }
.card { background: var(--canvas); border: 1px solid var(--line); border-radius: 16px; padding: clamp(20px, 4vw, 32px); margin: 18px 0; min-width: 0; }
.card h2 { margin-bottom: 8px; font-size: 24px; line-height: 1.2; letter-spacing: -.025em; }
.card p:last-child, .card ul:last-child { margin-bottom: 0; }
.plan h2 { font-size: 38px; letter-spacing: -.05em; }
.plan h2 span { font-size: 16px; font-weight: 500; letter-spacing: 0; }
.plan ul { padding-left: 20px; color: var(--muted); }
.plan li + li { margin-top: 5px; }
.journey { background: var(--canvas); border-block: 1px solid var(--line); }
.steps { padding-block: 38px 48px; }
.steps h2 { margin-bottom: 20px; font-size: 29px; letter-spacing: -.035em; }
.steps ol { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px 32px; padding-left: 1.4rem; margin-bottom: 0; }
.steps li::marker { color: var(--blue); font-weight: 700; }
.steps p { color: var(--muted); margin: 5px 0 0; }
.sheet { max-width: 704px; padding-block: 36px 64px; }
.sheet.auth { max-width: 480px; }
.sheet h1 { margin-bottom: 8px; font-size: clamp(33px, 5vw, 49px); line-height: 1.08; letter-spacing: -.05em; }
.auth .card { margin-top: 0; }
.auth form button { width: 100%; }
form.stack { display: grid; gap: 14px; margin-top: 16px; }
label { display: grid; gap: 5px; font-size: 14px; font-weight: 600; }
input[type="email"], input[type="password"], input[type="text"] { width: 100%; min-height: 44px; border: 1px solid #9aaec5; border-radius: 8px; padding: .58rem .75rem; color: var(--ink); font: inherit; font-size: 16px; font-weight: 400; }
.note, .hint { color: var(--muted); font-size: 14px; font-weight: 400; }
.error, .notice { padding: 12px 14px; border-radius: 8px; }
.error { background: #fff1f2; color: #852436; }
.notice { background: #e8f1fd; color: #164476; }
.domain { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 2px 14px; padding: 12px 0; border-bottom: 1px solid var(--line); }
.domain:last-child { border-bottom: 0; padding-bottom: 0; }
.domain-name { overflow-wrap: anywhere; font-weight: 600; }
.divider { color: var(--muted); font-size: 14px; margin: 16px 0 0; }
summary { cursor: pointer; font-weight: 600; }
details[open] summary { margin-bottom: 8px; }
@media (max-width: 630px) {
  .nav, .landing, .steps, .sheet { padding-inline: 18px; }
  .nav nav { gap: 6px 12px; }
  .landing, .steps ol { grid-template-columns: 1fr; }
  .landing { padding-block: 42px 24px; }
  .landing .card { margin: 0; }
}
</style>`;

export const signupPaused = "New account sign-ups are paused.";

function sitePage(title: string, body: string, accountLabel: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>${style}</head><body>
    <header class="nav"><a class="mark" href="/">Mtnmail</a><nav aria-label="Main"><a href="/users">${accountLabel}</a><a href="/mtnmail/">Open mailbox</a></nav></header>
    ${body}
  </body></html>`;
}

export function landingPage(input: { signupOpen: boolean; signedIn: boolean; stripeMode: "test" | "live" | null }): string {
  const trialCard = input.stripeMode === "test" ? " Use a Stripe test card. No charges apply."
    : input.stripeMode === "live" ? " A card is required to start the trial." : "";
  const start = input.signedIn
    ? `<a class="pill" href="/users">Manage your domains</a>`
    : input.signupOpen
      ? `<a class="pill" href="/users?view=signup">Create an account</a>`
      : `<a class="pill" href="/users">Sign in to your account</a>`;
  return sitePage("Mtnmail | Email for your domain", `<main>
    <section class="landing">
      <div>
        <h1>Email for your own domain</h1>
        <p class="lede">Create addresses like <strong>hello@yourdomain.com</strong>. Each mailbox has webmail and a calendar. You can give an AI agent access with a mailbox key.</p>
        <div class="actions">${start}<a class="pill quiet" href="/mtnmail/">Open an existing mailbox</a></div>
        ${!input.signedIn && !input.signupOpen ? `<p class="note">${signupPaused} Existing users can sign in.</p>` : ""}
      </div>
      <aside class="card plan">
        <h2>$1 <span>USD per mailbox per month</span></h2>
        <p>Start with a ${TRIAL_DAYS}-day trial.${trialCard} Adding a domain is free.</p>
        <ul>
          <li>1 GiB of mail storage per mailbox</li>
          <li>${EXTERNAL_PER_DAY} external sends per day and ${EXTERNAL_PER_WEEK} per week per mailbox</li>
          <li>Up to ${MAX_DOMAINS} domains per account and ${MAX_MAILBOXES_PER_DOMAIN} mailboxes per domain</li>
        </ul>
      </aside>
    </section>
    <section class="journey"><div class="steps">
      <h2>How setup works</h2>
      <ol>
        <li><strong>Create an account</strong><p>Use an email address you already have to manage domains and billing.</p></li>
        <li><strong>Connect your domain</strong><p>Add the DNS records we give you where your domain is managed.</p></li>
        <li><strong>Create a mailbox</strong><p>Choose an address and password, then sign in to webmail.</p></li>
      </ol>
    </div></section>
  </main>`, input.signedIn ? "Manage domains" : "Account sign in");
}

export type AccountView = "signin" | "signup" | "reset";

type Account = {
  email: string;
  csrf: string;
  needsEmailVerification: boolean;
  domains: { id: string; name: string; state: string }[];
  mailboxCount: number;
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
  const feedback = `${input.error ? `<p class="error" role="alert">${esc(input.error)}</p>` : ""}${input.notice ? `<p class="notice" role="status">${esc(input.notice)}</p>` : ""}`;
  if (!input.account) {
    return sitePage("Mtnmail account", `<main class="sheet auth">${accountEntry(input, feedback)}</main>`, "Account sign in");
  }

  const account = input.account;
  const verify = account.needsEmailVerification
    ? `<section class="card"><h2>Verify your email</h2><p>Open the verification link sent to <strong>${esc(account.email)}</strong>. Then sign in again so you can add your domain.</p><a class="pill" href="/users?view=signin">Sign in after verifying</a></section>`
    : "";
  return sitePage("Manage domains | Mtnmail", `<main class="sheet">
    <h1>Manage domains</h1>
    <p class="note">Signed in as ${esc(account.email)}</p>
    ${feedback}${verify || domainSetup(account, input.stripeEnabled, input.domainName ?? "")}
    <form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(account.csrf)}"><button class="pill quiet" type="submit">Sign out</button></form>
  </main>`, "Manage domains");
}

function accountEntry(input: UsersPage, feedback: string): string {
  const signup = input.view === "signup";
  const reset = input.view === "reset";
  const heading = signup ? "Create an account" : reset ? "Reset your password" : "Sign in to your account";
  const intro = signup
    ? "Use an email address you already have. This account manages your domains, mailboxes, and billing."
    : reset
      ? "Enter the email address you use to manage your domains."
      : "Sign in to manage your domains, mailboxes, and billing.";
  const email = `<label>Email address <input name="email" type="email" value="${esc(input.email)}" autocomplete="username" required></label>`;
  const password = `<label>Password <input name="password" type="password" autocomplete="${signup ? "new-password" : "current-password"}" ${signup ? 'minlength="8" aria-describedby="password-hint"' : ""} required>${signup ? '<span class="hint" id="password-hint">Use at least 8 characters.</span>' : ""}</label>`;
  const google = !reset && (!signup || input.signupOpen) && input.googleClientId
    ? `<p id="auth-error" class="error" role="alert" hidden></p><div id="google"></div>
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
       </script><p class="divider">Or use email</p>`
    : "";
  const other = signup || reset
    ? `<p class="note"><a href="/users">Back to account sign in</a></p>`
    : input.signupOpen
      ? `<p class="note">New to Mtnmail? <a href="/users?view=signup">Create an account</a></p>`
      : `<p class="note">${signupPaused}</p>`;

  const form = signup && !input.signupOpen
    ? `<p class="notice">${signupPaused} Existing users can sign in.</p>`
    : `${google}<form class="stack" method="post" action="${reset ? "/users/reset" : "/users/session"}">
        ${reset ? "" : `<input type="hidden" name="mode" value="${input.view}">`}
        ${email}${reset ? "" : password}
        ${signup ? passwordConfirmationInput + passwordConfirmationScript : ""}
        <button class="pill" type="submit">${signup ? "Create account" : reset ? "Send reset link" : "Sign in"}</button>
      </form>`;
  return `<div class="card">
    <h1>${heading}</h1><p>${intro}</p>
    ${signup && input.signupOpen && input.stripeTestMode ? '<p class="note">This is a test site. Use a Stripe test card when you reach Checkout.</p>' : ""}
    ${feedback}${form}
    ${input.view === "signin" && input.passwordReset ? `<p class="note"><a href="/users?view=reset">Forgot your password?</a></p>` : ""}
    ${other}
  </div>
  <p class="note">Already have a mailbox address? <a href="/mtnmail/">Sign in to webmail</a>.</p>`;
}

function domainSetup(account: Account, stripeEnabled: boolean, name: string): string {
  const verified = account.domains.find((domain) => domain.state === "verified");
  const waiting = account.domains[0];
  const addForm = `<p class="note">Use a domain you own and can edit in your DNS provider.</p>
    <form class="stack" method="post" action="/domains" data-domain-create>
      <input type="hidden" name="csrf" value="${esc(account.csrf)}">
      <input type="hidden" name="next" value="users">
      <label>Domain name <input type="text" name="name" value="${esc(name)}" placeholder="example.com" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>
      <div><button class="pill" type="submit">Add domain</button></div>
      <p class="note" role="status" hidden>Detecting your DNS provider and preparing your records…</p>
    </form>
    <script>
      document.querySelector("[data-domain-create]").addEventListener("submit", (event) => {
        event.currentTarget.querySelector('[role="status"]').hidden = false;
      });
    </script>`;
  if (!waiting) return `<section class="card"><h2>Add your domain</h2>${addForm}</section>`;

  const pendingCutover = account.domains.find((domain) => domain.state === "verifying");
  const next = account.mailboxCount
    ? pendingCutover ? `<section class="card"><h2>Connect mail delivery</h2><p>Open <strong>${esc(pendingCutover.name)}</strong> to finish setting up its mail records.</p><a class="pill" href="/domains/${esc(pendingCutover.id)}">Open domain setup</a></section>` : ""
    : verified
    ? `<section class="card"><h2>Set up your first mailbox</h2><p>Continue setup for <strong>${esc(verified.name)}</strong>.</p><a class="pill" href="/domains/${esc(verified.id)}">Set up a mailbox</a></section>`
    : `<section class="card"><h2>Set up DNS</h2><p>Add the email records for <strong>${esc(waiting.name)}</strong> to get started.</p><a class="pill" href="/domains/${esc(waiting.id)}">View DNS records</a></section>`;
  const domains = account.domains.map((domain) => `<div class="domain">
    <a class="domain-name" href="/domains/${esc(domain.id)}">${esc(domain.name)}</a>
    <span class="note">${domain.state === "verified" ? "Domain verified" : "DNS setup in progress"}</span>
  </div>`).join("");
  const more = account.domains.length < MAX_DOMAINS
    ? `<details class="card"${name ? " open" : ""}><summary>Add another domain</summary>${addForm}</details>`
    : `<p class="note">You’ve reached the limit of ${MAX_DOMAINS} domains.</p>`;
  const subscription = stripeEnabled && account.subscription?.stripe_subscription_id;
  const trialEndsAt = account.subscription?.trial_ends_at;
  const billing = subscription
    ? `<section class="card"><h2>Billing</h2><p>${account.subscription?.status === "trialing" && trialEndsAt
      ? `Your trial ends on ${new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(trialEndsAt)}. `
      : ""}$1 USD per mailbox per month.</p></section>`
    : "";
  return `${next}<section class="card"><h2>Your domains</h2>${domains}</section>${more}${billing}`;
}
