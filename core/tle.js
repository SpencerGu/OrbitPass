'use strict';

const fs = require('fs');
const path = require('path');
const { SATELLITES, SATELLITE_BY_NORAD } = require('./catalog');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CACHE_FILE = path.join(DATA_DIR, 'tle_cache.json');
const FALLBACK_FILE = path.join(DATA_DIR, 'fallback_tle.json');

const CELESTRAK_URL = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=amateur&FORMAT=tle';
const SATNOGS_URL = (norad) => `https://db.satnogs.org/api/tle/?norad_cat_id=${norad}&format=json`;

const AUTO_REFRESH_AGE_MS = 6 * 60 * 60 * 1000; // refresh TLEs when older than 6 h
let lastAutoAttempt = 0;

function alpha5ToNumber(str) {
  if (!str) return 0;
  const s = String(str).trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const first = s[0].toUpperCase();
  if (first < 'A' || first > 'Z') return parseInt(s, 10) || 0;
  // Alpha-5 omits I and O
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const idx = alphabet.indexOf(first);
  if (idx < 0) return 0;
  return (idx + 10) * 10000 + parseInt(s.slice(1), 10);
}

/** Parse a 3-line TLE text into entries keyed by numeric NORAD catalog id. */
function parseTleText(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.length > 0);
  const out = {};
  for (let i = 0; i + 2 < lines.length; i += 1) {
    const l1 = lines[i + 1];
    const l2 = lines[i + 2];
    if (!l1 || !l2 || !l1.startsWith('1 ') || !l2.startsWith('2 ')) continue;
    const norad = alpha5ToNumber(l1.slice(2, 7));
    if (!norad) continue;
    out[String(norad)] = { name: lines[i].trim(), line1: l1, line2: l2 };
  }
  return out;
}

function validTlePair(line1, line2) {
  return (
    typeof line1 === 'string' &&
    typeof line2 === 'string' &&
    line1.startsWith('1 ') &&
    line2.startsWith('2 ') &&
    line1.length >= 68 &&
    line2.length >= 68
  );
}

/** TLE epoch as unix ms. */
function tleEpochMs(line1) {
  try {
    const yy = parseInt(line1.slice(18, 20), 10);
    const doy = parseFloat(line1.slice(20, 32));
    const year = yy < 57 ? 2000 + yy : 1900 + yy;
    return Date.UTC(year, 0, 1) + (doy - 1) * 86400000;
  } catch (_) {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function cleanSnapshot(raw) {
  const sats = {};
  if (raw && raw.satellites && typeof raw.satellites === 'object') {
    for (const sat of SATELLITES) {
      const e = raw.satellites[String(sat.norad)];
      if (e && validTlePair(e.line1, e.line2)) {
        sats[String(sat.norad)] = {
          name: String(e.name || sat.fullName),
          line1: e.line1,
          line2: e.line2,
          source: e.source || (sat.source === 'satnogs' ? 'SatNOGS' : 'CelesTrak'),
        };
      }
    }
  }
  return {
    fetched_at: raw && raw.fetched_at ? raw.fetched_at : null,
    satellites: sats,
  };
}

function mergeSnapshots(primary, secondary) {
  const merged = cleanSnapshot(secondary);
  const p = cleanSnapshot(primary);
  for (const [norad, entry] of Object.entries(p.satellites)) {
    merged.satellites[norad] = entry;
  }
  merged.fetched_at = p.fetched_at || merged.fetched_at;
  return merged;
}

async function fetchText(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'OrbitPass/1.0 (amateur-radio desktop widget)',
        Accept: 'text/plain, application/json;q=0.9, */*;q=0.8',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFromCelestrak() {
  const text = await fetchText(CELESTRAK_URL, 18000);
  const parsed = parseTleText(text);
  const now = new Date().toISOString();
  const out = {};
  for (const sat of SATELLITES) {
    if (sat.source !== 'celestrak') continue;
    const entry = parsed[String(sat.norad)];
    if (entry && validTlePair(entry.line1, entry.line2)) {
      out[String(sat.norad)] = {
        name: entry.name || sat.fullName,
        line1: entry.line1,
        line2: entry.line2,
        source: 'CelesTrak',
      };
    }
  }
  return { satellites: out, at: now };
}

async function fetchFromSatnogs() {
  const out = {};
  let at = null;
  const sats = SATELLITES.filter((s) => s.source === 'satnogs');
  const results = await Promise.allSettled(
    sats.map(async (sat) => {
      const text = await fetchText(SATNOGS_URL(sat.norad), 15000);
      const arr = JSON.parse(text);
      if (!Array.isArray(arr) || arr.length === 0) return null;
      // Prefer the most recently updated element set
      arr.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
      const d = arr[0];
      if (!d || !validTlePair(d.tle1, d.tle2)) return null;
      return {
        norad: String(sat.norad),
        entry: {
          name: (d.tle0 || sat.fullName).replace(/^0\s+/, ''),
          line1: d.tle1,
          line2: d.tle2,
          source: 'SatNOGS',
        },
        updated: d.updated || null,
      };
    })
  );
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      if (r.value) {
        out[r.value.norad] = r.value.entry;
        if (r.value.updated && (!at || r.value.updated > at)) at = r.value.updated;
      }
    } else {
      // Keep going: one source failing must not discard the others
      console.warn(`[tle] SatNOGS ${sats[i].norad} failed: ${r.reason && r.reason.message}`);
    }
  });
  return { satellites: out, at };
}

