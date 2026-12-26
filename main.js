'use strict';

const path = require('path');
const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, shell } = require('electron');

// Keep Chromium's profile/cache next to the app on the project drive instead of
// filling up the (often small) system drive with a multi-hundred-MB cache.
try {
  app.setPath('userData', path.join(__dirname, 'data', 'runtime'));
} catch (_) {}

const { SATELLITES, CITIES } = require('./core/catalog');
const { loadSettings, saveSettings, sanitizeLocation, sanitizeSettings } = require('./core/store');
const { loadSnapshot, refreshTle, cacheIsFresh, describeSnapshot } = require('./core/tle');
const { predictAll } = require('./core/predict');
const { getAmsatPayload, refreshAmsat } = require('./core/amsat');
const { locateByIp } = require('./core/geo');
const { createGpsSession, pollGpsFix, cancelGpsSession } = require('./core/phone-gps');

const WIDTH = 420;
const MAX_EXPANDED_HEIGHT = 800;
// Mini mode is about one third of the previous 420×492 footprint.
const MINI_WIDTH = 300;
const MINI_HEIGHT = 232;
// Edge-docked "edge tab" that mini mode collapses into when left at a screen edge.
// `normal` keeps the original 52×104 / 200×52 tab; `mini` is the smaller option.
const DOCK_SIZE = {
  normal: {
    left: { width: 52, height: 104 },
    right: { width: 52, height: 104 },
    // Win32 enforces a ~52px minimum outer height for transparent frameless
    // windows; using 52 keeps the visible strip flush without invisible overlap.
    top: { width: 200, height: 52 },
    bottom: { width: 200, height: 52 },
  },
  mini: {
    left: { width: 40, height: 80 },
    right: { width: 40, height: 80 },
    // Height stays at the 52px Win32 floor; CSS renders a slimmer 34px pill.
    top: { width: 150, height: 52 },
    bottom: { width: 150, height: 52 },
  },
};
const DOCK_EDGES = ['left', 'right', 'top', 'bottom'];
const DOCK_TRIGGER_PX = 12; // release mini mode this close to a work-area edge to dock
const DOCK_RELEASE_PX = 26; // drag a docked mini farther than this to undock
const DOCK_POLL_MS = 110;
const DOCK_LEAVE_MS = 420;
const AMSAT_POLL_MS = 10 * 60 * 1000;
const VALID_SAT_IDS = new Set(SATELLITES.map((s) => s.id));

let win = null;
let tray = null;
let settings = loadSettings();
let isQuitting = false;
let expandedHeight = 760;
let moveSaveTimer = null;
let amsatTimer = null;

let dockExpanded = false; // dock edge active: false = tiny tab, true = mini card
let dockAnchor = { x: 0, y: 0 }; // center along the docked edge (DIP)
let dockHoverArmed = false; // require pointer to leave once before hover-expanding
let dockLeaveAt = 0;
let dockPollTimer = null;
let settingsViewOpen = false;
let gpsSession = null; // { token, expiresAt } — pending phone-GPS locate request
let internalUntil = 0; // ignore moved events until this timestamp (programmatic)
let lastMoveAt = 0;

function round1(n) {
  return Math.round(n * 10) / 10;
}

/** Window size of the collapsed edge tab for the configured dock size preset. */
function dockTabSize(edge) {
  const preset = DOCK_SIZE[settings.dockSize] || DOCK_SIZE.normal;
  return preset[edge] || DOCK_SIZE.normal[edge];
}

/** Public copy of settings sent to the renderer (no internal window fields). */
function publicSettings() {
  return {
    location: { ...settings.location },
    threshold: settings.threshold,
    activeSats: [...settings.activeSats],
    hours: settings.hours,
    autoTle: settings.autoTle,
    alwaysOnTop: settings.alwaysOnTop,
    compact: settings.compact,
    dock: settings.compact && DOCK_EDGES.includes(settings.dock) ? settings.dock : '',
    dockSize: settings.dockSize,
    dockShowName: settings.dockShowName,
    dockShowSub: settings.dockShowSub,
    dockShowEl: settings.dockShowEl,
  };
}

