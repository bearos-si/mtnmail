import { readFileSync } from "node:fs";

type SetupStage = "account" | "domain" | "dns" | "billing" | "mailbox";

export const brandIcon = readFileSync(new URL("./assets/brand.svg", import.meta.url), "utf8");
export const brandLinks = `<link rel="icon" href="/favicon.ico?v=2" sizes="16x16 32x32 48x48 64x64">
  <link rel="icon" href="/favicon-32.png?v=2" type="image/png" sizes="32x32">
  <link rel="icon" href="/brand.svg" type="image/svg+xml" sizes="any">
  <link rel="mask-icon" href="/safari-pinned-tab.svg" color="#194d3c">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">`;

export const formFeedback = `<div class="visually-hidden" id="form-status" role="status"></div><script>
  document.addEventListener("submit", (event) => {
    const button = event.submitter;
    if (event.defaultPrevented || !button?.dataset.busy) return;
    if (button.dataset.originalLabel) { event.preventDefault(); return; }
    button.dataset.originalLabel = button.textContent;
    button.textContent = button.dataset.busy;
    button.setAttribute("aria-disabled", "true");
    document.getElementById("form-status").textContent = button.dataset.busy;
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    document.querySelectorAll("[data-original-label]").forEach((button) => {
      button.textContent = button.dataset.originalLabel;
      delete button.dataset.originalLabel;
      button.removeAttribute("aria-disabled");
    });
    document.getElementById("form-status").textContent = "";
  });
  document.querySelector("[data-focus-error]")?.focus();
</script>`;

export function setupProgress(current: SetupStage, billingEnabled: boolean): string {
  const stages = [
    ["account", "Account"], ["domain", "Domain"], ["dns", "DNS"], ["billing", "Billing"], ["mailbox", "Mailbox"],
  ].filter(([stage]) => stage !== "billing" || billingEnabled);
  const currentIndex = stages.findIndex(([stage]) => stage === current);
  return `<ol class="setup-progress" aria-label="Setup progress">${stages.map(([stage, label], index) => {
    const done = index < currentIndex;
    const active = stage === current;
    return `<li class="${done ? "complete" : active ? "current" : "upcoming"}"${active ? ' aria-current="step"' : ""}>
      <span class="setup-marker" aria-hidden="true">${done ? "✓" : ""}</span><span>${label}${done ? '<span class="visually-hidden"> complete</span>' : ""}</span>
    </li>`;
  }).join("")}</ol>`;
}

export function portalHeader(links = ""): string {
  return `<header class="portal-header"><div class="portal-nav">
    <a class="portal-brand" href="/"><img src="/brand.svg" width="34" height="34" alt="">MTNMail</a>
    ${links ? `<nav aria-label="Main">${links}</nav>` : ""}
  </div></header>`;
}

export function onboardingHeader(accountLabel: string, signOut = "", links = ""): string {
  return portalHeader(`${links}${accountLabel ? `<a href="/users">${accountLabel}</a>` : ""}<a href="/mtnmail/">Webmail</a>${signOut}`);
}

