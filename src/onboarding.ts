type SetupStage = "account" | "domain" | "dns" | "billing" | "mailbox" | "complete";

export function setupProgress(current: SetupStage, billingEnabled: boolean): string {
  const stages = [
    ["account", "Account"], ["domain", "Domain"], ["dns", "DNS"], ["billing", "Billing"], ["mailbox", "Mailbox"],
  ].filter(([stage]) => stage !== "billing" || billingEnabled);
  const currentIndex = current === "complete" ? stages.length : stages.findIndex(([stage]) => stage === current);
  return `<ol class="setup-progress" aria-label="Setup progress">${stages.map(([stage, label], index) => {
    const done = index < currentIndex;
    const active = stage === current;
    return `<li class="${done ? "complete" : active ? "current" : "upcoming"}"${active ? ' aria-current="step"' : ""}>
      <span class="setup-marker" aria-hidden="true">${done ? "✓" : ""}</span><span>${label}${done ? '<span class="visually-hidden"> complete</span>' : ""}</span>
    </li>`;
  }).join("")}</ol>`;
}

export function onboardingHeader(accountLabel: string, signOut = ""): string {
  return `<header class="portal-header"><div class="portal-nav">
    <a class="portal-brand" href="/">MTNMail<span aria-hidden="true">.</span></a>
    <nav aria-label="Main"><a href="/users">${accountLabel}</a><a href="/mtnmail/">Webmail</a>${signOut}</nav>
  </div></header>`;
}