/** Snapshot currently on disk (cache merged over bundled fallback). */
function loadSnapshot() {
  const fallback = cleanSnapshot(readJson(FALLBACK_FILE));
  const cache = cleanSnapshot(readJson(CACHE_FILE));
  const snapshot = mergeSnapshots(cache, fallback);
  if (!snapshot.fetched_at) snapshot.fetched_at = new Date().toISOString();
  return snapshot;
}

function cacheIsFresh() {
  const cache = readJson(CACHE_FILE);
  if (!cache || !cache.fetched_at || !cache.satellites) return false;
  const age = Date.now() - new Date(cache.fetched_at).getTime();
  return Number.isFinite(age) && age >= 0 && age < AUTO_REFRESH_AGE_MS;
}

/**
 * Refresh TLEs from CelesTrak + SatNOGS. Always resolves; on network failure the
 * existing cache/bundled fallback is returned with ok=false and a readable message.
 */
async function refreshTle({ force = false } = {}) {
  if (!force) {
    if (cacheIsFresh()) {
      return { ok: true, changed: false, skipped: true, snapshot: loadSnapshot(), message: '轨道数据已是最新' };
    }
    // Avoid hammering failing endpoints when the app asks repeatedly
    if (Date.now() - lastAutoAttempt < 3 * 60 * 1000) {
      return { ok: true, changed: false, skipped: true, snapshot: loadSnapshot(), message: '稍后再试' };
    }
  }
  lastAutoAttempt = Date.now();

  const previous = loadSnapshot();
  const fallback = cleanSnapshot(readJson(FALLBACK_FILE));
  const results = await Promise.allSettled([fetchFromCelestrak(), fetchFromSatnogs()]);
  const got = {};
  let fetchedAt = null;
  const errors = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      Object.assign(got, r.value.satellites);
      if (r.value.at && (!fetchedAt || r.value.at > fetchedAt)) fetchedAt = r.value.at;
    } else {
      errors.push(`${i === 0 ? 'CelesTrak' : 'SatNOGS'}: ${r.reason && r.reason.message ? r.reason.message : r.reason}`);
    }
  });

  const updatedCount = Object.keys(got).length;
  if (updatedCount === 0) {
    return {
      ok: false,
      changed: false,
      snapshot: previous,
      message: errors.length ? `轨道数据更新失败：${errors.join('；')}` : '轨道数据更新失败',
    };
  }

  const base = mergeSnapshots(fallback, previous);
  const merged = {
    fetched_at: new Date().toISOString(),
    satellites: { ...base.satellites, ...got },
  };
  // If we only updated part of the catalog, still consider the fetch time fresh enough.
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(merged, null, 1), 'utf8');
  } catch (err) {
    console.warn('[tle] cache write failed:', err.message);
  }
  return {
    ok: true,
    changed: true,
    snapshot: merged,
    updatedCount,
    errors,
    message: errors.length ? '已更新部分轨道数据' : '轨道数据已更新',
  };
}

/** TLE age info per catalog for display. */
function describeSnapshot(snapshot) {
  const now = Date.now();
  const ages = {};
  let maxAgeDays = 0;
  for (const v of Object.values(snapshot.satellites || {})) {
    const ep = tleEpochMs(v.line1);
    if (ep == null) continue;
    const age = Math.max(0, (now - ep) / 86400000);
    ages[v.line1.slice(2, 7).trim()] = age;
    if (age > maxAgeDays) maxAgeDays = age;
  }
  return { maxAgeDays };
}

module.exports = {
  parseTleText,
  loadSnapshot,
  refreshTle,
  cacheIsFresh,
  tleEpochMs,
  describeSnapshot,
  CACHE_FILE,
  FALLBACK_FILE,
};