function clampNum(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function edgeDistance(bounds, wa, edge) {
  if (edge === 'left') return bounds.x - wa.x;
  if (edge === 'right') return wa.x + wa.width - (bounds.x + bounds.width);
  if (edge === 'top') return bounds.y - wa.y;
  return wa.y + wa.height - (bounds.y + bounds.height);
}

function nearestEdge(bounds, wa) {
  let best = { edge: '', dist: Infinity };
  for (const edge of DOCK_EDGES) {
    const dist = edgeDistance(bounds, wa, edge);
    if (dist < best.dist) best = { edge, dist };
  }
  return best;
}

/** Bounds for the collapsed edge tab or the expanded mini card when docked. */
function dockedBounds(edge, wa, anchor, expanded) {
  const tab = dockTabSize(edge);
  const w = expanded ? MINI_WIDTH : tab.width;
  const h = expanded ? MINI_HEIGHT : tab.height;
  let x = 0;
  let y = 0;
  if (edge === 'left') {
    x = wa.x;
    y = clampNum(anchor.y - h / 2, wa.y + 6, wa.y + wa.height - h - 6);
  } else if (edge === 'right') {
    x = wa.x + wa.width - w;
    y = clampNum(anchor.y - h / 2, wa.y + 6, wa.y + wa.height - h - 6);
  } else if (edge === 'top') {
    y = wa.y;
    x = clampNum(anchor.x - w / 2, wa.x + 6, wa.x + wa.width - w - 6);
  } else {
    y = wa.y + wa.height - h;
    x = clampNum(anchor.x - w / 2, wa.x + 6, wa.x + wa.width - w - 6);
  }
  return { x: Math.round(x), y: Math.round(y), width: w, height: h };
}

function markInternal(ms = 420) {
  internalUntil = Date.now() + ms;
}

function setBoundsInternal(bounds, ms = 420) {
  if (!win || win.isDestroyed()) return;
  markInternal(ms);
  win.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) }, false);
}

/** Center of the window along its docked edge axis. */
function boundsCenter(bounds) {
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}

function displayFor(bounds) {
  try {
    return screen.getDisplayMatching(bounds);
  } catch (_) {
    return screen.getPrimaryDisplay();
  }
}

function computeInitialBounds() {
  const primary = screen.getPrimaryDisplay();
  const wa = primary.workArea;
  expandedHeight = Math.min(MAX_EXPANDED_HEIGHT, Math.max(580, wa.height - 24));
  const compact = settings.compact;
  settings.bounds.height = expandedHeight;

  // Restore a docked mini session directly as its collapsed edge tab.
  if (compact && DOCK_EDGES.includes(settings.dock)) {
    dockExpanded = false;
    dockHoverArmed = false;
    const bx = Number.isFinite(settings.bounds.x) ? settings.bounds.x : wa.x + wa.width - MINI_WIDTH - 20;
    const by = Number.isFinite(settings.bounds.y) ? settings.bounds.y : wa.y + 20;
    dockAnchor = { x: bx + MINI_WIDTH / 2, y: by + MINI_HEIGHT / 2 };
    const tab = dockedBounds(settings.dock, wa, dockAnchor, false);
    if (process.env.ORBITPASS_DEV === '1') {
      console.log('[bounds] docked startup', settings.dock, JSON.stringify(tab));
    }
    return tab;
  }

  const width = compact ? MINI_WIDTH : WIDTH;
  const height = compact ? MINI_HEIGHT : expandedHeight;

  let x = settings.bounds.x;
  let y = settings.bounds.y;
  const onSomeDisplay =
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return x + width - 80 > a.x && x + 80 < a.x + a.width && y + 36 > a.y && y + 60 < a.y + a.height;
    });
  if (!onSomeDisplay) {
    x = wa.x + wa.width - width - 20;
    y = wa.y + 20;
  }
  // Clamp into the work area so a remembered expanded position still fits when
  // the window reopens in mini mode (or vice versa).
  x = Math.min(Math.max(x, wa.x + 4), wa.x + wa.width - width - 4);
  y = Math.min(Math.max(y, wa.y + 4), wa.y + wa.height - height - 4);
  if (process.env.ORBITPASS_DEV === '1') {
    console.log('[bounds] display', JSON.stringify({ size: primary.size, workArea: wa, scaleFactor: primary.scaleFactor }), '->', JSON.stringify({ x: Math.round(x), y: Math.round(y), width, height }));
  }
  return { x: Math.round(x), y: Math.round(y), width, height };
}

