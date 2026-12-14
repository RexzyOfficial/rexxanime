const path = require("path");
const http = require("http");
const https = require("https");
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const cheerio = require("cheerio");
const { waitUntil } = require("@vercel/functions");

/* ================= konfigurasi ================= */
const PORT = process.env.PORT || 3000;
const BASE_URL = "https://otakudesu.blog";
const SCRAPER_KEY = process.env.SCRAPER_KEY || "";
const ATTEMPT_MS = Number(process.env.SCRAPE_TIMEOUT_MS) || 12000; // batas per percobaan
const TOTAL_MS = Number(process.env.SCRAPE_TOTAL_MS) || 25000;     // batas total semua percobaan
const RETRIES = process.env.SCRAPE_RETRIES !== undefined ? Number(process.env.SCRAPE_RETRIES) || 0 : 1;
const RATE_MAX = Number(process.env.RATE_MAX) || 90;               // request/menit/IP
const HARD_MS = 7 * 24 * 3600 * 1000;                              // data lama masih boleh dipakai saat sumber error
const MEM_MAX = 400;
const SERVERLESS = Boolean(process.env.VERCEL);
const R_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
const R_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
const REDIS_URL = process.env.REDIS_URL || "";
let redisTcp = null;
if (REDIS_URL) {
  const Redis = require("ioredis");
  redisTcp = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
  redisTcp.on("error", (err) => log("redis-tcp", err));
}
const SLUG_RE = /^[A-Za-z0-9_-]{1,200}$/;

/* ================= error & log ================= */
class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const TIMEOUT_CODES = new Set(["ECONNABORTED", "ETIMEDOUT", "ERR_CANCELED"]);
const isTimeout = (e) =>
  TIMEOUT_CODES.has(e.code) || ["TimeoutError", "AbortError", "CanceledError"].includes(e.name);

const redact = (s) => (SCRAPER_KEY ? String(s).split(SCRAPER_KEY).join("***") : String(s));
const log = (tag, err) => {
  const bits = [
    err && err.message,
    err && err.code && `code=${err.code}`,
    err && err.response && `http=${err.response.status}`,
  ].filter(Boolean);
  console.error(`[${tag}] ${redact(bits.join(" "))}`); // sengaja tidak log objek error (isinya bisa memuat api_key)
};

function toAppError(err) {
  if (err instanceof AppError) return err;
  const s = err && err.response && err.response.status;
  if (s === 404) return new AppError(404, "Data tidak ditemukan di sumber.");
  if (s === 429) return new AppError(502, "Sumber membatasi permintaan. Coba lagi sebentar.");
  if (s) return new AppError(502, `Sumber bermasalah (${s}).`);
  if (err && isTimeout(err)) return new AppError(504, "Sumber terlalu lama merespons.");
  if (err && err.code) return new AppError(502, "Tidak bisa terhubung ke sumber.");
  return new AppError(500, "Terjadi kesalahan pada server.");
}

function sendError(res, err) {
  const e = toAppError(err);
  if (e.status >= 500) log("error", err);
  res.set("Cache-Control", "no-store").status(e.status).json({ status: false, message: e.message });
}

