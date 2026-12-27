import { EXTERNAL_PER_DAY, EXTERNAL_PER_WEEK, TRIAL_DAYS, type StalwartPasswordPolicy } from "./config.js";
import { providerGuide, type CredentialScheme } from "./dns-guide.js";
import { relativeHost, type DnsProviderName } from "./dns-provider.js";
import { brandLinks, formFeedback, onboardingHeader, onboardingStyle, portalHeader, setupProgress } from "./onboarding.js";
import type { DnsRecord } from "./records.js";
import type { DashboardAdmin, PromoCodeView } from "./service.js";
import { superadminStyle } from "./superadmin-style.js";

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
  .password-requirements { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 3px; }
  .password-requirements li { display: flex; align-items: baseline; gap: 8px; }
  .password-check-icon { flex: 0 0 1em; text-align: center; }
  .password-check-icon::before { content: "○"; }
  .password-requirements [data-check-state="pass"] { color: var(--positive, var(--green)); }
  .password-requirements [data-check-state="pass"] .password-check-icon::before { content: "✓"; }
  .password-requirements [data-check-state="error"] { color: var(--red); }
  .password-requirements [data-check-state="error"] .password-check-icon::before { content: "!"; font-weight: 700; }
  .mailbox-passwords { display: grid; gap: 14px; }
  ol.steps { margin: 8px 0 0; padding-left: 1.2em; color: var(--secondary); }
  ol.steps li { margin: 6px 0; }
  a.button { display: inline-flex; align-items: center; text-decoration: none; }
  a.button:hover { text-decoration: none; }
  .card + .card { margin-top: 12px; }
  .card h2 { margin-top: 0; }
  .card h3 { margin: 18px 0 0; font-size: 17px; letter-spacing: -0.01em; }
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
  .dns-activity[hidden], .dns-activity progress[hidden] { display: none; }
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
  @media (max-width: 640px) {
    main { width: min(100% - 28px, 760px); padding-top: 24px; }
    h1 { font-size: 28px; }
    .card { padding: 22px 18px; }
    .split { grid-template-columns: 1fr; }
    .row { align-items: flex-start; flex-direction: column; }
  }
