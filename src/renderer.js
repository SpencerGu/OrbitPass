'use strict';

/* ──────────────────────────────────────────────────────────────
   过境雷达 · OrbitPass — renderer
   All orbital math runs in the main process; this file renders the
   payload, filters passes locally for an instant threshold slider,
   and animates live pass values every 500 ms.
   ────────────────────────────────────────────────────────────── */

const $ = (id) => document.getElementById(id);

const DIAL_LEN = Math.PI * 45; // semicircle r=45 in the 118×86 dial SVG
const RADAR = { cx: 110, cy: 110, R: 88 };
const COMPASS16 = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const RECOMPUTE_INTERVAL = 5 * 60 * 1000;
const SOON_MS = 10 * 60 * 1000;

const state = {
  ready: false,
  settings: null,
  satellites: [],
  satById: {},
  cities: [],
  passes: [],
  meta: {},
  threshold: 10,
  activeSats: new Set(),
  hours: 48,
  selectedId: null,
  now: Date.now(),
  settingsOpen: false,
  draft: null,
  dockExpanded: false,
  amsat: null,
  amsatBusy: false,
  locating: false,
  locateSeq: 0,
  locateInfo: null,
  autoLocateTried: false,
  gps: null, // pending phone-GPS locate session: { seq, token, expiresAt, qrSvg, status, fails, timer, message }
  gpsSeq: 0,
  gpsBusy: false,
  busy: false,
  applying: false,
  refreshing: false,
  togglingCompact: false,
  lastRecompute: 0,
  epoch: 0,
  lastTickSig: '',
  savePrefsTimer: null,
  toastTimer: null,
  tickTimer: null,
  radarBuilt: false,
};

/* ── Formatting helpers ─────────────────────────────────────── */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function pad2(n) {
  return String(n).padStart(2, '0');
}
function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}
function clampInt(n) {
  return clamp(Math.round(Number(n) || 0), 0, 90);
}
function fmtTime(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtDateTime(ms) {
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtFreq(f) {
  return Number(f).toFixed(3);
}
function fmtDeg(v) {
  return String(Math.round(v));
}
function durMinutes(sec) {
  return `${Math.max(1, Math.round(sec / 60))} 分钟`;
}
function durExact(sec) {
  const total = Math.max(1, Math.round(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}
function compass(az) {
  const a = ((az % 360) + 360) % 360;
  return COMPASS16[Math.round(a / 22.5) % 16];
}
function formatTimer(totalSec) {
  const t = Math.max(0, Math.ceil(totalSec));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}
function formatFuture(ms) {
  const total = Math.max(1, Math.ceil(ms / 1000));
  if (total < 60) return `${total} 秒后`;
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d} 天 ${h} 小时 ${m} 分后`;
  if (h > 0) return `${h} 小时 ${m} 分后`;
  return `${m} 分 ${pad2(s)} 秒后`;
}
function formatFutureCompact(ms) {
  const total = Math.max(1, Math.ceil(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分 ${s} 秒`;
}
function tzLabel() {
  const off = -new Date().getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}
function formatCoord(lat, lon) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(4)}°${ns} · ${Math.abs(lon).toFixed(4)}°${ew}`;
}
function dateInfo(ms, now) {
  const d = new Date(ms);
  const n = new Date(now);
  const a = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const b = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const diff = Math.round((a - b) / 86400000);
  const wd = '日一二三四五六'[d.getDay()];
  let primary;
  if (diff === 0) primary = '今天';
  else if (diff === 1) primary = '明天';
  else if (diff === 2) primary = '后天';
  else primary = `周${wd}`;
  return { primary, secondary: `${d.getMonth() + 1}月${d.getDate()}日 周${wd}` };
}
/* ── Time & pass helpers ────────────────────────────────────── */
function isLive(p, now) {
  return now >= p.aos && now < p.los;
}
function phaseOf(p, now) {
  if (isLive(p, now)) return 2;
  if (p.aos - now <= SOON_MS) return 1;
  return 0;
}
function getVisiblePasses() {
  const th = state.threshold;
  const now = state.now;
  return state.passes
    .filter((p) => state.activeSats.has(p.satId) && p.maxEl + 1e-9 >= th && p.los > now)
    .sort((a, b) => a.aos - b.aos || String(a.satId).localeCompare(String(b.satId)));
}
function resolveSelected(visible) {
  if (!visible.length) {
    state.selectedId = null;
    return null;
  }
  if (state.selectedId) {
    const found = visible.find((p) => p.id === state.selectedId);
    if (found) return found;
    state.selectedId = null;
  }
  return visible[0];
}
function computeSig(visible, sel) {
  const now = state.now;
  return `${visible.map((p) => `${p.id}:${phaseOf(p, now)}`).join('|')}#${sel ? sel.id : ''}`;
}
function interpLook(pass, t) {
  const arc = pass.arc;
  if (!arc || !arc.length) return null;
  if (t <= arc[0][0]) return { az: arc[0][1], el: Math.max(0, arc[0][2]) };
  const last = arc[arc.length - 1];
  if (t >= last[0]) return { az: last[1], el: Math.max(0, last[2]) };
  let lo = 0;
  let hi = arc.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arc[mid][0] <= t) lo = mid;
    else hi = mid;
  }
  const a = arc[lo];
  const b = arc[hi];
  const span = b[0] - a[0] || 1;
  const f = clamp((t - a[0]) / span, 0, 1);
  const el = a[2] + (b[2] - a[2]) * f;
  const ar = (a[1] * Math.PI) / 180;
  const br = (b[1] * Math.PI) / 180;
  const s = Math.sin(ar) + (Math.sin(br) - Math.sin(ar)) * f;
  const c = Math.cos(ar) + (Math.cos(br) - Math.cos(ar)) * f;
  let az = (Math.atan2(s, c) * 180) / Math.PI;
  if (az < 0) az += 360;
  return { az, el: Math.max(0, el) };
}

/* ── Toast ──────────────────────────────────────────────────── */
function showToast(msg, type = 'info', duration = 2400) {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast show${type === 'ok' ? ' ok' : type === 'error' ? ' error' : ''}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.className = 'toast';
  }, duration);
}

/* ── AMSAT live status ─────────────────────────────────────── */
const AMSAT_STATUS = {
  active: { label: '活跃', long: '活跃（最近有爱好者听到）' },
  tlm: { label: '仅信标', long: '仅遥测/信标（Telemetry Only）' },
  notheard: { label: '未听到', long: '同期有人守听但未听到' },
  conflict: { label: '报告冲突', long: '同一时段报告互相冲突' },
  none: { label: '无报告', long: '近 6 天没有守听报告' },
  unlisted: { label: '未收录', long: 'AMSAT 未收录该卫星或模式' },
};
function fmtUtcShort(ms) {
  const d = new Date(ms);
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
}
function amsatSummary(satId) {
  const a = state.amsat;
  if (!a || !a.bySat) return null;
  return a.bySat[satId] || null;
}
function amsatAgo(at) {
  if (!Number.isFinite(at)) return '';
  const diff = Math.max(0, Date.now() - at);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}
function amsatLabel(sum) {
  if (!sum) return '';
  return (AMSAT_STATUS[sum.status] || AMSAT_STATUS.none).label;
}
function amsatTooltip(sat, sum) {
  if (!sat) return '';
  if (!sat.amsat) return `${sat.name} 未列入 status.amsat.org 状态表（AMSAT 未收录此卫星或模式）`;
  if (!sum) {
    return state.amsat && state.amsat.ok
      ? `${sat.amsat} 在 status.amsat.org 上暂时没有状态行`
      : 'AMSAT 状态尚未获取，稍候会自动更新';
  }
  const meta = AMSAT_STATUS[sum.status] || AMSAT_STATUS.none;
  const parts = [`AMSAT ${sat.amsat}（${sum.mode}）：${meta.long}`];
  if (sum.at) {
    parts.push(`最近报告 ${fmtUtcShort(sum.at)}（${amsatAgo(sum.at)}）`);
    if (sum.reporter) parts.push(`报告者 ${sum.reporter}${sum.grid ? ` ${sum.grid}` : ''}`);
    if (Number.isFinite(sum.count)) parts.push(`该 2 小时时段共 ${sum.count} 条报告`);
  } else {
    parts.push('近期有上报但无详细时间');
  }
  if (sum.today) {
    const t = sum.today;
    parts.push(`今日（UTC）活跃 ${t.active} 段 / 未听到 ${t.notheard} 段 / 仅信标 ${t.tlm} 段`);
  }
  parts.push('点击打开 status.amsat.org');
  return parts.join('；');
}
function openAmsatPage() {
  if (window.orbit && window.orbit.openExternal) {
    window.orbit.openExternal('https://status.amsat.org/').catch(() => {});
  }
}
function updateHeroAmsat(sel) {
  const btn = $('heroAmsat');
  if (!btn) return;
  if (!sel) {
    btn.classList.add('hidden');
    return;
  }
  const sat = state.satById[sel.satId];
  const sum = sat && sat.amsat ? amsatSummary(sel.satId) : null;
  if (!sat || !sat.amsat || !sum) {
    btn.classList.add('hidden');
    return;
  }
  const label = amsatLabel(sum);
  const ago = sum.at ? amsatAgo(sum.at) : '';
  btn.className = `amsat-pill hero-amsat st-${sum.status}`;
  btn.querySelector('.amsat-word').textContent = `AMSAT ${label}`;
  btn.querySelector('.amsat-ago').textContent = ago ? ` · ${ago}` : '';
  btn.title = amsatTooltip(sat, sum);
  btn.setAttribute('aria-label', `AMSAT 状态：${label}${ago ? `，${ago}` : ''}；点击打开 status.amsat.org`);
}
function updateRadarAmsat(sel) {
  const el = $('riAmsat');
  if (!el) return;
  if (!sel) {
    el.classList.add('hidden');
    return;
  }
  const sat = state.satById[sel.satId];
  const sum = sat && sat.amsat ? amsatSummary(sel.satId) : null;
  if (!sat || !sat.amsat || !sum) {
    el.classList.add('hidden');
    return;
  }
  const ago = sum.at ? amsatAgo(sum.at) : '';
  el.className = `amsat-pill ri-amsat st-${sum.status}`;
  el.textContent = `AMSAT ${amsatLabel(sum)}${ago ? ` · ${ago}` : ''}${sum.mode && !/FM/i.test(sum.mode) ? ` · ${sum.mode}` : ''}`;
  el.title = amsatTooltip(sat, sum);
}
function applyAmsatPayload(payload) {
  if (!payload) return;
  state.amsat = payload;
  if (!state.ready) return;
  if (state.settingsOpen) {
    buildSatList();
    refreshSettingsSummary();
    refreshAmsatSettingUI();
  } else {
    renderAll({ resetScroll: false, rebuildChips: false });
  }
}
async function refreshAmsat(force = true, source = 'manual') {
  if (state.amsatBusy || !state.ready || !window.orbit || !window.orbit.refreshAmsat) return;
  state.amsatBusy = true;
  if (state.settingsOpen) refreshAmsatSettingUI();
  if (source === 'manual') showToast('正在刷新 AMSAT 状态…', 'info', 1300);
  try {
    const res = await window.orbit.refreshAmsat(Boolean(force));
    if (res && res.amsat) applyAmsatPayload(res.amsat);
    if (source === 'manual' || source === 'settings') {
      if (res && res.ok) showToast(res.changed ? 'AMSAT 状态已更新' : res.message || 'AMSAT 状态已是最新', 'ok', 2200);
      else showToast((res && res.message) || 'AMSAT 状态更新失败', 'error', 3200);
    }
  } catch (err) {
    if (source === 'manual' || source === 'settings') {
      showToast(`AMSAT 状态更新失败：${err.message || '网络错误'}`, 'error', 3200);
    }
  } finally {
    state.amsatBusy = false;
    if (state.settingsOpen) refreshAmsatSettingUI();
  }
}

