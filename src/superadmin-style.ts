export const superadminStyle = `
  .superadmin .portal-main { width: min(100%, 1160px); }
  .superadmin .narrow { width: min(100%, 490px); margin: 12px auto 0; }
  .superadmin .portal-heading { margin-bottom: 22px; }
  .superadmin .portal-heading h1 { font-size: clamp(38px, 5.6vw, 60px); }
  .superadmin .narrow form { margin-top: 0; }
  .operations-nav { display: flex; gap: 4px 18px; flex-wrap: wrap; margin: 0 0 20px; }
  .operations-nav a { padding: 5px 0; font-size: 14px; font-weight: 640; }
  .operations-sections { display: grid; gap: 18px; }
  .operations-sections :is(section, #superadmin-accounts) { scroll-margin-top: 18px; }
  .superadmin .operations-sections .card { margin: 0; }
  .metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 18px; }
  .metric { padding: 14px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: 13px; }
  .metric span { display: block; color: var(--muted); font-size: 13px; font-weight: 650; }
  .metric strong { display: block; margin-top: 3px; font-size: clamp(17px, 2.4vw, 25px); letter-spacing: -.04em; overflow-wrap: anywhere; }
  .metric p { margin: 3px 0 0; color: var(--muted); font-size: 13px; }
  .metric.warn { background: #fbf5e8; border-color: #e7d9b9; }
  .metric.warn strong { color: var(--warning); }
  .metric.bad { background: #fbede8; border-color: #dfbcb5; }
  .metric.bad strong { color: #852d22; }
  .operations-grid { display: grid; gap: 18px; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
  .superadmin .pill { background: #f7efde; color: var(--warning); }
  .superadmin .pill.ready { background: var(--tint); color: var(--positive); }
  .superadmin .pill.neutral { background: var(--fill); color: var(--muted); }
  .superadmin .pill.paused { background: #fbede8; color: #852d22; }
  .superadmin .account-list { margin: 10px 0 0; }
  .account-row {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start;
    gap: 10px 14px; padding: 14px 0; overflow-wrap: anywhere;
  }
  .account-row:last-child { padding-bottom: 0; }
  .account-overview { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
  .superadmin button.account-toggle {
    flex: 0 0 44px; min-height: 44px; padding: 0; font-size: 20px; line-height: 1;
  }
  .account-row > .pill { align-self: center; justify-self: end; }
  .account-domains { grid-column: 1 / -1; padding: 12px 14px; border-radius: 9px; background: var(--canvas); }
  .account-domains > ul { margin: 0; padding: 0; list-style: none; }
  .account-domains ul ul { margin: 3px 0 0; padding-left: 1.25em; font-size: 14px; }
  .account-domains > ul > li + li { border-top: 1px solid var(--border); margin-top: 8px; padding-top: 8px; }
  .account-domains p, .account-pending { margin: 3px 0 0; }
  .account-management, .account-pending { grid-column: 1 / -1; margin: 0 0 0 54px; }
  .superadmin summary { width: fit-content; color: var(--blue); font-size: 14px; }
  .superadmin details[open] > summary { margin-bottom: 8px; }
  .account-management form { min-width: 0; padding: 12px; background: var(--canvas); border-radius: 9px; }
  .account-management form p, .control-detail { margin: 6px 0 0; }
  .account-management form label { margin-top: 0; }
  .account-management .actions { margin-top: 10px; }
  .superadmin button.secondary.danger { color: #913c30; border-color: #dfbcb5; }
  .superadmin button.secondary.danger:hover { background: #fbede8; }
  .superadmin :is(select, input[type="date"]) {
    display: block; width: 100%; min-width: 0; min-height: 46px; height: auto; padding: .65rem .8rem;
    background: var(--surface); color: var(--ink); border: 1px solid var(--input-border); border-radius: 9px;
    font: inherit; line-height: 1.4;
  }
  .superadmin select:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
  .superadmin [disabled] { cursor: default; }
  .superadmin .service-status { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; }
  .superadmin .service-setting { margin-top: 17px; padding-top: 4px; border-top: 1px solid var(--border); }
  .promo-fields { display: grid; gap: 12px; grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .promo-list, .activity-list { list-style: none; padding: 0; margin: 12px 0 0; }
  .promo-list li, .activity-list li { border-top: 1px solid var(--border); padding: 9px 0; overflow-wrap: anywhere; }
  .promo-list li:last-child, .activity-list li:last-child { padding-bottom: 0; }
  .promo-list li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 14px; }
  .activity-list .meta { display: block; }
  .operations-footer { margin-top: 18px; }
  .operations-footer p { max-width: 64ch; }
  @media (max-width: 760px) {
    .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .operations-grid { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 510px) {
    .operations-nav { column-gap: 12px; }
    .operations-nav a { font-size: 13px; }
    .promo-fields { grid-template-columns: minmax(0, 1fr); gap: 0; }
    .account-row { grid-template-columns: minmax(0, 1fr); gap: 8px; }
    .account-row > .pill { justify-self: start; margin-left: 54px; }
    .account-management, .account-pending { margin-left: 0; }
    .account-management .split { grid-template-columns: minmax(0, 1fr); }
  }
`;
