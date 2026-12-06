// index.js
// Deploy sebagai Vercel Serverless Function (api/index.js)
// Usage:  GET  /api/index?url=https://yzylab-news.vercel.app
//         POST /api/index  body: { "url": "https://yzylab-news.vercel.app" }
//
// Struktur API TIDAK diubah. Fitur baru (submit+cookie+fetch+retry+raw)
// dipertahankan dan diintegrasikan ke alur yang sudah ada.

import axios from 'axios';

async function sha256(string) {
  const encoder = new TextEncoder();
  const data = encoder.encode(string);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function findMatchingKey(prefix, requiredPrefix) {
  // guard: requiredPrefix tidak boleh > 64 (panjang sha256 hex)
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

/* ---------- submit + ambil cookie (fitur baru) ---------- */

async function submitChallengeSolution(baseUrl, challengeToken, solution) {
  const headers = {
    'x-vercel-challenge-token': challengeToken,
    'x-vercel-challenge-solution': solution,
  };

  const response = await axios(baseUrl + '/.well-known/vercel/security/request-challenge', {
    method: 'POST',
    headers,
    validateStatus: () => true, // jangan throw → set-cookie bisa dibaca
  });
  console.log('Challenge submission status:', response.status);
  return response;
}

/* ---------- fetch HTML final dengan cookie (fitur baru) ---------- */

async function fetchFinalWithCookie(baseUrl, setCookie) {
  return axios.get(baseUrl, {
    headers: setCookie && setCookie.length ? { Cookie: setCookie.join('; ') } : {},
    validateStatus: () => true,
  });
}

/* ---------------- API handler ---------------- */

export default async function handler(req, res) {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  // ambil url dari query atau body
  let url = req.query?.url;
  let raw = req.query?.raw === '1' || req.query?.raw === 'true';

  if (!url && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const parsed = JSON.parse(body || '{}');
      url = parsed.url;
      if (parsed.raw) raw = true;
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

  // validasi url & ambil BASE_URL
  let BASE_URL;
  try {
    BASE_URL = new URL(url).origin;
  } catch {
    res.status(400).json({ error: 'Invalid URL', url });
    return;
  }

  // === logika asli, dikembangkan di dalam try/catch yang sama ===
  try {
    await axios.get(BASE_URL);

    // kalau tidak kena challenge (200), langsung balikin sukses
    res.status(200).json({
      url,
      ok: true,
      challenge: null,
      message: 'Request succeeded without challenge',
    });
    return;
  } catch (err) {
    const errorData = err.response?.data ?? '';
    const marker = 'window._vcrct="';

    if (!errorData.includes(marker)) {
      res.status(502).json({
        url,
        ok: false,
        challenge: null,
        error: 'Upstream error (not a Vercel challenge)',
        status: err.response?.status ?? null,
        preview: errorData.slice(0, 300),
      });
      return;
    }

    const _vcrct = errorData.split(marker)[1].split('"')[0];

    try {
      const solution = await solveChallenge(_vcrct);
      const submitRes = await submitChallengeSolution(BASE_URL, _vcrct, solution);

      // ambil set-cookie dari response submit (fitur baru)
      const setCookie = submitRes.headers['set-cookie'] || [];

      // fetch HTML final dengan cookie (fitur baru)
      let finalRes = await fetchFinalWithCookie(BASE_URL, setCookie);

      // retry 1x jika masih 403 dengan token baru (fitur baru)
      let retried = false;
      if (
        finalRes.status === 403 &&
        String(finalRes.data).includes(marker)
      ) {
        const _vcrct2 = String(finalRes.data).split(marker)[1].split('"')[0];
        const solution2 = await solveChallenge(_vcrct2);
        const submitRes2 = await submitChallengeSolution(BASE_URL, _vcrct2, solution2);
        const setCookie2 = submitRes2.headers['set-cookie'] || [];
        finalRes = await fetchFinalWithCookie(BASE_URL, setCookie2);
        retried = true;
      }

      // mode raw: balikin HTML mentah (fitur baru)
      if (raw && typeof finalRes.data === 'string') {
        res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(finalRes.data);
        return;
      }

      res.status(200).json({
        url,
        ok: true,
        challenge: {
          solved: true,
          submitStatus: submitRes.status,
          solutionLength: solution.length,
          cookies: setCookie,
          finalStatus: finalRes.status,
          htmlLength: typeof finalRes.data === 'string' ? finalRes.data.length : null,
          retried,
        },
        html: finalRes.data,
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
}

/* ---------------- Local run: node index.js <url> ---------------- */

if (typeof process !== 'undefined' && process.argv[1] && process.argv[1].endsWith('index.js')) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node index.js <url>');
    process.exit(1);
  }
  (async () => {
    const BASE_URL = new URL(target).origin;
    try {
      await axios.get(BASE_URL);
      console.log(JSON.stringify({ url: target, ok: true, challenge: null }));
    } catch (err) {
      const errorData = err.response?.data ?? '';
      const _vcrct = errorData.split('window._vcrct="')[1]?.split('"')[0];
      if (!_vcrct) {
        console.error('Bukan challenge:', err.message);
        return;
      }
      try {
        const solution = await solveChallenge(_vcrct);
        const submitRes = await submitChallengeSolution(BASE_URL, _vcrct, solution);
        const setCookie = submitRes.headers['set-cookie'] || [];
        const finalRes = await fetchFinalWithCookie(BASE_URL, setCookie);
        console.log(
          JSON.stringify({
            url: target,
            ok: true,
            challenge: {
              solved: true,
              submitStatus: submitRes.status,
              finalStatus: finalRes.status,
              htmlLength: typeof finalRes.data === 'string' ? finalRes.data.length : null,
            },
          })
        );
      } catch (e) {
        console.error(e);
      }
    }
  })();
}