/* ── Chips ──────────────────────────────────────────────────── */
function renderChips() {
  const wrap = $('satChips');
  wrap.innerHTML = state.satellites
    .map((s) => {
      const on = state.activeSats.has(s.id);
      return `<button type="button" class="chip${on ? ' on' : ''}" data-sat="${esc(s.id)}" style="--accent:${s.color};--rgb:${s.rgb}" aria-pressed="${on}" title="${esc(s.fullName)} · ${on ? '已关注' : '点击关注'}"><span class="chip-dot"></span>${esc(s.name)}</button>`;
    })
    .join('');
}

function toggleChipSat(id) {
  if (!state.satById[id]) return;
  if (state.activeSats.has(id)) {
    if (state.activeSats.size === 1) {
      const chip = document.querySelector(`.chip[data-sat="${id}"]`);
      if (chip) {
        chip.classList.remove('shake');
        void chip.offsetWidth;
        chip.classList.add('shake');
      }
      showToast('至少保留一颗卫星', 'error', 1800);
      return;
    }
    state.activeSats.delete(id);
  } else {
    state.activeSats.add(id);
  }
  state.settings.activeSats = [...state.activeSats];
  persistPrefs();
  renderAll({ resetScroll: true, rebuildChips: true });
}

/* ── Threshold controls ─────────────────────────────────────── */
function syncThresholdControls({ skipInput = false } = {}) {
  const v = state.threshold;
  const slider = $('thSlider');
  slider.value = String(v);
  slider.style.setProperty('--pct', `${(v / 90) * 100}%`);
  if (!skipInput) $('thInput').value = String(v);
  $('thMinus').disabled = v <= 0;
  $('thPlus').disabled = v >= 90;
}
function setThreshold(v, { skipInput = false, save = true } = {}) {
  const next = clampInt(v);
  state.threshold = next;
  state.settings.threshold = next;
  syncThresholdControls({ skipInput });
  renderAll({ resetScroll: true, rebuildChips: false });
  if (save) scheduleSavePrefs();
}
function scheduleSavePrefs() {
  clearTimeout(state.savePrefsTimer);
  state.savePrefsTimer = setTimeout(() => {
    persistPrefs();
  }, 320);
}
async function persistPrefs() {
  if (!window.orbit) return;
  try {
    await window.orbit.savePrefs({ threshold: state.threshold, activeSats: [...state.activeSats] });
  } catch (err) {
    console.warn('savePrefs failed', err);
  }
}

