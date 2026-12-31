/**
 * wacrm-cron: a second, tiny Cloudflare Worker that drives the CRM's two
 * cron endpoints every 5 minutes. No dependencies.
 *
 * Deploy, from the repo root:
 *   1. Set CRM_BASE_URL in cron-worker/wrangler.jsonc
 *   2. npx wrangler deploy -c cron-worker/wrangler.jsonc
 *   3. npx wrangler secret put AUTOMATION_CRON_SECRET -c cron-worker/wrangler.jsonc
 *      (same value as the secret on the wacrm Worker)
 */
const PATHS = ["/api/automations/cron", "/api/flows/cron"];

async function ping(env, path) {
  try {
    const res = await fetch(env.CRM_BASE_URL + path, {
      headers: { "x-cron-secret": env.AUTOMATION_CRON_SECRET },

    });
    await res.body?.cancel();
    console.log(`${path} ${res.status}`);
  } catch (err) {
    console.error(`${path} failed: ${err.message}`);
  }
}

const worker = {
  async scheduled(controller, env) {
    await Promise.all(PATHS.map((path) => ping(env, path)));
  },
};

export default worker;