function createWindow() {
  const b = computeInitialBounds();
  win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    minWidth: 40,
    maxWidth: WIDTH,
    minHeight: 30,
    maxHeight: 1000,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    hasShadow: true,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: settings.alwaysOnTop,
    title: '过境雷达 OrbitPass',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(Boolean(settings.alwaysOnTop), 'floating');
  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  win.once('ready-to-show', () => {
    win.show();
    // Re-assert topmost after first show (some Windows shells reset it)
    win.setAlwaysOnTop(Boolean(settings.alwaysOnTop), 'floating');
    if (settings.compact && DOCK_EDGES.includes(settings.dock)) startDockPoll();
    notifyShell();
    if (process.env.ORBITPASS_DEV === '1') {
      console.log('[bounds] after show', JSON.stringify(win.getBounds()), 'dock', settings.dock || '-');
    }
  });

  win.on('move', () => {
    lastMoveAt = Date.now();
  });

  win.on('moved', () => {
    handleWindowMoved();
  });

  win.on('close', () => {
    if (win && !win.isDestroyed() && !DOCK_EDGES.includes(settings.dock)) {
      const [x, y] = win.getPosition();
      settings.bounds.x = x;
      settings.bounds.y = y;
    }
    saveSettings(settings);
  });

  win.on('closed', () => {
    win = null;
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (process.env.ORBITPASS_DEVTOOLS === '1') {
    win.webContents.openDevTools({ mode: 'detach' });
  }
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: win && win.isVisible() ? '隐藏小组件' : '显示小组件',
      click: () => toggleWindow(),
    },
    { type: 'separator' },
    {
      label: '始终置顶',
      type: 'checkbox',
      checked: Boolean(settings.alwaysOnTop),
      click: (item) => applyOnTop(Boolean(item.checked), true),
    },
    {
      label: '迷你模式',
      type: 'checkbox',
      checked: Boolean(settings.compact),
      click: () => applyCompact(!settings.compact, true),
    },
    { type: 'separator' },
    {
      label: '退出过境雷达',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function refreshTray() {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
  tray.setToolTip('过境雷达 · 业余 FM 卫星过境');
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, 'assets', 'icon.png');
    const img = nativeImage.createFromPath(iconPath);
    const trayImg = img.isEmpty() ? img : img.resize({ width: 32, height: 32, quality: 'best' });
    tray = new Tray(trayImg);
    tray.on('click', () => toggleWindow());
    tray.on('double-click', () => showWindow());
    refreshTray();
  } catch (err) {
    console.warn('[tray] unavailable:', err.message);
    tray = null;
    if (win && !win.isDestroyed()) win.setSkipTaskbar(false);
  }
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  win.show();
  win.focus();
  refreshTray();
}

function toggleWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) win.hide();
  else showWindow();
  refreshTray();
}

/** Keep the renderer's copy of window-level toggles in sync (tray menu, etc.). */
function notifyShell() {
  if (!win || win.isDestroyed()) return;
  try {
    if (!win.webContents.isDestroyed()) {
      win.webContents.send('orbit:shell', {
        compact: Boolean(settings.compact),
        alwaysOnTop: Boolean(settings.alwaysOnTop),
        dock: settings.compact && DOCK_EDGES.includes(settings.dock) ? settings.dock : '',
        dockExpanded: Boolean(dockExpanded),
        dockSize: settings.dockSize,
      });
    }
  } catch (_) {
    /* window may still be loading */
  }
}

function broadcastAmsat() {
  if (!win || win.isDestroyed()) return;
  try {
    if (!win.webContents.isDestroyed()) win.webContents.send('orbit:amsat', getAmsatPayload());
  } catch (_) {
    /* window may still be loading */
  }
}