`;

const domainStyle = `
  .onboarding .narrow { width: min(100%, 540px); margin: 0 auto; }
  .onboarding .card > .group { border: 1px solid var(--border); border-radius: 12px; box-shadow: none; }
  .onboarding .group { box-shadow: none; }
  .onboarding .setup-content > details.card, .onboarding .setup-content > .mailbox-list { margin-top: 14px; }
  .onboarding .mailbox-list:first-child { margin-top: 0; }
  .mailbox-list .row { padding: 13px 0; }
  .mailbox-list .row:has(details[open]) { align-items: flex-start; flex-direction: column; }
  .onboarding .mailbox-settings { margin: 0; }
  .onboarding .mailbox-settings[open] { width: 100%; }
  .onboarding .mailbox-settings summary { color: var(--blue); font-size: 14px; }
  .onboarding .mailbox-settings form button { margin-top: 6px; }
  .onboarding .success-card { border-color: #c5d8c5; background: #f9fcf7; }
  .success-card .domain-name { display: block; font-size: clamp(21px, 4vw, 30px); letter-spacing: -.03em; }
  .onboarding .domain-actions { color: var(--muted); }
  .onboarding .address-input {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0;
    border: 1px solid var(--input-border); border-radius: 12px;
  }
  .onboarding .address-input input[type="text"] { min-width: 0; border: 0; }
  .onboarding .address-input:focus-within { border-color: var(--blue); outline: 2px solid var(--blue); outline-offset: 3px; }
  .onboarding .address-input input:focus-visible { outline: none; }
  .onboarding .address-input span {
    max-width: min(50vw, 18rem); padding: 4px 12px; border-left: 1px solid var(--border);
    color: var(--muted); font-size: 14px; overflow-wrap: anywhere;
  }
  .onboarding .split > div { min-width: 0; }
  .onboarding .dns-segments { max-width: 350px; padding: 4px; }
  .onboarding .dns-segments label { min-height: 40px; text-align: center; }
  .provider-note { padding: 11px 13px; border-radius: 9px; background: var(--canvas); margin-bottom: 16px; }
  .provider-note p { margin: 0; }
  .provider-note .meta { margin-top: 4px; overflow-wrap: anywhere; }
  .onboarding .status-ready { color: var(--positive); font-weight: 650; }
  .onboarding .dns-panel form { margin-top: 16px; }
  .onboarding .dns-activity { background: var(--tint); }
  .onboarding .dns-spinner { border-color: #c8d8ca; border-top-color: var(--blue); }
  .onboarding .dns-activity progress, .onboarding .dns-activity progress::-webkit-progress-bar { background: #d3e1d3; }
  .onboarding .dns-methods:has(#dns-api:checked) ~ .dns-manual-action { display: none; }
  .onboarding .records { margin-bottom: 0; }
  .onboarding .records th:nth-child(2) { width: 29%; }
  .onboarding .records [data-record-check] { width: 80px; font-size: 12px; color: var(--muted); }
  .onboarding .records th:last-child:nth-child(4) { width: 80px; }
  .onboarding .records [data-verified] { color: var(--positive); font-weight: 650; }
  .onboarding .dns-record-value { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 6px 8px; }
  .onboarding .dns-record-value code { flex: 1 1 125px; min-width: 0; }
  .onboarding .dns-long-value { flex: 1 1 125px; min-width: 0; margin: 0; font-size: 13px; }
  .onboarding .dns-long-value summary { padding: 6px 0; }
  .onboarding .dns-record-value button { padding: 4px 8px; min-height: 32px; border: 0; font-size: 12px; }
  .onboarding .records-actions { margin: 12px 0 0; }
  .onboarding .send-limit { margin: 14px 0 0; }
  #dns-records .group { margin-bottom: 0; }
  @media (max-width: 640px) {
    .onboarding .records thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .onboarding :is(.records, .records tbody) { display: block; }
    .onboarding .records tr { display: grid; grid-template-columns: 37px minmax(0, 1fr) auto; gap: 4px 10px; padding: 9px; }
    .onboarding .records tr + tr { border-top: 1px solid var(--border); }
    .onboarding .records td { width: auto; padding: 0; border: 0; }
    .onboarding .records .record-value { grid-column: 1 / -1; grid-row: 2; }
    .onboarding .records [data-record-check] { grid-column: 3; grid-row: 1; width: auto; }
    .onboarding .records code { font-size: 12px; }
    .onboarding .records .record { padding: 6px; }
  }
`;

function page(title: string, body: string, nav = "", theme?: "onboarding" | "superadmin"): string {
  const brandedHeader = theme === "superadmin" ? portalHeader(nav) : onboardingHeader(nav ? "" : "Account sign in", nav);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  ${brandLinks}
  <style>${css}${theme ? onboardingStyle + (theme === "superadmin" ? superadminStyle : domainStyle) : ""}</style>
</head>
<body${theme ? ` class="onboarding${theme === "superadmin" ? " superadmin" : ""}"` : ""}>
  ${theme ? brandedHeader : `<header class="nav"><a class="brand" href="/">MTNMail</a><div>${nav}</div></header>`}
  <main${theme ? ' class="portal-main"' : ""}>${body}</main>${theme ? formFeedback : ""}
</body>
</html>`;
}

function signOut(csrf: string, action = "/logout"): string {
  return `<form method="post" action="${action}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="quiet" type="submit">Sign out</button></form>`;
}

export const passwordConfirmationInput = `<label>Confirm password <span class="meta">(required)</span><input name="passwordConfirmation" type="password" autocomplete="new-password" required></label>`;

export function passwordEye(id: string, label: string): string {
  return `<button class="password-eye" type="button" aria-label="Show ${label}" aria-controls="${id}" aria-pressed="false" hidden>
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path class="eye-open" d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z"/><circle class="eye-open" cx="12" cy="12" r="2.5"/>
      <path class="eye-closed" d="M3 3l18 18M10 6.2a11 11 0 0 1 2-.2c6.4 0 10 6 10 6a16 16 0 0 1-3 3.4M6.2 7.8A18 18 0 0 0 2 12s3.6 6 10 6a11 11 0 0 0 4.1-.8"/>
    </svg></button>`;
}

export const passwordConfirmationScript = `<script>
  {
    const form = document.currentScript.closest("form");
    const password = form.elements.namedItem("password");
    const confirmation = form.elements.namedItem("passwordConfirmation");
    [password, confirmation].filter(Boolean).forEach((field) => {
      const icon = field.parentElement.querySelector(".password-eye");
      if (icon) {
        icon.hidden = false;
        icon.addEventListener("click", () => {
          const visible = field.type === "password";
          field.type = visible ? "text" : "password";
          icon.setAttribute("aria-pressed", String(visible));
        });
        return;
      }
      if (!confirmation) return;
      const toggle = document.createElement("button");
      const label = field === confirmation ? "confirmation" : "password";
      toggle.type = "button";
      toggle.className = "secondary";
      toggle.textContent = "Show " + label;
      toggle.addEventListener("click", () => {
        field.type = field.type === "password" ? "text" : "password";
        toggle.textContent = (field.type === "password" ? "Show " : "Hide ") + label;
      });
      (field.closest("label") || field).after(toggle);
    });
    if (confirmation) {
      const check = form.querySelector("[data-password-match]");
      const feedback = check?.querySelector(".password-check-text") ?? document.createElement("p");
      if (!check) {
        feedback.className = "meta password-feedback";
        feedback.id = "match-" + confirmation.name;
        feedback.setAttribute("aria-live", "polite");
        (confirmation.closest("label") || confirmation).after(feedback);
      }
      confirmation.setAttribute("aria-describedby", feedback.id);
      const mailbox = form.elements.namedItem("local");
      const username = form.elements.namedItem("username");
      const validate = () => {
        const mismatch = confirmation.value && confirmation.value !== password.value;
        confirmation.setCustomValidity(mismatch ? "Passwords must match." : "");
        const message = confirmation.value ? (mismatch ? "Passwords must match." : "Passwords match.") : check ? "Confirm your password" : "";
        if (feedback.textContent !== message) feedback.textContent = message;
        if (check) check.dataset.checkState = confirmation.value ? (mismatch ? "error" : "pass") : "";
        else feedback.toggleAttribute("data-invalid", Boolean(mismatch));
        if (mailbox && username) username.value = mailbox.value.trim().toLowerCase() + username.dataset.domain;
      };
      validate();
      form.addEventListener("input", validate);
      form.addEventListener("change", validate);
      form.addEventListener("submit", (event) => {
        validate();
        if (!confirmation.reportValidity()) event.preventDefault();
      });
    }
  }
</script>`;

const mailboxPasswordScript = `<script>
  {
    const form = document.currentScript.closest("form");
    const password = form.elements.namedItem("password");
    const checks = form.querySelector(".password-requirements");
    const length = checks.querySelector("[data-password-length]");
    const strength = checks.querySelector("[data-password-strength]");
    const minBytes = Number(checks.dataset.minBytes);
    const maxBytes = Number(checks.dataset.maxBytes || Infinity);
    const minStrength = Number(checks.dataset.minStrength);
    const minimum = length.querySelector(".password-check-text").textContent;
    const encoder = new TextEncoder();
    let worker;
    let timer;
    let revision = 0;
    let unavailable = false;

    const show = (check, state, message) => {
      check.dataset.checkState = state;
      const label = check.querySelector(".password-check-text");
      if (label.textContent !== message) label.textContent = message;
    };
    const fallback = () => {
      unavailable = true;
      show(strength, "", "Strength is checked when you create the mailbox");
    };
    const checkStrength = (candidate, current) => {
      if (unavailable) return;
      try {
        if (!worker) {
          worker = new Worker("/assets/mailbox-password-worker.js");
          worker.addEventListener("error", fallback);
          worker.addEventListener("message", ({ data }) => {
            if (data.revision !== revision) return;
            if (data.unavailable) {
              fallback();
              return;
            }
            const strong = data.score >= minStrength;
            show(strength, strong ? "pass" : "error", strong ? "Password is strong enough" : "Too easy to guess");
          });
        }
        show(strength, "", "Checking strength…");
        worker.postMessage({ password: candidate, revision: current });
      } catch {
        fallback();
      }
    };
    const checkPassword = () => {
      const candidate = password.value;
      const bytes = encoder.encode(candidate).length;
      const current = ++revision;
      clearTimeout(timer);
      const longEnough = candidate.length >= password.minLength && bytes >= minBytes;
      const tooLong = bytes > maxBytes;
      if (tooLong) show(length, "error", "Too long. Try a shorter password");
      else if (longEnough) show(length, "pass", "Length meets the requirement");
      else show(length, "", minimum);
      if (!strength || unavailable) return;
      show(strength, "", "Use a password that’s hard to guess");
      if (longEnough && !tooLong) timer = setTimeout(() => checkStrength(candidate, current), 220);
    };
    password.addEventListener("input", checkPassword);
    checkPassword();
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
  dnsStarted?: boolean;
  recordChecks?: boolean[];
  mailboxPasswordPolicy?: StalwartPasswordPolicy;
  billingEnabled: boolean;
  billingTestMode?: boolean;
  observed: string;
  apiSelected?: boolean;
  records: DnsRecord[];
  devTools: boolean;
  mailboxes: { id: string; address: string; sender_name: string | null; api_access: string; today: number; week: number; promo_applied?: boolean }[];
  revealedKey: string | null;
  error: string;
  createdAddress?: string;
  billingReady: boolean;
  promoGrant?: string;
  billingReturn?: string;
  local?: string;
  senderName?: string;
  dns: { provider: DnsProviderName | null; nameservers: string[]; dnsEgressIp?: string } | null;
}): string {
  const verifying = input.state !== "verified";
  const promoStep = input.billingReturn === "promo" || (input.billingReturn === "promo-ready" && !input.promoGrant);
  const mailboxReady = !verifying && !promoStep && (input.billingReady || Boolean(input.promoGrant));
  const billingPending = !verifying && !input.billingReady && input.billingReturn === "success";
  const promoCreated = input.mailboxes.some((mailbox) => mailbox.address === input.createdAddress && mailbox.promo_applied);
  const stage = verifying ? "dns" : mailboxReady ? "mailbox" : "billing";
  const mailboxTitle = input.mailboxes.length ? "Add mailbox" : "Create your first mailbox";
  const heading = input.state === "removing" ? "Removing domain" : verifying ? "Connect your domain"
    : input.createdAddress ? "Mailbox created" : mailboxReady && !input.mailboxes.length ? mailboxTitle
      : promoStep ? "Use a promo code" : billingPending ? "Confirming billing setup" : !mailboxReady ? "Set up billing" : input.name;
  const boxes = input.mailboxes
    .map((box) => `<div class="row">
      <div class="stack">
        <strong class="domain-name">${escapeHtml(box.address)}</strong>
        ${box.sender_name ? `<span class="meta">${escapeHtml(box.sender_name)}</span>` : ""}
        ${box.promo_applied ? '<span class="meta">Covered by a promo code</span>' : ""}
      </div>
      <details class="mailbox-settings" id="manage-${box.id}">
        <summary>Manage mailbox</summary>
        <p class="meta">External sends today ${box.today}/${EXTERNAL_PER_DAY} · This week ${box.week}/${EXTERNAL_PER_WEEK} · API ${escapeHtml(box.api_access)}</p>
        <p class="meta"><a href="/agents">AI agent setup guide</a></p>
        <div class="toolbar">
          <form class="inline" method="post" action="/mailboxes/${box.id}/api-keys"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><button class="secondary" type="submit">Create API key</button></form>
          <form class="inline" method="post" action="/mailboxes/${box.id}/api-access"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="access" value="${box.api_access === "locked" ? "allowed" : "locked"}"><button class="secondary" type="submit">${box.api_access === "locked" ? "Unlock API" : "Lock API"}</button></form>
          <form class="inline" method="post" action="/mailboxes/${box.id}/delete" data-confirm="Remove ${escapeHtml(box.address)}? The mailbox user will lose access."><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><button class="secondary danger" type="submit">Remove mailbox</button></form>
        </div>
        <form method="post" action="/mailboxes/${box.id}/password"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input class="visually-hidden" type="text" name="username" autocomplete="username" aria-label="Mailbox address" tabindex="-1" value="${escapeHtml(box.address)}" readonly><label>New password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label><button class="secondary" type="submit">Reset password</button></form>
      </details>
    </div>`)
    .join("");
  const created = input.createdAddress
    ? `<section class="card success-card"><p><strong class="domain-name" id="created-address">${escapeHtml(input.createdAddress)}</strong></p>
        <p>${promoCreated ? "Your promo code covers this mailbox. " : ""}Use the password you just set to sign in. If you set this up for someone else, share this address and the password you chose securely.</p>
        <div class="actions"><a class="button" href="/mtnmail/?address=${encodeURIComponent(input.createdAddress)}">Open webmail</a><button class="secondary" type="button" data-copy="created-address">Copy address</button></div></section>`
    : "";
  const billingNotice = input.billingReturn === "canceled" ? "Checkout was canceled. You can start again below."
    : input.billingReturn === "error" ? "Could not open Checkout. Try again."
      : input.billingReturn === "mode-changed" ? "The billing environment changed. Review it below before opening Checkout."
      : input.billingReturn === "success" && input.billingReady ? "Billing is ready."
        : input.promoGrant ? "Your next mailbox is covered." : "";
  const passwordPolicy = input.mailboxPasswordPolicy;
  const passwordLengthHint = Math.max(8, passwordPolicy?.minBytes ?? 8);
  const promoSetup = `<section class="card"><p>Verify your code to cover one mailbox.</p>
    <form method="post" action="">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="action" value="verify-promo">
      <label for="promo-code">Promo code</label>
      <input id="promo-code" name="promoCode" type="text" maxlength="64" autocapitalize="characters" autocomplete="off" spellcheck="false" required>
      <div class="actions"><button type="submit" data-busy="Checking code…">Verify code</button><a href="/domains/${escapeHtml(input.id)}">Back to domain</a></div>
    </form></section>`;
  const mailboxForm = `<form method="post" action="">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="action" value="mailbox">
      <input type="hidden" name="stripeMode" value="${input.billingTestMode ? "test" : "live"}">
      ${input.promoGrant ? `<input type="hidden" name="promoGrant" value="${escapeHtml(input.promoGrant)}">` : ""}
      <label for="mailbox-name">Email address</label>
      <div class="address-input"><input id="mailbox-name" name="local" type="text" value="${escapeHtml(input.local?.slice(0, 64) ?? "")}" placeholder="hello" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="mailbox-name-hint" maxlength="64" required><span>@${escapeHtml(input.name)}</span></div>
      <p class="meta" id="mailbox-name-hint">Use 1–64 letters, numbers, dots, hyphens, or underscores. Start and end with a letter or number. Some names, including postmaster and abuse, are reserved.</p>
      <input class="visually-hidden" type="text" name="username" autocomplete="username" aria-label="Full mailbox address" data-domain="@${escapeHtml(input.name)}" tabindex="-1" readonly>
      <div class="mailbox-passwords">
        <div data-password-field>
          <label for="mailbox-password">Mailbox password</label>
          <div class="password-control">
            <input id="mailbox-password" name="password" type="password" autocomplete="new-password" minlength="8" aria-describedby="mailbox-hint" required>
            ${passwordEye("mailbox-password", "mailbox password")}
          </div>
          <ul id="mailbox-hint" class="meta password-requirements" aria-live="polite" data-min-bytes="${passwordPolicy?.minBytes ?? 8}" data-max-bytes="${passwordPolicy?.maxBytes ?? ""}" data-min-strength="${passwordPolicy?.minStrength ?? 0}">
            <li data-password-length><span class="password-check-icon" aria-hidden="true"></span><span class="password-check-text">Use at least ${passwordLengthHint} characters</span></li>
            ${passwordPolicy?.minStrength ? `<li data-password-strength><span class="password-check-icon" aria-hidden="true"></span><span class="password-check-text">Use a password that’s hard to guess</span></li>` : ""}
            <li data-password-match><span class="password-check-icon" aria-hidden="true"></span><span class="password-check-text" id="mailbox-match-hint">Confirm your password</span></li>
          </ul>
          ${passwordPolicy?.minStrength ? `<p class="meta">Try four unrelated words separated by spaces, or use a password manager to generate a password.</p>` : ""}
        </div>
        <div data-password-field>
          <label for="mailbox-confirm-password">Confirm password</label>
          <div class="password-control">
            <input id="mailbox-confirm-password" name="passwordConfirmation" type="password" autocomplete="new-password" required>
            ${passwordEye("mailbox-confirm-password", "confirmation password")}
          </div>
        </div>
      </div>
      <label for="sender-name">Sender name <span class="meta">(optional)</span></label>
      <input id="sender-name" name="senderName" type="text" value="${escapeHtml(input.senderName?.slice(0, 100) ?? "")}" placeholder="Alex Morgan or Support" maxlength="100" aria-describedby="sender-name-hint">
      <p class="meta" id="sender-name-hint">Recipients see this name in their inbox. Leave it blank to use the email address.</p>
      <div class="actions"><button type="submit" data-busy="Creating mailbox…">Create mailbox</button></div>
      ${passwordConfirmationScript}
      ${mailboxPasswordScript}
    </form>`;
  const sendLimit = `<p class="meta send-limit">Each mailbox can send ${EXTERNAL_PER_DAY} external messages a day and ${EXTERNAL_PER_WEEK} a week.</p>`;
  const mailboxSetup = input.mailboxes.length && !input.promoGrant
    ? `<details class="card"${input.error && input.local !== undefined ? " open" : ""}><summary>${mailboxTitle}</summary>${mailboxForm}${sendLimit}</details>`
    : `<section class="card">${input.mailboxes.length ? `<h2>${mailboxTitle}</h2>` : ""}${mailboxForm}${sendLimit}</section>`;
  const billing = billingPending
    ? `<section class="card"><p class="setup-loading" role="status"><span class="setup-spinner" aria-hidden="true"></span>You can create a mailbox as soon as Stripe confirms your trial.</p><a href="?billing=success">Check again</a></section>`
    : `<section class="card"><h2>Start your ${TRIAL_DAYS}-day trial</h2>
        <p>${input.billingTestMode
          ? "Sandbox checkout uses test payments. Enter the test card below in Stripe Checkout, then return here to create your mailbox."
          : "Add a card in Checkout, then come back here to create your mailbox. After the trial, each mailbox costs $1 USD per month."}</p>
        ${input.billingTestMode ? '<p>Test card <code id="stripe-test-card">4242 4242 4242 4242</code> <button class="secondary" type="button" data-copy="stripe-test-card">Copy test card</button></p><p class="meta">Use any future expiry date and any three-digit CVC.</p>' : ""}
        <div class="actions"><form method="post" action="/admin/checkout"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="domainId" value="${escapeHtml(input.id)}"><input type="hidden" name="stripeMode" value="${input.billingTestMode ? "test" : "live"}"><button type="submit" data-busy="Opening Stripe…">Start trial in Stripe</button></form><a href="?billing=promo">Use a promo code</a></div></section>`;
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
    : `<section class="card"><p class="setup-loading" role="status" id="dns-detection"><span class="setup-spinner" aria-hidden="true"></span>Looking up your DNS provider…</p>
        <noscript><a href="?dns=1">Load DNS setup</a></noscript></section>`;
  const mailboxes = boxes ? `<section class="card mailbox-list"><h2>Mailboxes</h2>${boxes}</section>` : "";
  const setup = mailboxReady ? mailboxSetup : promoStep ? promoSetup : billing;
  return page(`${heading} | MTNMail`, `
    <a class="breadcrumb" href="/users">‹ All domains</a>
    ${!input.mailboxes.length && input.state !== "removing" ? setupProgress(stage, input.billingEnabled && !input.promoGrant) : ""}
    <div class="portal-heading"><h1>${escapeHtml(heading)}</h1>${heading === input.name ? "" : `<p>${escapeHtml(input.name)}</p>`}</div>
    <div class="setup-layout"><div class="setup-content">
    ${input.error ? `<p class="error" role="alert" tabindex="-1" data-focus-error>${escapeHtml(input.error)}</p>` : ""}
    ${billingNotice ? `<p class="banner" role="status">${billingNotice}</p>` : ""}
    ${input.revealedKey ? `<p class="banner">Copy this API key now. You’ll only see it once.<br><span class="mono">${escapeHtml(input.revealedKey)}</span><br><a href="/agents" target="_blank" rel="noopener">Open the AI agent setup guide</a></p>` : ""}
    ${input.state === "removing" ? '<section class="card"><p>Removal is still in progress. You can return to your other domains.</p><a class="button" href="/users">View domains</a></section>' : verifying ? `<div id="dns-setup">${dnsSetup}</div>${mailboxes}` : `
      ${created ? `${created}${mailboxes}${mailboxReady ? setup : `<p><a href="/domains/${escapeHtml(input.id)}">Set up another mailbox</a></p>`}`
        : mailboxReady && !input.promoGrant ? `${mailboxes}${setup}` : `${setup}${mailboxes}`}
      <details class="card"><summary>DNS records</summary>${dnsRecordsTable(input.records, input.name)}</details>`}
    ${input.state === "removing" ? "" : `
    <details class="domain-actions">
      <summary>Domain settings</summary>
      <div class="toolbar actions">
        ${verifying ? "" : checkForm(input.csrf, "Recheck DNS")}
        <form method="post" action="" data-confirm="Remove ${escapeHtml(input.name)}? Its mailboxes will lose access."><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="action" value="remove"><button class="secondary danger" type="submit">Remove domain</button></form>
      </div>
    </details>`}
    ${input.devTools && verifying && input.state !== "removing" ? `<form class="actions" method="post" action=""><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><input type="hidden" name="action" value="dev-publish"><button class="secondary" type="submit">Mark records published (dev)</button></form>` : ""}
    </div><aside class="setup-summary" aria-labelledby="domain-summary"><h2 id="domain-summary">Domain details</h2>
      <dl><div><dt>DNS</dt><dd id="dns-summary-status"${verifying ? "" : ' class="status-ready"'}>${verifying ? (input.dnsStarted ? "Checking DNS" : "Not verified yet") : "Domain verified"}</dd></div>
      ${input.billingEnabled ? `<div><dt>Billing</dt><dd>${verifying ? "Available after verification" : mailboxReady ? "Ready" : billingPending ? "Confirming payment setup" : "Payment method or code required"}</dd></div>` : ""}
      <div><dt>Mailboxes</dt><dd>${input.mailboxes.length}</dd></div></dl>
      ${mailboxReady && input.billingEnabled ? `<p><a href="/domains/${escapeHtml(input.id)}${input.promoGrant ? "" : "?billing=promo"}">Billing options</a></p>` : ""}
    </aside></div>
    <script>
      document.addEventListener("submit", (event) => {
        if (event.target.dataset.confirm && !window.confirm(event.target.dataset.confirm)) event.preventDefault();
      });
      document.addEventListener("click", async (event) => {
        const button = event.target.closest("[data-copy]");
        if (!button || button.dataset.copying === "true") return;
        button.dataset.copying = "true";
        const label = button.textContent;
        const source = document.getElementById(button.dataset.copy);
        const status = document.getElementById("form-status");
        try {
          await navigator.clipboard.writeText(source.textContent);
          status.textContent = "Copied to clipboard.";
          button.textContent = "Copied";
        } catch {
          status.textContent = "Copy failed. Select the value and copy it manually.";
          button.textContent = "Could not copy";
        }
        setTimeout(() => { button.textContent = label; delete button.dataset.copying; }, 2200);
      });
    </script>
    ${verifying && input.state !== "removing" ? dnsSetupScript : ""}
    ${statusScript}`,
    signOut(input.csrf),
    "onboarding",
  );
}

function dnsRecordsTable(records: DnsRecord[], name: string, checks?: boolean[]): string {
  const rows = records.map((record, index) => {
    const [priority, host] = record.value.split(" ", 2);
    const mx = record.type === "MX" && priority && host;
    const value = `<code class="record" id="dns-value-${index}">${escapeHtml(mx ? host : record.value)}</code>`;
    const valueDisplay = !mx && record.value.length > 140 ? `<details class="dns-long-value"><summary>${record.value.startsWith("v=DKIM1") ? "DKIM public key" : "Show full value"}</summary>${value}</details>` : value;
    return `<tr role="row"><td role="cell" class="kind">${escapeHtml(record.type)}</td><td role="cell"><code>${escapeHtml(relativeHost(record.host, name))}</code></td>
      <td role="cell" class="record-value"><div class="dns-record-value">${valueDisplay}
      <button class="secondary" type="button" data-copy="dns-value-${index}" aria-label="Copy ${escapeHtml(record.type)} value for ${escapeHtml(record.host)}">Copy</button></div>${mx ? `<span class="meta">Priority ${escapeHtml(priority)}</span>` : ""}</td>
      ${checks ? `<td role="cell" data-record-check="${index}"${checks[index] ? " data-verified" : ""}>${checks[index] ? "Verified" : "Pending"}</td>` : ""}</tr>`;
  }).join("");
  const copyText = records.map((record) => `${record.type} ${record.host} ${record.value}`).join("\n");
  return `<div class="group"><table class="records" role="table"><thead role="rowgroup"><tr role="row"><th scope="col">Type</th><th scope="col">Name</th><th scope="col">Value</th>${checks ? '<th scope="col">Status</th>' : ""}</tr></thead><tbody role="rowgroup">${rows}</tbody></table></div>
    <div class="records-actions"><button class="secondary" type="button" data-copy="dns-records-text">Copy all records</button></div>
    <pre id="dns-records-text" hidden>${escapeHtml(copyText)}</pre>`;
}

export function domainDnsSetup(input: {
  csrf: string; name: string; records: DnsRecord[]; provider: DnsProviderName | null;
  nameservers: string[]; observed: string; dnsVerified: boolean; recordChecks?: boolean[]; apiSelected?: boolean; dnsEgressIp?: string;
}): string {
  const { csrf, provider, records, observed } = input;
  const guide = provider ? providerGuide(provider) : null;
  const nameservers = input.nameservers.join(", ");
  const manual = `<section id="dns-manual-panel" class="dns-panel" aria-label="Manual DNS setup">
    <p>Add the records below at your DNS provider, then select <strong>Verify DNS records</strong>. Use <code>@</code> for the domain itself.</p>
    ${guide ? `<p><a href="${guide.dnsUrl}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(guide.label)} DNS</a> <span class="meta">(opens in a new tab)</span></p>` : ""}
    <details><summary>Help adding records</summary><p>${guide ? escapeHtml(guide.dnsSteps) : "Open your domain’s DNS settings."} Edit any existing SPF or DMARC record. Replace any old MX records with the MX shown below.</p></details>
  </section>`;
  const api = guide
    ? `<section id="dns-api-panel" class="dns-panel" aria-label="DNS setup with an API credential">
        <p>Use a ${escapeHtml(guide.label)} credential to publish and verify these records. We discard it after use.</p>
        ${guide.schemes.map((scheme) => scheme.action === "dns-api-classic"
          ? `<details><summary>${escapeHtml(scheme.title)}</summary>${credentialForm(csrf, guide.provider, scheme)}</details>`
          : credentialForm(csrf, guide.provider, scheme)).join("")}
        <details><summary>Get a ${escapeHtml(guide.label)} API credential</summary>
          <p>${escapeHtml(guide.passwordNote)}</p>
          <ol class="steps">${guide.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
          ${provider === "dynadot" && input.dnsEgressIp ? `<p>MTNMail’s IP address for Dynadot API access is <code>${escapeHtml(input.dnsEgressIp)}</code>.</p>` : ""}
          <p><a href="${guide.signInUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(guide.signInLabel)}</a> · <a href="${guide.docUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(guide.docLabel)}</a></p>
        </details>
        <div id="dns-api-recheck"${input.apiSelected ? "" : " hidden"}>${checkForm(csrf, "Check verification now")}</div>
      </section>`
    : "";
  const methods = guide ? `<div class="dns-methods" role="group" aria-label="DNS setup method">
    <input class="dns-method-choice" type="radio" id="dns-manual" name="dns-method" aria-controls="dns-manual-panel"${input.apiSelected ? "" : " checked"}>
    <input class="dns-method-choice" type="radio" id="dns-api" name="dns-method" aria-controls="dns-api-panel"${input.apiSelected ? " checked" : ""}>
    <div class="dns-segments"><label for="dns-manual">Add manually</label><label for="dns-api">Use an API key</label></div>
    ${manual}
    ${api}
  </div>` : manual;
  return `<section class="card" id="dns-records" data-dns-ready="${Boolean(records.length)}">
    <h2>Add DNS records</h2>
    <div class="provider-note"><p>${guide ? `DNS provider <strong>${escapeHtml(guide.label)}</strong>`
      : "We couldn’t identify a supported DNS provider. Add the records manually."}</p></div>
    <p class="meta" id="domain-observed" role="status"${!observed && records.length && !input.dnsVerified ? " hidden" : ""}>${escapeHtml(observed || (input.dnsVerified ? "DNS verified. Checking that your domain can send mail…" : records.length ? "" : "Preparing your DNS records…"))}</p>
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
      ${methods}
      <p class="meta"><strong>Already receive mail on this domain?</strong> Changing MX sends new mail to MTNMail. Finish creating your mailboxes right after the change to avoid bounced mail.</p>
      ${dnsRecordsTable(records, input.name, input.dnsVerified ? records.map(() => true) : input.recordChecks ?? [])}
      <div class="actions dns-manual-action">${checkForm(csrf, "Verify DNS records")}</div>
      <details><summary>DNS verification details</summary>
        <p>We check that your records are visible on public DNS, then confirm your domain can send mail. Once you start verification, you can leave this page while we keep checking.</p>
        ${nameservers ? `<p class="meta">Nameservers ${escapeHtml(nameservers)}</p>` : ""}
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

  function showActivity(title, detail, progress) {
    const activity = document.getElementById("dns-activity");
    if (!activity) return;
    const titleLine = document.getElementById("dns-activity-title");
    const detailLine = document.getElementById("dns-activity-detail");
    const bar = document.getElementById("dns-activity-progress");
    if (titleLine.textContent !== title) titleLine.textContent = title;
    if (detailLine.textContent !== detail) detailLine.textContent = detail;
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
        showActivity("Publishing DNS records", progress.completed + " of " + progress.total + " provider updates applied. One update can publish several records.", progress);
        break;
      case "checking":
        showActivity("Checking public DNS", "Your DNS provider accepted the updates. We’re checking that all the records match.");
        break;
      case "verifying":
        showActivity("Checking outgoing mail", "Your DNS records match. We’re confirming your domain can send email.");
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
    const summary = document.getElementById("dns-summary-status");
    if (summary) summary.textContent = status.dnsVerified ? "DNS verified" : status.dnsStarted || submitting ? "Checking DNS" : "Not verified yet";
    setup.querySelectorAll("[data-record-check]").forEach((cell) => {
      const verified = Boolean(status.dnsVerified || status.recordChecks?.[Number(cell.dataset.recordCheck)]);
      const label = verified ? "Verified" : "Pending";
      if (cell.textContent !== label) cell.textContent = label;
      cell.toggleAttribute("data-verified", verified);
    });
    const recheck = document.getElementById("dns-api-recheck");
    if (recheck) recheck.hidden = !status.dnsApiPublished;
    lockDnsActions(submitting || Boolean(status.dnsUpdate));
    if (status.dnsUpdate) {
      showUpdateStage(status.dnsUpdate);
      return;
    }
    if (submitting || !errorLine.hidden) return;
    if (status.dnsVerified) {
      showActivity("Checking outgoing mail", "Your DNS records match. You can leave this page while we keep checking.");
    } else if (status.dnsStarted) {
      showActivity("Waiting for DNS records", "Check any pending records below. You can leave this page while we keep checking.");
    } else {
      document.getElementById("dns-activity").hidden = true;
    }
    if (status.observed && statusLine.textContent !== status.observed) statusLine.textContent = status.observed;
    statusLine.hidden = !statusLine.textContent;
  }

  setup.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) return;
    submitting = true;
    const form = event.target;
    const data = new FormData(form);
    const byApi = data.get("action") !== "recheck";
    const credentials = byApi ? [...form.querySelectorAll('input:not([type="hidden"])')] : [];
    credentials.forEach((field) => {
      if (field.type === "password") field.value = "";
      field.disabled = true;
    });
    const reloadDynadotChecklist = byApi && data.get("provider") === "dynadot";
    document.getElementById("dns-error").hidden = true;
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
      }).catch(() => { throw new Error("Couldn’t reach MTNMail. Check your connection and try again."); });
      const status = await response.json().catch(() => null);
      if (!response.ok || !status) throw new Error(status?.error || "Couldn’t check DNS. Reload the page and try again.");
      if (reloadDynadotChecklist && status.state !== "verified") await loadDnsSetup();
      submitting = false;
      showDnsStatus(status);
    } catch (error) {
      if (reloadDynadotChecklist) await loadDnsSetup();
      document.getElementById("dns-activity").hidden = true;
      const errorLine = document.getElementById("dns-error");
      errorLine.textContent = error.message || "Try again in a moment.";
      errorLine.hidden = false;
      errorLine.scrollIntoView({ block: "center" });
    } finally {
      credentials.forEach((field) => { field.disabled = false; });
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
  return `<form method="post" action=""><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="${scheme.action}"><input type="hidden" name="provider" value="${provider}">${fields}<div class="actions"><button type="submit">Update DNS and verify</button></div></form>`;
}