/* ── Top bar / shell classes ────────────────────────────────── */
function syncTopbar() {
  const compact = Boolean(state.settings && state.settings.compact);
  const onTop = Boolean(state.settings && state.settings.alwaysOnTop);
  $('btnPin').classList.toggle('active', onTop);
  $('btnPin').setAttribute('aria-pressed', String(onTop));
  $('btnPin').title = onTop ? '已置顶 · 点击取消' : '始终置顶';
  $('btnCompact').classList.toggle('active', compact);
  $('btnCompact').setAttribute('aria-pressed', String(compact));
  $('btnCompact').title = compact ? '退出迷你模式' : '迷你模式';
  $('btnSettings').classList.toggle('active', state.settingsOpen);
  $('btnSettings').title = state.settingsOpen ? '返回过境预报' : '设置';
}
function currentDockEdge() {
  const s = state.settings;
  if (!s || !s.compact) return '';
  const edge = s.dock || '';
  return edge === 'left' || edge === 'right' || edge === 'top' || edge === 'bottom' ? edge : '';
}
function isDockCollapsed() {
  return Boolean(currentDockEdge()) && !state.dockExpanded && !state.settingsOpen;
}
function applyAppClasses() {
  const app = $('app');
  const compact = Boolean(state.settings && state.settings.compact);
  const edge = currentDockEdge();
  const collapsed = isDockCollapsed();
  app.classList.toggle('compact', compact);
  app.classList.toggle('docked', Boolean(edge));
  app.classList.toggle('dock-collapsed', collapsed);
  app.classList.toggle('dock-mini', Boolean(edge) && state.settings && state.settings.dockSize === 'mini');
  for (const e of ['left', 'right', 'top', 'bottom']) app.classList.toggle(`dock-${e}`, edge === e);
  $('btnCompact').classList.toggle('active', compact);
}
function dockCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  if (total < 60) return `${total}s`;
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${m}m`;
  return `${m}m`;
}
/** Update the tiny edge tab with the next (or in-progress) visible pass. */
function renderDock(now = state.now) {
  const tab = $('dockTab');
  if (!tab || !state.ready) return;
  const s = state.settings || {};
  const showName = s.dockShowName !== false;
  const showSub = s.dockShowSub !== false;
  const showEl = s.dockShowEl !== false;
  const nameEl = $('dockSatName');
  const subEl = $('dockSub');
  const elEl = $('dockEl');
  const elVal = $('dockElVal');
  nameEl.classList.toggle('name-off', !showName);
  const visible = getVisiblePasses();
  const p = visible[0] || null;
  if (!p) {
    tab.style.setProperty('--dock-color', '#64748b');
    tab.style.setProperty('--dock-rgb', '100,116,139');
    nameEl.textContent = showName ? '—' : '';
    nameEl.classList.remove('too-long');
    $('dockLabel').textContent = '下次';
    $('dockTime').textContent = '--:--';
    subEl.textContent = '暂无过境';
    subEl.classList.remove('hidden');
    elEl.classList.add('hidden');
    if (tab.title !== '当前没有满足条件的过境') tab.title = '当前没有满足条件的过境';
    tab.setAttribute('aria-label', '当前没有满足条件的过境');
    return;
  }
  const sat = state.satById[p.satId] || { name: p.satId, color: '#5eead4', rgb: '94,234,212' };
  tab.style.setProperty('--dock-color', sat.color);
  tab.style.setProperty('--dock-rgb', sat.rgb);
  const name = String(sat.name || '');
  const live = now >= p.aos && now < p.los;
  const soon = !live && p.aos - now <= SOON_MS;
  let label;
  let time;
  let sub = '';
  if (live) {
    label = '进行中';
    time = formatTimer(Math.ceil((p.los - now) / 1000));
  } else {
    label = soon ? '即将' : '下次';
    time = fmtTime(p.aos);
    if (showSub) sub = dockCountdown(p.aos - now);
  }
  nameEl.textContent = name;
  // Vertical tabs are only ~36px wide: fall back to the satellite colour when
  // the name is too long (CSS hides .too-long on left/right edges).
  nameEl.classList.toggle('too-long', name.length > 6);
  $('dockLabel').textContent = label;
  $('dockTime').textContent = time;
  subEl.textContent = sub;
  subEl.classList.toggle('hidden', !sub);
  if (showEl) {
    elVal.textContent = `${fmtDeg(p.maxEl)}°`;
    elEl.classList.remove('hidden');
  } else {
    elEl.classList.add('hidden');
  }
  const am = sat.amsat ? amsatSummary(p.satId) : null;
  const parts = [sat.name, live ? '正在过境' : `下次过境 ${fmtTime(p.aos)}`];
  if (showEl) parts.push(`最大仰角 ${fmtDeg(p.maxEl)}°`);
  if (showSub && !live) parts.push(dockCountdown(p.aos - now));
  if (am) parts.push(`AMSAT ${amsatLabel(am)}`);
  const nextTitle = `${parts.join(' · ')} · 单击展开 / 拖离边缘取消贴边`;
  if (tab.title !== nextTitle) tab.title = nextTitle;
  tab.setAttribute('aria-label', parts.join('，'));
}

/** Window-level state changed outside this renderer (tray menu, dragging to edge, etc.). */
function applyShellState(shell) {
  if (!shell || !state.settings) return;
  const prevCompact = Boolean(state.settings.compact);
  const prevDock = state.settings.dock || '';
  const prevDockExpanded = Boolean(state.dockExpanded);
  const prevDockSize = state.settings.dockSize || 'normal';
  state.settings.compact = Boolean(shell.compact);
  if (shell.alwaysOnTop !== undefined) state.settings.alwaysOnTop = Boolean(shell.alwaysOnTop);
  if (shell.dock !== undefined) {
    const d = String(shell.dock || '');
    state.settings.dock = state.settings.compact && ['left', 'right', 'top', 'bottom'].includes(d) ? d : '';
  }
  if (shell.dockExpanded !== undefined) state.dockExpanded = Boolean(shell.dockExpanded);
  if (shell.dockSize !== undefined) state.settings.dockSize = shell.dockSize === 'mini' ? 'mini' : 'normal';
  if (state.draft) {
    state.draft.compact = state.settings.compact;
    state.draft.alwaysOnTop = state.settings.alwaysOnTop;
  }
  const compactChanged = prevCompact !== state.settings.compact;
  const dockChanged =
    prevDock !== (state.settings.dock || '') ||
    prevDockExpanded !== Boolean(state.dockExpanded) ||
    prevDockSize !== (state.settings.dockSize || 'normal');
  if (compactChanged || dockChanged) {
    if (compactChanged && state.settings.compact) {
      const visible = getVisiblePasses();
      if (state.selectedId && !visible.slice(0, 2).some((p) => p.id === state.selectedId)) state.selectedId = null;
    }
    applyAppClasses();
    if (state.settingsOpen && state.settings.compact && window.orbit && window.orbit.setShellView) {
      // Keep settings usable at full size if the tray toggled mini mode while open.
      window.orbit.setShellView('settings').catch(() => {});
    }
  }
  syncTopbar();
  if (state.settingsOpen) refreshSettingsSummary();
  else if (compactChanged) renderAll({ resetScroll: true, rebuildChips: false });
  else if (dockChanged) renderDock(state.now);
}

/* ── Hero ───────────────────────────────────────────────────── */
function emptyHint() {
  const future = state.passes.filter((p) => state.activeSats.has(p.satId) && p.los > state.now);
  if (future.length) {
    // Suggest the single highest pass so the user gets a useful result after one click.
    let best = future[0];
    for (const p of future) if (p.maxEl > best.maxEl) best = p;
    const target = clamp(Math.floor(best.maxEl), 0, 90);
    return { text: `已选卫星中仰角最高的一次过境可达 ${Math.round(best.maxEl)}°，把门槛降到 ${target}° 就能看到它。`, target, bestEl: best.maxEl, has: true };
  }
  return { text: `未来 ${state.hours} 小时内，已选卫星没有过境；可在设置中延长预测时长或勾选更多卫星。`, has: false };
}
function renderHeroStatic(visible, sel) {
  const hero = $('hero');
  const reset = Boolean(sel && state.selectedId && visible.length && visible[0].id !== sel.id);
  if (!sel) {
    hero.classList.add('is-empty');
    hero.classList.remove('is-live', 'is-soon', 'is-selected');
    hero.dataset.passId = '';
    const hint = emptyHint();
    $('heroEmptySub').textContent = hint.has
      ? '调低上方仰角门槛就能看到过境，下方给出了最快建议。'
      : `未来 ${state.hours} 小时内暂无过境，可延长预测时长或添加卫星。`;
    updateHeroAmsat(null);
    return;
  }
  hero.classList.remove('is-empty');
  const sat = state.satById[sel.satId];
  const now = state.now;
  const live = isLive(sel, now);
  const soon = !live && sel.aos - now <= SOON_MS;
  hero.classList.toggle('is-live', live);
  hero.classList.toggle('is-soon', soon);
  hero.classList.toggle('is-selected', reset);
  hero.style.setProperty('--accent', sat.color);
  hero.style.setProperty('--accent-rgb', sat.rgb);
  hero.dataset.passId = sel.id;

  let eyebrow = '下一次过境';
  if (live) eyebrow = '正在过境';
  else if (reset) eyebrow = '已选过境';
  else if (soon) eyebrow = '即将开始';
  $('heroEyebrow').textContent = eyebrow;
  $('heroSatName').textContent = sat.name;
  $('heroSatFull').textContent = sat.fullName;
  $('heroAos').textContent = fmtTime(sel.aos);
  $('heroLos').textContent = fmtTime(sel.los);
  $('heroDur').textContent = durMinutes(sel.duration);
  $('heroDirText').textContent = `${compass(sel.aosAz)} ${fmtDeg(sel.aosAz)}° 升 → ${compass(sel.losAz)} ${fmtDeg(sel.losAz)}° 落`;
  $('heroDirArrow').style.transform = `rotate(${Number(sel.aosAz)}deg)`;
  $('heroUp').textContent = fmtFreq(sat.fm.up);
  $('heroDown').textContent = fmtFreq(sat.fm.down);
  $('heroTone').textContent = sat.fm.toneShort;
  $('heroReset').classList.toggle('hidden', !reset);
  updateHeroAmsat(sel);
  updateHeroLive(sel);
}
function updateHeroLive(sel) {
  const now = state.now;
  const live = isLive(sel, now);
  if (live) {
    const lk = interpLook(sel, now);
    const el = lk ? lk.el : sel.maxEl;
    $('heroCountdown').textContent = `正在过境 · 还剩 ${formatTimer((sel.los - now) / 1000)}`;
    $('heroEl').textContent = el.toFixed(1);
    $('heroElLabel').textContent = '当前仰角';
    $('dialValue').style.strokeDashoffset = String(DIAL_LEN * (1 - clamp(el / 90, 0, 1)));
  } else {
    const remain = sel.aos - now;
    $('heroCountdown').textContent = remain <= 0 ? '即将开始' : formatFuture(remain);
    $('heroEl').textContent = fmtDeg(sel.maxEl);
    $('heroElLabel').textContent = '最大仰角';
    $('dialValue').style.strokeDashoffset = String(DIAL_LEN * (1 - clamp(sel.maxEl / 90, 0, 1)));
  }
}

/* ── Pass list ──────────────────────────────────────────────── */
function renderList(visible, sel, { resetScroll = false } = {}) {
  const list = $('passList');
  const empty = $('emptyState');
  if (!visible.length) {
    list.classList.add('hidden');
    empty.classList.remove('hidden');
    renderEmptyState();
    return;
  }
  list.classList.remove('hidden');
  empty.classList.add('hidden');
  const prevScroll = list.scrollTop;
  const now = state.now;
  let html = '';
  let idx = 0;
  let curKey = '';
  let groupOpen = false;
  for (const p of visible) {
    const d = new Date(p.aos);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (key !== curKey) {
      if (groupOpen) html += '</div>';
      const info = dateInfo(p.aos, now);
      html += `<div class="day-group${idx >= 2 ? ' extra-group' : ''}"><div class="day-label"><b>${esc(info.primary)}</b><span class="day-date">${esc(info.secondary)}</span><span class="day-line"></span></div>`;
      curKey = key;
      groupOpen = true;
    }
    const sat = state.satById[p.satId];
    const live = isLive(p, now);
    const soon = !live && p.aos - now <= SOON_MS;
    const badge = live ? '<span class="pc-badge">进行中</span>' : soon ? '<span class="pc-badge soon">即将</span>' : '';
    const am = sat.amsat ? amsatSummary(p.satId) : null;
    const amHtml = am
      ? `<span class="pc-amsat st-${am.status}" title="${esc(amsatTooltip(sat, am))}">${esc(amsatLabel(am))}</span>`
      : '';
    const selected = sel && p.id === sel.id;
    html += `<button type="button" class="pass-card${selected ? ' selected' : ''}${idx >= 2 ? ' extra' : ''}" role="listitem" data-id="${esc(p.id)}" style="--accent:${sat.color};--rgb:${sat.rgb}" aria-pressed="${selected}">
      <span class="pc-time"><span class="pc-aos">${fmtTime(p.aos)}</span><span class="pc-los">至 ${fmtTime(p.los)}</span></span>
      <span class="pc-info">
        <span class="pc-sat"><span class="pc-dot"></span><span class="pc-name">${esc(sat.name)}</span>${badge}${amHtml}</span>
        <span class="pc-meta">${esc(sat.fullName)} · ${compass(p.aosAz)}→${compass(p.losAz)} · ${durMinutes(p.duration)}</span>
      </span>
      <span class="pc-el"><span class="pc-elv">${fmtDeg(p.maxEl)}<small>°</small></span><span class="pc-ell">最大仰角</span></span>
    </button>`;
    idx += 1;
  }
  if (groupOpen) html += '</div>';
  list.innerHTML = html;
  list.scrollTop = resetScroll ? 0 : prevScroll;
}
function renderEmptyState() {
  const empty = $('emptyState');
  const hint = emptyHint();
  let desc;
  let btn;
  if (hint.has) {
    desc = `在已选卫星中，仰角最高的一次过境最大仰角为 ${Math.round(hint.bestEl)}°。把门槛降到 ${hint.target}° 就能看到它。`;
    btn = `把门槛降到 ${hint.target}°`;
  } else {
    desc = `未来 ${state.hours} 小时内，已选卫星没有经过上空。可以到设置里延长预测时长，或勾选更多卫星。`;
    btn = '打开设置';
  }
  empty.innerHTML = `<div class="empty-icon" aria-hidden="true"><svg viewBox="0 0 44 44" fill="none"><circle cx="22" cy="22" r="6.5" stroke="currentColor" stroke-width="1.5"/><ellipse cx="22" cy="22" rx="18" ry="8" transform="rotate(-28 22 22)" stroke="currentColor" stroke-width="1.3" stroke-dasharray="3 4"/><circle cx="36.2" cy="13" r="2.2" fill="currentColor"/></svg></div>
    <div class="empty-title">没有满足条件的过境</div>
    <div class="empty-desc">${esc(desc)}</div>
    <button class="empty-btn" type="button">${esc(btn)}</button>`;
  empty.querySelector('.empty-btn').addEventListener('click', () => {
    if (hint.has) setThreshold(hint.target);
    else openSettings();
  });
}
function updateCounts(visible) {
  $('countPill').textContent = `${visible.length} 次`;
  $('listSub').textContent = `${state.hours} 小时 · ${tzLabel()}`;
}

/* ── Radar ──────────────────────────────────────────────────── */
function radarXY(az, el) {
  const r = RADAR.R * (1 - clamp(el, 0, 90) / 90);
  const a = (az * Math.PI) / 180;
  return [RADAR.cx + r * Math.sin(a), RADAR.cy - r * Math.cos(a)];
}
function buildRadarBase() {
  if (state.radarBuilt) return;
  state.radarBuilt = true;
  const { cx, cy, R } = RADAR;
  let s = '';
  s += `<circle cx="${cx}" cy="${cy}" r="${R}" fill="url(#radarFill)" stroke="rgba(173,198,235,.32)" stroke-width="1"/>`;
  s += `<circle class="rd-ring dash" cx="${cx}" cy="${cy}" r="${(R * 2) / 3}"/>`;
  s += `<circle class="rd-ring dash" cx="${cx}" cy="${cy}" r="${R / 3}"/>`;
  // Cardinal axes (subtle dashed spokes)
  for (const az of [0, 90, 180, 270]) {
    const a = (az * Math.PI) / 180;
    s += `<line class="rd-axis" x1="${cx}" y1="${cy}" x2="${(cx + R * Math.sin(a)).toFixed(1)}" y2="${(cy - R * Math.cos(a)).toFixed(1)}"/>`;
  }
  // Tick marks every 15°, longer every 30°
  for (let az = 0; az < 360; az += 15) {
    if (az % 90 === 0) continue;
    const a = (az * Math.PI) / 180;
    const len = az % 30 === 0 ? 6 : 3.2;
    const r1 = R - 1.5;
    const r2 = R - 1.5 - len;
    s += `<line class="rd-tick" x1="${(cx + r1 * Math.sin(a)).toFixed(1)}" y1="${(cy - r1 * Math.cos(a)).toFixed(1)}" x2="${(cx + r2 * Math.sin(a)).toFixed(1)}" y2="${(cy - r2 * Math.cos(a)).toFixed(1)}"/>`;
  }
  // Elevation scale labels beside the north axis
  s += `<text class="rd-scale" x="${cx + 4}" y="${(cy - (R * 2) / 3 - 3).toFixed(1)}">30°</text>`;
  s += `<text class="rd-scale" x="${cx + 4}" y="${(cy - R / 3 - 3).toFixed(1)}">60°</text>`;
  // Cardinal labels
  const cards = [
    ['N', 0],
    ['E', 90],
    ['S', 180],
    ['W', 270],
  ];
  for (const [label, az] of cards) {
    const a = (az * Math.PI) / 180;
    const rr = R + 11;
    s += `<text class="rd-card" x="${(cx + rr * Math.sin(a)).toFixed(1)}" y="${(cy - rr * Math.cos(a)).toFixed(1)}">${label}</text>`;
  }
  $('radarBase').innerHTML = s;
}
function renderRadar(visible, sel) {
  buildRadarBase();
  const card = document.querySelector('.radar-card');
  const track = $('radarTrack');
  const live = $('radarLive');
  const emptyOverlay = $('radarEmpty');
  if (!sel) {
    card.classList.remove('is-live');
    card.classList.add('is-empty');
    track.innerHTML = '';
    live.innerHTML = '';
    $('radarOthers').innerHTML = '';
    emptyOverlay.classList.remove('hidden');
    $('riDot').style.background = '#6d819f';
    $('riDot').style.boxShadow = 'none';
    $('riSat').textContent = '—';
    $('riTag').textContent = '待预测';
    $('riSub').textContent = '选择一次过境查看天空轨迹';
    $('riVal1').textContent = '—';
    $('riVal2').textContent = '—';
    $('riLab1').textContent = '最大仰角';
    $('riLab2').textContent = '最大方位';
    $('riAosT').textContent = '--:--';
    $('riTcaT').textContent = '--:--';
    $('riLosT').textContent = '--:--';
    $('riAosD').textContent = '—';
    $('riTcaD').textContent = '—';
    $('riLosD').textContent = '—';
    $('riCount').textContent = '当前没有可显示的轨迹';
    updateRadarAmsat(null);
    return;
  }
  card.classList.remove('is-empty');
  emptyOverlay.classList.add('hidden');
  const sat = state.satById[sel.satId];
  card.style.setProperty('--accent', sat.color);
  card.style.setProperty('--accent-rgb', sat.rgb);
  $('riDot').style.background = '';
  $('riDot').style.boxShadow = '';
  $('riSat').textContent = sat.name;
  $('riSub').textContent = `${sat.fullName} · ${durExact(sel.duration)}`;

  // Static track for the selected pass
  const pts = sel.arc.map(([, az, el]) => radarXY(az, Math.max(0, el)));
  const poly = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const aosP = radarXY(sel.aosAz, 0);
  const losP = radarXY(sel.losAz, 0);
  const tcaP = radarXY(sel.maxAz, Math.max(0.6, sel.maxEl));
  let t = '';
  t += `<polyline points="${poly}" fill="none" stroke="rgba(${sat.rgb},.20)" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>`;
  t += `<polyline points="${poly}" fill="none" stroke="${sat.color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>`;
  t += `<circle cx="${aosP[0].toFixed(1)}" cy="${aosP[1].toFixed(1)}" r="3.2" fill="#081120" stroke="${sat.color}" stroke-width="1.7"/>`;
  t += `<circle cx="${losP[0].toFixed(1)}" cy="${losP[1].toFixed(1)}" r="3.2" fill="#081120" stroke="${sat.color}" stroke-width="1.7"/>`;
  t += `<rect x="${(tcaP[0] - 3.1).toFixed(1)}" y="${(tcaP[1] - 3.1).toFixed(1)}" width="6.2" height="6.2" rx="1.2" fill="${sat.color}" stroke="#07101f" stroke-width="1.1" transform="rotate(45 ${tcaP[0].toFixed(1)} ${tcaP[1].toFixed(1)})"/>`;
  track.innerHTML = t;

  // Live marker structure (attributes are updated in place every tick)
  live.innerHTML = `<line id="rdLiveLine" class="rd-live-line" x1="${RADAR.cx}" y1="${RADAR.cy}" x2="${RADAR.cx}" y2="${RADAR.cy}" stroke="rgba(${sat.rgb},.45)"/><circle id="rdHalo" class="rd-halo" cx="${RADAR.cx}" cy="${RADAR.cy}" r="6.5" fill="none" stroke="${sat.color}" stroke-width="1.2"/><circle id="rdLiveDot" cx="${RADAR.cx}" cy="${RADAR.cy}" r="3.4" fill="#ffffff" stroke="${sat.color}" stroke-width="1.8"/>`;

  $('riAosT').textContent = fmtTime(sel.aos);
  $('riAosD').textContent = `${compass(sel.aosAz)} ${fmtDeg(sel.aosAz)}°`;
  $('riTcaT').textContent = fmtTime(sel.tca);
  $('riTcaD').textContent = `最高 ${fmtDeg(sel.maxEl)}°`;
  $('riLosT').textContent = fmtTime(sel.los);
  $('riLosD').textContent = `${compass(sel.losAz)} ${fmtDeg(sel.losAz)}°`;
  updateRadarAmsat(sel);
  updateRadarLive(visible, sel);
}
function updateRadarLive(visible, sel) {
  const others = $('radarOthers');
  if (!sel) {
    others.innerHTML = '';
    $('radarLive').style.display = 'none';
    return;
  }
  const now = state.now;
  let o = '';
  for (const p of visible) {
    if (p.id === sel.id || !isLive(p, now)) continue;
    const lk = interpLook(p, now);
    if (!lk) continue;
    const [x, y] = radarXY(lk.az, lk.el);
    const sat = state.satById[p.satId];
    o += `<circle class="rd-others-dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.6" fill="${sat.color}" stroke="#081120" stroke-width="1"/>`;
  }
  others.innerHTML = o;

  const card = document.querySelector('.radar-card');
  const sat = state.satById[sel.satId];
  const liveNow = isLive(sel, now);
  card.classList.toggle('is-live', liveNow);
  const liveG = $('radarLive');
  const reset = Boolean(state.selectedId && visible.length && visible[0].id !== sel.id);
  if (liveNow) {
    const lk = interpLook(sel, now) || { az: sel.maxAz, el: sel.maxEl };
    const [x, y] = radarXY(lk.az, lk.el);
    liveG.style.display = '';
    const dot = $('rdLiveDot');
    const halo = $('rdHalo');
    const line = $('rdLiveLine');
    if (dot && halo && line) {
      dot.setAttribute('cx', x.toFixed(1));
      dot.setAttribute('cy', y.toFixed(1));
      halo.setAttribute('cx', x.toFixed(1));
      halo.setAttribute('cy', y.toFixed(1));
      line.setAttribute('x2', x.toFixed(1));
      line.setAttribute('y2', y.toFixed(1));
      line.setAttribute('stroke', `rgba(${sat.rgb},.45)`);
      dot.setAttribute('stroke', sat.color);
      halo.setAttribute('stroke', sat.color);
    }
    $('riVal1').textContent = `${lk.el.toFixed(1)}°`;
    $('riLab1').textContent = '当前仰角';
    $('riVal2').textContent = `${Math.round(lk.az)}°`;
    $('riLab2').textContent = `当前方位 · ${compass(lk.az)}`;
    $('riTag').textContent = '正在过境';
    $('riCount').textContent = `距 LOS 还剩 ${formatTimer((sel.los - now) / 1000)}`;
  } else {
    liveG.style.display = 'none';
    $('riVal1').textContent = `${fmtDeg(sel.maxEl)}°`;
    $('riLab1').textContent = '最大仰角';
    $('riVal2').textContent = `${fmtDeg(sel.maxAz)}°`;
    $('riLab2').textContent = `最大方位 · ${compass(sel.maxAz)}`;
    const soon = sel.aos - now <= SOON_MS;
    $('riTag').textContent = reset ? '已选过境' : soon ? '即将开始' : '下一次';
    $('riCount').textContent = sel.aos - now <= 0 ? '即将开始' : `距 AOS ${formatFutureCompact(sel.aos - now)}`;
  }
}

