import { EXTERNAL_PER_DAY, EXTERNAL_PER_WEEK, TRIAL_DAYS, type StalwartPasswordPolicy } from "./config.js";
import { providerGuide, type CredentialScheme } from "./dns-guide.js";
import { relativeHost, type DnsProviderName } from "./dns-provider.js";
import { onboardingHeader, onboardingStyle, setupProgress } from "./onboarding.js";
import type { DnsRecord } from "./records.js";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const css = `
  :root {
    color-scheme: light;
    --label: #1d1d1f;
    --secondary: #6e6e73;
    --tertiary: #86868b;
    --bg: #f5f5f7;
    --card: #ffffff;
    --line: rgba(0, 0, 0, 0.08);
    --blue: #0071e3;
    --blue-pressed: #0077ed;
    --fill: #e8e8ed;
    --red: #d70015;
    --green: #248a3d;
    --amber: #a15c07;
    --shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 8px 24px rgba(0, 0, 0, 0.04);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    font: 17px/1.47 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
    background: var(--bg);
    color: var(--label);
    -webkit-font-smoothing: antialiased;
  }
  a { color: var(--blue); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .nav {
    position: sticky; top: 0; z-index: 2;
    display: flex; align-items: center; justify-content: space-between;
    height: 52px; padding: 0 22px;
    background: rgba(255, 255, 255, 0.8);
    backdrop-filter: saturate(180%) blur(20px);
    border-bottom: 1px solid var(--line);
  }
  .brand { color: var(--label); font-weight: 600; letter-spacing: -0.02em; text-decoration: none; }
  .brand:hover { text-decoration: none; }
  .nav form { margin: 0; }
  .nav button.quiet { background: transparent; color: var(--blue); height: 32px; padding: 0 4px; }
  .nav button.quiet:hover { background: transparent; text-decoration: underline; }
  .record { display: block; margin-top: 4px; padding: 8px 10px; border-radius: 8px; background: var(--bg); color: var(--label); }
  main { width: min(760px, calc(100% - 40px)); margin: 0 auto; padding: 40px 0 72px; }
  .narrow { width: min(420px, 100%); margin: 8vh auto 0; }
  h1 { margin: 0 0 6px; font-size: 34px; line-height: 1.1; font-weight: 700; letter-spacing: -0.022em; }
  h2 { margin: 28px 0 8px; font-size: 22px; letter-spacing: -0.016em; }
  .lede, .quiet { color: var(--secondary); margin: 0 0 20px; }
  .eyebrow { margin: 0 0 8px; color: var(--tertiary); font-size: 13px; font-weight: 600; }
  .card, .group {
    background: var(--card);
    border-radius: 16px;
    box-shadow: var(--shadow);
  }
  .card { padding: 28px 28px 24px; }
  .group { overflow: hidden; margin: 8px 0 20px; }
  .row {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 14px 18px;
    border-top: 1px solid var(--line);
  }
  .row:first-child { border-top: 0; }
  .row a.name { color: var(--label); font-weight: 600; letter-spacing: -0.01em; text-decoration: none; }
  .row a.name:hover { color: var(--blue); }
  .stack { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .meta { color: var(--secondary); font-size: 13px; }
  label { display: block; margin: 14px 0 6px; font-size: 13px; font-weight: 600; color: var(--secondary); }
  input, textarea {
    width: 100%; height: 44px; padding: 0 14px;
    border: 1px solid transparent; border-radius: 12px;
    background: var(--fill); color: var(--label);
    font: inherit;
  }
  textarea { height: auto; padding: 12px 14px; resize: vertical; }
  input:focus, textarea:focus { outline: none; background: white; border-color: var(--blue); box-shadow: 0 0 0 4px rgba(0, 113, 227, 0.18); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 18px; }
  button, .button {
    appearance: none; border: 0; cursor: pointer;
    height: 36px; padding: 0 16px; border-radius: 980px;
    background: var(--blue); color: white;
    font: 600 15px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
  }
  button:hover { background: var(--blue-pressed); }
  button.secondary, button.quiet {
    background: var(--fill); color: var(--label);
  }
  button.secondary:hover, button.quiet:hover { background: #dedee3; }
  button.secondary.danger, button.quiet.danger { background: #fff2f4; color: var(--red); }
  button.secondary.danger:hover, button.quiet.danger:hover { background: #ffe3e8; }
  button.block { width: 100%; height: 44px; border-radius: 12px; font-size: 17px; }
  .links { display: flex; flex-direction: column; gap: 8px; margin-top: 18px; font-size: 15px; }
  .error, .banner {
    margin: 0 0 16px; padding: 12px 14px; border-radius: 12px; font-size: 15px;
  }
  .error { background: #fff2f4; color: var(--red); }
  .banner { background: #e8f2fc; color: #04396c; }
  .pill {
    display: inline-flex; align-items: center; height: 24px; padding: 0 10px;
    border-radius: 980px; background: #fff4e5; color: var(--amber);
    font-size: 12px; font-weight: 600; letter-spacing: 0.01em; white-space: nowrap;
  }
  .pill.ready { background: #e9f8ee; color: var(--green); }
  .pill.neutral { background: var(--fill); color: var(--secondary); }
  .records-actions { margin: -8px 0 16px; }
  .records { table-layout: fixed; }
  .records th { display: table-cell; text-align: left; padding: 10px 12px; font-size: 13px; color: var(--secondary); }
  .records th:first-child { width: 58px; }
  .records th:nth-child(2) { width: 26%; }
  .records td { padding: 10px 12px; }
  .records .record { margin: 0; }
  .address-input { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
  .address-input input { width: min(10rem, 100%); }
  .address-input span { overflow-wrap: anywhere; }
  .domain-links { margin-bottom: 10px; }
  .domain-actions { margin-top: 22px; }
  .mailbox-settings h3 { margin-top: 0; }
  .domain-name { overflow-wrap: anywhere; }
  table { width: 100%; border-collapse: collapse; }
  th { display: none; }
  td { padding: 12px 18px; border-top: 1px solid var(--line); vertical-align: top; font-size: 14px; }
  tr:first-child td { border-top: 0; }
  td.kind { width: 72px; color: var(--tertiary); font-size: 12px; font-weight: 700; letter-spacing: 0.04em; }
  code, .mono {
    font: 13px/1.45 ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    word-break: break-all;
  }
  .record { color: var(--label); }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; }
  form.inline { display: inline; }
  .split { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .password-requirements { margin: 8px 0 0; padding-left: 1.2em; }
  ol.steps { margin: 8px 0 0; padding-left: 1.2em; color: var(--secondary); }
  ol.steps li { margin: 6px 0; }
  a.button { display: inline-flex; align-items: center; text-decoration: none; }
  a.button:hover { text-decoration: none; }
  .card + .card { margin-top: 12px; }
  .card h2 { margin-top: 0; }
  .card h3 { margin: 18px 0 0; font-size: 17px; letter-spacing: -0.01em; }
  .metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 0 0 8px; }
  .metric { background: var(--card); border-radius: 16px; box-shadow: var(--shadow); padding: 18px; }
  .metric span { display: block; color: var(--secondary); font-size: 13px; font-weight: 600; }
  .metric strong { display: block; margin-top: 6px; font-size: 26px; letter-spacing: -0.02em; }
  .metric p { margin: 4px 0 0; color: var(--secondary); font-size: 13px; }
  .metric.warn strong { color: var(--amber); }
  .metric.bad strong { color: var(--red); }
  details { margin-top: 14px; }
  summary { cursor: pointer; font-weight: 600; }
  .dns-methods { position: relative; margin-top: 20px; }
  .dns-method-choice { position: absolute; width: 1px; height: 1px; padding: 0; opacity: 0; }
  .dns-segments { display: flex; gap: 4px; padding: 4px; max-width: 320px; border-radius: 12px; background: var(--fill); }
  .dns-segments label {
    flex: 1; display: grid; place-items: center; margin: 0; min-height: 42px; border-radius: 8px;
    font-size: 14px; font-weight: 600; cursor: pointer; transition: background-color .16s ease, color .16s ease;
  }
  #dns-manual:checked ~ .dns-segments label[for="dns-manual"],
  #dns-api:checked ~ .dns-segments label[for="dns-api"] {
    background: var(--card); color: var(--label); box-shadow: 0 1px 5px rgb(0 0 0 / 11%);
  }
  #dns-manual:focus-visible ~ .dns-segments label[for="dns-manual"],
  #dns-api:focus-visible ~ .dns-segments label[for="dns-api"] { outline: 2px solid var(--blue); outline-offset: 1px; }
  .dns-methods .dns-panel { display: none; margin-top: 18px; }
  #dns-manual:checked ~ #dns-manual-panel, #dns-api:checked ~ #dns-api-panel { display: block; }
  .dns-activity {
    display: flex; align-items: flex-start; gap: 12px; padding: 14px; margin: 14px 0;
    border-radius: 12px; background: #f0f6ff;
  }
  .dns-activity, #dns-error { scroll-margin-top: 68px; }
  .dns-activity[hidden], .dns-activity progress[hidden], .dns-activity .dns-spinner[hidden] { display: none; }
  .dns-activity strong { display: block; font-size: 15px; }
  .dns-activity p { margin: 3px 0 0; }
  .dns-activity progress {
    appearance: none; display: block; width: min(100%, 250px); height: 6px; margin-top: 10px;
    border: 0; border-radius: 999px; overflow: hidden; background: #dce8f8; accent-color: var(--blue);
  }
  .dns-activity progress::-webkit-progress-bar { background: #dce8f8; }
  .dns-activity progress::-webkit-progress-value { background: var(--blue); transition: width .25s ease; }
  .dns-activity progress::-moz-progress-bar { background: var(--blue); }
  .dns-spinner {
    flex: 0 0 auto; width: 18px; height: 18px; margin-top: 2px; box-sizing: border-box;
    border: 2px solid #c1d8f6; border-top-color: var(--blue); border-radius: 50%; animation: dns-spin .75s linear infinite;
  }
  #dns-setup button:disabled { opacity: .65; cursor: wait; }
  @keyframes dns-spin { to { transform: rotate(1turn); } }
  @media (prefers-reduced-motion: reduce) {
    .dns-spinner { animation: none; }
    .dns-segments label { transition: none; }
    .dns-activity progress::-webkit-progress-value { transition: none; }
  }
  input.reason { width: 150px; height: 36px; margin-right: 8px; }
  @media (max-width: 640px) {
    main { width: min(100% - 28px, 760px); padding-top: 24px; }
    h1 { font-size: 28px; }
    .card { padding: 22px 18px; }
    .split { grid-template-columns: 1fr; }
    .metrics { grid-template-columns: 1fr 1fr; }
    .row { align-items: flex-start; flex-direction: column; }
  }
`;

