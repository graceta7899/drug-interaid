// 藥配中西幫你睇 — AI helper (Cloudflare Worker)
//
// The web page is public, so it must never hold the AI key. The page sends its
// question here; this Worker adds the key (stored as a Cloudflare secret) and
// forwards the question to the Claude API.
//
// Secret to set in Cloudflare (Settings > Variables and Secrets):
//   ANTHROPIC_API_KEY   the API key (type: Secret)
// Optional plain-text variables:
//   ALLOWED_ORIGINS     comma-separated sites allowed to call this Worker
//   DAILY_LIMIT         most AI calls per day in total (default 1000)
// Optional KV binding named LIMITS makes the daily limit exact across servers.

const DEFAULT_ORIGINS = ["https://graceta7899.github.io"];
const MODELS = { default: "claude-sonnet-5-6", quick: "claude-haiku-5-5" };
const MAX_PROMPT_CHARS = 12000;
const MAX_IMAGE_B64_CHARS = 4000000; // about 3 MB of picture
const MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const PER_IP_PER_MINUTE = 40;
const DEFAULT_DAILY_LIMIT = 1000;
// Presentation days (Hong Kong dates) get a higher daily limit on their own.
const EVENT_DAYS = ["2027-02-27", "2027-02-28"];
const EVENT_DAILY_LIMIT = 5000;
const MAX_TOKENS = 4096;

// Best-effort counters kept in memory. Cloudflare may run several copies of the
// Worker, so these are approximate unless the LIMITS KV binding is added.
const recent = new Map(); // ip -> [timestamps]
let dayKey = "";
let dayCount = 0;

function allowedOrigins(env) {
  const extra = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return extra.length ? extra : DEFAULT_ORIGINS;
}

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function reply(status, body, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...(origin ? cors(origin) : {}) },
  });
}

function tooFast(ip, now) {
  const list = (recent.get(ip) || []).filter((t) => now - t < 60000);
  if (list.length >= PER_IP_PER_MINUTE) {
    recent.set(ip, list);
    return true;
  }
  list.push(now);
  recent.set(ip, list);
  if (recent.size > 5000) recent.clear();
  return false;
}

async function overDailyLimit(env, now) {
  const base = Number(env.DAILY_LIMIT) > 0 ? Number(env.DAILY_LIMIT) : DEFAULT_DAILY_LIMIT;
  // Days are counted in Hong Kong time (UTC+8), so the count resets at midnight there.
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const limit = EVENT_DAYS.includes(today) ? Math.max(base, EVENT_DAILY_LIMIT) : base;
  if (env.LIMITS) {
    const key = "day:" + today;
    const used = Number(await env.LIMITS.get(key)) || 0;
    if (used >= limit) return true;
    await env.LIMITS.put(key, String(used + 1), { expirationTtl: 172800 });
    return false;
  }
  if (dayKey !== today) {
    dayKey = today;
    dayCount = 0;
  }
  if (dayCount >= limit) return true;
  dayCount += 1;
  return false;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const ok = allowedOrigins(env).includes(origin);

    if (request.method === "OPTIONS") {
      return ok ? new Response(null, { status: 204, headers: cors(origin) }) : new Response(null, { status: 403 });
    }
    if (request.method !== "POST") return reply(405, { error: "post_only" }, ok ? origin : "");
    if (!ok) return reply(403, { error: "origin_not_allowed" }, "");
    if (!env.ANTHROPIC_API_KEY) return reply(500, { error: "key_not_set" }, origin);

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return reply(400, { error: "bad_json" }, origin);
    }
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    if (!prompt.trim() || prompt.length > MAX_PROMPT_CHARS) return reply(400, { error: "bad_prompt" }, origin);

    const content = [];
    if (body.image != null) {
      const data = typeof body.image === "string" ? body.image : "";
      const type = MEDIA_TYPES.includes(body.media_type) ? body.media_type : "";
      if (!data || !type || data.length > MAX_IMAGE_B64_CHARS || !/^[A-Za-z0-9+/=]+$/.test(data)) {
        return reply(400, { error: "bad_image" }, origin);
      }
      content.push({ type: "image", source: { type: "base64", media_type: type, data } });
    }
    content.push({ type: "text", text: prompt });

    const now = Date.now();
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (tooFast(ip, now)) return reply(429, { error: "too_fast" }, origin);
    if (await overDailyLimit(env, now)) return reply(429, { error: "daily_limit" }, origin);

    const model = body.tier === "quick" ? MODELS.quick : MODELS.default;
    let upstream;
    try {
      upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({ model, max_tokens: MAX_TOKENS, messages: [{ role: "user", content }] }),
      });
    } catch (e) {
      return reply(502, { error: "ai_unreachable" }, origin);
    }

    let data = null;
    try {
      data = await upstream.json();
    } catch (e) {}
    if (!upstream.ok || !data) {
      // Pass on the kind of failure, never the key or the provider's full message.
      const kind = data && data.error && data.error.type ? String(data.error.type) : "unknown";
      return reply(upstream.status === 429 ? 429 : 502, { error: "ai_error", kind, status: upstream.status }, origin);
    }
    const text = (Array.isArray(data.content) ? data.content : [])
      .filter((b) => b && b.type === "text")
      .map((b) => b.text)
      .join("");
    return reply(200, { text, truncated: data.stop_reason === "max_tokens" }, origin);
  },
};
