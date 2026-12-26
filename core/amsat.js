'use strict';

/**
 * AMSAT Live OSCAR Satellite Status (https://status.amsat.org/) integration.
 *
 * The page is a server-rendered table: one row per satellite+mode and six days
 * of 2-hour UTC blocks (newest day first, blocks inside a day from 22–24 UTC
 * backwards to 00–02 UTC). Cell background = status, hover tooltip = reports.
 * We parse the page into a compact per-row summary, cache it on disk and map
 * the rows onto our satellite catalog so the UI can show whether a bird has
 * been heard recently ("开机").
 */

const fs = require('fs');
const path = require('path');
const { SATELLITES } = require('./catalog');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CACHE_FILE = path.join(DATA_DIR, 'amsat_cache.json');
const AMSAT_URL = 'https://status.amsat.org/';
const AMSAT_HOME = 'https://status.amsat.org/';
const CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 25000;

const STATUS_BY_COLOR = {
  '#648fff': 'active', // Sat/Mode Active (heard)
  '#ffb000': 'tlm', // TLM/Beacon only ("Telemetry Only")
  '#dc267f': 'notheard', // Not Heard
  '#fe6100': 'conflict', // Conflicting reports
};

let lastError = '';
let inflight = null;

function normColor(c) {
  const v = String(c || '').trim().toLowerCase();
  if (!v) return '';
  return v.startsWith('#') ? v : `#${v}`;
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&quot;|&#0*34;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

function parseTooltips(html) {
  const map = {};
  const re = /tips\.(a\d+)\s*=\s*new Array\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*'((?:[^'\\]|\\.)*)'\s*\)\s*;/g;
  let m;
  while ((m = re.exec(html))) {
    map[m[1]] = m[2].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  }
  return map;
}

