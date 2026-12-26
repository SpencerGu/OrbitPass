'use strict';

/**
 * Phone-GPS locate helper.
 *
 * The desktop shows a QR code that opens a small hosted HTTPS page on the
 * phone; that page asks the browser for the device's real GPS fix and posts it
 * back to the relay service under a random one-time token. The desktop polls
 * the same token until the fix arrives or the session expires.
 *
 * Relay: `gps-relay/` in this repository (a single-port Node app). Deploy it
 * anywhere over HTTPS, then point the desktop app at it with
 * ORBITPASS_RELAY_BASE (and ORBITPASS_RELAY_SHARE_CODE if your gateway needs
 * one). Coordinates transit the relay keyed by an unguessable token and are
 * kept in memory for a few minutes at most.
 */

const crypto = require('crypto');
const qrcode = require('qrcode-generator');

// Hosted relay endpoint (see gps-relay/). Override ORBITPASS_RELAY_BASE to
// use your own deployment; set ORBITPASS_RELAY_SHARE_CODE to an empty string
// when your relay is not behind a sharing gateway. The random one-time token
// still distinguishes each desktop session.
const RELAY_BASE = (process.env.ORBITPASS_RELAY_BASE || 'https://orbitpass-gps.app.workbuddy.host').replace(/\/+$/, '');
const SHARE_CODE = process.env.ORBITPASS_RELAY_SHARE_CODE != null
  ? String(process.env.ORBITPASS_RELAY_SHARE_CODE).trim()
  : 'W6FRNICFNM';
const TOKEN_RE = /^[A-Za-z0-9_-]{10,48}$/;

const SESSION_TTL_MS = 3 * 60 * 1000;
const POLL_TIMEOUT_MS = 6000;

function relayUrl(path, params) {
  const q = new URLSearchParams();
  if (SHARE_CODE) q.set('sharecode', SHARE_CODE);
  for (const [k, v] of Object.entries(params || {})) {
    if (v != null && v !== '') q.set(k, String(v));
  }
  return `${RELAY_BASE}${path}?${q.toString()}`;
}

/** Create a fresh one-time session: token, phone URL and QR code SVG. */
function createGpsSession(now = Date.now()) {
  const token = crypto.randomBytes(9).toString('base64url'); // 12 URL-safe chars
  const url = relayUrl('/', { t: token });
  let qrSvg = '';
  try {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    qrSvg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  } catch (err) {
    return { ok: false, message: `二维码生成失败：${err.message}` };
  }
  return {
    ok: true,
    token,
    url,
    qrSvg,
    expiresAt: now + SESSION_TTL_MS,
    ttlMs: SESSION_TTL_MS,
  };
}

function roundCoord(v) {
  return Math.round(Number(v) * 1e5) / 1e5;
}

function validFix(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180 &&
    !(lat === 0 && lon === 0)
  );
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('当前运行环境不支持网络请求');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await doFetch(url, { ...(options || {}), signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the relay whether the phone has posted a fix for `token`.
 * Resolves to { ok, ready:false } while waiting, { ok, ready:true, lat, lon, acc, ts }
 * once a fix arrived, or { ok:false, ready:false, message } on network trouble.
 */
async function pollGpsFix(token, { fetchImpl, timeoutMs = POLL_TIMEOUT_MS } = {}) {
  if (!TOKEN_RE.test(String(token || ''))) {
    return { ok: false, ready: false, fatal: true, message: '定位会话无效，请重新获取二维码' };
  }
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      relayUrl('/api/pos', { t: token }),
      {
        method: 'GET',
        headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
      },
      timeoutMs
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || data.ok !== true) throw new Error('relay returned an error');
    if (!data.ready) return { ok: true, ready: false };
    const lat = Number(data.lat);
    const lon = Number(data.lon);
    if (!validFix(lat, lon)) return { ok: true, ready: false };
    const acc = Number.isFinite(Number(data.acc)) ? Math.max(0, Number(data.acc)) : null;
    return {
      ok: true,
      ready: true,
      lat: roundCoord(lat),
      lon: roundCoord(lon),
      acc,
      ts: Number.isFinite(Number(data.ts)) ? Number(data.ts) : Date.now(),
    };
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return {
      ok: false,
      ready: false,
      message: aborted ? '连接定位服务超时' : `连接定位服务失败：${(err && err.message) || '网络错误'}`,
    };
  }
}

/** Best-effort: drop the stored fix from the relay as soon as it is consumed. */
async function cancelGpsSession(token, { fetchImpl, timeoutMs = 3500 } = {}) {
  if (!TOKEN_RE.test(String(token || ''))) return;
  try {
    await fetchWithTimeout(
      fetchImpl,
      relayUrl('/api/pos', { t: token }),
      { method: 'DELETE', headers: { Accept: 'application/json' } },
      timeoutMs
    );
  } catch (_) {
    /* the relay expires it on its own after TTL anyway */
  }
}

module.exports = {
  RELAY_BASE,
  SHARE_CODE,
  SESSION_TTL_MS,
  createGpsSession,
  pollGpsFix,
  cancelGpsSession,
  relayUrl,
};