/* ── Footer ─────────────────────────────────────────────────── */
function renderFooter() {
  const m = state.meta || {};
  const tz = tzLabel();
  let left = 'TLE 数据准备中';
  if (m.tleFetchedAt) {
    const age = Number.isFinite(Number(m.tleAgeDays)) ? Number(m.tleAgeDays).toFixed(1) : '—';
    left = `TLE 龄期 ${age} 天 · ${fmtDateTime(m.tleFetchedAt)} 更新`;
  }
  $('footTle').textContent = left;
  $('footTle').classList.toggle('warn', Number(m.tleAgeDays) > 5);
  $('footTz').textContent = `本地时间 ${tz}`;
}

/* ── Live tick (every 500 ms) ───────────────────────────────── */
function updateLiveBits(visible, sel) {
  if (!sel) return;
  updateHeroLive(sel);
  updateRadarLive(visible, sel);
}
function tick() {
  if (!state.ready || document.hidden) return;
  state.now = Date.now();
  const visible = getVisiblePasses();
  const sel = resolveSelected(visible);
  if (state.settings.compact && state.selectedId && visible.length) {
    const firstTwo = visible.slice(0, 2);
    if (!firstTwo.some((p) => p.id === state.selectedId)) {
      state.selectedId = null;
    }
  }
  const eff = resolveSelected(visible);
  const sig = computeSig(visible, eff);
  if (sig !== state.lastTickSig) {
    state.lastTickSig = sig;
    renderHeroStatic(visible, eff);
    renderList(visible, eff, { resetScroll: false });
    renderRadar(visible, eff);
    updateCounts(visible);
  } else {
    updateLiveBits(visible, eff);
  }
  renderDock(state.now);
  if (state.gps && state.settingsOpen) tickGps();
  if (Date.now() - state.lastRecompute >= RECOMPUTE_INTERVAL && !state.busy && !state.refreshing && !state.settingsOpen) {
    recompute();
  }
}
function startTicker() {
  if (state.tickTimer) clearInterval(state.tickTimer);
  state.tickTimer = setInterval(tick, 500);
}

