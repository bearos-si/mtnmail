import { escapeHtml as esc } from "./pages.js";

const publicPages = {
  "/": {
    title: "MTNMail | Custom Domain Email Hosting",
    description: "Host email on a domain you own with MTNMail (Mountain Mail). Create custom email addresses with webmail, a calendar, and optional AI agent access.",
  },
  "/agents": {
    title: "Connect an AI Agent to MTNMail | Email and Calendar MCP",
    description: "Connect an MCP-compatible AI agent to an MTNMail mailbox. Set up a mailbox API key to search email, prepare drafts, and manage calendar events.",
  },
};

type PublicPage = keyof typeof publicPages;

export function publicPageHead(origin: string, path: PublicPage): string {
  const { title, description } = publicPages[path];
  const canonical = new URL(path, origin).href;
  const home = new URL("/", origin).href;
  const logo = new URL("/apple-touch-icon.png", origin).href;
  const socialImage = new URL("/mtnmail-social.png", origin).href;
  const socialImageAlt = "MTNMail wordmark and mountain-shaped M logo";
  const organizationId = `${home}#organization`;
  const websiteId = `${home}#website`;
  const markup = path === "/" ? {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "Organization", "@id": organizationId, name: "MTNMail", alternateName: "Mountain Mail", url: home, logo },
      { "@type": "WebSite", "@id": websiteId, name: "MTNMail", alternateName: "Mountain Mail", url: home, publisher: { "@id": organizationId } },
      { "@type": "Service", name: "MTNMail Custom Domain Email Hosting", serviceType: "Email hosting", url: home, description, provider: { "@id": organizationId } },
    ],
  } : {
    "@context": "https://schema.org", "@type": "TechArticle", headline: "Connect MTNMail to an AI agent",
    description, url: canonical, mainEntityOfPage: canonical, inLanguage: "en",
    publisher: { "@type": "Organization", "@id": organizationId, name: "MTNMail", url: home },
  };

  return `<title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}">
    <link rel="canonical" href="${esc(canonical)}">
    <meta property="og:type" content="${path === "/" ? "website" : "article"}">
    <meta property="og:site_name" content="MTNMail">
    <meta property="og:title" content="${esc(title)}">
    <meta property="og:description" content="${esc(description)}">
    <meta property="og:url" content="${esc(canonical)}">
    <meta property="og:image" content="${esc(socialImage)}">
    <meta property="og:image:type" content="image/png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="600">
    <meta property="og:image:alt" content="${socialImageAlt}">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:site" content="@mtnemail">
    <meta name="twitter:title" content="${esc(title)}">
    <meta name="twitter:description" content="${esc(description)}">
    <meta name="twitter:image" content="${esc(socialImage)}">
    <meta name="twitter:image:alt" content="${socialImageAlt}">
    <script type="application/ld+json">${JSON.stringify(markup).replaceAll("<", "\\u003c")}</script>`;
}

export function robotsTxt(origin: string): string {
  return [
    "User-agent: *",
    "Disallow: /mcp",
    "Disallow: /jmap",
    "Disallow: /.well-known/jmap",
    "Disallow: /internal/",
    "Disallow: /v1/",
    "Disallow: /webhooks/",
    "Disallow: /calendar/rsvp",
    "",
    `Sitemap: ${new URL("/sitemap.xml", origin).href}`,
    "",
  ].join("\n");
}

export function sitemapXml(origin: string): string {
  const urls = Object.keys(publicPages).map((path) => `  <url><loc>${esc(new URL(path, origin).href)}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

export function llmsTxt(origin: string): string {
  return `# MTNMail

> MTNMail (Mountain Mail) hosts email for domains you own. It provides custom email addresses, webmail, a calendar, and optional mailbox access through the Model Context Protocol (MCP).

## Public pages

- [Custom domain email hosting](${new URL("/", origin).href}): What MTNMail includes, what you need to get started, and current pricing.
- [AI agent setup](${new URL("/agents", origin).href}): How to connect an MCP-compatible agent and use a mailbox API key.
- [AI agent setup in Markdown](${new URL("/agents.md", origin).href}): Plain-text version of the setup guide.
`;
}
