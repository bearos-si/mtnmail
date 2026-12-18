import type { DnsProviderName } from "./dns-provider.js";

export type CredentialField = {
  name: "username" | "token" | "secret";
  label: string;
  secret: boolean;
};

/** One way a provider accepts a DNS write. `api` is the current scheme. `classic` is an older key pair the same API still accepts. */
export type CredentialScheme = {
  action: "dns-api" | "dns-api-classic";
  title: string;
  fields: CredentialField[];
};

export type ProviderGuide = {
  provider: DnsProviderName;
  label: string;
  /** Page that creates the credential. */
  signInUrl: string;
  /** How that page is labeled on the button. */
  signInLabel: string;
  /** Official instructions for the credential. */
  docUrl: string;
  docLabel: string;
  steps: string[];
  dnsUrl: string;
  dnsSteps: string;
  /** Shown once. These APIs reject the password that opens the provider website. */
  passwordNote: string;
  schemes: CredentialScheme[];
};

const token = (label: string): CredentialField => ({ name: "token", label, secret: true });

export const providerGuides: Record<DnsProviderName, ProviderGuide> = {
  namecom: {
    provider: "namecom",
    label: "Name.com",
    signInUrl: "https://www.name.com/account/settings/api",
    signInLabel: "Sign in at Name.com",
    docUrl: "https://docs.name.com/guides/getting-started",
    docLabel: "Name.com API token guide",
    dnsUrl: "https://www.name.com/account/domain",
    dnsSteps: "Open My Domains, select your domain, then open Manage DNS Records.",
    steps: [
      "Sign in at Name.com and open Account Settings, then Security, then API Tokens.",
      "Create a production token and copy the API username with it.",
      "If two-factor authentication is on, turn on name.com API Access on that Security page.",
    ],
    passwordNote: "Name.com's DNS API takes the API username and token. The website password stays at Name.com.",
    schemes: [
      {
        action: "dns-api",
        title: "API username and token",
        fields: [
          { name: "username", label: "API username", secret: false },
          token("API token"),
        ],
      },
    ],
  },
  hostinger: {
    provider: "hostinger",
    label: "Hostinger",
    signInUrl: "https://hpanel.hostinger.com/",
    signInLabel: "Sign in at Hostinger",
    docUrl: "https://www.hostinger.com/support/10840865-what-is-hostinger-api/",
    docLabel: "How to create a Hostinger API token",
    dnsUrl: "https://hpanel.hostinger.com/",
    dnsSteps: "In hPanel, choose Domains, then DNS. Select your domain to open its DNS records.",
    steps: [
      "Sign in to the Hostinger dashboard.",
      "Open API under Dev tools, then API tokens, then New token.",
      "Name the token, choose an expiration, and generate it. Copy it on that screen.",
    ],
    passwordNote: "Hostinger's DNS API takes this bearer token. The dashboard password stays at Hostinger.",
    schemes: [
      {
        action: "dns-api",
        title: "API token",
        fields: [token("API token")],
      },
    ],
  },
  godaddy: {
    provider: "godaddy",
    label: "GoDaddy",
    signInUrl: "https://developer.godaddy.com/en/personal-access-token",
    signInLabel: "Sign in at GoDaddy",
    docUrl: "https://developer.godaddy.com/en/docs/api-users/auth/how-to",
    docLabel: "GoDaddy authentication guide",
    dnsUrl: "https://dcc.godaddy.com/",
    dnsSteps: "In Domain Portfolio, select your domain and open DNS.",
    steps: [
      "Sign in on the GoDaddy personal access token page and generate a token.",
      "Allow Domains read (domains.domain:read) and DNS update (domains.dns:update).",
      "Copy the token. GoDaddy shows it once.",
    ],
    passwordNote: "GoDaddy's DNS API takes the personal access token, or the older key and secret. The website password stays at GoDaddy.",
    schemes: [
      {
        action: "dns-api",
        title: "Personal access token",
        fields: [token("Personal access token")],
      },
      {
        action: "dns-api-classic",
        title: "Classic key and secret",
        fields: [
          { name: "username", label: "API key", secret: false },
          { name: "secret", label: "API secret", secret: true },
        ],
      },
    ],
  },
  dynadot: {
    provider: "dynadot",
    label: "Dynadot",
    signInUrl: "https://www.dynadot.com/account/domain/setting/api.html",
    signInLabel: "Open Dynadot API settings",
    docUrl: "https://www.dynadot.com/help/question/find-API-settings",
    docLabel: "Dynadot API key guide",
    dnsUrl: "https://www.dynadot.com/account/domain/name/list.html",
    dnsSteps: "Open Manage Domains, select the domain, choose DNS Settings, then select Dynadot DNS.",
    steps: [
      "Enable Dynadot DNS for the domain in Manage Domains.",
      "Open Tools, then API, and unlock your account to view the production key and secret key.",
      "If your API settings restrict IP addresses, add the IP address of the MTNMail server.",
    ],
    passwordNote: "Copy the Production Key and Secret Key from Dynadot’s API settings.",
    schemes: [{ action: "dns-api", title: "Dynadot production credentials", fields: [
      token("Production API key"), { name: "secret", label: "API secret key", secret: true },
    ] }],
  },
};

export function providerGuide(provider: DnsProviderName): ProviderGuide {
  return providerGuides[provider];
}