const domainStyle = `
  .onboarding .narrow { width: min(100%, 540px); margin: 0 auto; }
  .onboarding .card > .group { border: 1px solid var(--border); border-radius: 12px; box-shadow: none; }
  .onboarding .group { box-shadow: none; }
  .onboarding .setup-content > details.card { margin-top: 16px; }
  .onboarding .address-input {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0;
    border: 1px solid var(--input-border); border-radius: 12px;
  }
  .onboarding .address-input input[type="text"] { min-width: 0; border: 0; }
  .onboarding .address-input:focus-within { border-color: var(--blue); outline: 2px solid #0066cc; outline-offset: 3px; }
  .onboarding .address-input input:focus-visible { outline: none; }
  .onboarding .address-input span {
    max-width: min(50vw, 18rem); padding: 4px 12px; border-left: 1px solid var(--border);
    color: var(--muted); font-size: 14px; overflow-wrap: anywhere;
  }
  .onboarding .split > div { min-width: 0; }
  .onboarding .dns-segments { max-width: 320px; padding: 4px; }
  .onboarding .dns-segments label { min-height: 40px; }
  .provider-note { padding: 12px 14px; border-radius: 12px; background: var(--canvas); margin-bottom: 18px; }
  .provider-note p { margin: 0; }
  .provider-note .meta { margin-top: 4px; overflow-wrap: anywhere; }
  .onboarding .provider-note.detected { background: #eef7f2; color: #226044; }
  .onboarding .provider-note.detected .meta { color: #3b6754; }
  .onboarding .status-ready { color: #226044; font-weight: 600; }
  .onboarding .dns-panel > form { margin-top: 16px; }
  .onboarding .records th:nth-child(2) { width: 29%; }
  #dns-records > .meta:last-child { margin-top: 14px; }
  @media (max-width: 640px) {
    .onboarding .records th, .onboarding .records td { padding: 8px 6px; }
    .onboarding .records th:first-child { width: 44px; }
    .onboarding .records code { font-size: 12px; }
    .onboarding .records .record { padding: 6px; }
  }
`;

