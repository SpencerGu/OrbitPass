'use strict';

/**
 * Best-effort IP geolocation for the settings location picker.
 *
 * No API keys: tries a couple of free endpoints in order and returns the
 * first valid city-level fix. Accuracy is city-level (typically tens of km),
 * which is fine for LEO pass planning; the user can still fine-tune the
 * coordinates or pick a preset city afterwards.
 */

const TIMEOUT_MS = 6000;

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function validFix(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && !(lat === 0 && lon === 0);
}

const PROVIDERS = [
  {
    name: 'ip-api.com',
    url: 'http://ip-api.com/json/?fields=status,message,country,regionName,city,lat,lon,query&lang=zh-CN',
    parse(data) {
      if (!data || data.status !== 'success') return null;
      return {
        lat: toNum(data.lat),
        lon: toNum(data.lon),
        city: String(data.city || '').trim(),
        region: String(data.regionName || '').trim(),
        country: String(data.country || '').trim(),
        ip: String(data.query || '').trim(),
      };
    },
  },
  {
    name: 'ipwho.is',
    url: 'https://ipwho.is/?lang=zh-CN',
    parse(data) {
      if (!data || data.success === false) return null;
      return {
        lat: toNum(data.latitude),
        lon: toNum(data.longitude),
        city: String(data.city || '').trim(),
        region: String(data.region || '').trim(),
        country: String(data.country || '').trim(),
        ip: String(data.ip || '').trim(),
      };
    },
  },
  {
    name: 'geojs.io',
    url: 'https://get.geojs.io/v1/ip/geo.json',
    parse(data) {
      if (!data) return null;
      return {
        lat: toNum(data.latitude),
        lon: toNum(data.longitude),
        city: String(data.city || '').trim(),
        region: String(data.region || '').trim(),
        country: String(data.country || '').trim(),
        ip: String(data.ip || '').trim(),
      };
    },
  },
  {
    name: 'ipinfo.io',
    url: 'https://ipinfo.io/json',
    parse(data) {
      if (!data || !data.loc) return null;
      const [la, lo] = String(data.loc).split(',');
      return {
        lat: toNum(la),
        lon: toNum(lo),
        city: String(data.city || '').trim(),
        region: String(data.region || '').trim(),
        country: String(data.country || '').trim(),
        ip: String(data.ip || '').trim(),
      };
    },
  },
];

async function fetchJson(url, fetchImpl, timeoutMs) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('当前运行环境不支持网络请求');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) OrbitPass/1.0',
        Accept: 'application/json, text/plain, */*',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve the current approximate location from the public IP. */
async function locateByIp({ fetchImpl, timeoutMs = TIMEOUT_MS, providers = PROVIDERS } = {}) {
  const errors = [];
  for (const p of providers) {
    try {
      const data = await fetchJson(p.url, fetchImpl, timeoutMs);
      const fix = p.parse(data);
      if (fix && validFix(fix.lat, fix.lon)) {
        const lat = Math.round(fix.lat * 1e4) / 1e4;
        const lon = Math.round(fix.lon * 1e4) / 1e4;
        return {
          ok: true,
          lat,
          lon,
          city: fix.city,
          region: fix.region,
          country: fix.country,
          ip: fix.ip,
          source: p.name,
          precision: 'city',
        };
      }
      errors.push(`${p.name}: 返回数据不完整`);
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
      errors.push(`${p.name}: ${aborted ? '超时' : (err && err.message) || '网络错误'}`);
    }
  }
  return { ok: false, message: errors.length ? `自动定位失败（${errors.join('；')}）` : '自动定位失败' };
}

module.exports = { locateByIp, validFix, PROVIDERS };