export const onboardingStyle = `
  .onboarding {
    --ink: #1e3028; --muted: #52635a; --blue: #215440; --blue-pressed: #153d2e;
    --canvas: #f5f5ef; --surface: #fff; --border: #dce2d8; --input-border: #aebbb0;
    --tint: #eaf2e6; --label: var(--ink); --secondary: var(--muted); --bg: var(--canvas);
    --card: var(--surface); --line: var(--border); --fill: #eef1eb;
    --positive: #25563c; --warning: #805119;
    --display: Georgia, "Times New Roman", serif;
    margin: 0; color: var(--ink); background: var(--canvas); color-scheme: light;
    font: 16px/1.55 system-ui, sans-serif;
  }
  .onboarding *, .onboarding *::before, .onboarding *::after { box-sizing: border-box; }
  .onboarding a { color: var(--blue); text-underline-offset: .2em; }
  .onboarding :is(a, button, input, summary):focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
  .onboarding a:hover { text-decoration: underline; }
  .portal-header { border-bottom: 1px solid var(--border); }
  .portal-nav {
    max-width: 1200px; min-height: 74px; margin: 0 auto; padding: 10px clamp(16px, 4vw, 42px);
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 16px;
  }
  .onboarding a.portal-brand {
    display: inline-flex; align-items: center; gap: 10px; color: var(--ink);
    font-size: 21px; font-weight: 730; letter-spacing: -.055em; text-decoration: none;
  }
  .portal-brand img { flex: none; }
  .portal-nav nav { display: flex; flex-wrap: wrap; align-items: center; gap: 0 clamp(12px, 2.5vw, 24px); }
  .portal-nav nav a, .onboarding .portal-nav nav button { color: var(--ink); font-size: 14px; font-weight: 570; }
  .portal-nav nav a { display: inline-flex; align-items: center; min-height: 44px; text-decoration: none; }
  .portal-nav nav form { margin: 0; }
  .onboarding .portal-nav nav button.quiet { min-height: 44px; margin: 0; padding: 0; background: transparent; border: 0; }
  .onboarding .portal-nav nav button:hover { text-decoration: underline; }
  .onboarding .portal-main { width: min(100%, 1020px); margin: 0 auto; padding: clamp(28px, 6vw, 64px) clamp(16px, 4vw, 38px) 72px; }
  .onboarding .portal-heading { margin: 0 0 23px; }
  .onboarding .portal-heading h1 {
    margin: 0; font: 400 clamp(37px, 6vw, 60px)/1.04 var(--display); letter-spacing: -.052em; overflow-wrap: anywhere;
  }
  .onboarding .portal-heading p { margin: 10px 0 0; color: var(--muted); max-width: 54ch; overflow-wrap: anywhere; }
  .onboarding .breadcrumb { display: inline-block; margin-bottom: 12px; font-size: 14px; }
  .onboarding .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 18px;
    box-shadow: none; margin: 0; padding: clamp(17px, 3.7vw, 30px); min-width: 0;
  }
  .onboarding .card + .card { margin-top: 14px; }
  .onboarding :is(.card, .setup-summary) h2 { margin: 0 0 10px; font-size: clamp(21px, 3vw, 24px); font-weight: 650; letter-spacing: -.035em; line-height: 1.18; }
  .onboarding .card > p { margin: 0 0 14px; }
  .onboarding .card > p:last-child { margin-bottom: 0; }
  .onboarding .card > form { margin-top: 16px; }
  .onboarding :is(.note, .meta, .hint) { color: var(--muted); font-size: 14px; font-weight: 400; }
  .onboarding label { color: var(--ink); font-size: 14px; font-weight: 625; }
  .onboarding input:is([type="email"], [type="text"], [type="password"]) {
    display: block; width: 100%; min-height: 46px; height: auto; padding: .65rem .8rem;
    border: 1px solid var(--input-border); border-radius: 9px; background: var(--surface);
    color: var(--ink); font: inherit; font-size: 16px; font-weight: 400; line-height: 1.4;
  }
  .onboarding input:focus { border-color: var(--blue); box-shadow: none; }
  .onboarding label > input { margin-top: 5px; }
  .onboarding .password-control { position: relative; }
  .onboarding .password-control input { padding-right: 48px; }
  .onboarding .password-control .password-eye {
    position: absolute; top: 50%; right: 3px; transform: translateY(-50%);
    display: grid; place-items: center; width: 40px; height: 40px; min-height: 0;
    padding: 0; border: 0; border-radius: 8px; color: var(--muted); background: transparent;
  }
  .onboarding .password-control .password-eye:hover { color: var(--blue); background: var(--tint); }
  .password-eye svg { width: 17px; height: 17px; }
  .password-eye[aria-pressed="false"] .eye-closed, .password-eye[aria-pressed="true"] .eye-open { display: none; }
  .password-feedback { margin: 5px 0 0; }
  .password-feedback:empty { display: none; }
  .onboarding .password-feedback[data-invalid] { color: #852d22; }
  .onboarding :is(button, a.button, a.pill) {
    display: inline-flex; align-items: center; justify-content: center; min-height: 44px; height: auto;
    padding: .62rem 1.05rem; border: 1px solid transparent; border-radius: 9px;
    background: var(--blue); color: #fff; font: inherit; font-size: 15px; font-weight: 650;
    text-decoration: none; cursor: pointer;
  }
  .onboarding :is(button, a.button, a.pill):hover { background: var(--blue-pressed); text-decoration: none; }
  .onboarding :is(button.secondary, button.quiet, a.pill.quiet) { background: transparent; color: var(--blue); border-color: var(--input-border); }
  .onboarding :is(button.secondary, button.quiet, a.pill.quiet):hover { background: var(--tint); }
  .onboarding button.danger { color: #913c30; border-color: #dfbcb5; }
  .onboarding button.danger:hover { background: #fbede8; }
  .onboarding :is(button:disabled, [aria-disabled="true"]) { opacity: .65; cursor: wait; }
  .onboarding .actions { display: flex; flex-wrap: wrap; align-items: center; margin-top: 18px; gap: 8px 14px; }
  .onboarding :is(.error, .banner, .notice) { margin: 0 0 14px; padding: 12px 14px; border-radius: 9px; font-size: 14px; }
  .onboarding .error { background: #fbede8; color: #852d22; border-left: 3px solid #aa4a3b; }
  .onboarding :is(.banner, .notice) { background: var(--tint); color: var(--positive); }
  .onboarding [hidden] { display: none !important; }
  .setup-loading { display: flex; align-items: center; gap: 9px; }
  .setup-spinner {
    flex: 0 0 16px; height: 16px; border: 2px solid #c8d8ca; border-top-color: var(--blue);
    border-radius: 50%; animation: setup-spin .75s linear infinite;
  }
  @keyframes setup-spin { to { transform: rotate(1turn); } }
  @media (prefers-reduced-motion: reduce) { .setup-spinner { animation: none; } }
  .setup-progress {
    display: flex; flex-wrap: wrap; align-items: center; gap: 3px clamp(9px, 3vw, 22px);
    margin: 0 0 22px; padding: 0 0 13px; list-style: none; border-bottom: 1px solid var(--border);
  }
  .setup-progress li {
    display: flex; align-items: center; gap: 6px; min-height: 22px; color: var(--muted); font-size: 13px;
  }
  .setup-progress .current { color: var(--blue); font-weight: 750; }
  .setup-marker {
    display: grid; place-items: center; width: 15px; height: 15px; border: 1px solid #a4b0a6;
    border-radius: 50%; font-size: 10px; line-height: 1;
  }
  .complete .setup-marker { color: var(--blue); background: var(--tint); border-color: var(--tint); }
  .current .setup-marker { border: 4px solid var(--blue); }
  .visually-hidden {
    position: absolute; width: 1px; height: 1px; overflow: hidden; white-space: nowrap; clip-path: inset(50%);
  }
  .onboarding input.visually-hidden { width: 1px; height: 1px; min-height: 0; padding: 0; border: 0; }
  .setup-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(185px, 242px); align-items: start; gap: clamp(18px, 4vw, 34px); }
  .setup-content { min-width: 0; }
  .setup-summary { padding: 5px 0 12px; overflow-wrap: anywhere; }
  .onboarding .setup-summary h2 { font-size: 16px; letter-spacing: -.015em; }
  .setup-summary dl { margin: 0; }
  .setup-summary dl > div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 10px; padding: 9px 0; border-bottom: 1px solid var(--border); font-size: 13px; }
  .setup-summary dt { color: var(--muted); }
  .setup-summary dd { margin: 0; font-weight: 600; }
  @media (max-width: 700px) {
    .setup-layout { grid-template-columns: 1fr; gap: 22px; }
  }
  @media (max-width: 410px) {
    .setup-progress li { font-size: 12px; gap: 4px; }
    .setup-marker { width: 12px; height: 12px; }
    .current .setup-marker { border-width: 3px; }
  }
`;