/* ================= HTTP client ================= */
const client = axios.create({
  headers: {
    "User-Agent":
      "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
    "Upgrade-Insecure-Requests": "1",
  },
  httpAgent: new http.Agent({ keepAlive: true }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 8 }),
  maxRedirects: 3,
  responseType: "text",
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sig = (ms) => (typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);

function retryable(err) {
  if (err instanceof AppError) return false;
  const s = err.response && err.response.status;
  if (s) return s === 429 || s >= 500; // 404/403/dll tidak perlu diulang
  return true; // timeout atau error jaringan
}

const isChallenge = (html) => /<title>\s*(Just a moment|Attention Required)/i.test(html.slice(0, 3000));

async function fetchHtml(url) {
  const t0 = Date.now();
  let lastErr;
  for (let i = 0; i <= RETRIES; i++) {
    const left = TOTAL_MS - (Date.now() - t0);
    if (left < 2000) break;
    const timeout = Math.min(ATTEMPT_MS, left);
    try {
      const res = SCRAPER_KEY
        ? await client.get("https://api.scraperapi.com", {
            params: { api_key: SCRAPER_KEY, url },
            timeout,
            signal: sig(timeout),
          })
        : await client.get(url, { timeout, signal: sig(timeout) });
      const html = typeof res.data === "string" ? res.data : String(res.data || "");
      if (isChallenge(html)) throw new AppError(502, "Sumber memblokir akses (proteksi anti-bot).");
      return html;
    } catch (err) {
      lastErr = err;
      const s = err.response && err.response.status;
      if (SCRAPER_KEY && (s === 401 || s === 403)) log("scraper", new Error("ditolak 401/403, cek SCRAPER_KEY atau sisa kuota"));
      if (i === RETRIES || !retryable(err)) break;
      await sleep(400);
    }
  }
  throw lastErr || new AppError(504, "Sumber terlalu lama merespons.");
}

/* ================= cache: memori + Upstash (opsional) ================= */
const mem = new Map();
const inflight = new Map();
const RKEY = "otk:v2:";

const memSet = (k, e) => {
  mem.delete(k);
  mem.set(k, e);
  if (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
};
const isFresh = (e) => Boolean(e) && Date.now() - e.t < e.ttl * 1000;

async function redis(cmd) {
  if (!R_URL || !R_TOKEN) return null;
  try {
    const r = await axios.post(R_URL, cmd, { headers: { Authorization: `Bearer ${R_TOKEN}` }, timeout: 2000 });
    return r.data && r.data.result !== undefined ? r.data.result : null;
  } catch (err) {
    log("redis", err);
    return null;
  }
}
async function rGet(key) {
  const raw = redisTcp
    ? await redisTcp.get(RKEY + key).catch((e) => { log("redis-tcp", e); return null; })
    : await redis(["GET", RKEY + key]);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    return p && p.data && p.t && p.ttl ? p : null;
  } catch {
    return null;
  }
}
async function rSet(key, e) {
  const raw = JSON.stringify(e);
  if (raw.length > 900000) return;
  if (redisTcp) {
    await redisTcp.set(RKEY + key, raw, "EX", Math.floor(HARD_MS / 1000)).catch((err) => log("redis-tcp", err));
    return;
  }
  await redis(["SET", RKEY + key, raw, "EX", Math.floor(HARD_MS / 1000)]);
}
// kunci antar-instance serverless supaya satu key cuma di-scrape satu instance dalam satu waktu
async function rLock(key, sec = 30) {
  const k = `${RKEY}lock:${key}`;
  if (redisTcp) {
    const r = await redisTcp.set(k, "1", "EX", sec, "NX").catch((e) => { log("redis-tcp", e); return "OK"; });
    return r === "OK";
  }
  if (!R_URL || !R_TOKEN) return true;
  const r = await redis(["SET", k, "1", "EX", sec, "NX"]);
  return r === "OK" || r === null;
}

// satu scrape per key; request kembar menunggu hasil yang sama
function refresh(key, fetcher) {
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const { data, ttl } = await fetcher();
    const e = { t: Date.now(), ttl, data };
    memSet(key, e);
    await rSet(key, e);
    return e;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function cached(key, fetcher) {
  let e = mem.get(key);
  if (!isFresh(e)) {
    const r = await rGet(key);
    if (r && (!e || r.t > e.t)) {
      e = r;
      memSet(key, r);
    }
  }
  if (e && Date.now() - e.t > HARD_MS) e = null;
  if (isFresh(e)) return { e, state: "HIT" };
  // sajikan data lama langsung; refresh jalan di belakang (waitUntil menjaga fungsi serverless tetap hidup)
  if (e) {
    if (!inflight.has(key)) {
      const bg = rLock(key)
        .then((ok) => ok && refresh(key, fetcher))
        .catch((err) => log("refresh", err));
      waitUntil(bg);
    }
    return { e, state: "STALE" };
  }
  try {
    return { e: await refresh(key, fetcher), state: "MISS" };
  } catch (err) {
    if (e) {
      log("stale-fallback", err);
      return { e, state: "STALE-ERROR" }; // sumber gagal, pakai data lama
    }
    throw err;
  }
}

// header CDN Vercel: s-maxage = sisa umur data, SWR = CDN boleh sajikan data lama sambil refresh
const handle = (keyFn, fetcherFn) => async (req, res) => {
  try {
    const { e, state } = await cached(keyFn(req), () => fetcherFn(req));
    const age = Math.floor((Date.now() - e.t) / 1000);
    const left = state === "STALE-ERROR" ? 30 : Math.max(30, e.ttl - age);
    res.set({
      "Cache-Control": `public, max-age=30, s-maxage=${left}, stale-while-revalidate=86400`,
      "X-Cache": state,
    });
    res.json(e.data);
  } catch (err) {
    sendError(res, err);
  }
};

/* ================= parser ================= */
const lastSeg = (href = "") => {
  try {
    return new URL(href, BASE_URL).pathname.split("/").filter(Boolean).pop() || "";
  } catch {
    return "";
  }
};
const imgSrc = ($i) => {
  const s = $i.attr("src") || "";
  const d = $i.attr("data-src") || $i.attr("data-lazy-src") || "";
  return s && !s.startsWith("data:") ? s : d || s;
};
const BROKEN = "Halaman sumber tidak terbaca (kemungkinan struktur berubah atau akses diblokir).";

function parseHome(html) {
  const $ = cheerio.load(html);
  const grab = (idx, extraKey) => {
    const out = [];
    $(".venz").eq(idx).find("ul > li").each((_, el) => {
      const $el = $(el);
      const title = $el.find(".jdlflm").text().trim();
      const endpoint = lastSeg($el.find(".thumb > a").attr("href"));
      if (!title || !endpoint) return; // satu item rusak tidak menjatuhkan semuanya
      const extra = $el.find(".epztipe").text().trim();
      out.push({
        title,
        endpoint,
        thumb: imgSrc($el.find(".thumbz > img")),
        episode: $el.find(".epz").text().trim(),
        upload_on: $el.find(".newnime").text().trim(),
        [extraKey]: extra,
        rating: extraKey === "score" ? extra : "", // halaman depan tidak menampilkan skor untuk anime ongoing
      });
    });
    return out;
  };
  const ongoing = grab(0, "day_updated");
  const completed = grab(1, "score");
  if (!ongoing.length && !completed.length) throw new AppError(502, BROKEN);
  return { status: true, message: "Berhasil mengambil data home", ongoing_anime: ongoing, complete_anime: completed };
}

function parseSearch(html, q) {
  const $ = cheerio.load(html);
  const results = [];
  $(".chivsrc > li").each((_, el) => {
    const $el = $(el);
    const a = $el.find("h2 > a");
    const title = a.text().trim();
    const endpoint = lastSeg(a.attr("href"));
    if (!title || !endpoint) return;
    const genres = [];
    $el.find(".set").eq(0).find("a").each((__, g) => genres.push($(g).text().trim()));
    results.push({
      title,
      endpoint,
      thumb: imgSrc($el.find("img").first()),
      genres,
      status: $el.find(".set").eq(1).text().replace(/^\s*Status\s*:\s*/i, "").trim(),
      rating: $el.find(".set").eq(2).text().replace(/^\s*Rating\s*:\s*/i, "").trim(),
    });
  });
  return { status: true, message: `Berhasil mencari anime: ${q}`, search_results: results };
}

function parseAnime(html) {
  const $ = cheerio.load(html);
  const title = $(".jdlrx > h1").text().trim();
  if (!title) throw new AppError(502, BROKEN);

  const info = {};
  $(".infozingle > p").each((_, el) => {
    const txt = $(el).text();
    const i = txt.indexOf(":");
    if (i < 1) return;
    const key = txt.slice(0, i).trim().toLowerCase().replace(/\s+/g, "_");
    if (key && !(key in info)) info[key] = txt.slice(i + 1).trim();
  });

  const collect = ($block) => {
    const seen = new Set();
    const list = [];
    $block.find("a").each((_, a) => {
      const href = $(a).attr("href") || "";
      if (!/\/episode\//.test(href)) return; // lewati link batch/lengkap
      const slug = lastSeg(href);
      if (!slug || seen.has(slug)) return;
      seen.add(slug);
      list.push({
        title: $(a).text().trim(),
        endpoint: slug,
        date: $(a).closest("li").find(".zeebr").text().trim(),
      });
    });
    return list;
  };
  const blocks = $(".episodelist").toArray().map((b) => collect($(b)));
  // utamakan blok ke-2 seperti sebelumnya; kalau kosong, pakai blok dengan episode terbanyak
  const episode_list =
    blocks[1] && blocks[1].length ? blocks[1] : blocks.reduce((a, b) => (b.length > a.length ? b : a), []);

  const synopsis = $(".sinopc > p")
    .map((_, el) => $(el).text().trim())
    .get()
    .filter(Boolean)
    .join("\n");

  return {
    status: true,
    message: "Berhasil mengambil detail anime",
    anime_detail: { ...info, rating: info.skor || "", title, thumb: imgSrc($(".fotoanime > img")), synopsis, episode_list },
  };
}

function parseEpisode(html) {
  const $ = cheerio.load(html);
  const title = $(".venutama h1").text().trim();
  if (!title) throw new AppError(502, BROKEN);
  const stream_link = (
    $("#lightsVideo iframe").attr("src") ||
    $(".responsive-embed-stream iframe").attr("src") ||
    ""
  ).replace(/^\/\//, "https://");

  const downloads = [];
  $(".download ul li").each((_, el) => {
    const $el = $(el);
    const links = [];
    $el.find("a").each((__, a) => {
      const url = $(a).attr("href");
      if (url) links.push({ server: $(a).text().trim(), url });
    });
    if (links.length) {
      downloads.push({ quality: $el.find("strong").text().trim(), size: $el.find("i").text().trim(), links });
    }
  });
  return { status: true, message: "Berhasil mengambil detail episode", episode_detail: { title, stream_link, downloads } };
}

/* ================= scraper + TTL ================= */
const scrapeHome = async () => ({ data: parseHome(await fetchHtml(`${BASE_URL}/`)), ttl: 300 });

const scrapeSearch = async (q) => {
  const data = parseSearch(await fetchHtml(`${BASE_URL}/?s=${encodeURIComponent(q)}&post_type=anime`), q);
  return { data, ttl: data.search_results.length ? 600 : 120 };
};

const scrapeAnime = async (slug) => {
  const data = parseAnime(await fetchHtml(`${BASE_URL}/anime/${encodeURIComponent(slug)}/`));
  const done = /completed|selesai|tamat/i.test(data.anime_detail.status || "");
  return { data, ttl: done ? 86400 : 1800 }; // yang sudah tamat jarang berubah
};

const scrapeEpisode = async (slug) => ({
  data: parseEpisode(await fetchHtml(`${BASE_URL}/episode/${encodeURIComponent(slug)}/`)),
  ttl: 3600,
});

/* ================= app ================= */
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

const origins = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
app.use(cors(origins.length ? { origin: origins } : {}));
app.use(express.static(path.join(__dirname, "public")));

// rate limit sederhana per IP (hanya menghitung request yang sampai ke function, bukan hit CDN)
const hits = new Map();
const limiter = (req, res, next) => {
  const now = Date.now();
  const ip = req.ip || "unknown";
  let h = hits.get(ip);
  if (!h || now > h.reset) {
    h = { n: 0, reset: now + 60000 };
    hits.set(ip, h);
  }
  if (++h.n > RATE_MAX) {
    res.set({ "Retry-After": Math.ceil((h.reset - now) / 1000), "Cache-Control": "no-store" });
    return res.status(429).json({ status: false, message: "Terlalu banyak permintaan. Tunggu sebentar." });
  }
  if (hits.size > 5000) for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
  next();
};
app.use("/api", limiter);

const bad = (res, msg) => res.set("Cache-Control", "no-store").status(400).json({ status: false, message: msg });
const needSlug = (req, res, next) =>
  SLUG_RE.test(req.params.endpoint) ? next() : bad(res, "Format slug tidak valid.");
const needQuery = (req, res, next) => {
  const q = String(req.params.query || "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim();
  if (!q || q.length > 100) return bad(res, "Kata kunci harus 1–100 karakter.");
  req.q = q;
  next();
};

app.get("/api/home", handle(() => "home", () => scrapeHome()));
app.get("/api/search/:query", needQuery, handle((r) => `search:${r.q.toLowerCase()}`, (r) => scrapeSearch(r.q)));
app.get("/api/anime/:endpoint", needSlug, handle((r) => `anime:${r.params.endpoint}`, (r) => scrapeAnime(r.params.endpoint)));
app.get("/api/episode/:endpoint", needSlug, handle((r) => `episode:${r.params.endpoint}`, (r) => scrapeEpisode(r.params.endpoint)));

app.get("/api/health", (req, res) => {
  res.set("Cache-Control", "no-store").json({
    status: true,
    scraper: Boolean(SCRAPER_KEY),
    persistent_cache: Boolean((R_URL && R_TOKEN) || REDIS_URL),
    serverless: SERVERLESS,
  });
});

app.get("/api", (req, res) => {
  res.set("Cache-Control", "public, max-age=300, s-maxage=3600").json({
    status: true,
    message: "Otakudesu API is Running. Tolong gunakan API ini dengan bijak dan pertimbangkan untuk meminta izin kepada pihak Otakudesu.",
    endpoints: {
      home: "/api/home",
      search: "/api/search/:query",
      anime_details: "/api/anime/:endpoint",
      episode: "/api/episode/:endpoint",
      health: "/api/health",
    },
  });
});

app.use("/api", (req, res) => res.set("Cache-Control", "no-store").status(404).json({ status: false, message: "Endpoint tidak ada." }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  log("express", err);
  const s = err && err.status >= 400 && err.status < 500 ? err.status : 500;
  res.set("Cache-Control", "no-store").status(s).json({ status: false, message: s === 500 ? "Terjadi kesalahan pada server." : "Permintaan tidak valid." });
});

module.exports = app; // dipakai Vercel
if (require.main === module) {
  app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
}
