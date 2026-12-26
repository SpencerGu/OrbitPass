'use strict';

const satellite = require('satellite.js');
const { SATELLITES } = require('./catalog');

const DEG = 180 / Math.PI;
const STEP_MS = 15000; // coarse scan resolution
const ARC_STEP_MS = 15000; // sky-track sampling resolution
const LOOKBACK_MS = 45 * 60 * 1000; // captures passes that are already in progress
const TAIL_MS = 25 * 60 * 1000; // lets a pass that rises just before the horizon finish

function normAz(rad) {
  let deg = rad * DEG;
  deg %= 360;
  if (deg < 0) deg += 360;
  return deg;
}

function makeObserver(lat, lon, altM) {
  return {
    longitude: satellite.degreesToRadians(lon),
    latitude: satellite.degreesToRadians(lat),
    height: (Number(altM) || 0) / 1000,
  };
}

function makeLook(satrec, observerGd) {
  return function look(ms) {
    const date = new Date(ms);
    let pv;
    try {
      pv = satellite.propagate(satrec, date);
    } catch (_) {
      return null;
    }
    if (!pv || !pv.position) return null;
    try {
      const gmst = satellite.gstime(date);
      const ecf = satellite.eciToEcf(pv.position, gmst);
      const la = satellite.ecfToLookAngles(observerGd, ecf);
      if (!Number.isFinite(la.elevation) || !Number.isFinite(la.azimuth)) return null;
      return { el: la.elevation * DEG, az: normAz(la.azimuth), range: la.rangeSat };
    } catch (_) {
      return null;
    }
  };
}

/** Find the zero-elevation crossing inside a bracket where the sign differs. */
function bisectHorizon(look, tA, tB, fA, fB) {
  let lo = tA;
  let hi = tB;
  let flo = fA;
  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;
    const lk = look(mid);
    if (!lk) return mid;
    if ((flo > 0) === (lk.el > 0)) {
      lo = mid;
      flo = lk.el;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) / 2;
}

/** Golden-section / ternary search for the elevation peak between AOS and LOS. */
function findPeak(look, aos, los) {
  let lo = aos;
  let hi = los;
  for (let i = 0; i < 30; i += 1) {
    const third = (hi - lo) / 3;
    const m1 = lo + third;
    const m2 = hi - third;
    const l1 = look(m1);
    const l2 = look(m2);
    if (!l1 || !l2) break;
    if (l1.el < l2.el) lo = m1;
    else hi = m2;
  }
  const tca = (lo + hi) / 2;
  return { tca, look: look(tca) };
}

function sampleArc(look, aos, tca, los) {
  const times = [aos];
  for (let t = aos + ARC_STEP_MS; t < los - 3000; t += ARC_STEP_MS) times.push(t);
  times.push(los);
  if (tca > aos + 500 && tca < los - 500) times.push(tca);
  times.sort((a, b) => a - b);
  const arc = [];
  for (const t of times) {
    const lk = look(t);
    if (!lk) continue;
    const el = Math.max(0, lk.el);
    const pt = [Math.round(t), Math.round(lk.az * 10) / 10, Math.round(el * 10) / 10];
    const prev = arc[arc.length - 1];
    if (prev && pt[0] - prev[0] < 800) {
      // Keep the peak sample when two samples are nearly coincident
      if (Math.abs(pt[0] - Math.round(tca)) < Math.abs(prev[0] - Math.round(tca))) arc[arc.length - 1] = pt;
      continue;
    }
    arc.push(pt);
  }
  return arc;
}

/**
 * Compute all passes (max elevation > 0) for one satellite between now and now+hours.
 * Elevation threshold filtering is done in the renderer so the slider stays instant.
 */
function predictForSatellite(sat, tle, observerGd, nowMs, hours) {
  if (!tle || !tle.line1 || !tle.line2) return [];
  let satrec;
  try {
    satrec = satellite.twoline2satrec(tle.line1, tle.line2);
  } catch (err) {
    console.warn(`[predict] TLE parse failed for ${sat.id}: ${err.message}`);
    return [];
  }
  if (!satrec) return [];
  const look = makeLook(satrec, observerGd);

  const horizonEnd = nowMs + hours * 3600 * 1000;
  const scanStart = nowMs - LOOKBACK_MS;
  const scanEnd = horizonEnd + TAIL_MS;

  const runs = [];
  let run = null;
  let prevT = scanStart;
  let prev = look(scanStart);
  if (!prev) return [];

  for (let t = scanStart + STEP_MS; t <= scanEnd; t += STEP_MS) {
    const cur = look(t);
    if (!cur) {
      prev = null;
      run = null;
      prevT = t;
      continue;
    }
    if (prev) {
      if (prev.el <= 0 && cur.el > 0) {
        run = { riseA: prevT, riseB: t, riseFA: prev.el, riseFB: cur.el };
      } else if (prev.el > 0 && cur.el <= 0 && run) {
        run.setA = prevT;
        run.setB = t;
        run.setFA = prev.el;
        run.setFB = cur.el;
        runs.push(run);
        run = null;
      }
    }
    prev = cur;
    prevT = t;
  }

  const passes = [];
  for (const r of runs) {
    const aos = bisectHorizon(look, r.riseA, r.riseB, r.riseFA, r.riseFB);
    const los = bisectHorizon(look, r.setA, r.setB, r.setFA, r.setFB);
    if (!(los > aos + 1500)) continue;
    if (los <= nowMs - 4000) continue; // already finished
    const peak = findPeak(look, aos, los);
    if (!peak.look) continue;
    const maxEl = peak.look.el;
    if (!(maxEl > 0.05)) continue;
    const tca = Math.min(los, Math.max(aos, peak.tca));
    if (tca > horizonEnd + 1000) continue;
    const lAos = look(aos);
    const lLos = look(los);
    if (!lAos || !lLos) continue;
    const arc = sampleArc(look, aos, tca, los);
    if (arc.length < 2) continue;
    passes.push({
      id: `${sat.id}-${Math.round(aos)}`,
      satId: sat.id,
      aos: Math.round(aos),
      tca: Math.round(tca),
      los: Math.round(los),
      maxEl: Math.round(maxEl * 10) / 10,
      maxAz: Math.round(peak.look.az * 10) / 10,
      aosAz: Math.round(lAos.az * 10) / 10,
      losAz: Math.round(lLos.az * 10) / 10,
      duration: Math.round((los - aos) / 1000),
      arc,
    });
  }
  return passes;
}

/**
 * Compute passes for every satellite in the catalog using the supplied snapshot.
 * Returns passes sorted by AOS. Each pass carries its satellite id; the renderer
 * applies enabled-satellite and elevation filters.
 */
function predictAll(snapshot, observer, hours, nowMs = Date.now()) {
  const observerGd = makeObserver(observer.lat, observer.lon, observer.alt || 0);
  const all = [];
  const errors = [];
  for (const sat of SATELLITES) {
    const tle = snapshot.satellites[String(sat.norad)];
    if (!tle) {
      errors.push(`${sat.name}: 缺少轨道数据`);
      continue;
    }
    try {
      const passes = predictForSatellite(sat, tle, observerGd, nowMs, hours);
      all.push(...passes);
    } catch (err) {
      errors.push(`${sat.name}: ${err.message}`);
    }
  }
  all.sort((a, b) => a.aos - b.aos || a.satId.localeCompare(b.satId));
  return { passes: all, errors, generatedAt: nowMs };
}

module.exports = { predictAll, predictForSatellite, makeObserver };