function page(title: string, body: string, nav = "", theme?: "onboarding"): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>${css}${theme ? onboardingStyle + domainStyle : ""}</style>
</head>
<body${theme ? ' class="onboarding"' : ""}>
  ${theme ? onboardingHeader(nav ? "Manage domains" : "Account sign in", nav) : `<header class="nav"><a class="brand" href="/">Mtnmail</a><div>${nav}</div></header>`}
  <main${theme ? ' class="portal-main"' : ""}>${body}</main>
</body>
</html>`;
}

function signOut(csrf: string, action = "/logout"): string {
  return `<form method="post" action="${action}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="quiet" type="submit">Sign out</button></form>`;
}

export const passwordConfirmationInput = `<label>Confirm password <input name="passwordConfirmation" type="password" autocomplete="new-password" required></label>`;

export const passwordConfirmationScript = `<script>
  {
    const form = document.currentScript.closest("form");
    const password = form.elements.namedItem("password");
    const confirmation = form.elements.namedItem("passwordConfirmation");
    const validate = () => {
      confirmation.setCustomValidity(confirmation.value && confirmation.value !== password.value ? "Passwords must match." : "");
    };
    form.addEventListener("input", validate);
    form.addEventListener("change", validate);
    form.addEventListener("submit", (event) => {
      validate();
      if (!confirmation.reportValidity()) event.preventDefault();
    });
  }
</script>`;

export function guestPage(title: string, error: string, mode: "login" | "register"): string {
  const heading = mode === "login" ? "Admin sign in" : "Create an account";
  const other =
    mode === "login"
      ? `<a href="/users">Create an account</a>`
      : `<a href="/users">Account sign in</a>`;
  return page(
    title,
    `<section class="narrow">
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
      <div class="portal-heading"><h1>${heading}</h1><p>${mode === "login" ? "Sign in to manage your domains, mailboxes, and billing." : "Use an email address you already have."}</p></div>
      <div class="card">
        <form method="post" action="${mode === "login" ? "/login" : "/register"}">
          <label for="guest-email">Email</label>
          <input id="guest-email" name="email" type="email" autocomplete="username" required>
          <label for="guest-password">Password</label>
          <input id="guest-password" name="password" type="password" autocomplete="${mode === "login" ? "current-password" : "new-password"}" required>
          ${mode === "register" ? passwordConfirmationInput + passwordConfirmationScript : ""}
          <div class="actions"><button class="block" type="submit">${mode === "login" ? "Sign in" : "Create account"}</button></div>
        </form>
        <div class="links">${other}<a href="/mtnmail/">Open a mailbox</a></div>
      </div>
    </section>`,
    "",
    "onboarding",
  );
}

export function domainListPage(input: {
  email: string;
  csrf: string;
  domains: { id: string; name: string; state: string }[];
  banner: string | null;
  error: string;
}): string {
  const rows = input.domains
    .map((domain) => {
      const ready = domain.state === "verified";
      return `<div class="row">
        <a class="name" href="/domains/${domain.id}">${escapeHtml(domain.name)}</a>
        <span class="pill ${ready ? "ready" : ""}">${escapeHtml(ready ? "Verified" : "Verifying")}</span>
      </div>`;
    })
    .join("");
  return page(
    "Domains",
    `${input.banner ? `<p class="banner">${escapeHtml(input.banner)}</p>` : ""}
    ${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ""}
    <div class="portal-heading"><h1>Domains</h1><p>Signed in as ${escapeHtml(input.email)}</p></div>
    <div class="group">${rows || `<div class="row"><span class="meta">No domains yet.</span></div>`}</div>
    <div class="card">
      <h2 style="margin-top:0">Add a domain</h2>
      <form method="post" action="/domains">
        <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
        <label for="domain-name">Domain name</label>
        <input id="domain-name" name="name" type="text" placeholder="example.com" autocapitalize="none" spellcheck="false" required>
        <div class="actions"><button type="submit">Add domain</button></div>
      </form>
    </div>`,
    signOut(input.csrf),
    "onboarding",
  );
}

