# Mtnmail specification

Status: current product spec. The hostname and the Brevo account-wide cap were closed on 2026-12-12 in [§18](#18-closed-decisions).

Date: 2026-12-10. Closed decisions: 2026-12-12.

Mtnmail is a multi-tenant mail and calendar host. One server runs the mail engine. One Brevo account relays outbound mail for every customer domain. Customers never receive a server of their own and never receive a Brevo account of their own.

The public application is `https://mtnmail.microdetect.xyz`. Domain admins, mailbox users, and AI agents all use that origin. The platform domain is `mtnmail.microdetect.xyz`. Inbound MX, DMARC, and operational mail derive from it. There is no separate `app.` hostname. Where this document says `app.<platform-domain>`, that means `https://mtnmail.microdetect.xyz`.

| Name | Value |
| --- | --- |
| Public app, webmail, calendar, customer agent | `https://mtnmail.microdetect.xyz` |
| Inbound MX | `mx.mtnmail.microdetect.xyz` |
| DMARC reports | `dmarc@mtnmail.microdetect.xyz` |
| Operational mail | `noreply@mtnmail.microdetect.xyz` |
| Superadmin | `127.0.0.1` on the server only |

## 1. Product

Two kinds of person use the same site, plus a superadmin who does not.

**Domain admin.** Creates an Mtnmail account with email and password, or with Google, in a new Google Identity Platform project. Signs in, adds up to 5 domains, and publishes the DNS records the site shows. The site stays on **Verifying for Mtnmail** until those records are in place and Brevo has accepted the domain. After that, this person is the admin of that domain. They create mailbox addresses and passwords. Each address is $1 USD per month after a 3-day trial. They can generate an API key so an AI agent can use that mailbox's mail and calendar.

**Mailbox user.** Does not create an Mtnmail account. Someone who has the address `east@asdfs.site` and the password the admin set opens the public app, signs in with that address and password, and uses mail and calendar there. They can create an API key for themselves when the admin has not locked API access on that mailbox.

**AI agent.** Uses `east@asdfs.site` plus an API key. It connects to `https://app.<platform-domain>/mcp` and can read and send mail and use the calendar, inside the send cap. It cannot administer the domain, create addresses, or see billing.

**Superadmin.** A separate account that exists only on the server. The dashboard and its API listen on localhost. See [§12](#12-superadmin).

Example:

1. A person creates an Mtnmail account and verifies `asdfs.site`.
2. They create `east@asdfs.site` with a password. Stripe starts a 3-day trial for that seat, then charges $1 per month.
3. East signs in at the public app with `east@asdfs.site` and that password.
4. The admin, or East, generates an API key. An agent signs in with that address and key and uses mail and calendar. The admin can revoke either key.

The domain admin's Google or email login is not a mailbox. Reading `east@asdfs.site` requires East's password or East's API key. The admin can reset that password and revoke any key. The admin cannot open the mailbox by using the admin session alone.

## 2. Repository boundary

`mtnmail/` is the future repository. It builds and runs with no checkout of Bearmail or Bearportal beside it. It does not call their installers, import their packages, or SSH into a host that those projects provisioned.

Bearmail and Bearportal are references for behavior that already works:

| Reference | What is worth copying, then owning inside this repo |
| --- | --- |
| Bearmail | How a Stalwart host sends remote mail through Brevo, how DKIM is produced, how the web client talks JMAP, and the mail and calendar tools an agent needs. |
| Bearportal | Google Identity Platform for email/password and Google sign-in, the Brevo domain HTTP calls (`POST /v3/senders/domains`, publish the returned records, `PUT .../authenticate`, trust only the next GET), Stripe subscription wiring, and encrypted secret storage. |

After a copy, the code is Mtnmail's. The Bearportal model of one server and one Brevo account per customer is not used.

The mail engine is Stalwart, community edition, built without the `enterprise` Cargo feature (`--no-default-features --features rocks`). The Bearmail tree currently defaults that feature on. Mtnmail does not ship that build and does not create Stalwart `Tenant` objects, `member_tenant_id`, or tenant-admin roles. Tenancy is rows in Mtnmail's database. [§8](#8-how-the-backend-is-multi-tenant) is the concrete account of how that works.

## 3. Architecture

```text
Public internet                         The server, loopback only
mtnmail.microdetect.xyz                 127.0.0.1 superadmin portal
   HTTPS                                127.0.0.1 superadmin API
   |                                          |
   v                                          v
Mtnmail app  ---- localhost JMAP/admin ----> Stalwart (community build)
   |  identity sessions                         ^
   |  mailbox sessions                          | SMTP :25
   |  customer MCP                              |
   |  Stripe, Brevo REST                        mx.<platform-domain>
   |                                          |
   +---- PostgreSQL                           | remote mail only
                                              v
                                         mtnmail-gate
                                              |
                                              v
                                         Brevo SMTP
                                         one account, many domains
```

| Piece | Role |
| --- | --- |
| Mtnmail app | The public website, admin console, webmail, calendar, customer MCP, billing, DNS checklist, and domain verifier. |
| PostgreSQL | Accounts, domains, mailbox records, API-key ids, subscriptions, and the send ledger. On the same machine for v1. |
| Stalwart | Mail store, calendar store, inbound SMTP, DKIM signing, local delivery. Management API and JMAP listen on localhost. |
| mtnmail-gate | Local SMTP hop. Reserves send budget, then relays to `smtp-relay.brevo.com:587`. |
| Brevo | One REST API key and one SMTP login for the whole service. Every verified customer domain is a sender domain on this account. A second, unused account is v2. |
| Caddy | TLS for the public app only. It does not route `/superadmin`. |
| Superadmin portal | Dashboard and agent API bound to `127.0.0.1`. |

v1 runs this set on one machine: **2 vCPU, 8 GB memory, 300 GB balanced persistent disk**. Mtnmail does not create cloud VMs.

Customer domains do not use `mail.<their-domain>` or `bearmail.<their-domain>`. MX for every customer points at `mx.<platform-domain>`. People use the one public app.

## 4. Accounts and the two sign-ins

The public app has two sign-in forms.

### Admin account

A new Google Identity Platform project, with the Google provider and the email/password provider. No Firebase client SDK is required. The pattern in Bearportal is the reference: the browser uses Google Identity Services for the Google button; the server talks to Identity Platform REST for email/password, verification mail, password reset, and token refresh.

Rules:

- Email/password accounts verify their email before they can add a domain.
- A Google account with a verified email can add a domain immediately.
- Mtnmail does not store the admin password. Identity Platform stores it.
- The admin session cookie is httpOnly, scoped to the public app.
- This session can add up to 5 domains, see verification, create and delete mailboxes, reset mailbox passwords, generate and revoke any API key on those domains, lock API access per mailbox, and manage the Stripe subscription.
- This session cannot read mailbox contents.

Password reset for this account is sent by Identity Platform. Domain-verified notices and suspension notices are sent from `noreply@<platform-domain>` through Brevo, from a small reserved operational budget that is not taken out of a customer's 5 emails per day.

### Mailbox sign-in

The form asks for the full address and the mailbox password (`east@asdfs.site`). The app checks that password with Stalwart over localhost and then sets a separate httpOnly mailbox session. The browser never receives the Stalwart admin credential and never talks to Stalwart directly.

The mailbox session opens mail and calendar for that address only. It can create or revoke that mailbox's own API key when API access is allowed. It does not show domain settings, other mailboxes, or billing.

The UI labels the forms **Admin sign in** and **Mail sign in**.

## 5. Domain verification

An admin account may verify up to 5 domains. Each domain has its own checklist and its own Brevo registration. All of that admin's mailboxes share one Stripe subscription. Supporting 5 domains does not add a server, a Brevo account, or a Stalwart tenant. The extra product work is a domain switcher, a cap of 5, and deletion of one domain without touching the others. That cost is small, and founders with several projects need it, so v1 includes it.

### Flow

1. The admin enters a domain, for example `asdfs.site`.
2. Mtnmail rejects a value that is not a registrable domain, rejects a sixth domain on the same admin, and rejects a domain already held by any account.
3. Mtnmail creates the domain in Stalwart and in the shared Brevo account, generates this server's DKIM key, and stores the Brevo verification records the API returns.
4. Mtnmail looks up the domain's nameservers. When every nameserver belongs to Name.com, Hostinger, or GoDaddy, the page names that host. A mixed or unknown set stays on the manual path.
5. The status line reads **Verifying for Mtnmail**. For a detected host the page offers three ways to publish the records:
   - The admin copies the rows into the DNS host. **Check the records** reads public DNS.
   - The admin pastes that host's API credential. The fields follow the host: Name.com is an API username and token (HTTP Basic), Hostinger is a bearer token, and GoDaddy is a personal access token (Bearer, scopes `domains.domain:read` and `domains.dns:update`) or the older key and secret (`sso-key`). Each option links to that host's page for creating the credential. Mtnmail writes the records and does not store the credential.
   - The admin signs in at the host from the guide on the page and creates that same credential there. These three hosts do not accept the website password on the DNS API, so the sign-in is how the admin creates the credential. The form under the guide is the one-time write.
6. A worker rechecks public DNS and calls Brevo authenticate plus GET once a minute. The open verification page reloads that status every 15 seconds until the domain is verified.
7. When every required record matches and Brevo's GET reports `authenticated: true` and `verified: true`, the domain becomes **Verified**. The admin can create addresses on it.

Until then, the mailbox form for that domain is unavailable. Verified means both receive and send are allowed to be configured. Outbound still passes the send limits in [§10](#10-send-limits).

The admin can leave the page. Rechecks continue. A wrong record stays visible as expected value versus observed value. The admin can remove an unverified domain and start over. A verified domain's name is fixed.

For any other DNS host, the admin edits the zone themselves. Mtnmail does not collect the password that opens Name.com, Hostinger, or GoDaddy.

### Records shown for `asdfs.site`

| Record | Type | Value |
| --- | --- | --- |
| `asdfs.site` | MX | `10 mx.<platform-domain>` |
| `asdfs.site` | TXT | `v=spf1 include:spf.brevo.com -all` |
| `mtnmail._domainkey.asdfs.site` | TXT | this server's DKIM public key |
| Brevo's hosts | TXT or CNAME | exactly the set Brevo returned, including its one DMARC record |

If the domain already has an SPF TXT, the page shows one replacement TXT that keeps their existing mechanisms and includes `include:spf.brevo.com`. Verification fails while two SPF records are present. The DMARC TXT is Brevo's record only. A second DMARC TXT is not published. Website A and `www` records are not part of the checklist. Existing MX must be replaced by the single Mtnmail MX. A second MX at a worse priority does not count as verified.

`mx.<platform-domain>` is an A/AAAA record on this machine, published once by the superadmin.

### Brevo

One stored account in v1: login email, REST API key, SMTP login, SMTP key, and the account-wide daily ceiling once it is known. REST and SMTP secrets are separate. The REST key stays in the app. The SMTP key stays in the gate. A dark standby Brevo account is v2, not built now. The v1 schema may keep a nullable standby slot so v2 does not require a migration of customer domains, and v1 never sends through it.

Sending uses Brevo's shared IP pool. There is no dedicated IP.

For each new domain:

- `POST /v3/senders/domains` with `{ "name": "<domain>" }`
- show the returned TXT and CNAME records; do not turn a CNAME into a TXT
- on each recheck, `PUT /v3/senders/domains/{domain}/authenticate` and then GET
- treat the domain as Brevo-verified only when that GET has both booleans true

A duplicate-domain response is safe only when this database already owns that domain. Any other duplicate stops for the superadmin. Removing a domain calls Brevo's domain delete and retries until the domain is gone.

This Brevo account can send an **outbound webhook**: Brevo POSTs send events to an external URL. Mtnmail is that URL. One webhook is configured on the account, for transactional events, pointing at `https://app.<platform-domain>/v1/brevo/events/<secret>`. The secret is a long random path segment stored with the Brevo account. A request without that secret is rejected. Brevo's servers must reach this URL, so it is public and it is not the localhost superadmin port.

Events Mtnmail subscribes to, and what it does with each:

| Brevo event | Effect |
| --- | --- |
| `spam` | Suspend outbound for the admin who owns the sender domain. |
| `hard_bounce`, `blocked`, `invalid_email` | Count toward that admin's hard-bounce rate. |
| `soft_bounce`, `deferred`, `error` | Record only. One soft failure does not suspend. |
| `delivered` | Record delivery. Does not refund the credit already spent. |

The sender address on the event selects the mailbox and the admin. An event whose sender domain is not one of our verified domains is stored and shown to the superadmin, and it does not suspend anyone. Each Brevo event id is stored once, so a repeated delivery does not suspend twice. Webhook handling never refunds a send credit: Brevo already accepted the message.

## 6. Mailboxes, passwords, and API keys

After the domain is verified, the admin can:

- Create `localpart@domain` and set a password. The address is created only after Stripe accepts the seat, including a seat that is still in its 3-day trial ([§9](#9-billing)).
- Reset that password. The previous password stops working. Existing mailbox sessions for that address are revoked.
- Delete that address. Sign-in stops immediately. Billing quantity drops. Stored mail is removed after 14 days. There is no self-serve export in v1.
- Generate an API key for any mailbox on their domains. The secret is shown once.
- Revoke any key for those mailboxes, whether the admin or the mailbox user created it.
- Lock API access on a mailbox. Locking revokes live keys and stops both the admin and the mailbox user from creating another until the admin unlocks it. Without this lock, revoking a key would not stick, because the mailbox user could create a new one.

The mailbox user can generate one or more keys for their own address when API access is unlocked. They can revoke keys they created. They cannot revoke a key the admin created, and they cannot unlock a locked mailbox. A new key may send immediately, inside the daily and weekly caps. Keys are not draft-only.

Reserved local-parts, not sold and not able to sign in: `postmaster`, `abuse`, `dmarc`, `noreply`. Mail to `postmaster@` and `abuse@` is accepted and shown to the domain admin in the admin site. Those addresses do not cost $1 and have no API key.

The admin cannot create an address on a domain they have not verified, and cannot create an alias that points at another customer's domain.

Limits included in the seat:

| Limit | Value |
| --- | --- |
| Disk per mailbox | 1 GiB |
| Message size | 25 MiB |
| External recipients on one message | 5 |
| Emails sent off the server per mailbox per UTC day | 5 |
| Emails sent off the server per mailbox per rolling 7 days | 30 |
| Addresses per domain | 20 |
| Domains per admin account | 5 |

An email, for this cap, is one message that leaves the server. A message to three outside people counts as one of the five daily emails and as three recipients, and it is refused when it has more than five outside recipients. The earlier proposal of 30 emails per day is replaced by this cap. A warmup of 10 per day is not used, because it is higher than the steady cap. The 5-per-day and 30-per-week limits apply from the first day, including the free trial.

Calendar data lives in the same mailbox and counts against the 1 GiB disk quota. Calendar invites to people outside the server are outbound mail and count toward the 5 and the 30.

## 7. Mail and calendar

### People

The mailbox session provides inbox, folders, compose, reply, attachments, and a calendar. The app talks JMAP to localhost Stalwart as that mailbox only.

v1 does not publish IMAP or SMTP submission for Outlook, Apple Mail, or phones. Inbound port 25 stays open so the world can deliver mail. Sending happens in the website or through the customer agent API.

Adding those clients later is a small follow-up, not a rewrite. Stalwart already speaks IMAP and authenticated SMTP. The mailbox password is already a Stalwart password, and the send cap is already enforced on the outbound queue by the gate, so a phone client cannot skip it. The later work is to publish ports 993 and 587, require authentication, and require the envelope sender to match the signed-in mailbox. Nothing in v1 should put a second password store in front of Stalwart, because that is what would make this follow-up hard.

### Customer agents

Hosted MCP at `https://app.<platform-domain>/mcp`.

The UI shows, for a mailbox:

- Server: `https://app.<platform-domain>/mcp`
- Username: `east@asdfs.site`
- API key: the secret shown once

The agent sends the address and the API key on each request. Mtnmail checks the key, then calls JMAP as that mailbox. The mailbox password is rejected in the agent config.

| Area | Tools |
| --- | --- |
| Session | `whoami`, `list_identities` |
| Mail | `list_mailboxes`, `list_inbox`, `search_mail`, `get_thread`, `download_attachment`, `save_draft`, `send_email`, `reply`, `set_mail_state` |
| Calendar | `list_calendars`, `list_events`, `get_event`, `get_availability`, `create_event`, `update_event`, `rsvp`, `cancel_event` |

The customer agent has no tool for DNS, billing, mailbox creation, raw JMAP passthrough, or server admin. HTML bodies are reduced to text. Attachment downloads are size-capped. Tool logs record the tool name, mailbox, and message or event id, and do not record bodies or keys.

`send_email` and invitation mail use the same quota reservation as the website.

## 8. How the backend is multi-tenant

Bearmail today is one Stalwart process, one primary domain, and a Stalwart administrator password handed to that customer. The installer refuses a second run against an existing mail store. That is a single-tenant install. Mtnmail uses the same engine and does not use that installer per customer.

Community Stalwart already stores many domains and many accounts in one directory. That is ordinary mail-server behavior. Stalwart enterprise tenancy is a different feature: a `Tenant` object, `member_tenant_id` on domains and accounts, and a tenant administrator who can see only their tenant. Mtnmail does not call those APIs and does not ship a binary that contains them. The isolation lives in Mtnmail's database and in who is allowed to call Stalwart.

### What Stalwart is told

Stalwart is given a flat directory. It is not told which human owns which domain.

| When this happens | What Mtnmail writes in Stalwart | What Stalwart is not told |
| --- | --- | --- |
| Admin starts verifying `asdfs.site` | One domain named `asdfs.site`, plus one DKIM key for selector `mtnmail` | Which admin owns it |
| Admin creates `east@asdfs.site` | One user account on that domain, a password, disk quota 1 GiB, permission to use mail and calendar only | That this person is, or is not, an admin |
| A second founder verifies `other.example` | Another domain and, later, other accounts | Any link to `asdfs.site` |
| Admin revokes a key | Delete that one account API key | Anything about other accounts |

Those writes use Stalwart's localhost management API, the same family of account calls Bearmail already uses to set a password and `maxDiskQuota`. Each call names one domain or one account. Adding `other.example` does not reinstall the server, does not replace `/var/lib/stalwart`, and does not reload another customer's password or key.

Mtnmail's own table is the ownership record: `admins` → `domains` → `mailboxes`. Every public request is checked against that table before any Stalwart call. A session for admin A that asks to create a mailbox on admin B's domain is rejected in Mtnmail and never reaches Stalwart.

### What a user can reach

```text
East's browser or East's agent
        |
        |  only app.<platform-domain>
        v
Mtnmail checks the password or the API key
        |
        |  JMAP as east@asdfs.site, localhost
        v
Stalwart returns that account's mail and calendar
```

East's JMAP session is the account `east@asdfs.site`. Community JMAP does not grant that session the other accounts. The public site never proxies the Stalwart administrator credential. There is no customer URL for Stalwart's admin UI. Caddy does not route `/admin` on the public app.

Inbound mail needs no enterprise feature. Every customer's MX is `mx.<platform-domain>`, which is this machine. Stalwart accepts `RCPT TO` for a recipient whose domain exists in the directory and refuses relay for everyone else. `east@asdfs.site` and `someone@other.example` are both delivered locally because both domains are in the same directory.

Outbound mail uses one Brevo login. Brevo's domain API, which Bearportal already calls, accepts many sender domains on that one account. Mtnmail registers `asdfs.site` and `other.example` there. The gate then allows a message through only when the sender domain is verified in Mtnmail's table and the mailbox is inside its 5-per-day and 30-per-week caps.

Mail from a hosted domain to another hosted domain is delivered inside Stalwart. It does not go to Brevo and does not spend a Brevo credit. It has a separate internal counter so one mailbox cannot flood a neighbor.

### What keeps the flat directory from leaking

1. Customer queries in PostgreSQL are scoped by admin id or by mailbox address, with row-level security.
2. A mailbox session and a customer API key can act only as that address.
3. SMTP submission, when it is opened later, will require authentication and a sender that matches that account. Port 25 never relays.
4. Shared directory lookup and autocomplete do not list another customer's addresses. This is tested by signing in as tenant A and failing to enumerate tenant B.
5. The gate drops remote mail whose sender domain is not a verified row, even if Stalwart queued it.
6. A reconciliation job compares Stalwart's domain list with Mtnmail's table. An unknown domain is alerted and cannot send. The job does not attach it to an admin.

Per-account disk quota is the Stalwart setting. The cap of 20 addresses per domain, 5 domains per admin, and the disk pool in [§11](#11-capacity) are enforced by Mtnmail when the address is created. Community Stalwart will not enforce those sums by itself.

## 9. Billing

Stripe. One product: a mailbox seat at **$1 USD per month**, with a **3-day trial**.

- The Stripe customer is the admin account.
- Verifying a domain is free. Zero mailboxes means no subscription.
- Quantity equals the number of live mailboxes across all of that admin's domains.
- The first mailbox opens Checkout, stores a card, and starts a subscription with `trial_period_days = 3`. The card is collected at the start so Stripe can charge when the trial ends. Canceling during the trial pays nothing, and the mailbox is disabled.
- Another mailbox during the trial increments quantity. The trial end date stays the trial end of the subscription. Added seats are not a new 3-day clock.
- After the trial, Stripe charges $1 per seat per month. Quantity changes prorate.
- Deleting a mailbox disables sign-in immediately, then decrements quantity. Deleting the last mailbox cancels the subscription immediately.
- A failed renewal after the trial keeps inbound mail on, blocks new mailboxes, and blocks outbound after 7 days. A paid invoice restores outbound.
- Tax stays at Stripe's default until Stripe Tax is switched on.
- The admin sees invoices. Mailbox users do not.

The trial does not raise the send cap. A new mailbox can send at most 5 emails per day, so a 3-day trial can send at most 15 before the first charge.

## 10. Send limits

Every customer shares one Brevo reputation and Brevo's shared IPs. The per-mailbox cap is what a customer is allowed to do. This Brevo account is on the Free plan, so the account-wide cap is **300 emails per UTC day**. The superadmin stores that number. While the stored ceiling is null, public signup stays closed. It is open at 300. The platform ceiling is 70% of the stored cap, **210** external messages per UTC day. The other 90 are headroom for retries and for `noreply@` mail. A Brevo plan change is a new stored number. The 70% rule stays.

### What spends a credit

One customer credit is one message accepted by Brevo, not one recipient. The message may have at most 5 external recipients. Local delivery to any hosted domain spends an internal credit and does not spend a Brevo credit.

A reservation that dies before Brevo accepts the message is released. A message Brevo accepts is spent, including later bounces and complaints.

### Gate

Stalwart's remote route is `mtnmail-gate` on localhost and nothing else. The gate:

1. Resolves the sender to a verified domain and a live mailbox whose subscription is trialing or active.
2. Refuses with `550` when the domain is unverified, the admin is suspended, or the sender does not match the mailbox.
3. Reserves the daily count, the 7-day count, and the platform ceiling in one database transaction. The reservation id is the Stalwart queue id, so a retry does not charge twice.
4. Relays to Brevo when the reservation holds.
5. Marks it spent when Brevo accepts, and releases it when the connection fails before acceptance.
6. Returns `452` when a cap is exhausted or PostgreSQL is unreachable.

If the gate is down, Stalwart queues the mail. It does not open its own session to Brevo.

The website and the customer MCP server dry-run the same ledger before submit. The dry-run does not reserve.

### Abuse

| Signal | Action |
| --- | --- |
| Daily count would pass 5, or 7-day count would pass 30 | `452` for that mailbox. |
| More than 5 external recipients on one message | `550`. |
| Spam complaint webhook for that admin | Outbound off for that admin. |
| Hard-bounce rate above 5% over the last 50 external messages, with at least 5 hard bounces | Outbound off for that admin. |
| Brevo 429, auth failure, or account block | Platform circuit opens. All remote mail waits. Inbound continues. |
| Five identical external messages from one admin in a day | Hold that admin for the superadmin. |

Suspension stops remote sending for that admin's domains. Sign-in and inbound continue. The superadmin clears it. Nothing unsuspends itself.

The outbound webhook is required in v1. Complaint suspension and the hard-bounce rate both come from those events. The daily cap and the circuit breaker still run if Brevo's POST fails, and the superadmin dashboard shows the last webhook time so a silent webhook is visible.

A community Stalwart queue limiter, keyed by sender domain at 5 messages per day, is a backstop. It is not the ledger.

## 11. Capacity

The data disk is 300 GB on the production machine. Each address may store up to 1 GiB. Creating an address does not reserve that 1 GiB. Mailbox creation stops when the filesystem reports that **70% of the disk is used**. The count is the space actually occupied, including mail, PostgreSQL, logs, and the system. Empty addresses do not move that number.

The public admin UI shows a capacity notice once the disk is 50% used: Mtnmail is close to capacity, and new addresses may be paused. At 70% the create action is refused and the page says new addresses are paused because the server is full. Existing mail keeps working. The superadmin sees used and total disk and is the person who adds disk later.

PostgreSQL is on this same disk for v1.

## 12. Superadmin

Customers never see this. Operators are not Google accounts on the public site.

The superadmin portal and its API listen on `127.0.0.1` only. Caddy does not proxy them. A firewall rule drops anything that is not loopback. A person uses the dashboard through an SSH tunnel to the server. An AI agent uses the API from a process on that same server. The public origin `app.<platform-domain>` has no superadmin route.

There is one superadmin in v1. The password is set on the server and stored as a hash. It is not an Identity Platform user, so a customer's Google login cannot become the superadmin. The agent token is a separate file, mode `0600`, owned by the service account. Rotating it invalidates the agent.

### Dashboard

The dashboard is the system view:

- Disk reserved, disk used, memory, mailbox count, and whether creation is blocked
- Every admin, domain, and mailbox: address, verification state, trial or paid, quota used, emails sent today and in the last 7 days, API-key count
- Brevo: last error, account-wide ceiling, whether the circuit is open
- Queue depth and gate status
- Suspensions and the audit log

It does not include a mail reader. Message bodies stay in the mailbox. A break-glass reader would be a later, audited tool. "See everything" in v1 means every tenant's operational state, not the contents of their mail.

### Agent API

Base URL `http://127.0.0.1:9090`, bearer token from the server file. The same actions exist as a localhost MCP server so an agent can call tools instead of raw HTTP. Either way the powers are:

| Action | Effect |
| --- | --- |
| `get_capacity` | CPU, memory, disk used, disk total, create-blocked flag. |
| `list_admins`, `list_domains`, `list_mailboxes` | Operational rows. No message bodies, no passwords, no API secrets. |
| `get_usage` | Daily and weekly sends, internal sends, gate refusals. |
| `get_brevo_health` | Last success, last error, circuit state, webhook lag. |
| `get_queue` | Queued remote messages by domain. |
| `suspend_admin`, `unsuspend_admin` | Stop or restore that admin's remote mail. A reason string is required. |
| `disable_mailbox` | Sign-in off for one address. |
| `revoke_api_key` | Revoke by key id. |
| `set_circuit_breaker` | Hold or release all remote mail. |
| `get_audit` | Recent superadmin and customer admin actions. |

Every action that changes state is appended to the audit log with the actor `superadmin` or `superadmin-agent`. The agent cannot send mail as a customer, cannot create a customer API key, and cannot read a message body. Those refusals are what make it safe to leave an agent running against this API.

## 13. Failure

| Failure | Behavior |
| --- | --- |
| Gate down | Mail waits in the Stalwart queue. The superadmin API shows the gate down. Alert after 2 minutes. |
| Database down | Gate returns `452`. The public site shows a maintenance error. |
| Brevo domain GET never becomes verified | The page stays on **Verifying for Mtnmail** and shows the records still missing. |
| Brevo SMTP refusal | Credit stays spent. The sender gets a permanent failure. |
| Stalwart has a domain the database does not | Superadmin alert. Gate refuses mail from it. |
| Public app or MX DNS broken | Customer DNS checks keep failing until MX resolves. |
| Disk pool full | New mailbox creation is refused. Existing mail continues. |

A daily job re-reads Brevo for every verified domain. A domain whose flags flip to false loses outbound until they are true again, and the admin sees **Verifying for Mtnmail** again.

## 14. Data model

| Table | Holds |
| --- | --- |
| `admins` | Identity Platform subject, verified email, status, API-lock is per mailbox rather than here. |
| `domains` | Admin id, name, state `verifying` or `verified` or `removing` or `removed`, Brevo flags, Stalwart domain id, DKIM selector and private key reference. |
| `dns_checks` | Last observed MX, SPF, DKIM, DMARC, and Brevo records. |
| `mailboxes` | Admin id, domain id, address, Stalwart account id, disk quota, status, `api_access` of `allowed` or `locked`. |
| `api_keys` | Mailbox id, creator `admin` or `mailbox`, Stalwart key id, label, hash, revoked time. The secret is not stored after the create response. |
| `subscriptions` | Stripe customer id, subscription id, quantity, trial end. |
| `usage_buckets`, `usage_reservations`, `usage_events` | Daily, weekly, internal, and platform counters. |
| `abuse_events` | Webhooks and suspension decisions. |
| `brevo_account` | One active row in v1. Secret references and the account-wide daily ceiling. |
| `audit_log` | Admin, superadmin, and superadmin-agent actions. No bodies and no secrets. |
| `platform_settings` | Platform domain, disk size, capacity banner threshold. |

Unique on domain name while the row is not `removed`. Unique on mailbox address while it is not deleted. At most one active `brevo_account` row. At most 5 non-removed domains per admin. At most 20 live mailboxes per domain.

Secrets use AES-256-GCM. The encryption key is not in the database.

## 15. Application routes

Public admin session:

| Method | Path | Effect |
| --- | --- | --- |
| `POST` | `/v1/domains` | Start verification and return the DNS table. |
| `GET` | `/v1/domains/:id` | State, checklist, Brevo flags. |
| `DELETE` | `/v1/domains/:id` | Start removal. |
| `POST` | `/v1/domains/:id/mailboxes` | Start or update the Stripe seat, then create the mailbox. |
| `POST` | `/v1/mailboxes/:id/password` | Reset password and revoke sessions. |
| `DELETE` | `/v1/mailboxes/:id` | Disable, lower quantity, schedule deletion after 14 days. |
| `POST` | `/v1/mailboxes/:id/api-keys` | Admin creates a key. |
| `POST` | `/v1/mailboxes/:id/api-access` | Lock or unlock. |
| `DELETE` | `/v1/api-keys/:id` | Admin revokes any key on their domains. |
| `GET` | `/v1/usage` | Sends left today and this week. |
| `GET` | `/v1/capacity` | Whether the public capacity notice is on. |
| `POST` | `/v1/brevo/events/:secret` | Brevo outbound webhook. No customer session. The secret is the authentication. |

Mailbox session:

| Method | Path | Effect |
| --- | --- | --- |
| `POST` | `/v1/me/api-keys` | Create a key when `api_access` is `allowed`. |
| `DELETE` | `/v1/me/api-keys/:id` | Revoke a key this mailbox created. |

Superadmin routes exist only on `127.0.0.1:9090` and are listed in [§12](#12-superadmin).

Internal, localhost only:

| Path | Caller |
| --- | --- |
| `/internal/quota/dry-run` | Webmail and customer MCP. |
| `/internal/quota/reserve` and `/internal/quota/commit` | The gate. |
| `/internal/stripe/webhook` | Stripe. |

## 16. Decisions

These are the answers from 2026-12-10 and the replies to the questions inside them.

1. **Hostnames.** Closed in [§18](#18-closed-decisions). The platform domain is `mtnmail.microdetect.xyz`. The public origin is that hostname over HTTPS. MX, DMARC, and `noreply@` derive from it. `mtnmail.site` and `mtnmail.fun` are not used.

2. **Five domains per account.** Yes. The complexity increase is small. The database is already one admin to many domains, Stripe is one quantity summed across those domains, and Stalwart just receives another domain-create call. The added UI is a domain list and a cap of 5. v1 allows 5 domains per admin because founders run more than one project.

3. **Phone and desktop clients.** Not at launch. They can be added later without rebuilding tenancy or billing. Stalwart already implements IMAP and submission. v1 stores the mailbox password in Stalwart and enforces the send cap at the gate, which is what a later mail client will pass through. The follow-up is opening ports 993 and 587 and binding the sender to the authenticated mailbox.

4. **API keys.** The admin can create and revoke keys for every mailbox on their domains. The mailbox user can create a key for themselves, and can revoke only their own, while API access is unlocked. The admin can revoke a key created by either party, and can lock the mailbox so a revoked key cannot be recreated. New keys may send immediately, inside 5 per day and 30 per week.

5. **Brevo.** Customer mail goes out on Brevo's shared IPs. The per-mailbox product cap is 5 emails per day and 30 emails per week. That is our cap, not Brevo's account-wide cap. The account-wide cap is 300 per UTC day, stored by the superadmin ([§10](#10-send-limits), [§18](#18-closed-decisions)). This account supports Brevo's outbound webhook, so v1 registers one transactional webhook and suspends an admin on `spam`, and counts `hard_bounce`, `blocked`, and `invalid_email` toward the bounce rate. The webhook URL is public and authenticated by a secret path. It is not the localhost superadmin API.

6. **Other mailbox limits.** Kept: 25 MiB per message, 5 external recipients per message, 1 GiB disk, 20 addresses per domain. The 30-per-day and 10-per-day warmup figures are not used. They conflict with 5 per day, and the higher number would be the one a sender actually hits.

7. **postmaster and abuse.** Free, no sign-in, delivered to the domain admin's site. Not billed.

8. **Trial.** 3 days free, then $1 per seat per month. A card is collected when the first mailbox is created so the charge can start on its own when the trial ends. Cancel during the trial and pay nothing. The rest of the earlier billing rules stay: proration, last seat cancels immediately, outbound blocks 7 days after a failed renewal, inbound stays on, tax at Stripe's default.

9. **Standby Brevo account.** v2. v1 has one sending account. The importance is noted so v2 is a second account and a re-verification step, not a redesign.

10. **Machine.** 2 vCPU, 8 GB memory, 300 GB balanced persistent disk. PostgreSQL on that machine. Each address may use up to 1 GiB and does not reserve that space in advance. Stop creating mailboxes when 70% of the disk is actually used. The public UI tells customers when capacity is tight, and again when creation is paused. The superadmin in [§12](#12-superadmin) is the operator of this machine.

11. **Deletion.** Sign-in stops immediately. Mail is deleted after 14 days. No self-serve export in v1.

12. **Identity.** A new Google Identity Platform project for Mtnmail. The authorized origin is `https://mtnmail.microdetect.xyz`.

13. **Superadmin.** Not a public operator login. The dashboard and the agent API bind to localhost on the server. The reply is [§12](#12-superadmin).

14. **Mail between customers.** Delivered inside the server. No Brevo credit.

15. **Operational mail.** `noreply@<platform-domain>` through the same Brevo account, from reserved platform budget, not from a customer's 5 per day. Admin password resets stay with Identity Platform.

### Replies to the two questions

**How the backend is multi-tenant.** One community Stalwart process holds every domain and every mailbox in a flat directory. Mtnmail's database holds the ownership. The public app is the only door, and it checks ownership before it calls Stalwart as that one mailbox. Brevo holds every customer domain on one account, and the gate is the only door to Brevo. The step-by-step is [§8](#8-how-the-backend-is-multi-tenant). Enterprise tenant objects are not part of it.

**Superadmin portal and agent.** The portal is a localhost dashboard with the operational state of every tenant. The agent API is the same data and a short list of actions, also localhost-only, so an agent on the server can monitor capacity, Brevo, and the queue, and can suspend an admin or open the circuit breaker. It cannot read mail. The contract is [§12](#12-superadmin).

## 17. Build order

1. **Host.** Community Stalwart on the 2 vCPU machine, Caddy, gate, two test domains, proof that remote mail cannot reach Brevo except through the gate, proof that one mailbox cannot list the other domain.
2. **Admin account and verification.** New Identity Platform project, up to 5 domains, the DNS checklist, **Verifying for Mtnmail**, live Brevo domain registration.
3. **Seats.** 3-day trial, $1 quantity, mailbox create, mail and calendar on the public app.
4. **Agents.** Admin and mailbox keys, lock, hosted MCP, same 5-per-day and 30-per-week ledger.
5. **Superadmin and abuse.** Localhost dashboard and agent API, capacity banner, webhook endpoint, suspension, circuit breaker. Public signup is open because the Brevo account-wide cap is stored as 300.

## 18. Closed decisions

Closed on 2026-12-12. These replace the open hostname and the open Brevo cap in the 2026-12-10 draft.

1. **Platform domain.** `mtnmail.microdetect.xyz`. The public app, webmail, calendar, and customer MCP are `https://mtnmail.microdetect.xyz`. MX is `mx.mtnmail.microdetect.xyz`. DMARC reports go to `dmarc@mtnmail.microdetect.xyz`. Operational mail is `noreply@mtnmail.microdetect.xyz`. `mtnmail.site` and `mtnmail.fun` do not resolve and are not the product. A later rename changes the platform domain and the public origin together, then customers publish the new MX and TXT records. It does not add a second app hostname.

2. **Brevo account-wide cap.** 300 emails per UTC day. That is the Free plan limit Brevo publishes (300 sends a day, reset daily, no rollover; transactional mail counts toward it). The superadmin setting holds 300. The platform will accept at most 210 external messages per UTC day, which is 70% of 300. The remaining 90 are retries and `noreply@`. Signup is closed only while that setting is empty.