export function mailLoginPage(error: string, address = ""): string {
  return page(
    "Sign in to your mailbox | MTNMail",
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
    <p class="quiet">Use a key from this mailbox to connect an AI agent. <a href="/agents">Open the setup guide</a>.</p>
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
  promoCodes: PromoCodeView[];
  stripe?: { mode: "live" | "test" | null; liveConfigured: boolean; sandboxConfigured: boolean; sandboxSignupAllowed: boolean };
  admins: DashboardAdmin[];
  events: { event_type: string; sender: string | null; created_at: Date }[];
  audit: { actor: string; action: string; object_id: string | null; detail: string; created_at: Date }[];
}): string {
  const error = input.error ? `<p class="error" role="alert" tabindex="-1" data-focus-error>${escapeHtml(input.error)}</p>` : "";
  if (!input.signedIn) {
    return page(
      "Superadmin sign-in | MTNMail",
      `<section class="narrow">
        <div class="portal-heading">
          <h1>Superadmin sign-in</h1>
          <p>Use the superadmin password to manage MTNMail. Local access only.</p>
        </div>
        <div class="card">
          ${error}
          <form method="post" action="/login">
            <label for="superadmin-password">Password</label>
            <div class="password-control">
              <input id="superadmin-password" type="password" name="password" autocomplete="current-password" required>
              ${passwordEye("superadmin-password", "password")}
            </div>
            <div class="actions"><button class="block" type="submit" data-busy="Signing in…">Sign in</button></div>
            ${passwordConfirmationScript}
          </form>
        </div>
      </section>`,
      "",
      "superadmin",
    );
  }
  const formatTime = (value: Date) => `${value.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const csrf = escapeHtml(input.csrf);
  const active = input.admins.filter((admin) => admin.status === "active").length;
  const suspended = input.admins.filter((admin) => admin.status === "suspended").length;
  const accountRows = input.admins
    .map(
      (admin) => `<div class="row account-row">
        <div class="account-overview">
          <button class="secondary account-toggle" type="button" aria-label="Domains and addresses for ${escapeHtml(admin.email)}" aria-expanded="false" aria-controls="account-domains-${escapeHtml(admin.id)}">+</button>
          <div class="stack"><strong>${escapeHtml(admin.email)}</strong><span class="meta">${admin.domains} ${admin.domains === 1 ? "domain" : "domains"} · ${admin.mailboxes} active ${admin.mailboxes === 1 ? "address" : "addresses"} · joined ${formatTime(admin.created_at)}</span></div>
        </div>
        <span class="pill ${admin.deleting ? "paused" : admin.status === "active" ? "ready" : ""}">${admin.deleting ? "Deletion pending" : admin.status === "active" ? "Active" : "Suspended"}</span>
        <div class="account-domains" id="account-domains-${escapeHtml(admin.id)}" hidden>
          ${admin.domain_details.length ? `<ul>${admin.domain_details.map((domain) => `<li>
            <strong>${escapeHtml(domain.name)}</strong>
            ${domain.mailboxes.length ? `<ul>${domain.mailboxes.map((mailbox) => `<li>${escapeHtml(mailbox.address)}${mailbox.status === "disabled" ? ' <span class="meta">(disabled)</span>' : ""}</li>`).join("")}</ul>` : '<p class="meta">No mailbox addresses.</p>'}
          </li>`).join("")}</ul>` : '<p class="meta">No domains yet.</p>'}
        </div>
        ${admin.deleting ? '<p class="meta account-pending">Account access is disabled. Cleanup retries automatically.</p>' : `<details class="account-management">
          <summary>Manage account<span class="visually-hidden"> ${escapeHtml(admin.email)}</span></summary>
          <div class="split">
            <form method="post" action="/admins/${escapeHtml(admin.id)}">
              <input type="hidden" name="csrf" value="${csrf}">
              <input type="hidden" name="status" value="${admin.status === "active" ? "suspended" : "active"}">
              <label>Audit note <span class="meta">(optional)</span><input type="text" name="reason" autocomplete="off"></label>
              <p class="meta">${admin.status === "active" ? "Suspending pauses this account’s outbound mail." : "Restoring lets this account send again."}</p>
              <div class="actions"><button class="secondary" type="submit" data-busy="Saving…">${admin.status === "active" ? "Suspend account" : "Restore account"}</button></div>
            </form>
            <form method="post" action="/admins/${escapeHtml(admin.id)}/delete" onsubmit="return confirm('Delete this account, its domains, addresses, mail, billing, and sign-in identity? The email and domain can then be registered again.');">
              <input type="hidden" name="csrf" value="${csrf}">
              <label>Deletion reason <span class="meta">(required)</span><input type="text" name="reason" required autocomplete="off"></label>
              <p class="meta">Deletes this account and its mailboxes permanently.</p>
              <div class="actions"><button class="secondary danger" type="submit" data-busy="Deleting…">Delete account</button></div>
            </form>
          </div>
        </details>`}
      </div>`,
    )
    .join("");
  const events = input.events
    .map((event) => `<li><strong>${escapeHtml(event.event_type)}</strong><span class="meta">${escapeHtml(event.sender ?? "Unknown sender")} · ${formatTime(event.created_at)}</span></li>`)
    .join("");
  const audit = input.audit
    .map((entry) => `<li><strong>${escapeHtml(entry.action)}</strong><span class="meta">${escapeHtml(entry.actor)}${entry.object_id ? ` · ${escapeHtml(entry.object_id)}` : ""}${entry.detail ? ` · ${escapeHtml(entry.detail)}` : ""} · ${formatTime(entry.created_at)}</span></li>`)
    .join("");
  const ceilingValue = input.ceiling === "not set" ? "" : escapeHtml(input.ceiling);
  const promoRows = input.promoCodes.map((promo) => `<li><span><strong>${escapeHtml(promo.code)}</strong><br><span class="meta">${escapeHtml(promo.starts_on)} through ${escapeHtml(promo.ends_on)}</span></span><span class="pill ${promo.status === "Active" ? "ready" : "neutral"}">${escapeHtml(promo.status)}</span></li>`).join("");
  const stripe = input.stripe;
  const stripeControl = stripe ? `<section class="card" id="stripe-mode">
    <h2>Stripe billing</h2>
    <p class="service-status"><span>Current mode</span> <strong class="pill ${stripe.mode === "live" ? "ready" : stripe.mode === "test" ? "" : "neutral"}">${stripe.mode === "live" ? "Live" : stripe.mode === "test" ? "Sandbox" : "Unconfigured"}</strong></p>
    <p class="meta">The selected mode applies to new Checkout sessions. Existing subscriptions use their original Stripe environment.</p>
    ${!stripe.sandboxSignupAllowed ? '<p class="meta">Public signup pauses in Sandbox unless an HTTPS test signup origin is configured.</p>' : ""}
    <form method="post" action="/stripe-mode">
      <input type="hidden" name="csrf" value="${csrf}">
      <label for="stripe-environment">Billing environment</label>
      <select id="stripe-environment" name="mode" required>
        <option value="live"${stripe.mode === "live" ? " selected" : ""}${stripe.liveConfigured ? "" : " disabled"}>Live · real payments</option>
        <option value="test"${stripe.mode === "test" ? " selected" : ""}${stripe.sandboxConfigured ? "" : " disabled"}>Sandbox · test payments</option>
      </select>
      <div class="actions"><button type="submit" data-busy="Saving billing mode…"${stripe.liveConfigured && stripe.sandboxConfigured ? "" : " disabled"}>Save billing mode</button></div>
      ${stripe.liveConfigured && stripe.sandboxConfigured ? "" : '<p class="meta control-detail">Configure both Stripe environments on the server to enable switching.</p>'}
    </form>
  </section>` : "";
  return page(
    "Superadmin | MTNMail",
    `<div class="portal-heading"><h1>MTNMail operations</h1></div>
    ${error}
    <section class="metrics" aria-label="System status">
      <div class="metric ${input.circuitOpen ? "bad" : ""}"><span>Outbound mail</span><strong>${input.circuitOpen ? "Paused" : "Enabled"}</strong><p>${input.circuitOpen ? "Outgoing messages stay queued" : "Daily sending limits apply"}</p></div>
      <div class="metric ${input.full || input.tight ? "warn" : ""}"><span>Disk used</span><strong>${escapeHtml(input.used)} of ${escapeHtml(input.total)}</strong><p>${input.full ? "New addresses paused" : input.tight ? "Close to disk capacity" : "Mailbox storage"}</p></div>
      <div class="metric"><span>Accounts</span><strong>${input.admins.length}</strong><p>${active} active · ${suspended} suspended · ${input.verifyingDomains} ${input.verifyingDomains === 1 ? "domain" : "domains"} verifying</p></div>
      <div class="metric"><span>Brevo daily ceiling</span><strong>${escapeHtml(input.ceiling === "not set" ? "Not set" : input.ceiling)}</strong><p>MTNMail uses up to 70%</p></div>
    </section>
    <nav class="operations-nav" aria-label="Dashboard sections">
      <a href="#accounts">Accounts</a><a href="#sending">Sending</a>
      ${stripe ? '<a href="#stripe-mode">Billing</a>' : ""}
      <a href="#promo-codes">Promo codes</a><a href="#activity">Activity</a>
    </nav>
    <div class="operations-sections">
      <section class="card" id="accounts">
        <h2>Accounts</h2>
        <div class="account-list" id="superadmin-accounts">${accountRows || '<p class="meta">No accounts yet.</p>'}</div>
      </section>
      <div class="${stripe ? "operations-grid" : ""}">
        <section class="card" id="sending">
          <h2>Sending controls</h2>
          <p class="service-status"><span>Outbound mail</span> <strong class="pill ${input.circuitOpen ? "paused" : "ready"}">${input.circuitOpen ? "Paused" : "Enabled"}</strong></p>
          <p class="meta">Pausing holds outgoing messages in the queue.</p>
          <form method="post" action="/circuit">
            <input type="hidden" name="csrf" value="${csrf}">
            <input type="hidden" name="open" value="${input.circuitOpen ? "0" : "1"}">
            <button type="submit"${input.circuitOpen ? "" : ' class="secondary"'} data-busy="${input.circuitOpen ? "Resuming…" : "Pausing…"}">${input.circuitOpen ? "Resume outbound mail" : "Pause outbound mail"}</button>
          </form>
          <form method="post" action="/ceiling" class="service-setting">
            <input type="hidden" name="csrf" value="${csrf}">
            <label for="brevo-ceiling">Brevo daily ceiling</label>
            <input id="brevo-ceiling" type="text" name="ceiling" inputmode="numeric" value="${ceilingValue}" placeholder="1000" aria-describedby="brevo-ceiling-help" required>
            <p class="meta control-detail" id="brevo-ceiling-help">Enter your Brevo account’s daily limit. MTNMail uses up to 70% of it. Signup requires a saved ceiling.</p>
            <div class="actions"><button type="submit" data-busy="Saving ceiling…">Save ceiling</button></div>
          </form>
          <details><summary>Brevo webhook path</summary><p class="mono">${escapeHtml(input.webhookPath)}</p></details>
        </section>
        ${stripeControl}
      </div>
      <section class="card" id="promo-codes">
        <h2>Promo codes</h2>
        <p class="meta">Each redemption covers one mailbox. Users can redeem a code through its last day in UTC. Mailboxes stay covered after the code expires.</p>
        <form method="post" action="/promo-codes">
          <input type="hidden" name="csrf" value="${csrf}">
          <div class="promo-fields">
            <div><label for="promo-admin-code">Code</label><input id="promo-admin-code" name="code" type="text" maxlength="64" pattern="[A-Za-z0-9_\\-]+" autocomplete="off" spellcheck="false" placeholder="WELCOME2026" required></div>
            <div><label for="promo-start">First day</label><input id="promo-start" name="startsOn" type="date" required></div>
            <div><label for="promo-end">Last day</label><input id="promo-end" name="endsOn" type="date" required></div>
          </div>
          <div class="actions"><button type="submit" data-busy="Saving code…">Save promo code</button><span class="meta">Save the same code again to change its dates.</span></div>
        </form>
        ${promoRows ? `<ul class="promo-list">${promoRows}</ul>` : '<p class="meta control-detail">No promo codes yet.</p>'}
      </section>
      <section class="operations-grid" id="activity" aria-label="Recent activity">
        <div class="card"><h2>Recent Brevo events</h2>${events ? `<ul class="activity-list">${events}</ul>` : '<p class="meta">No recent events.</p>'}</div>
        <div class="card"><h2>Recent admin actions</h2>${audit ? `<ul class="activity-list">${audit}</ul>` : '<p class="meta">No recent actions.</p>'}</div>
      </section>
    </div>
    <footer class="operations-footer">
      <details><summary>Local agent API</summary><p class="meta">The agent API uses a bearer token and is available on this machine.</p></details>
    </footer>
    <script>
      document.getElementById("superadmin-accounts").addEventListener("click", (event) => {
        const button = event.target.closest(".account-toggle");
        if (!button) return;
        const panel = document.getElementById(button.getAttribute("aria-controls"));
        const expanded = panel.hidden;
        panel.hidden = !expanded;
        button.setAttribute("aria-expanded", String(expanded));
        button.textContent = expanded ? "−" : "+";
      });
    </script>`,
    signOut(input.csrf, "/logout"),
    "superadmin",
  );
}