/* ── Render all ─────────────────────────────────────────────── */
function renderAll({ resetScroll = false, rebuildChips = false } = {}) {
  state.now = Date.now();
  if (rebuildChips) renderChips();
  const visible = getVisiblePasses();
  if (state.settings && state.settings.compact && state.selectedId) {
    const firstTwo = visible.slice(0, 2);
    if (!firstTwo.some((p) => p.id === state.selectedId)) state.selectedId = null;
  }
  const sel = resolveSelected(visible);
  state.lastTickSig = computeSig(visible, sel);
  renderHeroStatic(visible, sel);
  renderList(visible, sel, { resetScroll });
  renderRadar(visible, sel);
  updateCounts(visible);
  renderFooter();
  renderDock(state.now);
}

/* ── Payload hydration ──────────────────────────────────────── */
function hydrate(payload, { resetSelection = false, syncPrefs = true } = {}) {
  if (!payload || payload.ok === false) throw new Error((payload && payload.error) || '数据加载失败');
  state.settings = { ...payload.settings, location: { ...payload.settings.location } };
  state.satellites = payload.satellites || [];
  state.satById = Object.fromEntries(state.satellites.map((s) => [s.id, s]));
  state.cities = payload.cities || [];
  state.passes = payload.passes || [];
  state.meta = payload.meta || {};
  if (payload.amsat) state.amsat = payload.amsat;
  if (syncPrefs) {
    state.threshold = clampInt(state.settings.threshold);
    state.activeSats = new Set(state.settings.activeSats);
    state.hours = state.settings.hours;
  } else {
    // Keep unsaved / locally edited filter preferences while swapping orbital data
    state.settings.threshold = state.threshold;
    state.settings.activeSats = [...state.activeSats];
    state.settings.hours = state.hours;
  }
  state.now = Date.now();
  state.dockExpanded = Boolean(payload.dockExpanded);
  if (resetSelection) state.selectedId = null;
  else if (state.selectedId && !state.passes.some((p) => p.id === state.selectedId)) state.selectedId = null;
  applyAppClasses();
  syncTopbar();
  syncThresholdControls();
  $('locBanner').classList.toggle('hidden', Boolean(state.settings.location.confirmed));
  renderAll({ resetScroll: true, rebuildChips: true });
}

/* ── Data refresh ───────────────────────────────────────────── */
async function recompute() {
  if (state.busy || state.refreshing || state.settingsOpen) return;
  state.busy = true;
  state.lastRecompute = Date.now();
  try {
    const payload = await window.orbit.recompute();
    if (payload && payload.ok) hydrate(payload, { resetSelection: false, syncPrefs: false });
  } catch (err) {
    console.warn('recompute failed', err);
  } finally {
    state.busy = false;
  }
}
function setRefreshBusy(on) {
  state.refreshing = on;
  $('btnRefresh').classList.toggle('spinning', on);
  $('btnRefresh').disabled = on;
  const ghost = $('btnSetRefresh');
  ghost.classList.toggle('spinning', on);
  ghost.disabled = on;
  $('btnSetRefreshText').textContent = on ? '正在获取轨道数据…' : '重新获取轨道数据 (TLE)';
}
async function doRefreshTle(force, source = 'manual') {
  if (state.refreshing || !state.ready) return;
  const epoch = state.epoch;
  setRefreshBusy(true);
  try {
    const res = await window.orbit.refreshTle(Boolean(force));
    if (epoch !== state.epoch) {
      // Settings were applied while the TLE request was in flight; the apply
      // handler already returned fresh predictions with the new location.
      if (source !== 'auto' && res && res.ok && res.changed) showToast('轨道数据已更新', 'ok', 1800);
      return;
    }
    if (res && res.ok && res.changed && res.payload) {
      hydrate(res.payload, { resetSelection: false, syncPrefs: false });
      if (state.settingsOpen) refreshSettingsSummary();
      if (source !== 'auto') showToast('轨道数据已更新，已重新预测', 'ok', 2200);
      else showToast('轨道数据已更新', 'ok', 1800);
    } else if (res && res.ok) {
      if (force) showToast(res.message || '轨道数据已是最新', 'ok', 2000);
    } else {
      if (force) showToast((res && res.message) || '轨道数据更新失败，继续使用本地缓存', 'error', 3200);
      else showToast('联网更新失败，继续使用本地缓存轨道', 'error', 2600);
      if (state.settingsOpen) refreshSettingsSummary();
    }
  } catch (err) {
    showToast(`轨道数据更新失败：${err.message || '网络错误'}`, 'error', 3200);
  } finally {
    setRefreshBusy(false);
    if (state.settingsOpen) refreshSettingsSummary();
  }
}

/* ── Bootstrap / splash ─────────────────────────────────────── */
function showSplash(text, retry = false) {
  $('splash').classList.remove('hide');
  $('splashText').textContent = text;
  $('splashRetry').classList.toggle('hidden', !retry);
}
function hideSplash() {
  $('splash').classList.add('hide');
}
let booting = false;
async function boot() {
  if (booting) return;
  booting = true;
  showSplash('正在计算业余卫星过境窗口…', false);
  const minDelay = new Promise((resolve) => setTimeout(resolve, 360));
  try {
    if (!window.orbit) throw new Error('未检测到桌面运行环境，请通过启动脚本打开小组件');
    const [payload] = await Promise.all([window.orbit.getBootstrap(), minDelay]);
    hydrate(payload, { resetSelection: true, syncPrefs: true });
    state.ready = true;
    state.lastRecompute = Date.now();
    hideSplash();
    startTicker();
    booting = false;
    setTimeout(() => {
      if (state.ready && state.settings.autoTle && state.meta.tleStale) doRefreshTle(false, 'auto');
    }, 700);
    setTimeout(() => {
      if (state.ready && (!state.amsat || !state.amsat.ok || state.amsat.stale)) refreshAmsat(false, 'auto');
    }, 900);
  } catch (err) {
    booting = false;
    showSplash(`加载失败：${err.message || '未知错误'}`, true);
  }
}