async function refreshAmsatInBackground(force = false) {
  try {
    const res = await refreshAmsat({ force: Boolean(force) });
    if (res && res.changed) broadcastAmsat();
    return res;
  } catch (_) {
    return null;
  }
}

function startAmsatLoop() {
  refreshAmsatInBackground(false);
  if (amsatTimer) clearInterval(amsatTimer);
  amsatTimer = setInterval(() => {
    refreshAmsatInBackground(false);
  }, AMSAT_POLL_MS);
  if (amsatTimer.unref) amsatTimer.unref();
}

function applyOnTop(flag, persist = true) {
  settings.alwaysOnTop = Boolean(flag);
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(settings.alwaysOnTop, 'floating');
  if (persist) saveSettings(settings);
  refreshTray();
  notifyShell();
  return settings.alwaysOnTop;
}

function clampExpandedHeight() {
  const display = displayFor(win.getBounds());
  const wa = display.workArea;
  return Math.min(MAX_EXPANDED_HEIGHT, Math.max(580, wa.height - 24));
}

/** Resize the window, keeping it inside the work area of its current display. */
function resizeWindow(width, height) {
  if (!win || win.isDestroyed()) return;
  const current = win.getBounds();
  const wa = displayFor(current).workArea;
  let x = current.x;
  let y = current.y;
  if (x + width > wa.x + wa.width - 4) x = wa.x + wa.width - width - 4;
  if (x < wa.x + 4) x = wa.x + 4;
  if (y + height > wa.y + wa.height - 4) y = wa.y + wa.height - height - 4;
  if (y < wa.y + 4) y = wa.y + 4;
  markInternal(420);
  win.setBounds({ x: Math.round(x), y: Math.round(y), width, height }, false);
}

function stopDockPoll() {
  if (dockPollTimer) {
    clearInterval(dockPollTimer);
    dockPollTimer = null;
  }
}

function startDockPoll() {
  if (dockPollTimer) return;
  dockPollTimer = setInterval(dockPollTick, DOCK_POLL_MS);
}

function clearDockState() {
  settings.dock = '';
  dockExpanded = false;
  dockHoverArmed = false;
  dockLeaveAt = 0;
  dockAnchor = { x: 0, y: 0 };
  stopDockPoll();
}

/** Collapse mini mode to the tiny edge tab; pointer hover will expand it. */
function dockTo(edge) {
  if (!win || win.isDestroyed() || !settings.compact || !DOCK_EDGES.includes(edge)) return;
  const b = win.getBounds();
  const wa = displayFor(b).workArea;
  dockAnchor = boundsCenter(b);
  settings.dock = edge;
  settings.bounds.x = b.x;
  settings.bounds.y = b.y;
  dockExpanded = false;
  dockHoverArmed = false;
  dockLeaveAt = 0;
  setBoundsInternal(dockedBounds(edge, wa, dockAnchor, false), 500);
  startDockPoll();
  if (process.env.ORBITPASS_DEV === '1') console.log('[dock] docked', edge, JSON.stringify(win.getBounds()));
  saveSettings(settings);
  refreshTray();
  notifyShell();
}

function setDockExpanded(expand) {
  if (!win || win.isDestroyed() || !settings.compact || !DOCK_EDGES.includes(settings.dock)) return;
  if (dockExpanded === expand) return;
  const edge = settings.dock;
  const b = win.getBounds();
  const wa = displayFor(b).workArea;
  dockAnchor = boundsCenter(b);
  dockExpanded = expand;
  dockLeaveAt = 0;
  dockHoverArmed = false;
  setBoundsInternal(dockedBounds(edge, wa, dockAnchor, expand), 500);
  startDockPoll();
  if (process.env.ORBITPASS_DEV === '1') console.log('[dock] expanded', expand, JSON.stringify(win.getBounds()));
  notifyShell();
}

