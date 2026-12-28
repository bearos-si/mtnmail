# Deployment and signup

## Deploy with signup paused

Set `MTNMAIL_PUBLIC_SIGNUP=0` and `MTNMAIL_DEV_TOOLS=0` in production. Keep the superadmin listener on localhost and keep the quota paths blocked at the reverse proxy. The public app no longer mounts these paths.

Back up PostgreSQL and verify the archive in a disposable database before applying migrations. Keep recoverable backups of Stalwart data and `var/data.key`, which protects the DKIM keys in PostgreSQL. The credential file and relay secret belong in private host storage.

Set `MTNMAIL_GATE_SECRET` to a random base64url secret of at least 32 characters. Then configure the existing Stalwart route and restart the app.

```sh
node --env-file=.env --import tsx scripts/configure-relay.ts
sudo systemctl restart mtnmail.service
```

The SMTP gate accepts authenticated traffic from the same host. Stalwart handles local delivery and durable outbound queuing. The gate keeps a durable quota reservation and reports success only after Brevo accepts the message. If the connection drops after the message was handed to Brevo, MTNMail keeps the delivery in an uncertain state for operator review.

The localhost superadmin agent exposes uncertain deliveries through `get_queue`. After checking the provider’s delivery record, use `resolve_delivery` with the queue ID, an `accepted` boolean, and the reason. A released delivery can retry while Stalwart still holds it in its queue.

## Hosted webmail icons

Hosted webmail uses the app’s `/brand.svg` for the logo, `/favicon.png` for browser tabs, and `/safari-pinned-tab.svg` for pinned tabs. After publishing a webmail build, install MTNMail’s icons over the build’s default icons. Run these commands from the repository root.

```sh
sudo install -o caddy -g caddy -m 0644 src/assets/brand.svg /var/lib/mtnmail/webui/icon.svg
sudo install -o caddy -g caddy -m 0644 src/assets/favicon.ico src/assets/apple-touch-icon.png /var/lib/mtnmail/webui/
```

## Search discovery and website analytics

Set `MTNMAIL_PUBLIC_ORIGIN` to the primary HTTPS site. MTNMail uses it for canonical links, `/sitemap.xml`, and the public agent guide. Keep the sitemap URL advertised in `/robots.txt` accessible. In the Caddy `handle_path /mtnmail/*` block, set `header X-Robots-Tag noindex` on hosted webmail responses.

To enable Google Analytics, set `MTNMAIL_GOOGLE_ANALYTICS_ID` to the public `G-` Measurement ID for the site’s GA4 web stream and restart MTNMail. MTNMail sends public page views after visitors choose **Allow analytics**. The feedback link opens the form on a page without the Google tag. Check the Analytics Realtime report after consenting from a browser on the canonical origin.

## Calendar invitations

Proxy `/calendar/rsvp` to the same local Stalwart listener as JMAP in the MTNMail Caddy site. Keep the RSVP query intact and set a no-referrer policy because the link contains a guest’s RSVP token.

```caddyfile
handle /calendar/rsvp {
    header Referrer-Policy no-referrer
    header X-Robots-Tag noindex
    reverse_proxy 127.0.0.1:8080
}
```

Run `node --env-file=.env --import tsx scripts/configure-calendar.ts` from MTNMail when deploying or changing its public origin. This sets the public HTTPS URL used in new invitations and reloads Stalwart’s settings.

The MTNMail service uses [calendar-invite.html](calendar-invite.html) for invitation emails and RSVP results. Apply [the template patch](stalwart-calendar-template.patch) to the local Stalwart source used by the deployment and rebuild it. On the MTNMail RocksDB host, run this from that checkout.

```sh
cargo rustc --release -p stalwart --locked --no-default-features --features rocks -- -C lto=thin -C codegen-units=4
```

Install the rebuilt executable at `/opt/mtnmail/bin/stalwart` and the template at `/etc/mtnmail/calendar-invite.html`. The service file sets the template path. Reload systemd and restart `mtnmail-stalwart.service` after installing the build.

## Open signup on the test site

Set `MTNMAIL_TEST_SIGNUP_ORIGIN` to the exact HTTPS origin already configured in `MTNMAIL_PUBLIC_ORIGIN`. Configure `MTNMAIL_STRIPE_MODE=test` with matching test keys, a test $1 USD monthly price, and an enabled test webhook using the events below. The relay, identity, HTTPS, and sending checks still apply.

Run the launch check, set `MTNMAIL_PUBLIC_SIGNUP=1`, and restart the service. Use a Stripe test card in Checkout and domains and inboxes you control for mail tests. Set `MTNMAIL_PUBLIC_SIGNUP=0` and restart to pause signup when testing ends.

## Open production signup

Authenticate the platform domain in Brevo and enable `verify@` on that domain as a transactional sender. Check that the signup email reaches a test inbox and that its MTNMail confirmation page returns to domain setup in the original browser session.

Use a dedicated domain under your control for the release test. Publish the full DNS checklist and wait for DNS and Brevo verification. Start billing, create two mailboxes, receive an outside message, send an internal message through MCP and read it in webmail, and send one external message to an inbox you control. Check the shared reservation ledger. Test stale and duplicate Stripe events and confirm that a paid invoice leaves an operator-disabled mailbox disabled.

Unset `MTNMAIL_TEST_SIGNUP_ORIGIN`. Set `MTNMAIL_STRIPE_MODE=live` with matching live keys and a live $1 USD monthly price. Configure `/webhooks/stripe` with its live signing secret and these events.

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.paid`
- `invoice.payment_failed`

If the database still links accounts to customers in the original Stripe sandbox, set `MTNMAIL_STRIPE_TEST_CLEANUP_SECRET_KEY` in the private runtime environment. Use a sandbox key with permission to manage Customers and Subscriptions. The key is used only for deleting accounts with sandbox billing records.

Confirm the live Stripe webhook, Brevo ceiling, Google Identity Platform sign-in, and a disposable account deletion. Test with sandbox credentials first and use a designated test customer for the live check. Set `MTNMAIL_PUBLIC_SIGNUP=1` only after those checks pass, then restart and verify that the landing page offers signup. The app requires live billing, live Brevo, authenticated Stalwart relay configuration, HTTPS, Google identity deletion credentials, and a positive sending ceiling before it exposes production signup.

Run `node --env-file=.env --import tsx scripts/check-launch.ts` to check the configured providers and delivery controls without making payments or submitting a message.

To pause new accounts, set `MTNMAIL_PUBLIC_SIGNUP=0` and restart. Existing accounts can still sign in.

## Switch billing environments

Keep the live Stripe profile in the usual `MTNMAIL_STRIPE_*` settings. Set `MTNMAIL_STRIPE_TEST_SECRET_KEY`, `MTNMAIL_STRIPE_TEST_PRICE_ID`, and `MTNMAIL_STRIPE_TEST_WEBHOOK_SECRET` to add the sandbox profile. Register `/webhooks/stripe/sandbox` in the sandbox with the same six events and its own signing secret. Stripe Hosted Checkout uses the server-side key, so this profile only needs the secret key.

In the local superadmin portal under **Stripe billing**, choose **Live** or **Sandbox** and save. MTNMail checks the selected price and webhook before applying the change. The selection persists across restarts. Open Checkout sessions and existing subscriptions stay in their original Stripe environment, and both webhook endpoints stay active. Existing live mailboxes continue to use their live subscription. Sandbox mailboxes can send while Sandbox is selected.

Sandbox signup needs `MTNMAIL_TEST_SIGNUP_ORIGIN` to match the HTTPS public origin. To remove the sandbox profile, switch back to Live first.