/* ── Settings view ──────────────────────────────────────────── */
function openSettings() {
  if (!state.ready) return;
  state.settingsOpen = true;
  state.dockExpanded = false;
  applyAppClasses();
  state.draft = {
    location: { ...state.settings.location, alt: state.settings.location.alt == null ? 50 : state.settings.location.alt, confirmed: true },
    activeSats: new Set(state.settings.activeSats),
    hours: state.settings.hours,
    autoTle: Boolean(state.settings.autoTle),
    alwaysOnTop: Boolean(state.settings.alwaysOnTop),
    compact: Boolean(state.settings.compact),
    dockSize: state.settings.dockSize === 'mini' ? 'mini' : 'normal',
    dockShowName: state.settings.dockShowName !== false,
    dockShowSub: state.settings.dockShowSub !== false,
    dockShowEl: state.settings.dockShowEl !== false,
  };
  state.locateInfo = null;
  if (state.gps) closeGpsSession();
  state.gpsSeq += 1;
  state.gpsBusy = false;
  $('mainView').classList.add('hidden');
  $('settingsView').classList.remove('hidden');
  if (window.orbit && window.orbit.setShellView) {
    window.orbit.setShellView('settings').catch(() => {});
  }
  buildCityGrid();
  buildSatList();
  $('inLat').value = Number(state.draft.location.lat).toFixed(4);
  $('inLon').value = Number(state.draft.location.lon).toFixed(4);
  $('inLat').parentElement.classList.remove('invalid');
  $('inLon').parentElement.classList.remove('invalid');
  refreshSettingsSummary();
  refreshAmsatSettingUI();
  $('settingsScroll').scrollTop = 0;
  syncTopbar();
  // First run without a confirmed location: try IP geolocation automatically
  // so the user does not have to look up coordinates by hand.
  if (!state.settings.location.confirmed && !state.autoLocateTried) {
    state.autoLocateTried = true;
    autoLocate({ auto: true });
  }
}
function closeSettings() {
  if (state.applying) return;
  state.settingsOpen = false;
  if (state.gps) {
    state.gpsSeq += 1;
    closeGpsSession();
  }
  state.draft = null;
  $('settingsView').classList.add('hidden');
  $('mainView').classList.remove('hidden');
  if (window.orbit && window.orbit.setShellView) {
    window.orbit.setShellView('main').catch(() => {});
  }
  applyAppClasses();
  syncTopbar();
  // Redraw in case orbital data changed while away
  renderAll({ resetScroll: false, rebuildChips: false });
}
function buildCityGrid() {
  $('cityGrid').innerHTML = state.cities
    .map((c, i) => `<button type="button" class="city-btn" data-idx="${i}">${esc(c.name)}</button>`)
    .join('');
}
function buildSatList() {
  const GROUP_META = {
    tevel: { title: 'TEVEL2 FM 编队', note: '145.970 ↑ / 436.400 ↓ · 按活动开启' },
  };
  let html = '';
  let lastGroup = '';
  for (const s of state.satellites) {
    const group = s.group || '';
    if (group && group !== lastGroup && GROUP_META[group]) {
      const meta = GROUP_META[group];
      html += `<div class="sat-group-title"><span>${esc(meta.title)}</span><span>${esc(meta.note)}</span></div>`;
    }
    lastGroup = group;
    const on = state.draft.activeSats.has(s.id);
    let amHtml;
    if (!s.amsat) {
      amHtml = `<span class="sat-amsat st-unlisted" title="${esc(amsatTooltip(s))}">未收录</span>`;
    } else {
      const sum = amsatSummary(s.id);
      if (sum) {
        const ago = sum.at ? amsatAgo(sum.at) : '';
        const modeTag = sum.mode && !/FM/i.test(sum.mode) ? `${sum.mode} · ` : '';
        amHtml = `<span class="sat-amsat st-${sum.status}" title="${esc(amsatTooltip(s, sum))}">${esc(modeTag + amsatLabel(sum))}${ago ? ` · ${esc(ago)}` : ''}</span>`;
      } else {
        amHtml = `<span class="sat-amsat st-none" title="${esc(amsatTooltip(s, null))}">${state.amsat && state.amsat.ok ? '无状态' : '加载中'}</span>`;
      }
    }
    html += `<label class="sat-row${on ? ' on' : ''}" data-sat="${esc(s.id)}" style="--accent:${s.color};--rgb:${s.rgb}">
        <input type="checkbox" data-sat="${esc(s.id)}" ${on ? 'checked' : ''} aria-label="${esc(s.name)}">
        <span class="sat-check" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.2 4.2L19 7"/></svg></span>
        <span class="sat-body">
          <span class="sat-line1"><span class="sat-name">${esc(s.name)}</span><span class="sat-alias">${esc(s.fullName)} · ${esc(s.alias)}</span>${amHtml}</span>
          <span class="sat-freq">↑ ${fmtFreq(s.fm.up)} MHz　↓ ${fmtFreq(s.fm.down)} MHz　·　${esc(s.fm.tone)}</span>
          <span class="sat-note">${esc(s.fm.note)}</span>
        </span>
      </label>`;
  }
  $('setSatList').innerHTML = html;
}
function tileInfoText() {
  const m = state.meta || {};
  const age = Number.isFinite(Number(m.tleAgeDays)) ? Number(m.tleAgeDays).toFixed(1) : '—';
  const when = m.tleFetchedAt ? fmtDateTime(m.tleFetchedAt) : '—';
  return `TLE 龄期 ${age} 天 · 获取于 ${when} · 来源 ${m.source || 'CelesTrak · SatNOGS'} · 共 ${m.tleCount || 0} 颗`;
}
function refreshSettingsSummary() {
  const d = state.draft;
  if (!d) return;
  $('setLocName').textContent = d.location.name;
  $('setLocCoord').textContent = formatCoord(d.location.lat, d.location.lon);
  document.querySelectorAll('.city-btn').forEach((btn) => {
    const c = state.cities[Number(btn.dataset.idx)];
    const on = c && d.location.name === c.name && Math.abs(d.location.lat - c.lat) < 0.0001 && Math.abs(d.location.lon - c.lon) < 0.0001;
    btn.classList.toggle('on', Boolean(on));
  });
  const rows = $('setSatList').querySelectorAll('.sat-row');
  rows.forEach((row) => {
    const id = row.dataset.sat;
    const on = d.activeSats.has(id);
    row.classList.toggle('on', on);
    const cb = row.querySelector('input');
    if (cb) cb.checked = on;
  });
  $('setSatCount').textContent = `已选 ${d.activeSats.size} 颗`;
  document.querySelectorAll('#segHours button').forEach((b) => b.classList.toggle('on', Number(b.dataset.hours) === d.hours));
  setSwitch($('swAuto'), d.autoTle);
  setSwitch($('swTop'), d.alwaysOnTop);
  setSwitch($('swCompact'), d.compact);
  document.querySelectorAll('#segDockSize button').forEach((b) => b.classList.toggle('on', b.dataset.size === d.dockSize));
  setSwitch($('swDockName'), d.dockShowName);
  setSwitch($('swDockSub'), d.dockShowSub);
  setSwitch($('swDockEl'), d.dockShowEl);
  $('setTleInfo').textContent = tileInfoText();
  refreshLocateUI();
  refreshAmsatSettingUI();
}
function refreshLocateUI() {
  const btn = $('btnLocate');
  const text = $('btnLocateText');
  const note = $('locAutoNote');
  if (!btn || !text || !note) return;
  btn.classList.toggle('spinning', state.locating);
  btn.disabled = state.locating;
  text.textContent = state.locating
    ? '正在自动定位…'
    : state.locateInfo && state.locateInfo.ok
      ? '重新自动定位 (IP)'
      : 'IP 自动定位';
  const gpsBtn = $('btnPhoneGps');
  const gpsText = $('btnPhoneGpsText');
  if (gpsBtn && gpsText) {
    gpsBtn.classList.toggle('spinning', state.gpsBusy);
    gpsBtn.classList.toggle('active', Boolean(state.gps));
    gpsBtn.disabled = state.gpsBusy;
    gpsText.textContent = state.gpsBusy
      ? '正在生成二维码…'
      : state.gps
        ? '重新生成二维码'
        : '手机扫码定位（GPS）';
  }
  const info = state.locateInfo;
  if (!info) {
    note.classList.add('hidden');
    note.textContent = '';
  } else {
    note.classList.remove('hidden');
    note.classList.toggle('error', !info.ok);
    note.textContent = info.text || '';
  }
  refreshGpsUI();
}

