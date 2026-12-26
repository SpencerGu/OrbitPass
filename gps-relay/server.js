'use strict';

/**
 * OrbitPass phone-GPS relay.
 *
 * A deliberately tiny single-port service:
 *   GET  /            -> phone page (asks for GPS, posts the fix back)
 *   POST /api/pos     -> phone stores { t, lat, lon, acc, ts } under a one-time token
 *   GET  /api/pos?t=  -> desktop polls for the fix stored under its token
 *   GET  /api/health  -> liveness probe
 *
 * Fixes live in process memory only, expire after TTL_MS, and are deleted as
 * soon as the desktop collects them. Nothing is logged or written to disk.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const TTL_MS = 10 * 60 * 1000; // a waiting QR code stays valid for a few minutes
const MAX_ENTRIES = 4000;
const MAX_BODY = 2048;
const TOKEN_RE = /^[A-Za-z0-9_-]{10,48}$/;

const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
let indexCache = null;

/** token -> { lat, lon, acc, ts, at } */
const fixes = new Map();

function prune() {
  const now = Date.now();
  for (const [token, fix] of fixes) {
    if (now - fix.at > TTL_MS) fixes.delete(token);
  }
  // Map preserves insertion order: drop the oldest if a flood ever arrives.
  while (fixes.size > MAX_ENTRIES) {
    const oldest = fixes.keys().next().value;
    fixes.delete(oldest);
  }
}

function readIndex() {
  try {
    const stat = fs.statSync(INDEX_FILE);
    if (!indexCache || indexCache.mtimeMs !== stat.mtimeMs) {
      indexCache = { mtimeMs: stat.mtimeMs, body: fs.readFileSync(INDEX_FILE, 'utf8') };
    }
    return indexCache.body;
  } catch (_) {
    return null;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendHtml(res, body) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseFix(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const token = String(raw.t || raw.token || '').trim();
  if (!TOKEN_RE.test(token)) return null;
  const lat = Number(raw.lat);
  const lon = Number(raw.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  if (lat === 0 && lon === 0) return null;
  let acc = Number(raw.acc);
  if (!Number.isFinite(acc) || acc < 0) acc = null;
  if (acc != null) acc = Math.round(Math.min(acc, 1e7) * 10) / 10;
  const ts = Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : Date.now();
  return {
    token,
    lat: Math.round(lat * 1e6) / 1e6,
    lon: Math.round(lon * 1e6) / 1e6,
    acc,
    ts,
    at: Date.now(),
  };
}

async function handlePost(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: 'bad_request' });
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    return sendJson(res, 400, { ok: false, error: 'invalid_json' });
  }
  const fix = parseFix(data);
  if (!fix) return sendJson(res, 400, { ok: false, error: 'invalid_fix' });
  fixes.delete(fix.token); // re-insert so insertion order tracks freshness
  fixes.set(fix.token, fix);
  prune();
  return sendJson(res, 200, { ok: true });
}

function handleGet(req, res, url) {
  const token = String(url.searchParams.get('t') || url.searchParams.get('token') || '').trim();
  if (!TOKEN_RE.test(token)) return sendJson(res, 400, { ok: false, error: 'invalid_token' });
  prune();
  const fix = fixes.get(token);
  if (!fix) return sendJson(res, 200, { ok: true, ready: false });
  return sendJson(res, 200, {
    ok: true,
    ready: true,
    lat: fix.lat,
    lon: fix.lon,
    acc: fix.acc,
    ts: fix.ts,
    ageMs: Date.now() - fix.at,
  });
}

function handleDelete(req, res, url) {
  // Desktop tells us the session is over (cancelled / applied) so the fix does
  // not linger in memory until TTL.
  const token = String(url.searchParams.get('t') || '').trim();
  if (TOKEN_RE.test(token)) fixes.delete(token);
  return sendJson(res, 200, { ok: true });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://relay.local');
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('bad request');
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
    });
    res.end();
    return;
  }

  if (url.pathname === '/api/pos' || url.pathname === '/api/pos/') {
    if (req.method === 'POST') return void handlePost(req, res).catch(() => sendJson(res, 500, { ok: false, error: 'server_error' }));
    if (req.method === 'GET') return handleGet(req, res, url);
    if (req.method === 'DELETE') return handleDelete(req, res, url);
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }

  if (url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, entries: fixes.size, now: Date.now() });
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    const html = readIndex();
    if (html == null) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('page missing');
      return;
    }
    return sendHtml(res, html);
  }

  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

setInterval(prune, 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  console.log(`[orbitpass-gps-relay] listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