/** Leave docked mode but keep the current mini position (used while dragging away). */
function undockAtCurrent() {
  if (!win || win.isDestroyed()) return;
  clearDockState();
  const b = win.getBounds();
  const wa = displayFor(b).workArea;
  const x = clampNum(b.x, wa.x + 4, wa.x + wa.width - MINI_WIDTH - 4);
  const y = clampNum(b.y, wa.y + 4, wa.y + wa.height - MINI_HEIGHT - 4);
  setBoundsInternal({ x, y, width: MINI_WIDTH, height: MINI_HEIGHT }, 450);
  settings.bounds.x = Math.round(x);
  settings.bounds.y = Math.round(y);
  saveSettings(settings);
  refreshTray();
  notifyShell();
}

/** Visible part of a collapsed edge tab (small horizontal tabs draw a 34px pill). */
function dockVisibleBounds(bounds) {
  if (!(settings.dockSize === 'mini' && (settings.dock === 'top' || settings.dock === 'bottom'))) return bounds;
  const h = Math.min(bounds.height, 34);
  return {
    x: bounds.x,
    y: settings.dock === 'top' ? bounds.y : bounds.y + bounds.height - h,
    width: bounds.width,
    height: h,
  };
}

/**
 * Poll the cursor while docked: hovering the collapsed tab expands it to the
 * mini card; leaving the expanded card collapses it back after a short delay.
 */
function dockPollTick() {
  if (!win || win.isDestroyed() || !settings.compact || !DOCK_EDGES.includes(settings.dock)) {
    stopDockPoll();
    return;
  }
  if (!win.isVisible() || settingsViewOpen) {
    dockLeaveAt = 0;
    return;
  }
  if (Date.now() < internalUntil) return;
  // Moving/dragging the window: don't collapse mid-drag
  if (Date.now() - lastMoveAt < 240) {
    dockLeaveAt = 0;
    return;
  }
  let p;
  try {
    p = screen.getCursorScreenPoint();
  } catch (_) {
    return;
  }
  const raw = win.getBounds();
  const b = dockExpanded ? raw : dockVisibleBounds(raw);
  const inside = p.x >= b.x - 1 && p.x <= b.x + b.width + 1 && p.y >= b.y - 1 && p.y <= b.y + b.height + 1;
  if (dockExpanded) {
    if (inside) {
      dockLeaveAt = 0;
    } else if (!dockLeaveAt) {
      dockLeaveAt = Date.now();
    } else if (Date.now() - dockLeaveAt >= DOCK_LEAVE_MS) {
      setDockExpanded(false);
    }
    return;
  }
  // Collapsed tab: arm only once the cursor has been outside it so docking
  // under the pointer does not bounce straight back open.
  if (!inside) {
    dockHoverArmed = true;
    return;
  }
  if (dockHoverArmed) setDockExpanded(true);
}

/** Called after the user finishes dragging the window ('moved'). */
function handleWindowMoved() {
  if (!win || win.isDestroyed()) return;
  if (Date.now() < internalUntil) return;
  const b = win.getBounds();
  const display = displayFor(b);
  const wa = display.workArea;
  const center = boundsCenter(b);

  if (!settings.compact) {
    settings.bounds.x = b.x;
    settings.bounds.y = b.y;
    clearTimeout(moveSaveTimer);
    moveSaveTimer = setTimeout(() => saveSettings(settings), 250);
    return;
  }

  if (DOCK_EDGES.includes(settings.dock)) {
    const edge = settings.dock;
    if (edgeDistance(b, wa, edge) <= DOCK_RELEASE_PX) {
      // Dragged along the same edge: snap to it, keep the expanded card open.
      dockAnchor = center;
      setBoundsInternal(dockedBounds(edge, wa, dockAnchor, true), 450);
      saveSettings(settings);
      return;
    }
    const near = nearestEdge(b, wa);
    if (near.edge && near.dist <= DOCK_TRIGGER_PX) {
      dockAnchor = center;
      dockTo(near.edge);
      return;
    }
    if (process.env.ORBITPASS_DEV === '1') console.log('[dock] released away', near.dist.toFixed(1));
    undockAtCurrent();
    return;
  }

  const near = nearestEdge(b, wa);
  if (near.edge && near.dist <= DOCK_TRIGGER_PX) {
    dockAnchor = center;
    dockTo(near.edge);
    return;
  }
  settings.bounds.x = b.x;
  settings.bounds.y = b.y;
  clearTimeout(moveSaveTimer);
  moveSaveTimer = setTimeout(() => saveSettings(settings), 250);
}

