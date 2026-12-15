import type { Subscription } from "./billing.js";
import { EXTERNAL_PER_DAY, EXTERNAL_PER_WEEK, MAX_DOMAINS, MAX_MAILBOXES_PER_DOMAIN, TRIAL_DAYS } from "./config.js";
import { onboardingHeader, onboardingStyle, setupProgress } from "./onboarding.js";
import { escapeHtml as esc, passwordConfirmationInput, passwordConfirmationScript } from "./pages.js";

const siteStyle = `
  .onboarding.home { background: #fff; }
  .landing, .steps { max-width: 1080px; margin-inline: auto; padding-inline: 24px; }
  .landing {
    min-height: 490px; padding-block: 80px 92px; display: grid; align-items: center;
    grid-template-columns: minmax(0, 1.2fr) minmax(0, .8fr); gap: clamp(32px, 7vw, 80px);
  }
  h1, h2, h3, p { margin-top: 0; }
  .landing h1 { margin-bottom: 20px; font-size: clamp(44px, 6vw, 76px); letter-spacing: -.055em; line-height: 1.02; font-weight: 650; text-wrap: balance; }
  .lede { color: var(--muted); font-size: clamp(18px, 2.3vw, 21px); max-width: 32rem; }
  .landing .note { margin: 14px 0 0; }
  .onboarding .plan { background: var(--canvas); border-radius: 28px; }
  .onboarding .plan h2 { display: grid; gap: 4px; font-size: 40px; }
  .plan h2 span { color: var(--muted); font-size: 16px; font-weight: 550; letter-spacing: 0; }
  .plan ul { padding-left: 20px; margin-bottom: 0; color: var(--muted); font-size: 15px; }
  .plan li + li { margin-top: 5px; }
  .journey { background: var(--canvas); }
  .steps { padding-block: 52px 60px; }
  .steps h2 { margin-bottom: 22px; font-size: clamp(29px, 4vw, 40px); letter-spacing: -.04em; line-height: 1.15; }
  .steps ol { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 18px 32px; padding-left: 1.4rem; margin-bottom: 0; }
  .steps li::marker { color: #0066cc; font-weight: 700; }
  .steps p { color: var(--muted); margin: 5px 0 0; }
  .onboarding .auth { max-width: 616px; }
  .auth .portal-heading { text-align: center; }
  .auth .portal-heading p { margin-inline: auto; }
  .auth .setup-progress { grid-template-columns: repeat(auto-fit, minmax(min(100%, 86px), 1fr)); }
  .auth .setup-progress li { gap: 6px; padding: 8px; }
  .auth .setup-marker { flex-basis: 16px; height: 16px; }
  .auth .current .setup-marker { border-width: 4px; }
  .auth form button { width: 100%; margin-top: 4px; }
  .auth .hint { display: block; margin-top: 4px; }
  .auth .account-links { margin-top: 20px; }
  .auth .account-links p { margin: 8px 0 0; }
  .auth .webmail-link { text-align: center; margin: 18px 0 0; }
  #google { display: grid; justify-items: center; }
  .divider { display: flex; align-items: center; gap: 12px; color: var(--muted); font-size: 14px; margin: 16px 0 0; }
  .divider::before, .divider::after { content: ""; flex: 1; border-top: 1px solid var(--border); }
  form.stack { display: grid; gap: 14px; margin-top: 16px; }
  .domain { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 2px 14px; padding: 12px 0; border-bottom: 1px solid var(--border); }
  .domain:last-child { border-bottom: 0; padding-bottom: 0; }
  .domain-name { overflow-wrap: anywhere; font-weight: 600; }
  .domain-add-status { margin: 0; }
  summary { cursor: pointer; font-weight: 600; }
  details[open] summary { margin-bottom: 8px; }
  @media (max-width: 760px) {
    .landing, .steps ol { grid-template-columns: 1fr; }
    .landing { padding-block: 48px 36px; }
    .steps { padding-block: 38px 44px; }
  }
  @media (max-width: 500px) {
    .auth .setup-progress { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  @media (max-width: 360px) {
    .auth .setup-progress { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
`;

export const signupPaused = "New account sign-ups are paused.";

