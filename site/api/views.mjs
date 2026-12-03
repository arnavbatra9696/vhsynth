// Page view counter for the badge at the bottom right of the shader view.
// POST adds one view and returns the new total; GET only reads it. The page POSTs once per browser tab session.
// Storage: an Upstash Redis database connected to this Vercel project (it sets the REST URL and token env vars).
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KEY = 'vhsynth:views';
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|headless|lighthouse|curl|wget|python|node-fetch/i;

async function redis(cmd) {
  const r = await fetch(`${URL_}/${cmd}/${KEY}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!r.ok) throw new Error('redis ' + r.status);
  return Number((await r.json()).result) || 0;
}

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

async function handle(request, count) {
  if (!URL_ || !TOKEN) return reply({ error: 'not configured' }, 503);
  try {
    const bot = BOT.test(request.headers.get('user-agent') || '');
    return reply({ views: await redis(count && !bot ? 'incr' : 'get') });
  } catch {
    return reply({ error: 'unavailable' }, 502);
  }
}

export const GET = request => handle(request, false);
export const POST = request => handle(request, true);
