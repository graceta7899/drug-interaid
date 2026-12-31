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
// Optional KV binding named LIMITS keeps the daily count and a cost record, and
// turns on the private usage page at /usage (needs the KV entry "view_key").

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
// US dollars per million tokens [input, output], from the Claude pricing page.
const PRICES = { "claude-sonnet-5-6": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };
const CREDIT_USD = 100; // monthly API credit that pays for this
const CREDIT_RESET_DAY = 4; // day of the month the credit is assumed to renew
const KEEP_DAYS = 62;

// Best-effort counters kept in memory. Cloudflare may run several copies of the
// Worker, so these are approximate unless the LIMITS KV binding is added.
const recent = new Map(); // ip -> [timestamps]
let dayKey = "";
let dayCount = 0;
// Usage waiting to be saved. Saved in small batches so the store is not written too often.
let pending = {}; // day -> { n, cost, in, out }
let saving = false;

function hkDay(now) {
  // Days are counted in Hong Kong time (UTC+8), so the count resets at midnight there.
  return new Date(now + 8 * 3600000).toISOString().slice(0, 10);
}

function dailyLimit(env, today) {
  const base = Number(env.DAILY_LIMIT) > 0 ? Number(env.DAILY_LIMIT) : DEFAULT_DAILY_LIMIT;
  return EVENT_DAYS.includes(today) ? Math.max(base, EVENT_DAILY_LIMIT) : base;
}

async function readUsage(env) {
  let rec = null;
  try {
    rec = JSON.parse((await env.LIMITS.get("usage")) || "null");
  } catch (e) {}
  if (!rec || typeof rec !== "object") rec = {};
  if (!rec.days || typeof rec.days !== "object") rec.days = {};
  if (!rec.before || typeof rec.before !== "object") rec.before = {};
  return rec;
}

function addTo(days, day, d) {
  const t = days[day] || { n: 0, cost: 0, in: 0, out: 0 };
  t.n += d.n;
  t.cost += d.cost;
  t.in += d.in;
  t.out += d.out;
  days[day] = t;
}

async function saveUsage(env) {
  const mine = pending;
  pending = {};
  try {
    const rec = await readUsage(env);
    for (const day of Object.keys(mine)) addTo(rec.days, day, mine[day]);
    const keep = Object.keys(rec.days).sort().slice(-KEEP_DAYS);
    const days = {};
    for (const day of keep) days[day] = rec.days[day];
    rec.days = days;
    await env.LIMITS.put("usage", JSON.stringify(rec));
  } catch (e) {
    // Could not save: keep the numbers for the next try.
    for (const day of Object.keys(mine)) addTo(pending, day, mine[day]);
  }
}

