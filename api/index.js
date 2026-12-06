// api/index.js
// Deploy sebagai Vercel Serverless Function (api/index.js)
// Usage:  GET  /api/index?url=https://yzylab-news.vercel.app
//         POST /api/index  body: { "url": "https://yzylab-news.vercel.app" }
//
// Struktur API TIDAK diubah.
// Fitur: header browser lengkap, throttle, cache KV, proxy opsional,
// submit+cookie+fetch+retry+raw, deteksi 429 eksplisit.

import axios from 'axios';

/* =========================================================
   KONFIGURASI OPSIONAL (via Environment Variables Vercel)
   - PROXY_URL        : http://user:pass@host:port  (proxy residensial/datacenter)
   - KV_REST_API_URL  : auto-inject kalau pakai Vercel KV
   - KV_REST_API_TOKEN: auto-inject kalau pakai Vercel KV
   - MIN_INTERVAL_MS  : jeda minimal antar request (default 2500)
   - CACHE_TTL_SEC    : TTL cache HTML (default 60)
   - CLEARANCE_TTL_MS : TTL cookie clearance (default 300000 = 5 menit)
   ========================================================= */

const PROXY_URL = process.env.PROXY_URL || null;
const MIN_INTERVAL_MS = Number(process.env.MIN_INTERVAL_MS || 2500);
const CACHE_TTL_SEC = Number(process.env.CACHE_TTL_SEC || 60);
const CLEARANCE_TTL_MS = Number(process.env.CLEARANCE_TTL_MS || 5 * 60 * 1000);

/* ---------- Header browser realistis ---------- */

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  'Sec-Ch-Ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
  Connection: 'keep-alive',
};

/* ---------- Proxy agent (opsional) ---------- */

let proxyAgent;
async function getProxyAgent() {
  if (!PROXY_URL) return undefined;
  if (proxyAgent !== undefined) return proxyAgent;
  try {
    const mod = await import('https-proxy-agent');
    proxyAgent = new mod.HttpsProxyAgent(PROXY_URL);
  } catch (e) {
    console.warn('Proxy agent gagal dimuat:', e.message);
    proxyAgent = undefined;
  }
  return proxyAgent;
}

async function httpGet(url, extra = {}) {
  const agent = await getProxyAgent();
  return axios.get(url, {
    headers: BROWSER_HEADERS,
    httpsAgent: agent,
    validateStatus: () => true,
    ...extra,
  });
}

async function httpPost(url, data, extra = {}) {
  const agent = await getProxyAgent();
  return axios.post(url, data, {
    headers: BROWSER_HEADERS,
    httpsAgent: agent,
    validateStatus: () => true,
    ...extra,
  });
}

/* ---------- Throttle sederhana (per-instance) ---------- */

let lastReq = 0;
async function throttle() {
  const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastReq));
  if (wait) await new Promise((r) => setTimeout(r, wait));
  lastReq = Date.now();
}

/* ---------- KV cache (opsional, Vercel KV / Upstash) ---------- */

let kv = null;
let kvLoaded = false;
async function getKV() {
  if (kvLoaded) return kv;
  kvLoaded = true;
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) return null;
  try {
    const mod = await import('@vercel/kv');
    kv = mod.kv;
  } catch (e) {
    console.warn('KV gagal dimuat:', e.message);
    kv = null;
  }
  return kv;
}

async function cacheGet(key) {
  const store = await getKV();
  if (!store) return null;
  try {
    return await store.get(key);
  } catch {
    return null;
  }
}

async function cacheSet(key, value, ttl) {
  const store = await getKV();
  if (!store) return;
  try {
    await store.set(key, value, { ex: ttl });
  } catch {
    /* ignore */
  }
}

/* ---------- Clearance cookie cache (in-memory + KV) ---------- */

const memoryClearance = new Map(); // baseUrl -> { cookie, expiresAt }

