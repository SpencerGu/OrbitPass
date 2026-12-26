'use strict';

const fs = require('fs');
const path = require('path');
const { SATELLITES, CITIES } = require('./catalog');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULT_LOCATION = { name: '北京', lat: 39.9042, lon: 116.4074, alt: 50, confirmed: false };
const VALID_IDS = new Set(SATELLITES.map((s) => s.id));
const VALID_HOURS = [24, 48, 72];

function defaultSettings() {
  return {
    version: 1,
    location: { ...DEFAULT_LOCATION },
    threshold: 10,
    activeSats: SATELLITES.filter((s) => s.defaultOn).map((s) => s.id),
    hours: 48,
    autoTle: true,
    alwaysOnTop: true,
    compact: false,
    dock: '',
    dockSize: 'normal',
    dockShowName: true,
    dockShowSub: true,
    dockShowEl: true,
    bounds: { x: null, y: null, width: 420, height: 760 },
  };
}

const DOCK_EDGES = ['left', 'right', 'top', 'bottom'];
const DOCK_SIZES = ['normal', 'mini'];

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function sanitizeLocation(loc) {
  const base = { ...DEFAULT_LOCATION };
  if (!loc || typeof loc !== 'object') return base;
  const lat = Number(loc.lat);
  const lon = Number(loc.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return base;
  const alt = Number(loc.alt);
  const name = typeof loc.name === 'string' && loc.name.trim() ? loc.name.trim().slice(0, 24) : '自定义位置';
  const cleanLat = Math.round(clamp(lat, -90, 90) * 1e6) / 1e6;
  const cleanLonRaw = (((lon + 180) % 360) + 360) % 360 - 180;
  const cleanLon = Math.round(clamp(cleanLonRaw, -180, 180) * 1e6) / 1e6;
  return {
    name,
    lat: cleanLat,
    lon: cleanLon,
    alt: Number.isFinite(alt) ? clamp(alt, -100, 6000) : 50,
    confirmed: Boolean(loc.confirmed),
  };
}

function sanitizeSettings(raw) {
  const d = defaultSettings();
  if (!raw || typeof raw !== 'object') return d;
  const out = { ...d };
  out.location = sanitizeLocation(raw.location);
  const th = Number(raw.threshold);
  out.threshold = Number.isFinite(th) ? clamp(Math.round(th), 0, 90) : d.threshold;
  if (Array.isArray(raw.activeSats)) {
    const ids = [...new Set(raw.activeSats.filter((id) => VALID_IDS.has(id)))];
    out.activeSats = ids.length ? ids : d.activeSats;
  }
  const hrs = Number(raw.hours);
  out.hours = VALID_HOURS.includes(hrs) ? hrs : d.hours;
  out.autoTle = raw.autoTle === undefined ? d.autoTle : Boolean(raw.autoTle);
  out.alwaysOnTop = raw.alwaysOnTop === undefined ? d.alwaysOnTop : Boolean(raw.alwaysOnTop);
  out.compact = Boolean(raw.compact);
  out.dock = out.compact && DOCK_EDGES.includes(raw.dock) ? raw.dock : '';
  out.dockSize = DOCK_SIZES.includes(raw.dockSize) ? raw.dockSize : d.dockSize;
  out.dockShowName = raw.dockShowName === undefined ? d.dockShowName : Boolean(raw.dockShowName);
  out.dockShowSub = raw.dockShowSub === undefined ? d.dockShowSub : Boolean(raw.dockShowSub);
  out.dockShowEl = raw.dockShowEl === undefined ? d.dockShowEl : Boolean(raw.dockShowEl);
  const b = raw.bounds || {};
  const coord = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
  out.bounds = {
    x: coord(b.x),
    y: coord(b.y),
    width: 420,
    height: Number.isFinite(Number(b.height)) ? clamp(Math.round(Number(b.height)), 360, 1200) : 760,
  };
  return out;
}

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return sanitizeSettings(raw);
  } catch (_) {
    return defaultSettings();
  }
}

function saveSettings(settings) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.warn('[store] failed to save settings:', err.message);
    return false;
  }
}

module.exports = {
  DEFAULT_LOCATION,
  CITIES,
  SETTINGS_FILE,
  defaultSettings,
  sanitizeLocation,
  sanitizeSettings,
  loadSettings,
  saveSettings,
};