export function domainPage(input: {
  id: string;
  csrf: string;
  name: string;
  state: string;
  dnsVerified: boolean;
  mailboxPasswordPolicy?: StalwartPasswordPolicy;
  billingEnabled: boolean;
  billingTestMode?: boolean;
  observed: string;
  apiSelected?: boolean;
  records: DnsRecord[];
  devTools: boolean;
  mailboxes: { id: string; address: string; sender_name: string | null; api_access: string; today: number; week: number }[];
  revealedKey: string | null;
  error: string;
  createdAddress?: string;
  billingReady: boolean;
  billingReturn?: string;
  local?: string;
  senderName?: string;
  dns: { provider: DnsProviderName | null; nameservers: string[] } | null;
}): string {
  const verifying = input.state !== "verified";
  const billingPending = !verifying && !input.billingReady && input.billingReturn === "success";
  const stage = verifying ? "dns" : !input.billingReady ? "billing" : input.createdAddress ? "complete" : "mailbox";
  const boxes = input.mailboxes
    .map((box) => `<div class="row">
      <div class="stack">
        <strong class="domain-name">${escapeHtml(box.address)}</strong>
        ${box.sender_name ? `<span class="meta">${escapeHtml(box.sender_name)}</span>` : ""}
        <span class="meta">External sends used today ${box.today}/${EXTERNAL_PER_DAY} · This week ${box.week}/${EXTERNAL_PER_WEEK} · API ${escapeHtml(box.api_access)}</span>
      </div>
      <details class="mailbox-settings">
        <summary>Manage mailbox</summary>
        <div class="toolbar">
          <form class="inline" method="post" action="/mailboxes/${box.id}/api-keys"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><button type="submit">Create API key</button></form>
          <form class="inline" method="post" action="/mailboxes/${box.id}/api-access"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="access" value="${box.api_access === "locked" ? "allowed" : "locked"}"><button class="secondary" type="submit">${box.api_access === "locked" ? "Unlock API" : "Lock API"}</button></form>
          <form class="inline" method="post" action="/mailboxes/${box.id}/delete"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><button class="secondary danger" type="submit">Remove mailbox</button></form>
        </div>
        <form method="post" action="/mailboxes/${box.id}/password"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><label>New password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label><button class="secondary" type="submit">Reset password</button></form>
      </details>
    </div>`)
    .join("");
  const created = input.createdAddress
    ? `<section class="card" role="status"><h2>Mailbox created</h2><p><strong class="domain-name" id="created-address">${escapeHtml(input.createdAddress)}</strong> is ready. If you set it up for someone else, share this address and the password you chose securely.</p>
        <div class="actions"><a class="button" href="/mtnmail/">Open webmail</a><button class="secondary" type="button" data-copy="created-address">Copy address</button></div></section>`
    : "";
  const billingNotice = input.billingReturn === "canceled" ? "Checkout was canceled. You can start again below."
    : input.billingReturn === "error" ? "Could not open Checkout. Try again."
      : input.billingReturn === "success" && input.billingReady ? "Billing is ready. You can create a mailbox." : "";
  const passwordPolicy = input.mailboxPasswordPolicy;
  const passwordLengthHint = Math.max(8, passwordPolicy?.minBytes ?? 8);
  const mailboxForm = `<section class="card">
    <h2>${input.mailboxes.length ? "Add a mailbox" : "Create your first mailbox"}</h2>
    <p>Choose the address and password the mailbox user will use to sign in.</p>
    <form method="post" action="">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="action" value="mailbox">
      <label for="mailbox-name">Mailbox name</label>
      <div class="address-input"><input id="mailbox-name" name="local" type="text" value="${escapeHtml(input.local?.slice(0, 64) ?? "")}" placeholder="hello" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="mailbox-domain" required><span id="mailbox-domain">@${escapeHtml(input.name)}</span></div>
      <div class="split">
        <div>
          <label for="mailbox-password">Mailbox password</label>
          <input id="mailbox-password" name="password" type="password" autocomplete="new-password" minlength="8" aria-describedby="mailbox-hint" required>
          <ul id="mailbox-hint" class="meta password-requirements">
            <li>Use at least ${passwordLengthHint} characters.</li>
            ${passwordPolicy?.requiresStrength ? "<li>Choose a password that’s hard to guess. Try a few unrelated words and skip patterns like “qwerty.”</li>" : ""}
            <li>Type the same password in both boxes.</li>
          </ul>
        </div>
        <div>${passwordConfirmationInput}</div>
      </div>
      <label for="sender-name">Sender name <span class="meta">(optional)</span></label>
      <input id="sender-name" name="senderName" type="text" value="${escapeHtml(input.senderName?.slice(0, 100) ?? "")}" placeholder="Alex Morgan or Support" maxlength="100" aria-describedby="sender-name-hint">
      <p class="meta" id="sender-name-hint">Recipients see this name in their inbox. Leave it blank to use the email address.</p>
      <div class="actions"><button type="submit">Create mailbox</button></div>
      ${passwordConfirmationScript}
    </form>
  </section>`;
  const billing = billingPending
    ? `<section class="card" role="status"><h2>Confirming billing setup</h2><p>You can create a mailbox once Stripe confirms your trial. This page checks automatically.</p><a href="?billing=success">Check again</a></section>`
    : `<section class="card"><h2>Start your ${TRIAL_DAYS}-day trial</h2>
        <p>${input.billingTestMode
          ? "Use a Stripe test card in Checkout, then come back here to create your mailbox. No charges apply."
          : "Add a card in Checkout, then come back here to create your mailbox. After the trial, each mailbox costs $1 USD per month."}</p>
        <form method="post" action="/admin/checkout"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="domainId" value="${escapeHtml(input.id)}"><button type="submit">Continue to Checkout</button></form></section>`;
  const statusScript = billingPending
    ? `<script>
      async function checkBilling() {
        try {
          const response = await fetch(location.pathname + "/status?billing=1", {cache:"no-store"});
          if (response.ok && (await response.json()).billingReady) { location.reload(); return; }
        } catch {}
        setTimeout(checkBilling, 5000);
      }
      setTimeout(checkBilling, 5000);
      </script>`
    : "";
  const dnsSetup = input.dns ? domainDnsSetup({ ...input, ...input.dns })
    : `<section class="card"><h2>Set up DNS</h2>
        <p class="setup-loading" role="status" id="dns-detection"><span class="setup-spinner" aria-hidden="true"></span>Detecting your DNS provider…</p>
        <noscript><a href="?dns=1">Find my DNS setup options</a></noscript></section>`;
  return page(`${input.name} | MTNMail`, `
    <div class="portal-heading"><h1 class="domain-name">${escapeHtml(input.name)}</h1></div>
    ${verifying || !input.mailboxes.length || !input.billingReady || input.createdAddress ? setupProgress(stage, input.billingEnabled) : ""}
    <div class="setup-layout"><div class="setup-content">
    ${input.error ? `<p class="error" role="alert">${escapeHtml(input.error)}</p>` : ""}
    ${billingNotice ? `<p class="banner" role="status">${billingNotice}</p>` : ""}
    ${input.revealedKey ? `<p class="banner">Copy this API key now. You’ll only see it once.<br><span class="mono">${escapeHtml(input.revealedKey)}</span></p>` : ""}
    ${verifying ? `<div id="dns-setup">${dnsSetup}</div>` : `
      ${created}
      ${input.billingReady ? mailboxForm : billing}
      <details class="card"><summary>View DNS records</summary>${dnsRecordsTable(input.records, input.name)}</details>`
    }
    ${boxes ? `<h2>Mailboxes</h2><div class="group">${boxes}</div>` : ""}
    <details class="domain-actions">
      <summary>Domain settings</summary>
      <div class="toolbar actions">
        ${verifying ? "" : checkForm(input.csrf, "Recheck DNS")}
        <form method="post" action=""><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="action" value="remove"><button class="secondary danger" type="submit">Remove domain</button></form>
      </div>
    </details>
    ${input.devTools && verifying ? `<form class="actions" method="post" action=""><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="action" value="dev-publish"><button class="secondary" type="submit">Mark records published (dev)</button></form>` : ""}
    </div><aside class="setup-summary" aria-labelledby="domain-summary"><h2 id="domain-summary">Domain details</h2>
      <dl><div><dt>DNS</dt><dd${verifying ? "" : ' class="status-ready"'}>${verifying ? "Verification in progress" : "Domain verified"}</dd></div>
      ${input.billingEnabled ? `<div><dt>Billing</dt><dd>${verifying ? "Available after verification" : input.billingReady ? "Ready" : billingPending ? "Confirming payment setup" : "Setup required"}</dd></div>` : ""}
      <div><dt>Mailboxes</dt><dd>${input.mailboxes.length}</dd></div></dl>
    </aside></div>
    <script>
      document.addEventListener("click", async (event) => {
        const button = event.target.closest("[data-copy]");
        if (!button || button.dataset.copying === "true") return;
        button.dataset.copying = "true";
        const label = button.textContent;
        try {
          await navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent);
          button.textContent = "Copied";
        } catch {
          button.textContent = "Could not copy";
        }
        setTimeout(() => { button.textContent = label; delete button.dataset.copying; }, 2200);
      });
    </script>
    ${verifying ? dnsSetupScript : ""}
    ${statusScript}`,
    signOut(input.csrf),
    "onboarding",
  );
}

