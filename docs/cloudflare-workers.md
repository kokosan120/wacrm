# Cloudflare Workers runbook (free plan)

Two Workers: `wacrm` (the app) and `wacrm-cron` (calls the cron endpoints).

## Prerequisites
- Node 22.12+, `npm ci`, a Cloudflare account with a workers.dev subdomain, `npx wrangler login`
- The Supabase project and Meta app you already use

## Variables
Build time, in `.env.local` (inlined by Next.js, so rebuild after changing):

    NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
    NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
    NEXT_PUBLIC_SITE_URL=https://wacrm.<your-subdomain>.workers.dev
    NEXT_PUBLIC_APP_LOCALE=en


**Put no secrets in any `.env*` file when deploying.** OpenNext bakes their values into the Worker bundle.
For `npm run preview`, copy `.dev.vars.example` to `.dev.vars`.

Runtime secrets, `npx wrangler secret put <NAME>`:
- Required: `SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, `META_APP_SECRET`, `AUTOMATION_CRON_SECRET`
- `ENCRYPTION_KEY` must be the Railway value, or stored WhatsApp tokens cannot be decrypted
- If you use them on Railway: `META_APP_ID`, `META_API_VERSION`, `ALLOWED_INVITE_HOSTS`, `AI_*`

## Build and deploy
    npm run preview   # local, http://localhost:8787
    npm run deploy    # build and publish

Set the secrets after the first deploy. In Supabase (Authentication, URL Configuration),
add the new URL as Site URL and redirect URL.

## Cron Worker

1. Set `CRM_BASE_URL` in `cron-worker/wrangler.jsonc`, no trailing slash.
2. `npx wrangler deploy -c cron-worker/wrangler.jsonc`
3. `npx wrangler secret put AUTOMATION_CRON_SECRET -c cron-worker/wrangler.jsonc` (same value as the app)
4. Turn off the old Railway scheduler once both calls return 200.

It uses one of the free plan's 5 cron triggers. A new schedule can take 15 minutes to start.

## Meta webhook
In Meta for Developers, open your app, then WhatsApp, Configuration:
- Callback URL: `https://wacrm.<your-subdomain>.workers.dev/api/whatsapp/webhook`
- Verify token: the one saved in wacrm under Settings, WhatsApp
- Subscribe to `messages`, `message_template_status_update`,
  `message_template_quality_update`, `message_template_components_update`

## Smoke checks
    URL=https://wacrm.<your-subdomain>.workers.dev

    curl -s -o /dev/null -w "%{http_code}\n" $URL/login             # 200
    curl -s -o /dev/null -w "%{http_code}\n" $URL/api/flows/cron    # 401 (503: secret missing)
    curl -s -H "x-cron-secret: <secret>" $URL/api/flows/cron        # {"swept":0} or a count
    curl "$URL/api/whatsapp/webhook?hub.mode=subscribe&hub.challenge=123&hub.verify_token=<token>"  # 123
    ASSET=$(curl -s $URL/login | grep -o '/_next/static/[^"]*\.js' | head -1)
    curl -sI "$URL$ASSET" | grep -i cache-control                   # ...immutable

- `npx wrangler tail wacrm-cron`: two `200` lines every 5 minutes
- Send a WhatsApp message to your number: it appears in the inbox. Reply from the inbox.

## Known limits
- **Outbound HTTP through `src/lib/webhooks/pinned-fetch.ts` works on Workers** (webhook delivery,
  the automation "send webhook" step, OpenAI-compatible AI providers, image-header template samples),
  but the Workers branch gives up DNS pinning: it resolves the host and rejects private/reserved
  answers, then native fetch resolves it again, so a hostile DNS server could rebind between the
  check and the connection.
- Free plan: 50 subrequests and 10 ms CPU per invocation. Large broadcasts and cron backlogs can exceed them.