/* ── Phone QR GPS locate ───────────────────────────────────── */
function gpsAccuracyText(acc) {
  const a = Number(acc);
  if (acc == null || !Number.isFinite(a)) return '精度未知';
  if (a < 1) return `精度 ±${a.toFixed(1)} 米`;
  return `精度约 ±${Math.round(a)} 米`;
}
function gpsLeftText(g = state.gps) {
  if (!g) return '';
  const secs = Math.max(0, Math.ceil((g.expiresAt - Date.now()) / 1000));
  if (secs <= 0) return '';
  return `${Math.floor(secs / 60)}:${pad2(secs % 60)}`;
}
function stopGpsTimer(g) {
  if (g && g.timer) {
    clearTimeout(g.timer);
    g.timer = null;
  }
}
function refreshGpsUI() {
  const panel = $('gpsPanel');
  if (!panel) return;
  const g = state.gps;
  if (!g) {
    panel.classList.add('hidden');
    panel.dataset.status = '';
    const qr = $('gpsQr');
    if (qr && qr.dataset.token) {
      qr.innerHTML = '';
      delete qr.dataset.token;
    }
    return;
  }
  panel.classList.remove('hidden');
  panel.dataset.status = g.status || 'waiting';
  const qr = $('gpsQr');
  if (qr && g.qrSvg && qr.dataset.token !== g.token) {
    qr.innerHTML = g.qrSvg;
    qr.dataset.token = g.token;
  }
  const title = $('gpsTitle');
  const desc = $('gpsDesc');
  const status = $('gpsStatus');
  const left = $('gpsLeft');
  const retry = $('btnGpsRetry');
  if (retry) retry.classList.add('hidden');
  if (g.status === 'applying') {
    title.textContent = '已收到手机定位';
    desc.textContent = g.message || '坐标已从手机回传。';
    status.textContent = '正在填入坐标…';
    left.textContent = '';
    return;
  }
  if (g.status === 'expired') {
    title.textContent = '二维码已过期';
    desc.textContent = '二维码 3 分钟内有效。请重新获取二维码后再用手机扫码。';
    status.textContent = '';
    left.textContent = '';
    if (retry) retry.classList.remove('hidden');
    return;
  }
  if (g.status === 'error') {
    title.textContent = '定位未完成';
    desc.textContent = g.message || '无法连接定位服务，请稍后重试。';
    status.textContent = '';
    left.textContent = '';
    if (retry) retry.classList.remove('hidden');
    return;
  }
  const netting = g.status === 'net';
  title.textContent = '等待手机扫码';
  desc.textContent =
    state.settings && state.settings.location.confirmed
      ? '用手机相机或浏览器扫描左侧二维码，在手机上点「允许定位」，坐标会自动填入这里。'
      : '用手机相机或浏览器扫描左侧二维码，在手机上点「允许定位」，坐标会自动填入这里（比 IP 定位精确得多）。';
  status.textContent = netting ? '网络不太稳定，正在重试…' : '等待扫码并回传坐标…';
  status.classList.toggle('warn', netting);
  left.textContent = gpsLeftText(g) ? `剩余 ${gpsLeftText(g)}` : '';
}
function closeGpsSession({ notify = true } = {}) {
  const g = state.gps;
  if (!g) return;
  stopGpsTimer(g);
  state.gps = null;
  if (notify && window.orbit && window.orbit.gpsCancel) {
    window.orbit.gpsCancel(g.token).catch(() => {});
  }
}
function cancelGps() {
  state.gpsSeq += 1;
  state.gpsBusy = false;
  closeGpsSession();
  refreshLocateUI();
}
function expireGps(seq) {
  const g = state.gps;
  if (!g || (seq != null && g.seq !== seq)) return;
  stopGpsTimer(g);
  g.status = 'expired';
  if (window.orbit && window.orbit.gpsCancel) window.orbit.gpsCancel(g.token).catch(() => {});
  refreshGpsUI();
  refreshLocateUI();
}
function tickGps() {
  const g = state.gps;
  if (!g) return;
  if (g.status !== 'waiting' && g.status !== 'net') return;
  if (Date.now() >= g.expiresAt) {
    expireGps(g.seq);
    return;
  }
  const left = $('gpsLeft');
  if (left) left.textContent = gpsLeftText(g) ? `剩余 ${gpsLeftText(g)}` : '';
}
async function startPhoneGps() {
  if (!state.draft || state.gpsBusy || !state.settingsOpen) return;
  if (!window.orbit || !window.orbit.gpsStart) {
    showToast('当前环境不支持手机扫码定位', 'error', 2400);
    return;
  }
  if (state.gps) closeGpsSession();
  const seq = ++state.gpsSeq;
  state.gpsBusy = true;
  state.locateInfo = null;
  refreshLocateUI();
  try {
    const res = await window.orbit.gpsStart();
    if (seq !== state.gpsSeq || !state.draft || !state.settingsOpen) {
      if (res && res.token && window.orbit.gpsCancel) window.orbit.gpsCancel(res.token).catch(() => {});
      return;
    }
    if (!res || !res.ok) {
      showToast((res && res.message) || '生成二维码失败', 'error', 2600);
      return;
    }
    state.gps = {
      seq,
      token: res.token,
      expiresAt: Number(res.expiresAt) || Date.now() + 180000,
      qrSvg: res.qrSvg || '',
      status: 'waiting',
      fails: 0,
      timer: null,
      message: '',
    };
    refreshLocateUI();
    pollGps(seq);
  } catch (err) {
    if (seq === state.gpsSeq) showToast(`生成二维码失败：${err.message || '未知错误'}`, 'error', 2600);
  } finally {
    if (seq === state.gpsSeq) {
      state.gpsBusy = false;
      refreshLocateUI();
    }
  }
}
async function pollGps(seq) {
  const g = state.gps;
  if (!g || g.seq !== seq || !state.settingsOpen || !window.orbit || !window.orbit.gpsPoll) return;
  if (Date.now() >= g.expiresAt) {
    expireGps(seq);
    return;
  }
  let res = null;
  try {
    res = await window.orbit.gpsPoll(g.token);
  } catch (err) {
    res = { ok: false, ready: false, message: (err && err.message) || '网络错误' };
  }
  const cur = state.gps;
  if (!cur || cur.seq !== seq || !state.settingsOpen) return;
  if (res && res.ready) {
    cur.status = 'applying';
    cur.message = `手机 GPS 坐标 ${Number(res.lat).toFixed(5)}°, ${Number(res.lon).toFixed(5)}° · ${gpsAccuracyText(res.acc)}`;
    refreshGpsUI();
    finishPhoneFix(res, cur);
    return;
  }
  if (res && res.expired) {
    expireGps(seq);
    return;
  }
  if (res && res.fatal) {
    cur.status = 'error';
    cur.message = res.message || '定位会话已失效，请重新生成二维码。';
    refreshGpsUI();
    refreshLocateUI();
    return;
  }
  if (res && res.ok === false) {
    cur.fails += 1;
    if (cur.fails >= 2 && cur.status !== 'net') {
      cur.status = 'net';
      refreshGpsUI();
    }
  } else if (cur.fails) {
    cur.fails = 0;
    if (cur.status === 'net') {
      cur.status = 'waiting';
      refreshGpsUI();
    }
  }
  cur.timer = setTimeout(() => pollGps(seq), 1200);
}
function finishPhoneFix(res, g) {
  const lat = Number(res.lat);
  const lon = Number(res.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !state.draft || !state.settingsOpen) {
    if (g) expireGps(g.seq);
    return;
  }
  // A real GPS fix supersedes any in-flight IP locate.
  state.locateSeq += 1;
  state.locating = false;
  const alt = state.draft.location.alt == null ? 50 : state.draft.location.alt;
  const loc = {
    name: '手机定位',
    lat: Math.round(clamp(lat, -90, 90) * 1e5) / 1e5,
    lon: Math.round(clamp(lon, -180, 180) * 1e5) / 1e5,
    alt,
    confirmed: true,
  };
  state.draft.location = loc;
  $('inLat').value = loc.lat.toFixed(5);
  $('inLon').value = loc.lon.toFixed(5);
  $('inLat').parentElement.classList.remove('invalid');
  $('inLon').parentElement.classList.remove('invalid');
  const accTxt = gpsAccuracyText(res.acc);
  state.locateInfo = { ok: true, text: `已通过手机 GPS 定位到 ${loc.lat.toFixed(5)}°N · ${loc.lon.toFixed(5)}°E（${accTxt}），确认后点下方「应用并重新预测」。` };
  stopGpsTimer(g);
  state.gps = null;
  state.gpsSeq += 1;
  if (window.orbit && window.orbit.gpsCancel) window.orbit.gpsCancel(g.token).catch(() => {});
  refreshSettingsSummary();
  showToast(`已获取手机定位（${accTxt}）`, 'ok', 2600);
}
function refreshAmsatSettingUI() {
  const updated = $('setAmsatUpdated');
  const info = $('setAmsatInfo');
  const btn = $('btnAmsatRefresh');
  if (!updated || !info || !btn) return;
  const a = state.amsat;
  const text = $('btnAmsatRefreshText');
  btn.classList.toggle('spinning', Boolean(state.amsatBusy));
  btn.disabled = Boolean(state.amsatBusy);
  if (text) text.textContent = state.amsatBusy ? '正在刷新 AMSAT 状态…' : '刷新 AMSAT 状态';
  if (state.amsatBusy && (!a || !a.fetchedAt)) {
    updated.textContent = '正在获取…';
    info.textContent = '正在获取 status.amsat.org 的实时报告…';
    return;
  }
  if (a && a.fetchedAt) {
    updated.textContent = `更新于 ${fmtDateTime(a.fetchedAt)}${state.amsatBusy ? ' · 刷新中' : ''}${a.stale ? ' · 较旧' : ''}`;
    const base = `覆盖 ${a.covered}/${a.total} 颗已收录卫星 · 最近更新 ${fmtDateTime(a.fetchedAt)}（${amsatAgo(a.fetchedAt)}）`;
    info.textContent = a.error ? `${base} · 最近一次刷新失败：${a.error}` : base;
  } else {
    updated.textContent = state.amsatBusy ? '正在获取…' : '尚未获取';
    info.textContent = a && a.error ? `暂时无法获取 AMSAT 状态：${a.error}；稍后会自动重试。` : '尚未获取 AMSAT 状态，稍后会自动获取或点上方按钮刷新。';
  }
}
async function autoLocate({ auto = false } = {}) {
  if (state.locating || !state.draft || !window.orbit || !window.orbit.locate) return;
  // Picking the IP estimate abandons any pending phone-QR request.
  if (state.gps) cancelGps();
  const seq = ++state.locateSeq;
  state.locating = true;
  state.locateInfo = null;
  refreshLocateUI();
  try {
    const res = await window.orbit.locate();
    if (!state.draft || state.settingsOpen === false || seq !== state.locateSeq) return;
    if (!res || !res.ok) {
      const msg = (res && res.message) || '自动定位失败';
      state.locateInfo = { ok: false, text: `${msg}；请选择城市或手动输入经纬度。` };
      if (!auto) showToast('自动定位失败，请选择城市或手动输入', 'error', 2800);
      return;
    }
    const lat = Number(res.lat);
    const lon = Number(res.lon);
    const rawCity = String(res.city || res.region || '').replace(/市$/, '').trim();
    const city = state.cities.find((c) => c.name === rawCity || c.name.replace(/市$/, '') === rawCity);
    const alt = state.draft.location.alt == null ? 50 : state.draft.location.alt;
    const loc = city
      ? { name: city.name, lat: city.lat, lon: city.lon, alt, confirmed: true }
      : {
          name: rawCity || '自动定位',
          lat: Math.round(clamp(lat, -90, 90) * 1e4) / 1e4,
          lon: Math.round(clamp(lon, -180, 180) * 1e4) / 1e4,
          alt,
          confirmed: true,
        };
    state.draft.location = loc;
    state.locateInfo = {
      ok: true,
      text: `已通过 IP 定位到 ${loc.name}（${res.source || '网络定位'} · 城市级精度），确认后点下方「应用并重新预测」。`,
    };
    $('inLat').value = Number(loc.lat).toFixed(4);
    $('inLon').value = Number(loc.lon).toFixed(4);
    $('inLat').parentElement.classList.remove('invalid');
    $('inLon').parentElement.classList.remove('invalid');
    refreshSettingsSummary();
    if (!auto) showToast(`已定位到 ${loc.name}（IP 定位）`, 'ok', 2200);
  } catch (err) {
    if (state.draft && seq === state.locateSeq) {
      state.locateInfo = { ok: false, text: `自动定位失败：${err.message || '网络错误'}；请选择城市或手动输入经纬度。` };
      if (!auto) showToast('自动定位失败，请选择城市或手动输入', 'error', 2800);
    }
  } finally {
    if (seq === state.locateSeq) {
      state.locating = false;
      refreshLocateUI();
    }
  }
}
function setSwitch(el, on) {
  el.classList.toggle('on', Boolean(on));
  el.setAttribute('aria-checked', String(Boolean(on)));
}
function onLocationInput() {
  const d = state.draft;
  if (!d) return;
  // Typing coordinates by hand abandons any pending phone-QR request.
  if (state.gps) cancelGps();
  if (state.locating || state.locateInfo) {
    // A manual edit wins over an in-flight (or finished) automatic locate.
    state.locateSeq += 1;
    state.locating = false;
    state.locateInfo = null;
    refreshLocateUI();
  }
  const latEl = $('inLat');
  const lonEl = $('inLon');
  const lat = parseFloat(latEl.value);
  const lon = parseFloat(lonEl.value);
  const latOk = Number.isFinite(lat) && lat >= -90 && lat <= 90;
  const lonOk = Number.isFinite(lon) && lon >= -180 && lon <= 180;
  latEl.parentElement.classList.toggle('invalid', !latOk);
  lonEl.parentElement.classList.toggle('invalid', !lonOk);
  if (!latOk || !lonOk) return;
  const matched = state.cities.find((c) => Math.abs(c.lat - lat) < 0.0001 && Math.abs(c.lon - lon) < 0.0001);
  d.location = { name: matched ? matched.name : '自定义位置', lat, lon, alt: d.location.alt == null ? 50 : d.location.alt, confirmed: true };
  refreshSettingsSummary();
}
function setApplyBusy(on) {
  state.applying = on;
  const btn = $('btnApply');
  btn.disabled = on;
  btn.textContent = on ? '正在重新计算过境…' : '应用并重新预测';
  $('setBack').disabled = on;
}
async function applyDraft() {
  if (!state.draft || state.applying) return;
  if (state.gps) cancelGps();
  const d = state.draft;
  const latEl = $('inLat');
  const lonEl = $('inLon');
  const lat = parseFloat(latEl.value);
  const lon = parseFloat(lonEl.value);
  const latOk = Number.isFinite(lat) && lat >= -90 && lat <= 90;
  const lonOk = Number.isFinite(lon) && lon >= -180 && lon <= 180;
  latEl.parentElement.classList.toggle('invalid', !latOk);
  lonEl.parentElement.classList.toggle('invalid', !lonOk);
  if (!latOk || !lonOk) {
    showToast('请输入有效的纬度（-90~90）和经度（-180~180）', 'error', 2600);
    if (!latOk) latEl.focus();
    else lonEl.focus();
    return;
  }
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  let loc;
  if (near(lat, d.location.lat) && near(lon, d.location.lon)) {
    loc = { ...d.location, lat, lon, confirmed: true };
  } else {
    const city = state.cities.find((c) => near(c.lat, lat) && near(c.lon, lon));
    loc = city
      ? { name: city.name, lat, lon, alt: d.location.alt == null ? 50 : d.location.alt, confirmed: true }
      : { name: '自定义位置', lat, lon, alt: d.location.alt == null ? 50 : d.location.alt, confirmed: true };
  }
  if (!d.activeSats.size) {
    showToast('至少保留一颗卫星', 'error', 2000);
    return;
  }
  const prevLoc = state.settings.location;
  const locChanged = !(near(prevLoc.lat, loc.lat) && near(prevLoc.lon, loc.lon) && prevLoc.name === loc.name);
  const hoursChanged = d.hours !== state.hours;
  const partial = {
    location: loc,
    activeSats: [...d.activeSats],
    hours: d.hours,
    autoTle: d.autoTle,
    alwaysOnTop: d.alwaysOnTop,
    compact: d.compact,
    dockSize: d.dockSize,
    dockShowName: d.dockShowName,
    dockShowSub: d.dockShowSub,
    dockShowEl: d.dockShowEl,
    threshold: state.threshold,
  };
  setApplyBusy(true);
  state.epoch += 1;
  try {
    const payload = await window.orbit.applySettings(partial);
    if (!payload || payload.ok === false) throw new Error((payload && payload.error) || '保存设置失败');
    state.settingsOpen = false;
    state.draft = null;
    $('settingsView').classList.add('hidden');
    $('mainView').classList.remove('hidden');
    hydrate(payload, { resetSelection: locChanged || hoursChanged, syncPrefs: true });
    if (window.orbit && window.orbit.setShellView) {
      window.orbit.setShellView('main').catch(() => {});
    }
    applyAppClasses();
    state.lastRecompute = Date.now();
    $('passList').scrollTop = 0;
    if (locChanged) showToast(`已切换到 ${loc.name} · 预报已更新`, 'ok', 2400);
    else if (hoursChanged) showToast(`预测时长已改为 ${payload.settings.hours} 小时`, 'ok', 2200);
    else showToast('设置已保存', 'ok', 1800);
    if (state.settings.autoTle && state.meta.tleStale) setTimeout(() => doRefreshTle(false, 'auto'), 500);
  } catch (err) {
    showToast(`应用设置失败：${err.message || '未知错误'}`, 'error', 3000);
  } finally {
    setApplyBusy(false);
  }
}