export const onboardingStyle = `
  .onboarding {
    --ink: #1d1d1f; --muted: #636369; --blue: #0071e3; --blue-pressed: #0064cb;
    --canvas: #f5f5f7; --surface: #fff; --border: #e5e5ea; --input-border: #d2d2d7;
    --tint: #f0f6ff; --label: var(--ink); --secondary: var(--muted); --bg: var(--canvas);
    --card: var(--surface); --line: var(--border); --fill: #eeeef1;
    margin: 0; color: var(--ink); background: var(--canvas); color-scheme: light;
    font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .onboarding *, .onboarding *::before, .onboarding *::after { box-sizing: border-box; }
  .onboarding a { color: #0066cc; text-underline-offset: .18em; }
  .onboarding a:hover { text-decoration: underline; }
  .onboarding :is(a, button, input, summary):focus-visible { outline: 2px solid #0066cc; outline-offset: 3px; }
  .portal-header {
    position: sticky; top: 0; z-index: 2; background: rgb(255 255 255 / 90%);
    border-bottom: 1px solid var(--border); backdrop-filter: blur(20px);
  }
  .portal-nav {
    max-width: 1080px; min-height: 64px; margin: 0 auto; padding: 10px 24px;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 16px;
  }
  .onboarding a.portal-brand { color: var(--ink); font-size: 22px; font-weight: 700; letter-spacing: -.045em; text-decoration: none; }
  .portal-brand span { color: var(--blue); }
  .portal-nav nav { display: flex; flex-wrap: wrap; align-items: center; gap: 0 20px; }
  .portal-nav nav a, .onboarding .portal-nav nav button { color: var(--ink); font-size: 14px; font-weight: 500; }
  .portal-nav nav a { display: inline-flex; align-items: center; min-height: 40px; text-decoration: none; }
  .portal-nav nav form { margin: 0; }
  .onboarding .portal-nav nav button.quiet { min-height: 40px; margin: 0; padding: 0; background: transparent; border: 0; color: var(--ink); }
  .onboarding .portal-nav nav button:hover { text-decoration: underline; }
  .onboarding .portal-main { width: min(100%, 1080px); margin: 0 auto; padding: 50px 24px 72px; }
  .onboarding .portal-heading { margin: 0 0 26px; }
  .onboarding .portal-heading h1 {
    margin: 0; font-size: clamp(36px, 5vw, 52px); line-height: 1.07; letter-spacing: -.045em;
    font-weight: 650; overflow-wrap: anywhere;
  }
  .onboarding .portal-heading p { margin: 12px 0 0; color: var(--muted); max-width: 44ch; }
  .onboarding .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 24px;
    box-shadow: none; margin: 0; padding: clamp(20px, 4vw, 34px); min-width: 0;
  }
  .onboarding .card + .card { margin-top: 16px; }
  .onboarding :is(.card, .setup-summary) h2 { margin: 0 0 10px; font-size: clamp(23px, 3vw, 29px); font-weight: 650; letter-spacing: -.035em; line-height: 1.18; }
  .onboarding .card > p { margin: 0 0 14px; }
  .onboarding .card > p:last-child { margin-bottom: 0; }
  .onboarding .card > form { margin-top: 18px; }
  .onboarding :is(.note, .meta, .hint) { color: var(--muted); font-size: 14px; font-weight: 400; }
  .onboarding label { color: var(--ink); font-size: 14px; font-weight: 600; }
  .onboarding input:is([type="email"], [type="text"], [type="password"]) {
    display: block; width: 100%; min-height: 48px; height: auto; padding: .66rem .82rem;
    border: 1px solid var(--input-border); border-radius: 12px; background: var(--surface);
    color: var(--ink); font: inherit; font-size: 16px; font-weight: 400; line-height: 1.4;
  }
  .onboarding input:focus { border-color: var(--blue); box-shadow: none; }
  .onboarding label > input { margin-top: 5px; }
  .onboarding :is(button, a.button, a.pill) {
    display: inline-flex; align-items: center; justify-content: center; min-height: 44px; height: auto;
    padding: .62rem 1.05rem; border: 1px solid transparent; border-radius: 999px;
    background: var(--blue); color: #fff; font: inherit; font-size: 15px; font-weight: 600;
    text-decoration: none; cursor: pointer;
  }
  .onboarding :is(button, a.button, a.pill):hover { background: var(--blue-pressed); text-decoration: none; }
  .onboarding :is(button.secondary, button.quiet, a.pill.quiet) { background: #fff; color: #0066cc; border-color: var(--input-border); }
  .onboarding :is(button.secondary, button.quiet, a.pill.quiet):hover { background: var(--tint); }
  .onboarding button.danger { color: #9f3327; border-color: #f0ccc6; }
  .onboarding button.danger:hover { background: #fff0ed; }
  .onboarding .actions { display: flex; flex-wrap: wrap; align-items: center; margin-top: 18px; gap: 8px 12px; }
  .onboarding :is(.error, .banner, .notice) { margin: 0 0 16px; padding: 12px 14px; border-radius: 12px; font-size: 14px; }
  .onboarding .error { background: #fff0ed; color: #922b21; }
  .onboarding :is(.banner, .notice) { background: var(--tint); color: #174576; }
  .onboarding [hidden] { display: none !important; }
  .setup-loading { display: flex; align-items: center; gap: 9px; }
  .setup-spinner {
    flex: 0 0 16px; height: 16px; border: 2px solid #c6dbf6; border-top-color: var(--blue);
    border-radius: 50%; animation: setup-spin .75s linear infinite;
  }
  @keyframes setup-spin { to { transform: rotate(1turn); } }
  @media (prefers-reduced-motion: reduce) { .setup-spinner { animation: none; } }
  .setup-progress {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 130px), 1fr)); gap: 8px;
    margin: 0 0 24px; padding: 0; list-style: none;
  }
  .setup-progress li {
    display: flex; align-items: center; gap: 9px; min-width: 0; padding: 9px 12px;
    border: 1px solid var(--border); border-radius: 12px; background: var(--surface);
    color: var(--muted); font-size: 13px; font-weight: 550;
  }
  .setup-progress .current { background: var(--tint); border-color: #9cc2f1; color: #0055a8; }
  .setup-marker {
    display: grid; place-items: center; flex: 0 0 20px; height: 20px; border: 1px solid #a2a2aa;
    border-radius: 50%; font-size: 12px; line-height: 1;
  }
  .complete .setup-marker { background: var(--ink); border-color: var(--ink); color: #fff; }
  .current .setup-marker { border: 5px solid #0066cc; background: #fff; }
  .visually-hidden {
    position: absolute; width: 1px; height: 1px; overflow: hidden; white-space: nowrap; clip-path: inset(50%);
  }
  .setup-layout { display: grid; grid-template-columns: minmax(0, 2.05fr) minmax(0, 1fr); align-items: start; gap: 24px; }
  .setup-content { min-width: 0; }
  .setup-summary { padding: 19px 4px 16px 8px; overflow-wrap: anywhere; }
  .onboarding .setup-summary h2 { font-size: 21px; }
  .setup-summary dl { margin: 0; }
  .setup-summary dl > div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 12px; padding: 12px 0; border-bottom: 1px solid #dfe0e4; font-size: 14px; }
  .setup-summary dt { color: var(--muted); }
  .setup-summary dd { margin: 0; font-weight: 550; }
  @media (max-width: 760px) {
    .onboarding .portal-main { padding: 34px 20px 48px; }
    .setup-layout { grid-template-columns: 1fr; gap: 12px; }
    .setup-summary { padding-inline: 0; }
  }
  @media (max-width: 440px) {
    .portal-nav { padding: 9px 20px; }
    .portal-nav nav { gap: 0 12px; }
    .setup-progress { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .setup-progress li { padding-inline: 8px; gap: 6px; }
    .setup-marker { flex-basis: 16px; height: 16px; }
    .current .setup-marker { border-width: 4px; }
  }
  @media (max-width: 360px) {
    .setup-progress { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
`;
