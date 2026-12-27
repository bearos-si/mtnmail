const preferences = document.querySelector("#analytics-preferences");
const settings = document.querySelector("#analytics-settings");
const canonical = new URL(document.querySelector('link[rel="canonical"]').href);
const campaignFields = {
  utm_source: "campaign_source",
  utm_medium: "campaign_medium",
  utm_campaign: "campaign_name",
};
const parameters = new URLSearchParams(location.search);
const campaign = {};
let publicVisit = canonical.origin === location.origin && canonical.pathname === location.pathname;
for (const [name, value] of parameters) {
  if (!Object.hasOwn(campaignFields, name) || !/^[a-z0-9_. -]{1,80}$/i.test(value)) {
    publicVisit = false;
    break;
  }
  campaign[campaignFields[name]] = value;
}

if (publicVisit) {
  const measurementId = preferences.dataset.measurementId;
  const preferenceKey = "mtnmail.analytics";
  const cookiePrefix = "mtnmail";
  const disabledFlag = "ga-disable-" + measurementId;
  let initialized = false;

  function readChoice() {
    try {
      return localStorage.getItem(preferenceKey);
    } catch {
      return null;
    }
  }

  function clearAnalyticsCookies() {
    for (const entry of document.cookie.split(";")) {
      const name = entry.split("=")[0].trim();
      if (name === cookiePrefix + "_ga" || name.startsWith(cookiePrefix + "_ga_")) {
        const expired = name + "=; Max-Age=0; Path=/; SameSite=Lax";
        document.cookie = expired;
        document.cookie = expired + "; Domain=" + location.hostname;
      }
    }
  }

  function startAnalytics() {
    window[disabledFlag] = false;
    if (initialized) return;
    initialized = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag("consent", "default", {
      analytics_storage: "granted",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
    let referrerOrigin = "";
    if (document.referrer) {
      const referrer = new URL(document.referrer);
      if (referrer.protocol === "https:" || referrer.protocol === "http:") referrerOrigin = referrer.origin;
    }
    window.gtag("set", {
      page_location: canonical.href,
      page_referrer: referrerOrigin,
      ...campaign,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    });
    window.gtag("js", new Date());
    window.gtag("config", measurementId, { cookie_prefix: cookiePrefix, cookie_domain: location.hostname });

    const tag = document.createElement("script");
    tag.async = true;
    tag.referrerPolicy = "origin";
    tag.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(measurementId);
    document.head.append(tag);
  }

  function setChoice(choice) {
    try {
      localStorage.setItem(preferenceKey, choice);
    } catch {
      // The choice can still apply to the current page.
    }
    applyChoice(choice);
    settings.focus({ preventScroll: true });
  }

  function applyChoice(choice) {
    preferences.hidden = choice === "allow" || choice === "decline";
    settings.setAttribute("aria-expanded", String(!preferences.hidden));
    if (choice === "allow") {
      startAnalytics();
    } else {
      window[disabledFlag] = true;
      clearAnalyticsCookies();
    }
  }

  settings.hidden = false;
  settings.addEventListener("click", () => {
    preferences.hidden = !preferences.hidden;
    settings.setAttribute("aria-expanded", String(!preferences.hidden));
    if (!preferences.hidden) preferences.focus();
  });
  document.querySelector("#analytics-allow").addEventListener("click", () => setChoice("allow"));
  document.querySelector("#analytics-decline").addEventListener("click", () => setChoice("decline"));
  window.addEventListener("storage", (event) => {
    if (event.key === preferenceKey || event.key === null) applyChoice(readChoice());
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) applyChoice(readChoice());
  });
  applyChoice(readChoice());
}