/* ── Window actions ─────────────────────────────────────────── */
async function onPinClick() {
  if (!state.ready) return;
  const next = !state.settings.alwaysOnTop;
  try {
    const res = await window.orbit.setOnTop(next);
    state.settings.alwaysOnTop = Boolean(res && res.alwaysOnTop);
    if (state.draft) state.draft.alwaysOnTop = state.settings.alwaysOnTop;
    syncTopbar();
    if (state.settingsOpen) refreshSettingsSummary();
    showToast(state.settings.alwaysOnTop ? '已置顶' : '已取消置顶', 'ok', 1500);
  } catch (err) {
    showToast('切换置顶失败', 'error', 1800);
  }
}
async function onCompactClick() {
  if (!state.ready) return;
  if (state.settingsOpen) {
    showToast('迷你模式请在设置中切换', 'info', 1800);
    return;
  }
  if (state.togglingCompact) return;
  state.togglingCompact = true;
  const next = !state.settings.compact;
  try {
    const res = await window.orbit.setCompact(next);
    if (res && res.ok) {
      state.settings.compact = next;
      if (!next) {
        state.settings.dock = '';
        state.dockExpanded = false;
      }
      if (next) {
        const visible = getVisiblePasses();
        if (state.selectedId && !visible.slice(0, 2).some((p) => p.id === state.selectedId)) state.selectedId = null;
      }
      applyAppClasses();
      syncTopbar();
      renderAll({ resetScroll: true, rebuildChips: false });
      setTimeout(() => {
        if (state.settings.compact) $('passList').scrollTop = 0;
      }, 30);
    }
  } catch (err) {
    showToast('切换迷你模式失败', 'error', 1800);
  } finally {
    state.togglingCompact = false;
  }
}

/* ── Initial wiring ─────────────────────────────────────────── */
function wireEvents() {
  if (window.orbit && window.orbit.onShell) window.orbit.onShell(applyShellState);
  if (window.orbit && window.orbit.onAmsat) window.orbit.onAmsat((payload) => applyAmsatPayload(payload));
  const dockTab = $('dockTab');
  if (dockTab) {
    dockTab.addEventListener('click', () => {
      if (window.orbit && window.orbit.expandDock) window.orbit.expandDock().catch(() => {});
    });
  }
  $('btnPin').addEventListener('click', onPinClick);
  $('btnCompact').addEventListener('click', onCompactClick);
  $('btnRefresh').addEventListener('click', () => {
    doRefreshTle(true, 'manual');
    refreshAmsat(true, 'tle');
  });
  $('btnSettings').addEventListener('click', () => {
    if (state.settingsOpen) closeSettings();
    else openSettings();
  });
  $('btnClose').addEventListener('click', async () => {
    if (!window.orbit) return;
    clearTimeout(state.savePrefsTimer);
    try {
      await persistPrefs();
    } catch (_) {
      /* quit even if the preference flush fails */
    }
    window.orbit.quit();
  });
  $('btnSetLocation').addEventListener('click', openSettings);
  $('heroReset').addEventListener('click', () => {
    state.selectedId = null;
    renderAll({ resetScroll: false, rebuildChips: false });
  });
  $('heroAmsat').addEventListener('click', openAmsatPage);
  $('riAmsat').addEventListener('click', openAmsatPage);
  $('riAmsat').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openAmsatPage();
    }
  });
  // In mini mode the reset button is hidden; tapping the hero returns to the next pass.
  $('hero').addEventListener('click', () => {
    if (!state.settings || !state.settings.compact || !state.selectedId) return;
    const visible = getVisiblePasses();
    if (visible.length && visible[0].id !== state.selectedId) {
      state.selectedId = null;
      renderAll({ resetScroll: false, rebuildChips: false });
    }
  });

  $('satChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) toggleChipSat(chip.dataset.sat);
  });
  // The chip row scrolls horizontally; let a plain mouse wheel move it too.
  $('satChips').addEventListener(
    'wheel',
    (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        $('satChips').scrollLeft += e.deltaY;
      }
    },
    { passive: false }
  );

  // Threshold controls
  $('thSlider').addEventListener('input', (e) => {
    setThreshold(parseInt(e.target.value, 10), { skipInput: false });
  });
  $('thMinus').addEventListener('click', () => setThreshold(state.threshold - 1));
  $('thPlus').addEventListener('click', () => setThreshold(state.threshold + 1));
  const thInput = $('thInput');
  thInput.addEventListener('focus', () => thInput.select());
  thInput.addEventListener('input', () => {
    const digits = thInput.value.replace(/[^\d]/g, '');
    if (digits === '') {
      thInput.value = '';
      return;
    }
    const n = Math.min(90, parseInt(digits, 10));
    thInput.value = String(n);
    setThreshold(n, { skipInput: true });
  });
  thInput.addEventListener('blur', () => {
    thInput.value = String(state.threshold);
  });
  thInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') thInput.blur();
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setThreshold(state.threshold + 1);
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setThreshold(state.threshold - 1);
    }
  });

  // List selection
  $('passList').addEventListener('click', (e) => {
    const card = e.target.closest('.pass-card');
    if (!card) return;
    const id = card.dataset.id;
    if (!id) return;
    state.selectedId = id;
    renderAll({ resetScroll: false, rebuildChips: false });
  });

  // Settings
  $('setBack').addEventListener('click', closeSettings);
  $('btnApply').addEventListener('click', applyDraft);
  $('btnSetRefresh').addEventListener('click', () => {
    doRefreshTle(true, 'settings');
    refreshAmsat(true, 'settings');
  });
  $('btnAmsatRefresh').addEventListener('click', () => refreshAmsat(true, 'settings'));
  $('btnAmsatOpen').addEventListener('click', openAmsatPage);
  $('cityGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('.city-btn');
    if (!btn || !state.draft) return;
    const c = state.cities[Number(btn.dataset.idx)];
    if (!c) return;
    if (state.gps) cancelGps();
    state.draft.location = { name: c.name, lat: c.lat, lon: c.lon, alt: state.draft.location.alt == null ? 50 : state.draft.location.alt, confirmed: true };
    state.locateSeq += 1;
    state.locating = false;
    state.locateInfo = null;
    $('inLat').value = Number(c.lat).toFixed(4);
    $('inLon').value = Number(c.lon).toFixed(4);
    $('inLat').parentElement.classList.remove('invalid');
    $('inLon').parentElement.classList.remove('invalid');
    refreshSettingsSummary();
    refreshLocateUI();
  });
  $('btnLocate').addEventListener('click', () => autoLocate({ auto: false }));
  $('btnPhoneGps').addEventListener('click', () => startPhoneGps());
  $('btnGpsCancel').addEventListener('click', () => {
    if (!state.gps) return;
    cancelGps();
  });
  $('btnGpsRetry').addEventListener('click', () => startPhoneGps());
  $('inLat').addEventListener('input', onLocationInput);
  $('inLon').addEventListener('input', onLocationInput);
  $('setSatList').addEventListener('change', (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb || !state.draft) return;
    const id = cb.dataset.sat;
    if (cb.checked) {
      state.draft.activeSats.add(id);
    } else {
      if (state.draft.activeSats.size <= 1) {
        cb.checked = true;
        const row = cb.closest('.sat-row');
        if (row) {
          row.classList.remove('shake');
          void row.offsetWidth;
          row.classList.add('shake');
        }
        showToast('至少保留一颗卫星', 'error', 1800);
        return;
      }
      state.draft.activeSats.delete(id);
    }
    refreshSettingsSummary();
  });
  $('segHours').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-hours]');
    if (!btn || !state.draft) return;
    state.draft.hours = Number(btn.dataset.hours);
    refreshSettingsSummary();
  });
  $('swAuto').addEventListener('click', () => {
    if (!state.draft) return;
    state.draft.autoTle = !state.draft.autoTle;
    refreshSettingsSummary();
  });
  $('swTop').addEventListener('click', () => {
    if (!state.draft) return;
    state.draft.alwaysOnTop = !state.draft.alwaysOnTop;
    refreshSettingsSummary();
  });
  $('swCompact').addEventListener('click', () => {
    if (!state.draft) return;
    state.draft.compact = !state.draft.compact;
    refreshSettingsSummary();
  });
  $('segDockSize').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-size]');
    if (!btn || !state.draft) return;
    state.draft.dockSize = btn.dataset.size === 'mini' ? 'mini' : 'normal';
    refreshSettingsSummary();
  });
  $('swDockName').addEventListener('click', () => {
    if (!state.draft) return;
    state.draft.dockShowName = !state.draft.dockShowName;
    refreshSettingsSummary();
  });
  $('swDockSub').addEventListener('click', () => {
    if (!state.draft) return;
    state.draft.dockShowSub = !state.draft.dockShowSub;
    refreshSettingsSummary();
  });
  $('swDockEl').addEventListener('click', () => {
    if (!state.draft) return;
    state.draft.dockShowEl = !state.draft.dockShowEl;
    refreshSettingsSummary();
  });

  $('splashRetry').addEventListener('click', () => boot());
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.settingsOpen) closeSettings();
  });
}

document.addEventListener('DOMContentLoaded', () => {
  wireEvents();
  boot();
});