function dnsRecordsTable(records: DnsRecord[], name: string): string {
  const rows = records.map((record) => {
    const [priority, host] = record.value.split(" ", 2);
    const mx = record.type === "MX" && priority && host;
    return `<tr><td class="kind">${escapeHtml(record.type)}</td><td><code>${escapeHtml(relativeHost(record.host, name))}</code></td>
      <td><code class="record">${escapeHtml(mx ? host : record.value)}</code>${mx ? `<span class="meta">Priority ${escapeHtml(priority)}</span>` : ""}</td></tr>`;
  }).join("");
  const copyText = records.map((record) => `${record.type} ${record.host} ${record.value}`).join("\n");
  return `<div class="group"><table class="records"><thead><tr><th scope="col">Type</th><th scope="col">Name</th><th scope="col">Value</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div class="records-actions"><button class="secondary" type="button" data-copy="dns-records-text">Copy records</button></div>
    <pre id="dns-records-text" hidden>${escapeHtml(copyText)}</pre>`;
}

export function domainDnsSetup(input: {
  csrf: string; name: string; records: DnsRecord[]; provider: DnsProviderName | null;
  nameservers: string[]; observed: string; dnsVerified: boolean; apiSelected?: boolean;
}): string {
  const { csrf, provider, records, observed } = input;
  const guide = provider ? providerGuide(provider) : null;
  const nameservers = input.nameservers.join(", ");
  const manual = `<section id="dns-manual-panel" class="dns-panel" aria-label="Manual DNS setup">
    <p>${guide ? escapeHtml(guide.dnsSteps) : "Open your domain’s DNS settings."} Add these records, then select Verify DNS records. <code>@</code> means the domain itself.</p>
    <p class="meta">Edit any existing SPF or DMARC record. Replace your old MX records with the MX shown below.</p>
    ${guide ? `<p><a href="${guide.dnsUrl}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(guide.label)} DNS</a></p>` : ""}
    ${dnsRecordsTable(records, input.name)}
    ${checkForm(csrf, "Verify DNS records")}
  </section>`;
  const api = guide
    ? `<section id="dns-api-panel" class="dns-panel" aria-label="DNS setup with an API credential">
        <div id="dns-api-recheck"${input.apiSelected ? "" : " hidden"}>${checkForm(csrf, "Check verification now")}</div>
        <p>Mtnmail uses your API credential to publish the records at ${escapeHtml(guide.label)} and check them for you. We discard the credential after use.</p>
        ${guide.schemes.map((scheme) => credentialForm(csrf, guide.provider, scheme)).join("")}
        <details><summary>Get a ${escapeHtml(guide.label)} API credential</summary>
          <p>${escapeHtml(guide.passwordNote)}</p>
          <ol class="steps">${guide.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
          <p><a href="${guide.signInUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(guide.signInLabel)}</a> · <a href="${guide.docUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(guide.docLabel)}</a></p>
        </details>
      </section>`
    : "";
  const methods = guide ? `<div class="dns-methods" role="group" aria-label="DNS setup method">
    <input class="dns-method-choice" type="radio" id="dns-manual" name="dns-method" aria-controls="dns-manual-panel"${input.apiSelected ? "" : " checked"}>
    <input class="dns-method-choice" type="radio" id="dns-api" name="dns-method" aria-controls="dns-api-panel"${input.apiSelected ? " checked" : ""}>
    <div class="dns-segments"><label for="dns-manual">Manual</label><label for="dns-api">API</label></div>
    ${manual}
    ${api}
  </div>` : manual;
  return `<section class="card" id="dns-records" data-dns-ready="${Boolean(records.length)}">
    <h2>Set up DNS</h2>
    <div class="provider-note${guide ? " detected" : ""}"><p>${guide ? `DNS provider detected. You manage DNS at <strong>${escapeHtml(guide.label)}</strong>.`
      : "We couldn’t identify a supported DNS provider. You can add the records manually."}</p>
      ${nameservers ? `<p class="meta">Nameservers ${escapeHtml(nameservers)}</p>` : ""}</div>
    <p id="domain-observed" role="status">${escapeHtml(observed || (input.dnsVerified ? "DNS records verified. Checking email sending authentication…"
      : records.length ? "Choose how to add your records. We’ll check your DNS and verify your domain for email."
      : "Preparing your DNS records…"))}</p>
    <p id="dns-error" class="error" role="alert" hidden></p>
    <div id="dns-activity" class="dns-activity" role="status" hidden>
      <span class="dns-spinner" aria-hidden="true"></span>
      <div>
        <strong id="dns-activity-title"></strong>
        <p class="meta" id="dns-activity-detail"></p>
        <progress id="dns-activity-progress" aria-label="DNS publishing progress" hidden></progress>
      </div>
    </div>
    ${records.length ? `
      <p class="meta"><strong>Moving email from another provider?</strong> Changing MX directs new mail to Mtnmail. Messages can bounce until the matching mailboxes exist. Make the change when you can finish setup right away.</p>
      ${methods}
      ${guide ? "" : '<p class="meta">API setup is available for Name.com, Hostinger, and GoDaddy.</p>'}
      <details><summary>What we verify</summary>
        <ol class="steps">
          <li><strong>Public DNS.</strong> We check that your full checklist is visible, including the MX record for receiving mail and the records that prove you control the domain.</li>
          <li><strong>Email sending authentication.</strong> Once DNS matches, we ask our sending service to authenticate your domain and check that it confirms your sending setup.</li>
        </ol>
        <p class="meta">Once you start verification, we retry automatically. You can close this page and come back later.</p>
      </details>
    ` : checkForm(csrf, "Check again")}
  </section>`;
}

const dnsSetupScript = `<script>
  const setup = document.getElementById("dns-setup");
  const domainPath = location.pathname;
  let submitting = false;
  let loading = false;
  let pollTimer;
  let pollVersion = 0;

  function showActivity(title, detail, progress, busy = true) {
    const activity = document.getElementById("dns-activity");
    if (!activity) return;
    const titleLine = document.getElementById("dns-activity-title");
    const detailLine = document.getElementById("dns-activity-detail");
    const bar = document.getElementById("dns-activity-progress");
    if (titleLine.textContent !== title) titleLine.textContent = title;
    if (detailLine.textContent !== detail) detailLine.textContent = detail;
    activity.querySelector(".dns-spinner").hidden = !busy;
    bar.hidden = !progress;
    if (progress) {
      bar.max = progress.total;
      bar.value = progress.completed;
    }
    activity.hidden = false;
  }

  function showUpdateStage(progress) {
    switch (progress.stage) {
      case "publishing":
        showActivity("Publishing DNS records", progress.completed + " of " + progress.total + " DNS updates applied.", progress);
        break;
      case "checking":
        showActivity("Checking public DNS", "Your DNS provider accepted the updates. We’re checking that all the records match.");
        break;
      case "verifying":
        showActivity("Authenticating email sending", "Your DNS records match. Our sending service is checking your domain.");
        break;
      default:
        showActivity("Connecting to your DNS provider", "We’re checking your credential and reading the existing records.");
    }
  }

  function lockDnsActions(locked) {
    setup.querySelectorAll('form button[type="submit"]').forEach((button) => { button.disabled = locked; });
  }

  async function loadDnsSetup() {
    if (loading) return;
    loading = true;
    try {
      const response = await fetch(domainPath + "/dns-setup", { cache: "no-store" });
      if (!response.ok || response.redirected) throw new Error();
      setup.innerHTML = await response.text();
    } catch {
      const status = document.getElementById("dns-detection");
      if (status) {
        status.textContent = "Couldn’t load the DNS setup options. ";
        const retry = document.createElement("a");
        retry.href = "?dns=1";
        retry.textContent = "Try again";
        status.append(retry);
      }
    } finally {
      loading = false;
    }
  }

  function showDnsStatus(status) {
    if (status.state === "verified") {
      location.reload();
      return;
    }
    if (status.dnsRecordsReady && setup.querySelector('[data-dns-ready="false"]')) {
      void loadDnsSetup();
      return;
    }
    const statusLine = document.getElementById("domain-observed");
    const errorLine = document.getElementById("dns-error");
    if (!statusLine) return;
    const recheck = document.getElementById("dns-api-recheck");
    if (recheck) recheck.hidden = !status.dnsApiPublished;
    lockDnsActions(submitting || Boolean(status.dnsUpdate));
    if (status.dnsUpdate) {
      showUpdateStage(status.dnsUpdate);
      return;
    }
    if (submitting || !errorLine.hidden) return;
    if (status.dnsVerified) {
      showActivity("Waiting for sending authentication", "You can leave this page. We’ll keep checking in the background.", null, false);
    } else if (status.dnsApiPublished) {
      showActivity("Waiting for public DNS", "Your provider accepted the updates. We’ll keep checking in the background.", null, false);
    } else {
      document.getElementById("dns-activity").hidden = true;
    }
    if (status.observed && statusLine.textContent !== status.observed) statusLine.textContent = status.observed;
  }

  setup.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) return;
    submitting = true;
    const form = event.target;
    const data = new FormData(form);
    const byApi = data.get("action") !== "recheck";
    const statusLine = document.getElementById("domain-observed");
    const errorLine = document.getElementById("dns-error");
    errorLine.hidden = true;
    lockDnsActions(true);
    form.setAttribute("aria-busy", "true");
    if (byApi) showUpdateStage({ stage: "connecting" });
    else showActivity("Checking verification", "We’ll check your public DNS and confirm your domain can send email.");
    document.getElementById("dns-activity").scrollIntoView({ block: "center" });
    pollVersion++;
    scheduleStatus(300);
    try {
      const response = await fetch(domainPath, {
        method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams(data),
      });
      const status = await response.json();
      if (!response.ok) throw new Error(status.error || "DNS verification could not finish.");
      submitting = false;
      showDnsStatus(status);
    } catch (error) {
      document.getElementById("dns-activity").hidden = true;
      statusLine.textContent = byApi ? "DNS setup needs your attention." : "DNS verification couldn’t finish.";
      errorLine.textContent = error.message || "Try again in a moment.";
      errorLine.hidden = false;
      errorLine.scrollIntoView({ block: "center" });
    } finally {
      form.querySelectorAll('input[type="password"]').forEach((field) => { field.value = ""; });
      form.removeAttribute("aria-busy");
      submitting = false;
      lockDnsActions(false);
      pollVersion++;
      scheduleStatus(1000);
    }
  });

  function scheduleStatus(delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(refreshDnsStatus, delay);
  }

  async function refreshDnsStatus() {
    const version = ++pollVersion;
    let active = submitting;
    try {
      const response = await fetch(domainPath + "/status", { cache: "no-store" });
      if (response.ok) {
        const status = await response.json();
        if (version !== pollVersion) return;
        active = active || Boolean(status.dnsUpdate);
        showDnsStatus(status);
      }
    } catch {}
    if (version === pollVersion) scheduleStatus(active ? 900 : 5000);
  }
  if (document.getElementById("dns-detection")) void loadDnsSetup().then(() => scheduleStatus(0));
  else scheduleStatus(0);