function sitePage(title: string, body: string, accountLabel: string, options: { home?: boolean; signOut?: string } = {}): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>${onboardingStyle}${siteStyle}</style></head><body class="onboarding${options.home ? " home" : ""}">
    ${onboardingHeader(accountLabel, options.signOut)}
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
  </main>`, input.signedIn ? "Manage domains" : "Account sign in", { home: true });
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
  const feedback = `${input.error ? `<p class="error" role="alert">${esc(input.error)}</p>` : ""}${input.notice ? `<p class="notice" role="status">${esc(input.notice)}</p>` : ""}`;
  if (!input.account) {
    return sitePage("MTNMail account", `<main class="portal-main auth">${accountEntry(input, feedback)}</main>`, "Account sign in");
  }

  const account = input.account;
  const verifiedDomain = account.domains.find((domain) => domain.state === "verified");
  const stage = account.needsEmailVerification ? "account" : !account.domains.length ? "domain" : !verifiedDomain ? "dns" : !account.billingReady ? "billing" : "mailbox";
  const verify = account.needsEmailVerification
    ? `<section class="card"><h2>Verify your email</h2><p>Open the verification link sent to <strong>${esc(account.email)}</strong>. Then sign in again so you can add your domain.</p><a class="pill" href="/users?view=signin">Sign in after verifying</a></section>`
    : "";
  return sitePage("Manage domains | MTNMail", `<main class="portal-main">
    <div class="portal-heading"><h1>Manage domains</h1></div>
    ${!account.mailboxCount || account.needsEmailVerification ? setupProgress(stage, input.stripeEnabled) : ""}
    <div class="setup-layout">
      <div class="setup-content">${feedback}${verify || domainSetup(account, verifiedDomain, input.stripeEnabled, input.domainName ?? "")}</div>
      <aside class="setup-summary" aria-labelledby="account-summary"><h2 id="account-summary">Your account</h2>
        <dl><div><dt>Email</dt><dd>${esc(account.email)}</dd></div>
        <div><dt>Domains</dt><dd>${account.domains.length} of ${MAX_DOMAINS}</dd></div>
        <div><dt>Mailboxes</dt><dd>${account.mailboxCount}</dd></div></dl>
      </aside>
    </div>
  </main>`, "Manage domains", { signOut: `<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(account.csrf)}"><button class="quiet" type="submit">Sign out</button></form>` });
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
  return `<div class="portal-heading"><h1>${heading}</h1><p>${intro}</p></div>
  ${signup && input.signupOpen ? setupProgress("account", input.stripeEnabled) : ""}
  <div class="card">
    ${signup && input.signupOpen && input.stripeTestMode ? '<p class="notice">This is a test site. Use a Stripe test card when you reach Checkout.</p>' : ""}
    ${feedback}${form}
    <div class="account-links">
      ${input.view === "signin" && input.passwordReset ? `<p class="note"><a href="/users?view=reset">Forgot your password?</a></p>` : ""}
      ${other}
    </div>
  </div>
  <p class="note webmail-link">Already have a mailbox address? <a href="/mtnmail/">Sign in to webmail</a>.</p>`;
}

function domainSetup(account: Account, verified: Account["domains"][number] | undefined, stripeEnabled: boolean, name: string): string {
  const waiting = account.domains[0];
  const addForm = `<p class="note">Use a domain you own and can edit in your DNS provider.</p>
    <form class="stack" method="post" action="/domains" data-domain-create>
      <input type="hidden" name="csrf" value="${esc(account.csrf)}">
      <input type="hidden" name="next" value="users">
      <label>Domain name <input type="text" name="name" value="${esc(name)}" placeholder="example.com" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>
      <div><button class="pill" type="submit">Add domain</button></div>
      <p class="note domain-add-status setup-loading" role="status" hidden><span class="setup-spinner" aria-hidden="true"></span>Detecting your DNS provider and preparing your records…</p>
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
    ? `<section class="card"><h2>${account.billingReady ? "Set up your first mailbox" : "Start your trial"}</h2><p>Continue setup for <strong>${esc(verified.name)}</strong>.</p><a class="pill" href="/domains/${esc(verified.id)}">${account.billingReady ? "Set up a mailbox" : "Continue to billing"}</a></section>`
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