async function getClearance(baseUrl) {
  const mem = memoryClearance.get(baseUrl);
  if (mem && Date.now() < mem.expiresAt) return mem.cookie;

  const store = await getKV();
  if (store) {
    try {
      const fromKv = await store.get(`clearance:${baseUrl}`);
      if (fromKv) {
        memoryClearance.set(baseUrl, fromKv);
        return fromKv.cookie;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function setClearance(baseUrl, cookie) {
  const entry = { cookie, expiresAt: Date.now() + CLEARANCE_TTL_MS };
  memoryClearance.set(baseUrl, entry);
  const store = await getKV();
  if (store) {
    try {
      await store.set(`clearance:${baseUrl}`, entry, { ex: Math.floor(CLEARANCE_TTL_MS / 1000) });
    } catch {
      /* ignore */
    }
  }
}

/* ---------- Challenge solver ---------- */

async function sha256(string) {
  const encoder = new TextEncoder();
  const data = encoder.encode(string);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function findMatchingKey(prefix, requiredPrefix) {
  if (requiredPrefix.length > 64) {
    throw new Error(`requiredPrefix too long: ${requiredPrefix.length}`);
  }
  const MAX_ITER = 10_000_000;
  for (let i = 0; i < MAX_ITER; i++) {
    const key = Math.random().toString(36).substring(2, 15);
    const hash = await sha256(prefix + key);
    if (hash.startsWith(requiredPrefix)) {
      return { key, hash };
    }
  }
  throw new Error('findMatchingKey exceeded MAX_ITER');
}

async function solveChallenge(challengeToken) {
  const decodedToken = atob(challengeToken.split('.')[3]);
  const [prefix, suffix, startHash, iterations] = decodedToken.split(';');
  let currentHash = startHash;
  const keys = [];

  for (let i = 0; i < Number(iterations); i++) {
    const { key, hash } = await findMatchingKey(suffix, currentHash);
    keys.push(key);
    currentHash = hash.slice(-currentHash.length);
  }

  return keys.join(';');
}

/* ---------- Submit challenge + ambil cookie ---------- */

async function submitChallengeSolution(baseUrl, challengeToken, solution) {
  const headers = {
    ...BROWSER_HEADERS,
    'x-vercel-challenge-token': challengeToken,
    'x-vercel-challenge-solution': solution,
    Origin: baseUrl,
    Referer: baseUrl + '/',
  };
  const response = await httpPost(
    baseUrl + '/.well-known/vercel/security/request-challenge',
    null,
    { headers }
  );
  console.log('Challenge submission status:', response.status);
  return response;
}

/* ---------- Fetch HTML final dengan cookie ---------- */

async function fetchFinalWithCookie(baseUrl, cookieStr) {
  const headers = { ...BROWSER_HEADERS };
  if (cookieStr) headers.Cookie = cookieStr;
  return httpGet(baseUrl, { headers });
}

/* =========================================================
   CORE: full flow dengan cache + clearance + retry
   ========================================================= */

async function fetchWithChallenge(baseUrl, opts = {}) {
  const marker = 'window._vcrct="';

  // 1. coba clearance cookie yang tersimpan
  const savedClearance = await getClearance(baseUrl);
  if (savedClearance) {
    await throttle();
    const r = await fetchFinalWithCookie(baseUrl, savedClearance);
    if (r.status === 200 && !String(r.data).includes(marker)) {
      return { status: 200, html: r.data, fromClearance: true, challenge: null };
    }
  }

  // 2. request awal (fresh)
  await throttle();
  const first = await httpGet(baseUrl);
  const errorData = String(first.data ?? '');

  if (first.status === 429) {
    return {
      status: 429,
      html: errorData,
      challenge: null,
      error: 'Rate limited by target (429)',
      retryAfter: first.headers['retry-after'] ?? null,
    };
  }

  if (first.status === 200 && !errorData.includes(marker)) {
    return { status: 200, html: errorData, challenge: null };
  }

  if (!errorData.includes(marker)) {
    return {
      status: first.status,
      html: errorData,
      challenge: null,
      error: 'Upstream error (not a Vercel challenge)',
    };
  }

  // 3. solve challenge
  const _vcrct = errorData.split(marker)[1].split('"')[0];
  const solution = await solveChallenge(_vcrct);
  const submitRes = await submitChallengeSolution(baseUrl, _vcrct, solution);
  const setCookie = submitRes.headers['set-cookie'] || [];
  const cookieStr = setCookie.join('; ');
  if (cookieStr) await setClearance(baseUrl, cookieStr);

  // 4. fetch final
  await throttle();
  let finalRes = await fetchFinalWithCookie(baseUrl, cookieStr);

  // 5. retry 1x kalau masih 403 + token baru
  let retried = false;
  if (finalRes.status === 403 && String(finalRes.data).includes(marker)) {
    const _vcrct2 = String(finalRes.data).split(marker)[1].split('"')[0];
    const solution2 = await solveChallenge(_vcrct2);
    const submitRes2 = await submitChallengeSolution(baseUrl, _vcrct2, solution2);
    const setCookie2 = submitRes2.headers['set-cookie'] || [];
    const cookieStr2 = setCookie2.join('; ');
    if (cookieStr2) await setClearance(baseUrl, cookieStr2);
    await throttle();
    finalRes = await fetchFinalWithCookie(baseUrl, cookieStr2);
    retried = true;
  }

  return {
    status: finalRes.status,
    html: finalRes.data,
    challenge: {
      solved: true,
      submitStatus: submitRes.status,
      solutionLength: solution.length,
      finalStatus: finalRes.status,
      htmlLength: typeof finalRes.data === 'string' ? finalRes.data.length : null,
      retried,
    },
  };
}

/* ---------------- API handler ---------------- */

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  let url = req.query?.url;
  let raw = req.query?.raw === '1' || req.query?.raw === 'true';
  let noCache = req.query?.nocache === '1' || req.query?.nocache === 'true';

  if (!url && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const parsed = JSON.parse(body || '{}');
      url = parsed.url;
      if (parsed.raw) raw = true;
      if (parsed.nocache) noCache = true;
    } catch {
      res.status(400).json({ error: 'Invalid JSON body' });
      return;
    }
  }

  if (!url || typeof url !== 'string') {
    res.status(400).json({
      error: 'Missing "url" parameter',
      usage: 'GET /api/index?url=https://example.com  or  POST { "url": "..." }',
    });
    return;
  }

  let BASE_URL;
  try {
    BASE_URL = new URL(url).origin;
  } catch {
    res.status(400).json({ error: 'Invalid URL', url });
    return;
  }

  const cacheKey = `page:${BASE_URL}`;

  try {
    // cache HTML (kecuali nocache)
    if (!noCache) {
      const cached = await cacheGet(cacheKey);
      if (cached && typeof cached === 'string') {
        if (raw) {
          res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
          res.send(cached);
          return;
        }
        res.status(200).json({
          url,
          ok: true,
          challenge: null,
          fromCache: true,
          htmlLength: cached.length,
          html: cached,
        });
        return;
      }
    }

    const result = await fetchWithChallenge(BASE_URL);

    if (result.status === 429) {
      res.status(429).json({
        url,
        ok: false,
        challenge: null,
        error: result.error,
        status: 429,
        retryAfter: result.retryAfter ?? null,
        preview: String(result.html ?? '').slice(0, 300),
      });
      return;
    }

    if (result.status === 200 && typeof result.html === 'string') {
      await cacheSet(cacheKey, result.html, CACHE_TTL_SEC);
    }

    if (raw && typeof result.html === 'string') {
      res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(result.html);
      return;
    }

    res.status(result.status === 200 ? 200 : 502).json({
      url,
      ok: result.status === 200,
      status: result.status,
      challenge: result.challenge,
      error: result.error || null,
      fromClearance: result.fromClearance || false,
      htmlLength: typeof result.html === 'string' ? result.html.length : null,
      html: result.html,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      url,
      ok: false,
      challenge: { solved: false },
      error: String(error),
    });
  }
}

/* ---------------- Local run: node api/index.js <url> ---------------- */

if (
  typeof process !== 'undefined' &&
  process.argv[1] &&
  (process.argv[1].endsWith('index.js') || process.argv[1].endsWith('index.mjs'))
) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node api/index.js <url>');
    process.exit(1);
  }
  (async () => {
    const BASE_URL = new URL(target).origin;
    try {
      const result = await fetchWithChallenge(BASE_URL);
      console.log(
        JSON.stringify(
          {
            url: target,
            ok: result.status === 200,
            status: result.status,
            challenge: result.challenge,
            error: result.error || null,
            fromClearance: result.fromClearance || false,
            htmlLength: typeof result.html === 'string' ? result.html.length : null,
            preview: typeof result.html === 'string' ? result.html.slice(0, 200) : null,
          },
          null,
          2
        )
      );
    } catch (e) {
      console.error(e);
      process.exit(1);
    }
  })();
}