function applyCompact(flag, persist = true) {
  const next = Boolean(flag);
  const changed = next !== settings.compact;
  settings.compact = next;
  if (!next) clearDockState();
  if (win && !win.isDestroyed()) {
    if (next) {
      expandedHeight = clampExpandedHeight();
      settings.bounds.height = expandedHeight;
      if (changed) {
        settings.dock = '';
        dockExpanded = false;
        stopDockPoll();
        resizeWindow(MINI_WIDTH, MINI_HEIGHT);
      } else if (DOCK_EDGES.includes(settings.dock)) {
        const wa = displayFor(win.getBounds()).workArea;
        const anchor = boundsCenter(win.getBounds());
        dockAnchor = anchor;
        dockExpanded = false;
        dockHoverArmed = false;
        setBoundsInternal(dockedBounds(settings.dock, wa, anchor, false), 450);
        startDockPoll();
      } else {
        resizeWindow(MINI_WIDTH, MINI_HEIGHT);
      }
    } else {
      expandedHeight = clampExpandedHeight();
      settings.bounds.height = expandedHeight;
      resizeWindow(WIDTH, expandedHeight);
    }
    const b = win.getBounds();
    settings.bounds.x = b.x;
    settings.bounds.y = b.y;
  }
  if (persist) saveSettings(settings);
  refreshTray();
  notifyShell();
  return {
    compact: settings.compact,
    height: win && !win.isDestroyed() ? win.getBounds().height : settings.bounds.height,
    width: win && !win.isDestroyed() ? win.getBounds().width : WIDTH,
  };
}

function buildPayload() {
  const snapshot = loadSnapshot();
  const now = Date.now();
  const started = Date.now();
  const pred = predictAll(snapshot, settings.location, settings.hours, now);
  const info = describeSnapshot(snapshot);
  const fetchedAt = snapshot.fetched_at ? Date.parse(snapshot.fetched_at) : null;
  const dock = settings.compact && DOCK_EDGES.includes(settings.dock) ? settings.dock : '';
  return {
    ok: true,
    settings: publicSettings(),
    dockExpanded: dock ? Boolean(dockExpanded) : false,
    satellites: SATELLITES,
    cities: CITIES,
    passes: pred.passes,
    amsat: getAmsatPayload(),
    meta: {
      generatedAt: now,
      computeMs: Date.now() - started,
      hours: settings.hours,
      tleFetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : null,
      tleAgeDays: round1(info.maxAgeDays),
      tleStale: !cacheIsFresh(),
      tleCount: Object.keys(snapshot.satellites || {}).length,
      tleErrors: pred.errors || [],
      source: 'CelesTrak · SatNOGS',
    },
    version: app.getVersion(),
  };
}