function record(env, ctx, now, n, usage, model) {
  if (!env.LIMITS) return;
  const p = PRICES[model] || [0, 0];
  const u = usage || {};
  const tin = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  const tout = u.output_tokens || 0;
  addTo(pending, hkDay(now), { n, cost: (tin * p[0] + tout * p[1]) / 1e6, in: tin, out: tout });
  if (saving) return;
  saving = true;
  const job = (async () => {
    await new Promise((r) => setTimeout(r, 2500));
    saving = false;
    await saveUsage(env);
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(job);
}

function periodStart(today) {
  const d = new Date(today + "T00:00:00Z");
  if (d.getUTCDate() < CREDIT_RESET_DAY) d.setUTCMonth(d.getUTCMonth() - 1);
  d.setUTCDate(CREDIT_RESET_DAY);
  return d.toISOString().slice(0, 10);
}

function nextStart(start) {
  const d = new Date(start + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

async function usageReport(env, now) {
  const rec = await readUsage(env);
  for (const day of Object.keys(pending)) addTo(rec.days, day, pending[day]);
  const today = hkDay(now);
  const start = periodStart(today);
  let spent = Number(rec.before[start]) || 0;
  let calls = 0;
  for (const day of Object.keys(rec.days)) {
    if (day >= start) {
      spent += rec.days[day].cost;
      calls += rec.days[day].n;
    }
  }
  const t = rec.days[today] || { n: 0, cost: 0, in: 0, out: 0 };
  return {
    now,
    today,
    today_calls: t.n,
    today_cost: t.cost,
    today_limit: dailyLimit(env, today),
    period_start: start,
    period_next: nextStart(start),
    period_calls: calls,
    period_spent: spent,
    period_before: Number(rec.before[start]) || 0,
    credit: CREDIT_USD,
    left: Math.max(0, CREDIT_USD - spent),
    days: Object.keys(rec.days).sort().slice(-14).reverse().map((day) => ({ day, n: rec.days[day].n, cost: rec.days[day].cost })),
  };
}

function sameText(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

async function usagePages(request, env, path) {
  const plain = { "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" };
  if (path === "/usage") {
    return new Response(USAGE_PAGE, { headers: { "content-type": "text/html; charset=utf-8", ...plain } });
  }
  const json = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...plain } });
  if (!env.LIMITS) return json(503, { error: "no_store" });
  const want = await env.LIMITS.get("view_key");
  const got = request.headers.get("x-view-key") || "";
  if (!want || want.length < 20 || !sameText(want, got)) return json(403, { error: "no_access" });
  return json(200, await usageReport(env, Date.now()));
}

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
  const today = hkDay(now);
  const limit = dailyLimit(env, today);
  if (env.LIMITS) {
    // Saved count plus what this copy of the Worker has not saved yet.
    const rec = await readUsage(env);
    const used = ((rec.days[today] || {}).n || 0) + ((pending[today] || {}).n || 0);
    return used >= limit;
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
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && (path === "/usage" || path === "/usage.json")) {
      return usagePages(request, env, path);
    }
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
      record(env, ctx, now, 1, null, model);
      return reply(502, { error: "ai_unreachable" }, origin);
    }

    let data = null;
    try {
      data = await upstream.json();
    } catch (e) {}
    record(env, ctx, now, 1, upstream.ok && data ? data.usage : null, model);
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

const USAGE_PAGE = `<!doctype html>
<html lang="zh-HK">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>藥配中西幫你睇｜AI 使費</title>
<style>
:root{--bg:#f4f6f8;--card:#fff;--ink:#16202a;--mut:#5b6875;--line:#dfe5ea;--ok:#12805c;--warn:#b7791f;--bad:#c53030;--bar:#e6ebef}
@media (prefers-color-scheme:dark){:root{--bg:#10161c;--card:#19222b;--ink:#eef2f5;--mut:#9aa7b3;--line:#2a3641;--ok:#4fd1a1;--warn:#f0b45a;--bad:#ff8a8a;--bar:#26323d}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.5 -apple-system,BlinkMacSystemFont,"PingFang HK","Microsoft JhengHei","Noto Sans TC",sans-serif}
main{max-width:720px;margin:0 auto;padding:20px 16px 40px}
h1{font-size:22px;margin:4px 0 2px}
.sub{color:var(--mut);font-size:14px;margin:0 0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;margin-bottom:14px}
.lab{color:var(--mut);font-size:15px}
.big{font-size:44px;font-weight:700;line-height:1.15;font-variant-numeric:tabular-nums}
.mid{font-size:28px;font-weight:700;line-height:1.2;font-variant-numeric:tabular-nums}
.hk{color:var(--mut);font-size:15px}
.bar{height:14px;border-radius:7px;background:var(--bar);overflow:hidden;margin:12px 0 6px}
.bar i{display:block;height:100%;border-radius:7px;background:var(--ok)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
@media (max-width:520px){.grid{grid-template-columns:1fr}.big{font-size:38px}}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{text-align:right;padding:8px 4px;border-bottom:1px solid var(--line);font-size:15px}
th:first-child,td:first-child{text-align:left}
th{color:var(--mut);font-weight:500}
.note{color:var(--mut);font-size:14px}
.note a{color:inherit}
#msg{font-size:18px}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--ok);margin-right:6px}
</style>
</head>
<body>
<main>
<h1>AI 使費</h1>
<p class="sub" id="upd">載入中…</p>
<div id="msg" class="card" hidden></div>
<div id="app" hidden>
  <div class="card">
    <div class="lab">估計仲剩返嘅額度</div>
    <div class="big" id="left"></div>
    <div class="hk" id="leftHk"></div>
    <div class="bar"><i id="bar"></i></div>
    <div class="lab" id="per"></div>
  </div>
  <div class="grid">
    <div class="card">
      <div class="lab">今日用咗</div>
      <div class="mid" id="tc"></div>
      <div class="hk" id="tcHk"></div>
    </div>
    <div class="card">
      <div class="lab">今日 AI 次數</div>
      <div class="mid" id="tn"></div>
      <div class="hk" id="tl"></div>
    </div>
  </div>
  <div class="card">
    <div class="lab" style="margin-bottom:6px">最近 14 日</div>
    <table><thead><tr><th>日期</th><th>次數</th><th>使費</th></tr></thead><tbody id="rows"></tbody></table>
  </div>
  <p class="note">呢度嘅數係後端按每次 AI 請求嘅用量同官方價目計出嚟嘅估算，每 30 秒自動更新。實際扣數以 Claude Console 嘅帳單頁為準（Console 會遲幾個鐘）。港幣以 1 美元兌 7.8 港元計。</p>
</div>
</main>
<script>
(function(){
  var m=/[#&]k=([A-Za-z0-9_-]+)/.exec(location.hash||"");
  var key=m?m[1]:"";
  try{if(key)sessionStorage.setItem("vk",key);else key=sessionStorage.getItem("vk")||"";}catch(e){}
  var $=function(id){return document.getElementById(id)};
  function usd(x){return "US$"+(x<10?x.toFixed(2):x.toFixed(2))}
  function hk(x){return "約港幣 $"+(x*7.8).toFixed(x*7.8<10?2:1)}
  function show(t){$("app").hidden=true;$("msg").hidden=false;$("msg").textContent=t}
  function md(s){var p=s.split("-");return Number(p[1])+" 月 "+Number(p[2])+" 日"}
  function load(){
    if(!key){show("呢條連結唔完整，請用返原本嗰條完整連結。");$("upd").textContent="";return}
    fetch("/usage.json",{headers:{"x-view-key":key},cache:"no-store"}).then(function(r){
      if(r.status===403){show("呢條連結冇權限睇，請用返原本嗰條完整連結。");$("upd").textContent="";return null}
      if(!r.ok)throw new Error("x");
      return r.json()}).then(function(d){
      if(!d)return;
      $("msg").hidden=true;$("app").hidden=false;
      $("left").textContent=usd(d.left);$("leftHk").textContent=hk(d.left)+"（每期額度 "+usd(d.credit)+"）";
      var pc=Math.max(0,Math.min(100,d.left/d.credit*100));
      $("bar").style.width=pc+"%";$("bar").style.background=pc<15?"var(--bad)":pc<40?"var(--warn)":"var(--ok)";
      $("per").textContent="今期（"+md(d.period_start)+"起）已用 "+usd(d.period_spent)+"，共 "+d.period_calls+" 次。估計 "+md(d.period_next)+"發新額度。";
      $("tc").textContent=usd(d.today_cost);$("tcHk").textContent=hk(d.today_cost);
      $("tn").textContent=d.today_calls+" 次";$("tl").textContent="今日上限 "+d.today_limit.toLocaleString()+" 次";
      var h="";d.days.forEach(function(x){h+="<tr><td>"+md(x.day)+"</td><td>"+x.n+"</td><td>"+usd(x.cost)+"</td></tr>"});
      $("rows").innerHTML=h||'<tr><td colspan="3">未有記錄</td></tr>';
      var t=new Date(d.now);
      $("upd").innerHTML='<span class="dot"></span>更新時間 '+t.toLocaleTimeString("zh-HK",{timeZone:"Asia/Hong_Kong",hour12:false})+"（香港時間）";
    }).catch(function(){$("upd").textContent="暫時讀唔到，稍後會自動再試。"});
  }
  load();
  setInterval(function(){if(!document.hidden)load()},30000);
  document.addEventListener("visibilitychange",function(){if(!document.hidden)load()});
})();
</script>
</body>
</html>`;