</script>`;

function checkForm(csrf: string, label: string): string {
  return `<form method="post" action=""><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="recheck"><button ${label === "Recheck DNS" ? 'class="secondary"' : ""} type="submit">${label}</button></form>`;
}

function credentialForm(csrf: string, provider: DnsProviderName, scheme: CredentialScheme): string {
  const fields = scheme.fields
    .map((field) => `<label>${escapeHtml(field.label)}<input name="${field.name}" type="${field.secret ? "password" : "text"}" autocomplete="off" required></label>`)
    .join("");
  return `<form method="post" action=""><h3>${escapeHtml(scheme.title)}</h3><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="${scheme.action}"><input type="hidden" name="provider" value="${provider}">${fields}<div class="actions"><button type="submit">Update DNS and verify</button></div></form>`;
}

export function mailLoginPage(error: string, address = ""): string {
  return page(
    "Sign in to your mailbox | Mtnmail",
    `<section class="narrow">
      <div class="card">
        <h1>Sign in to your mailbox</h1>
        <p class="lede">Use your full mailbox address and the password set for it.</p>
        ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
        <form method="post" action="/mail/login">
          <label for="address">Mailbox address</label><input id="address" name="address" type="email" value="${escapeHtml(address)}" placeholder="hello@example.com" autocomplete="username" required>
          <label for="password">Mailbox password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
          <div class="actions"><button class="block" type="submit">Sign in</button></div>
        </form>
        <div class="links"><span>Need a new mailbox password? Ask your domain admin.</span><a href="/users">Sign in to manage domains</a></div>
      </div>
    </section>`,
  );
}

export function mailHomePage(input: {
  address: string;
  csrf: string;
  today: number;
  week: number;
  error: string;
  notice: string;
  revealedKey: string | null;
  mcpUrl: string;
  inbox: { from_address: string; subject: string; body_text: string }[];
  sent: { recipients: string; subject: string }[];
  events: { title: string; starts_at: Date }[];
}): string {
  const inbox = input.inbox
    .map(
      (item) => `<div class="row"><div class="stack"><strong>${escapeHtml(item.subject)}</strong><span class="meta">${escapeHtml(item.from_address)}</span><span>${escapeHtml(item.body_text)}</span></div></div>`,
    )
    .join("");
  const sent = input.sent
    .map((item) => `<div class="row"><div class="stack"><strong>${escapeHtml(item.subject)}</strong><span class="meta">To ${escapeHtml(item.recipients)}</span></div></div>`)
    .join("");
  const events = input.events
    .map((item) => `<div class="row"><div class="stack"><strong>${escapeHtml(item.title)}</strong><span class="meta">${escapeHtml(item.starts_at.toISOString().slice(0, 16).replace("T", " "))} UTC</span></div></div>`)
    .join("");
  return page(
    input.address,
    `${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ""}
    ${input.notice ? `<p class="banner">${escapeHtml(input.notice)}</p>` : ""}
    <p class="eyebrow">Mailbox</p>
    <h1>${escapeHtml(input.address)}</h1>
    <p class="lede">Signed in as ${escapeHtml(input.address)}. Outbound mail goes through the local gate and counts against this allowance.</p>
    <div class="group">
      <div class="row"><span>Today</span><strong>${input.today} of ${EXTERNAL_PER_DAY}</strong></div>
      <div class="row"><span>This week</span><strong>${input.week} of ${EXTERNAL_PER_WEEK}</strong></div>
    </div>
    <h2>Inbox</h2>
    <div class="group">${inbox || `<div class="row"><span class="meta">No mail yet.</span></div>`}</div>
    <h2>Sent</h2>
    <div class="group">${sent || `<div class="row"><span class="meta">Nothing sent from this page yet.</span></div>`}</div>
    <h2>Calendar</h2>
    <div class="group">${events || `<div class="row"><span class="meta">No upcoming events.</span></div>`}</div>
    <div class="card">
      <form method="post" action="/mail/events">
        <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
        <label>Event</label><input name="title" placeholder="Standup" required>
        <div class="split">
          <div><label>Starts</label><input name="starts" type="datetime-local" required></div>
          <div><label>Ends</label><input name="ends" type="datetime-local" required></div>
        </div>
        <div class="actions"><button type="submit">Add event</button></div>
      </form>
    </div>
    <div class="card">
      <form method="post" action="/mail/send">
        <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
        <label>To</label><input name="to" placeholder="person@example.com" required>
        <label>Subject</label><input name="subject" required>
        <label>Message</label><textarea name="text" rows="6" required></textarea>
        <div class="actions"><button type="submit">Send</button></div>
      </form>
    </div>
    ${
      input.revealedKey
        ? `<p class="banner">Copy this API key now.<br><span class="mono">${escapeHtml(input.revealedKey)}</span></p>`
        : ""
    }
    <p class="quiet">Agent server ${escapeHtml(input.mcpUrl)}. Send the address and an API key. The mailbox password is not accepted there.</p>
    <div class="actions">
      <form method="post" action="/mail/api-keys"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><button type="submit">Create API key</button></form>
    </div>`,
    signOut(input.csrf, "/mail/logout"),
  );
}

export function superPage(input: {
  error: string;
  signedIn: boolean;
  csrf: string;
  circuitOpen: boolean;
  tight: boolean;
  used: string;
  total: string;
  full: boolean;
  ceiling: string;
  webhookPath: string;
  verifyingDomains: number;
  admins: { id: string; email: string; status: string; domains: number; mailboxes: number; created_at: Date }[];
  events: { event_type: string; sender: string | null; created_at: Date }[];
  audit: { actor: string; action: string; object_id: string | null; detail: string; created_at: Date }[];
}): string {
  if (!input.signedIn) {
    return page(
      "Superadmin",
      `<section class="narrow">${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ""}
        <div class="card">
          <p class="eyebrow">Local only</p>
          <h1>Superadmin</h1>
          <p class="lede">This portal controls signup, the send circuit, Brevo limits, and account suspension. The agent API on this machine can do the same with a bearer token.</p>
          <form method="post" action="/login"><label>Password</label><input type="password" name="password" required><div class="actions"><button class="block" type="submit">Sign in</button></div></form>
        </div>
      </section>`,
    );
  }
  const formatTime = (value: Date) => `${value.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const active = input.admins.filter((admin) => admin.status === "active").length;
  const suspended = input.admins.filter((admin) => admin.status === "suspended").length;
  const accountRows = input.admins
    .map(
      (admin) => `<div class="row">
        <div class="stack"><strong>${escapeHtml(admin.email)}</strong><span class="meta">${admin.domains} domains · ${admin.mailboxes} addresses · joined ${formatTime(admin.created_at)}</span></div>
        <div class="toolbar">
          <span class="pill ${admin.status === "active" ? "ready" : ""}">${escapeHtml(admin.status)}</span>
          <form class="inline" method="post" action="/admins/${admin.id}"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="status" value="${admin.status === "active" ? "suspended" : "active"}"><input class="reason" name="reason" placeholder="Reason" autocomplete="off"><button class="secondary" type="submit">${admin.status === "active" ? "Suspend" : "Restore"}</button></form>
          <form class="inline" method="post" action="/admins/${admin.id}/delete" onsubmit="return confirm('Delete this account, its domains, addresses, mail, billing, and sign-in identity? The email and domain can then be registered again.');"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input class="reason" name="reason" placeholder="Reason" required autocomplete="off"><button class="secondary danger" type="submit">Delete</button></form>
        </div>
      </div>`,
    )
    .join("");
  const events = input.events
    .map((event) => `<div class="row"><div class="stack"><strong>${escapeHtml(event.event_type)}</strong><span class="meta">${escapeHtml(event.sender ?? "unknown sender")} · ${formatTime(event.created_at)}</span></div></div>`)
    .join("");
  const audit = input.audit
    .map((entry) => `<div class="row"><div class="stack"><strong>${escapeHtml(entry.action)}</strong><span class="meta">${escapeHtml(entry.actor)}${entry.object_id ? ` · ${escapeHtml(entry.object_id)}` : ""}${entry.detail ? ` · ${escapeHtml(entry.detail)}` : ""} · ${formatTime(entry.created_at)}</span></div></div>`)
    .join("");
  const ceilingValue = input.ceiling === "not set" ? "" : escapeHtml(input.ceiling);
  return page(
    "Superadmin",
    `<p class="eyebrow">System</p>
    <h1>Mtnmail operations</h1>
    <p class="lede">Capacity, outbound controls, accounts, and recent abuse or admin activity.</p>
    ${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ""}
    <div class="metrics">
      <div class="metric ${input.circuitOpen ? "bad" : input.full || input.tight ? "warn" : ""}"><span>Sending</span><strong>${input.circuitOpen ? "Paused" : "Open"}</strong><p>${input.circuitOpen ? "Circuit breaker is open" : input.full ? "New addresses paused" : input.tight ? "Close to disk capacity" : "Outbound controls are live"}</p></div>
      <div class="metric"><span>Disk used</span><strong>${escapeHtml(input.used)} of ${escapeHtml(input.total)}</strong><p>Mailbox storage</p></div>
      <div class="metric"><span>Accounts</span><strong>${input.admins.length}</strong><p>${active} active · ${suspended} suspended · ${input.verifyingDomains} domains verifying</p></div>
      <div class="metric"><span>Brevo ceiling</span><strong>${escapeHtml(input.ceiling)}</strong><p>Platform send cap is 70%</p></div>
    </div>
    <div class="card">
      <h2>Sending controls</h2>
      <p><span class="pill ${input.circuitOpen ? "" : "ready"}">Circuit ${input.circuitOpen ? "open" : "closed"}</span> <span class="meta">Open pauses outbound mail without deleting queued work.</span></p>
      <form method="post" action="/circuit"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="open" value="${input.circuitOpen ? "0" : "1"}"><button type="submit">${input.circuitOpen ? "Close circuit" : "Open circuit"}</button></form>
      <form method="post" action="/ceiling"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><label>Brevo account daily ceiling</label><input name="ceiling" inputmode="numeric" value="${ceilingValue}" placeholder="1000" required><div class="actions"><button type="submit">Save ceiling</button></div><p class="quiet">Public signup stays closed until this number is saved. The platform send cap is 70 percent of it.</p></form>
      <details><summary>Brevo webhook path</summary><p class="mono">${escapeHtml(input.webhookPath)}</p><p class="quiet">Brevo posts send events to this path. Requests without the secret are rejected.</p></details>
    </div>
    <h2>Accounts</h2>
    <p class="lede">Suspending an account pauses its outbound mail. The reason is written to the audit log.</p>
    <div class="group">${accountRows || `<div class="row"><span class="meta">No accounts.</span></div>`}</div>
    <h2>Recent Brevo events</h2>
    <div class="group">${events || `<div class="row"><span class="meta">None</span></div>`}</div>
    <h2>Recent admin actions</h2>
    <div class="group">${audit || `<div class="row"><span class="meta">None</span></div>`}</div>`,
    signOut(input.csrf, "/logout"),
  );
}