function registerIpc() {
  ipcMain.handle('orbit:bootstrap', () => buildPayload());

  ipcMain.handle('orbit:recompute', () => buildPayload());

  ipcMain.handle('orbit:refreshTle', async (_evt, force = true) => {
    try {
      const res = await refreshTle({ force: Boolean(force) });
      const out = {
        ok: Boolean(res.ok),
        changed: Boolean(res.changed),
        skipped: Boolean(res.skipped),
        message: res.message || '',
      };
      if (res.changed) out.payload = buildPayload();
      return out;
    } catch (err) {
      console.error('[refreshTle]', err);
      return { ok: false, changed: false, skipped: false, message: `轨道数据更新失败：${err.message}` };
    }
  });

  ipcMain.handle('orbit:applySettings', (_evt, partial) => {
    try {
      const p = partial && typeof partial === 'object' ? partial : {};
      let structureChanged = false;

      if (p.location) {
        const nextLoc = sanitizeLocation({ ...p.location, confirmed: true });
        const prev = settings.location;
        if (prev.lat !== nextLoc.lat || prev.lon !== nextLoc.lon || prev.alt !== nextLoc.alt || prev.name !== nextLoc.name) {
          structureChanged = true;
        }
        settings.location = nextLoc;
      }
      if (Array.isArray(p.activeSats)) {
        const ids = [...new Set(p.activeSats.filter((id) => VALID_SAT_IDS.has(id)))];
        if (ids.length) settings.activeSats = ids;
      }
      if (Number.isFinite(Number(p.threshold))) {
        settings.threshold = Math.max(0, Math.min(90, Math.round(Number(p.threshold))));
      }
      if ([24, 48, 72].includes(Number(p.hours)) && Number(p.hours) !== settings.hours) {
        settings.hours = Number(p.hours);
        structureChanged = true;
      }
      if (p.autoTle !== undefined) settings.autoTle = Boolean(p.autoTle);
      if (['normal', 'mini'].includes(p.dockSize)) settings.dockSize = p.dockSize;
      if (p.dockShowName !== undefined) settings.dockShowName = Boolean(p.dockShowName);
      if (p.dockShowSub !== undefined) settings.dockShowSub = Boolean(p.dockShowSub);
      if (p.dockShowEl !== undefined) settings.dockShowEl = Boolean(p.dockShowEl);
      if (p.alwaysOnTop !== undefined) applyOnTop(Boolean(p.alwaysOnTop), false);
      if (p.compact !== undefined && Boolean(p.compact) !== settings.compact) {
        applyCompact(Boolean(p.compact), false);
      }
      settings = sanitizeSettings(settings);
      saveSettings(settings);
      refreshTray();
      return buildPayload();
    } catch (err) {
      console.error('[applySettings]', err);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('orbit:savePrefs', (_evt, prefs) => {
    try {
      const p = prefs && typeof prefs === 'object' ? prefs : {};
      if (Number.isFinite(Number(p.threshold))) {
        settings.threshold = Math.max(0, Math.min(90, Math.round(Number(p.threshold))));
      }
      if (Array.isArray(p.activeSats)) {
        const ids = [...new Set(p.activeSats.filter((id) => VALID_SAT_IDS.has(id)))];
        if (ids.length) settings.activeSats = ids;
      }
      if (p.autoTle !== undefined) settings.autoTle = Boolean(p.autoTle);
      if (p.alwaysOnTop !== undefined) applyOnTop(Boolean(p.alwaysOnTop), false);
      saveSettings(settings);
      refreshTray();
      return { ok: true, settings: publicSettings() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('orbit:setOnTop', (_evt, flag) => ({ ok: true, alwaysOnTop: applyOnTop(Boolean(flag), true) }));

  ipcMain.handle('orbit:refreshAmsat', async (_evt, force = true) => {
    try {
      return await refreshAmsat({ force: Boolean(force) });
    } catch (err) {
      return { ok: false, changed: false, amsat: getAmsatPayload(), message: `AMSAT 状态更新失败：${err.message}` };
    }
  });

  ipcMain.handle('orbit:locate', async () => {
    try {
      return await locateByIp({ timeoutMs: 6500 });
    } catch (err) {
      return { ok: false, message: `自动定位失败：${err.message}` };
    }
  });

  ipcMain.handle('orbit:gpsStart', () => {
    try {
      if (gpsSession) {
        const old = gpsSession.token;
        gpsSession = null;
        cancelGpsSession(old).catch(() => {});
      }
      const session = createGpsSession();
      if (!session.ok) return { ok: false, message: session.message || '生成二维码失败' };
      gpsSession = { token: session.token, expiresAt: session.expiresAt };
      return {
        ok: true,
        token: session.token,
        url: session.url,
        qrSvg: session.qrSvg,
        expiresAt: session.expiresAt,
        ttlMs: session.ttlMs,
      };
    } catch (err) {
      return { ok: false, message: `生成二维码失败：${err.message}` };
    }
  });

  ipcMain.handle('orbit:gpsPoll', async (_evt, token) => {
    const t = String(token || '');
    if (!gpsSession || gpsSession.token !== t) {
      return { ok: false, ready: false, fatal: true, message: '定位会话已失效，请重新生成二维码' };
    }
    if (Date.now() > gpsSession.expiresAt) {
      const old = gpsSession.token;
      gpsSession = null;
      cancelGpsSession(old).catch(() => {});
      return { ok: false, ready: false, expired: true, message: '二维码已过期，请重新获取' };
    }
    try {
      return await pollGpsFix(t);
    } catch (err) {
      return { ok: false, ready: false, message: `连接定位服务失败：${err.message}` };
    }
  });

  ipcMain.handle('orbit:gpsCancel', (_evt, token) => {
    const t = String(token || '');
    if (gpsSession && gpsSession.token === t) {
      gpsSession = null;
      cancelGpsSession(t).catch(() => {});
    }
    return { ok: true };
  });

  ipcMain.handle('orbit:openExternal', (_evt, url) => {
    try {
      const u = new URL(String(url || ''));
      const allowed = ['status.amsat.org', 'www.amsat.org', 'amsat.org'];
      if (u.protocol !== 'https:' || !allowed.includes(u.hostname)) return { ok: false };
      shell.openExternal(u.toString());
      return { ok: true };
    } catch (_) {
      return { ok: false };
    }
  });

  ipcMain.handle('orbit:setCompact', (_evt, flag) => {
    const state = applyCompact(Boolean(flag), true);
    return { ok: true, ...state };
  });

  ipcMain.handle('orbit:expandDock', () => {
    if (settings.compact && DOCK_EDGES.includes(settings.dock)) {
      dockHoverArmed = false;
      setDockExpanded(true);
    }
    return { ok: true };
  });

  // Settings uses the full-size window even while mini mode stays enabled in
  // the background; closing settings returns to the mini footprint.
  ipcMain.handle('orbit:setShellView', (_evt, view) => {
    if (!win || win.isDestroyed()) return { ok: true };
    if (view === 'settings') {
      settingsViewOpen = true;
      if (settings.compact) {
        const edge = DOCK_EDGES.includes(settings.dock) ? settings.dock : '';
        if (edge) {
          // remember where the tab anchor is; settings opens at full size
          if (!dockAnchor || (!dockAnchor.x && !dockAnchor.y)) dockAnchor = boundsCenter(win.getBounds());
          dockExpanded = false;
        }
        expandedHeight = clampExpandedHeight();
        settings.bounds.height = expandedHeight;
        resizeWindow(WIDTH, expandedHeight);
        if (edge) notifyShell();
      }
    } else if (view === 'main') {
      settingsViewOpen = false;
      if (settings.compact) {
        const edge = DOCK_EDGES.includes(settings.dock) ? settings.dock : '';
        if (edge) {
          // Settings was opened from a docked mini card: tuck back into the tab.
          const wa = displayFor(win.getBounds()).workArea;
          if (!dockAnchor || (!dockAnchor.x && !dockAnchor.y)) dockAnchor = { x: wa.x + 60, y: wa.y + 100 };
          dockExpanded = false;
          dockHoverArmed = false;
          dockLeaveAt = 0;
          setBoundsInternal(dockedBounds(edge, wa, dockAnchor, false), 450);
          startDockPoll();
          notifyShell();
        } else {
          resizeWindow(MINI_WIDTH, MINI_HEIGHT);
        }
      }
    }
    const b = win.getBounds();
    return { ok: true, width: b.width, height: b.height };
  });

  ipcMain.handle('orbit:quit', () => {
    isQuitting = true;
    setImmediate(() => app.quit());
    return { ok: true };
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow();
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('OrbitPass.Widget');
    settings = sanitizeSettings(loadSettings());
    registerIpc();
    createWindow();
    createTray();
    startAmsatLoop();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopDockPoll();
    if (amsatTimer) {
      clearInterval(amsatTimer);
      amsatTimer = null;
    }
    clearTimeout(moveSaveTimer);
    if (gpsSession) {
      cancelGpsSession(gpsSession.token).catch(() => {});
      gpsSession = null;
    }
    if (win && !win.isDestroyed() && !DOCK_EDGES.includes(settings.dock)) {
      const [x, y] = win.getPosition();
      settings.bounds.x = x;
      settings.bounds.y = y;
    }
    saveSettings(settings);
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('activate', () => {
    if (!win) createWindow();
    else showWindow();
  });
}