/** Parse one tooltip payload into report entries, dropping superseded reports. */
function parseReportEntries(rawTip) {
  let clean = String(rawTip || '').replace(/<font\s+color=["']?#999999["']?\s*>[\s\S]*?<\/font>/gi, '');
  const parts = clean.split(/<br\s*\/?>\s*<br\s*\/?>/i);
  const out = [];
  for (const part of parts) {
    const txt = decodeEntities(part.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' '));
    const lines = txt
      .split('\n')
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (!lines.length) continue;
    const joined = lines.join(' ');
    const tm = joined.match(/(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*UTC/i);
    if (!tm) continue;
    const at = Date.parse(`${tm[1].replace(/\s+/, 'T')}:00Z`);
    if (!Number.isFinite(at)) continue;
    const first = lines[0];
    let status = 'other';
    if (/^not\s+heard/i.test(first)) status = 'notheard';
    else if (/^telemetry(\s+only)?/i.test(first) || /^tlm(\/beacon)?(\s+only)?/i.test(first)) status = 'tlm';
    else if (/^heard/i.test(first)) status = 'active';
    else if (/^conflict/i.test(first)) status = 'conflict';
    const rest = lines.slice(1);
    out.push({ status, rawStatus: first, callsign: rest[0] || '', grid: rest[1] || '', at });
  }
  return out;
}

function parseCell(cell, tips) {
  const color = normColor(cell.color);
  const status = STATUS_BY_COLOR[color] || (color === '#c0c0c0' ? 'empty' : 'unknown');
  const tipId = (cell.inner.match(/docTips\.show\(\s*['"](a\d+)['"]\s*\)/) || [])[1] || null;
  const countText = decodeEntities(cell.inner.replace(/<[^>]*>/g, '')).trim();
  const count = /^\d+$/.test(countText) ? parseInt(countText, 10) : null;
  const reports = tipId && tips[tipId] ? parseReportEntries(tips[tipId]) : [];
  return { status, color, count, reports };
}

/**
 * Parse the AMSAT status HTML into row summaries keyed by "NAME_[MODE]".
 * Each summary carries the latest report (status, timestamp, reporter) and
 * aggregate counts for the current UTC day.
 */
function parseAmsatHtml(html) {
  const text = String(html || '');
  const tips = parseTooltips(text);
  const rows = {};
  const rowRe = /<tr[^>]*>\s*<td[^>]*>\s*<a[^>]*>([^<]+?)<\/a>\s*<\/td>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRe.exec(text))) {
    const rawName = decodeEntities(m[1].trim());
    const nm = rawName.match(/^(.+?)_\[(.+)\]$/);
    if (!nm) continue;
    const base = nm[1].trim();
    const mode = nm[2].trim();
    const cells = [];
    const cellRe = /<td[^>]*bgcolor=["']?([0-9a-fA-F#]+)["']?[^>]*>([\s\S]*?)<\/td>/gi;
    let cm;
    while ((cm = cellRe.exec(m[2]))) cells.push({ color: cm[1], inner: cm[2] });
    if (cells.length < 12) continue;

    let latest = null; // { at, status, callsign, grid, reportStatus }
    let latestCellInfo = null;
    let lastColored = null;
    const today = { active: 0, tlm: 0, notheard: 0, conflict: 0, reports: 0 };

    cells.forEach((cell, idx) => {
      const info = parseCell(cell, tips);
      if (info.status === 'empty') return;
      if (idx < 12) {
        if (info.status === 'active') today.active += 1;
        else if (info.status === 'tlm') today.tlm += 1;
        else if (info.status === 'notheard') today.notheard += 1;
        else if (info.status === 'conflict') today.conflict += 1;
        if (Number.isFinite(info.count)) today.reports += info.count;
      }
      lastColored = lastColored || info; // first non-empty in page order (newest block)
      for (const rep of info.reports) {
        if (!latest || rep.at > latest.at) {
          latest = {
            at: rep.at,
            status: info.status,
            callsign: rep.callsign,
            grid: rep.grid,
            reportStatus: rep.status,
          };
          latestCellInfo = info;
        }
      }
    });

    let status = 'none';
    let at = null;
    let count = null;
    let callsign = '';
    let grid = '';
    let reportStatus = '';
    if (latest) {
      status = latest.status;
      at = latest.at;
      count = latestCellInfo ? latestCellInfo.count : null;
      callsign = latest.callsign;
      grid = latest.grid;
      reportStatus = latest.reportStatus;
    } else if (lastColored) {
      status = lastColored.status;
      count = lastColored.count;
    }

    rows[rawName] = {
      row: rawName,
      base,
      mode,
      status,
      at,
      count,
      reporter: callsign,
      grid,
      reportStatus,
      today,
    };
  }
  return { rows, tipCount: Object.keys(tips).length };
}

function normalizeName(s) {
  return String(s || '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Pick the AMSAT row that best matches a catalog satellite. */
function selectRowForSat(sat, rows) {
  if (!sat || !sat.amsat) return null;
  const wanted = (Array.isArray(sat.amsat) ? sat.amsat : [sat.amsat]).map(normalizeName);
  const cands = Object.values(rows || {}).filter((r) => wanted.includes(normalizeName(r.base)));
  if (!cands.length) return null;
  const modePref = sat.amsatMode ? String(sat.amsatMode).toUpperCase() : '';
  const score = (r) => {
    const m = String(r.mode || '').toUpperCase();
    if (modePref) return m.includes(modePref) ? 100 : 0;
    if (m.includes('FM')) return 100;
    return 0;
  };
  cands.sort((a, b) => score(b) - score(a) || (b.at || 0) - (a.at || 0));
  return cands[0];
}

function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.rows) return null;
    return raw;
  } catch (_) {
    return null;
  }
}

/** Renderer payload: per-catalog-satellite summaries plus cache metadata. */
function buildAmsatPayload(cache) {
  const src = cache === undefined ? readCache() : cache;
  const rows = (src && src.rows) || {};
  const bySat = {};
  for (const sat of SATELLITES) {
    if (!sat.amsat) continue;
    const r = selectRowForSat(sat, rows);
    if (!r) continue;
    bySat[sat.id] = {
      status: r.status,
      at: Number.isFinite(r.at) ? r.at : null,
      count: r.count,
      reporter: r.reporter || '',
      grid: r.grid || '',
      reportStatus: r.reportStatus || '',
      mode: r.mode,
      row: r.row,
      today: r.today || null,
    };
  }
  const fetchedAt = src && src.fetched_at ? Date.parse(src.fetched_at) : NaN;
  const hasData = Object.keys(rows).length > 0;
  return {
    ok: hasData,
    fetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : null,
    stale: !Number.isFinite(fetchedAt) || Date.now() - fetchedAt > CACHE_TTL_MS,
    error: lastError || (src && src.error) || '',
    source: 'status.amsat.org',
    covered: Object.keys(bySat).length,
    total: SATELLITES.length,
    bySat,
  };
}

function amsatCacheFresh() {
  const c = readCache();
  if (!c || !c.fetched_at || !c.rows || !Object.keys(c.rows).length) return false;
  const age = Date.now() - Date.parse(c.fetched_at);
  return Number.isFinite(age) && age >= 0 && age < CACHE_TTL_MS;
}

async function fetchAmsatHtml(fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('当前运行环境不支持网络请求');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await doFetch(AMSAT_URL, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 OrbitPass/1.0',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Refresh the cached AMSAT status. Always resolves; on network failure the
 * previous cache stays usable and ok=false with a readable message.
 */
async function refreshAmsat({ force = false, fetchImpl } = {}) {
  if (!force && amsatCacheFresh()) {
    return { ok: true, changed: false, skipped: true, amsat: buildAmsatPayload(), message: 'AMSAT 状态已是最新' };
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const html = await fetchAmsatHtml(fetchImpl);
      const parsed = parseAmsatHtml(html);
      const count = Object.keys(parsed.rows).length;
      if (!count) throw new Error('未解析到 AMSAT 卫星状态数据');
      const cache = { fetched_at: new Date().toISOString(), rows: parsed.rows };
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(CACHE_FILE, JSON.stringify(cache), 'utf8');
      } catch (err) {
        console.warn('[amsat] cache write failed:', err.message);
      }
      lastError = '';
      return {
        ok: true,
        changed: true,
        skipped: false,
        amsat: buildAmsatPayload(cache),
        message: `AMSAT 状态已更新（${count} 组卫星模式）`,
      };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
      lastError = aborted ? '连接 status.amsat.org 超时' : `连接 status.amsat.org 失败：${err.message || err}`;
      console.warn('[amsat] refresh failed:', lastError);
      return { ok: false, changed: false, skipped: false, amsat: buildAmsatPayload(), message: lastError };
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Synchronous snapshot for bootstrap / recompute payloads. */
function getAmsatPayload() {
  return buildAmsatPayload();
}

module.exports = {
  AMSAT_URL,
  AMSAT_HOME,
  CACHE_FILE,
  CACHE_TTL_MS,
  parseAmsatHtml,
  parseReportEntries,
  selectRowForSat,
  buildAmsatPayload,
  amsatCacheFresh,
  refreshAmsat,
  getAmsatPayload,
};
