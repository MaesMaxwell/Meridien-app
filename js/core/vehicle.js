// @ts-check
/**
 * vehicle.js — détection des portions « en véhicule » d'une trace (ARCHITECTURE §5). Seuils : config.json, section `vehicle`.
 *
 * Entrée  : points {lat, lon, t|null} (t en secondes Unix), type d'activité brut (ou null), Config validée.
 * Sortie  : data = {cls:Uint8Array(n-1) (0 humain / 1 véhicule ; jamais 2 : les trous sont posés par discover.applyGaps),
 *                   modeAuto:'humain'|'mixte'|'vehicule', vehicleShare:number (0..1, en durée), timed:boolean}
 *
 * Étapes :
 *  1. Type d'activité (activity-types) : mode 'vehicule' => toute la trace en véhicule. Type à pied (course, marche,
 *     randonnée) => seuil de vitesse abaissé à `footVehicleKmh` (un piéton à 25 km/h est en véhicule). Sinon profil par défaut.
 *  2. Vitesse par segment, lissée sur une fenêtre glissante centrée de `smoothWindowS` (distance du chemin / durée).
 *  3. Un segment est « véhicule » si l'une des règles suivantes est vraie :
 *       R1 vitesse lissée >= vehicleKmh pendant au moins `sustainS` consécutives ;
 *       R2 vitesse (lissée sur PEAK_SMOOTH_S = 10 s, constante interne) >= peakKmh pendant au moins `peakS` ;
 *       R3 vitesse moyenne >= lowVarKmh avec coefficient de variation < lowVarCv sur `lowVarWindowS` (autoroute, rail).
 *  4. Hystérésis : deux plages véhicule séparées par moins de `mergeStopS` d'arrêt sont fusionnées (gares) ; chaque plage
 *     est étendue de `extendS` de chaque côté (phase d'accélération/freinage).
 *  5. modeAuto : 0 % véhicule => 'humain' ; > vehicleShare (0,8) => 'vehicule' ; sinon 'mixte' (part mesurée en durée).
 * Sans horodatage complet (un seul point sans t) la vitesse est inconnue : tout est 'humain' (sauf type 'vehicule'),
 * `timed:false`. Les segments dont Δt <= 0 (horloge qui recule) ne sont jamais déclarés véhicule par la vitesse.
 * SKI (docs/SPEC_ZONE_SKI.md §3) : une sortie dont le type est un type de ski n'utilise PAS ces règles de vitesse mais `skiClasses`
 * (ski.js) quand `cfg.ski` existe ; `effectiveClasses` applique la même règle à la volée sur une piste stockée.
 * Limite connue : un cycliste très régulier > 30 km/h sur longue ligne plate peut déclencher R3 (corrigeable par modeOverride).
 */

import { classifyActivityType, isSkiType } from './parse/activity-types.js';
import { skiClasses } from './ski.js';
import { haversineM } from './geo.js';

const PEAK_SMOOTH_S = 10;

/**
 * @typedef {{smoothWindowS:number,vehicleKmh:number,sustainS:number,peakKmh:number,peakS:number,lowVarKmh:number,lowVarCv:number,lowVarWindowS:number,mergeStopS:number,extendS:number,footVehicleKmh:number,vehicleShare:number}} VehicleCfg
 * @typedef {{cls:Uint8Array, modeAuto:'humain'|'mixte'|'vehicule', vehicleShare:number, timed:boolean}} Classification
 */

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Classe les segments d'une trace.
 * @param {{lat:number,lon:number,t:number|null}[]} points
 * @param {string|null} activityTypeRaw
 * @param {{vehicle:VehicleCfg}} cfg Config complète (seule la section `vehicle` est lue)
 * @returns {{ok:true,error:null,data:Classification}|{ok:false,error:string,data:null}}
 */
export function classify(points, activityTypeRaw, cfg) {
  try {
    if (!Array.isArray(points)) return fail('classify: points doit être un tableau');
    const c = cfg.vehicle;
    const n = points.length;
    const m = Math.max(0, n - 1);
    if (cfg.ski && isSkiType(activityTypeRaw)) return skiClasses(points, /** @type {any} */ (cfg));
    const type = classifyActivityType(activityTypeRaw);
    if (type.mode === 'vehicule' && m > 0) {
      return { ok: true, error: null, data: { cls: new Uint8Array(m).fill(1), modeAuto: 'vehicule', vehicleShare: 1, timed: points.every((p) => p.t !== null) } };
    }
    const timed = n >= 2 && points.every((p) => p.t !== null && Number.isFinite(p.t));
    if (!timed) return { ok: true, error: null, data: { cls: new Uint8Array(m), modeAuto: 'humain', vehicleShare: 0, timed: false } };

    const vKmh = type.foot ? c.footVehicleKmh : c.vehicleKmh;
    const lowKmh = type.foot ? Math.min(c.lowVarKmh, c.footVehicleKmh) : c.lowVarKmh;

    // --- Préparation : temps croissants (on écrase les reculs), distances cumulées, milieux de segments.
    const tt = new Float64Array(n);
    let run = /** @type {number} */ (points[0].t);
    for (let i = 0; i < n; i++) { run = Math.max(run, /** @type {number} */ (points[i].t)); tt[i] = run; }
    const cum = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const d = haversineM(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon);
      cum[i] = cum[i - 1] + (Number.isFinite(d) ? d : 0);
    }
    const dt = new Float64Array(m), mid = new Float64Array(m), inst = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      dt[i] = tt[i + 1] - tt[i];
      mid[i] = (tt[i] + tt[i + 1]) / 2;
      inst[i] = dt[i] > 0 ? ((cum[i + 1] - cum[i]) / dt[i]) * 3.6 : NaN;
    }

    const vSmooth = smooth(tt, cum, mid, inst, c.smoothWindowS);
    const vPeak = smooth(tt, cum, mid, inst, PEAK_SMOOTH_S);

    // --- Règles R1, R2, R3.
    const flag = new Uint8Array(m);
    markRuns(flag, vSmooth, (v) => v >= vKmh, tt, c.sustainS);
    markRuns(flag, vPeak, (v) => v >= c.peakKmh, tt, c.peakS);
    markLowVariance(flag, vPeak, dt, mid, lowKmh, c.lowVarCv, c.lowVarWindowS);

    // --- Hystérésis : fusion des plages proches puis extension.
    const runs = findRuns(flag);
    for (let k = 0; k + 1 < runs.length; k++) {
      const stop = tt[runs[k + 1].s] - tt[runs[k].e + 1];
      if (stop < c.mergeStopS) for (let i = runs[k].e + 1; i < runs[k + 1].s; i++) flag[i] = 1;
    }
    const cls = new Uint8Array(m);
    for (const r of findRuns(flag)) {
      const t0 = tt[r.s] - c.extendS, t1 = tt[r.e + 1] + c.extendS;
      let a = r.s;
      while (a > 0 && mid[a - 1] >= t0) a--;
      let b = r.e;
      while (b < m - 1 && mid[b + 1] <= t1) b++;
      for (let i = a; i <= b; i++) cls[i] = 1;
    }

    // --- Mode global, part mesurée en durée (repli : nombre de segments si la durée totale est nulle).
    let tot = 0, veh = 0, nVeh = 0;
    for (let i = 0; i < m; i++) { tot += dt[i]; if (cls[i]) { veh += dt[i]; nVeh++; } }
    const share = tot > 0 ? veh / tot : (m > 0 ? nVeh / m : 0);
    const modeAuto = nVeh === 0 ? 'humain' : share > c.vehicleShare ? 'vehicule' : 'mixte';
    return { ok: true, error: null, data: { cls, modeAuto, vehicleShare: share, timed: true } };
  } catch (e) {
    return fail('classify: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Applique la correction du joueur à la classe stockée d'une sortie.
 * Règle : les segments « trou » (cls=2) sont CONSERVÉS tels quels — ils viennent soit d'une coupure de <trkseg>/<Track>
 * posée à l'import (information perdue si on l'effaçait), soit de la règle distance/temps (applyGaps), qui est de toute
 * façon réappliquée à la rastérisation (discover.rasterizeTrack durcit chaque segment). Seuls les segments 0/1 prennent
 * la valeur forcée : 'humain' -> 0, 'vehicule' -> 1, null -> copie inchangée. Ainsi une correction joueur donne le même
 * résultat qu'un import neuf avec ce mode.
 * @param {Uint8Array} cls classes stockées (0/1/2)
 * @param {'humain'|'vehicule'|null} override
 * @returns {Uint8Array} nouveau tableau
 */
export function applyModeOverride(cls, override) {
  const out = cls.slice();
  if (override !== 'humain' && override !== 'vehicule') return out;
  const v = override === 'vehicule' ? 1 : 0;
  for (let i = 0; i < out.length; i++) if (out[i] !== 2) out[i] = v;
  return out;
}

/**
 * Classes EFFECTIVES d'une sortie stockée (0 humain / 1 véhicule ou aperçu / 2 trou), à utiliser à chaque calcul (rejeu, recalcul,
 * halo) à la place de `applyModeOverride` seul. Ordre de priorité :
 *   1. correction manuelle du joueur (`modeOverride`) : prime toujours, comme avant (`applyModeOverride` sur les classes stockées) ;
 *   2. sortie de ski (type reconnu, `cfg.ski` présent, trace horodatée) : la règle ski est recalculée sur la piste stockée ; les
 *      classes stockées 0/1 sont IGNORÉES (elles viennent d'un ancien classement), les trous (2) sont conservés ;
 *   3. sinon : classes stockées inchangées (copie).
 * Rien n'est réécrit dans la sortie. Ne lève jamais : en cas d'échec de la règle ski, repli sur les classes stockées (log).
 * @param {{lat:Int32Array, lon:Int32Array, t:Int32Array|null, cls:Uint8Array}} track
 * @param {{modeOverride?:'humain'|'vehicule'|null, activityTypeRaw?:string|null}} sortie
 * @param {{ski?:any, vehicle?:any}|null|undefined} cfg
 * @returns {Uint8Array} nouveau tableau, de la longueur de `track.cls`
 */
export function effectiveClasses(track, sortie, cfg) {
  const override = sortie ? (sortie.modeOverride ?? null) : null;
  const stored = applyModeOverride(track.cls, override);
  try {
    if (override !== null || !cfg || !cfg.ski || !sortie || !isSkiType(sortie.activityTypeRaw ?? null)) return stored;
    const t = track.t;
    const n = track.lat.length;
    if (!t || t.length !== n || n < 2 || track.cls.length !== n - 1) return stored;
    /** @type {{lat:number,lon:number,t:number}[]} */
    const pts = new Array(n);
    for (let i = 0; i < n; i++) pts[i] = { lat: track.lat[i] / 1e6, lon: track.lon[i] / 1e6, t: t[i] };
    const r = skiClasses(pts, /** @type {any} */ (cfg));
    if (!r.ok) { console.error('effectiveClasses | règle ski impossible, classes stockées utilisées | error=%s', r.error); return stored; }
    const out = r.data.cls;
    for (let i = 0; i < out.length; i++) if (track.cls[i] === 2) out[i] = 2;
    return out;
  } catch (e) {
    console.error('effectiveClasses | exception, classes stockées utilisées | id=%s', sortie && /** @type {any} */ (sortie).id, e);
    return stored;
  }
}

/**
 * Vitesse (km/h) par segment sur une fenêtre glissante centrée de largeur W secondes : distance du chemin / durée.
 * Repli sur la vitesse instantanée si la fenêtre est de durée nulle. Pointeurs monotones : O(n).
 * @param {Float64Array} tt @param {Float64Array} cum @param {Float64Array} mid @param {Float64Array} inst
 * @param {number} W
 * @returns {Float64Array}
 */
function smooth(tt, cum, mid, inst, W) {
  const m = mid.length, n = tt.length;
  const out = new Float64Array(m);
  let lo = 0, hi = 1;
  for (let i = 0; i < m; i++) {
    while (lo + 1 <= i && tt[lo + 1] <= mid[i] - W / 2) lo++;
    if (hi < i + 1) hi = i + 1;
    while (hi < n - 1 && tt[hi] < mid[i] + W / 2) hi++;
    const T = tt[hi] - tt[lo];
    out[i] = T > 0 ? ((cum[hi] - cum[lo]) / T) * 3.6 : inst[i];
  }
  return out;
}

/**
 * Marque dans `flag` les plages de segments consécutifs où pred(v) est vrai pendant au moins minS secondes.
 * @param {Uint8Array} flag
 * @param {Float64Array} v
 * @param {(v:number)=>boolean} pred
 * @param {Float64Array} tt
 * @param {number} minS
 */
function markRuns(flag, v, pred, tt, minS) {
  const m = v.length;
  let i = 0;
  while (i < m) {
    if (!(Number.isFinite(v[i]) && pred(v[i]))) { i++; continue; }
    let j = i;
    while (j + 1 < m && Number.isFinite(v[j + 1]) && pred(v[j + 1])) j++;
    if (tt[j + 1] - tt[i] >= minS) for (let k = i; k <= j; k++) flag[k] = 1;
    i = j + 1;
  }
}

/**
 * R3 : vitesse moyenne élevée ET quasi constante (coefficient de variation faible) sur une fenêtre de W secondes.
 * Moyenne et variance pondérées par la durée, via sommes préfixes (O(n)). Fenêtre exigée couverte à >= 80 %.
 * @param {Uint8Array} flag
 * @param {Float64Array} v vitesses par segment (km/h)
 * @param {Float64Array} dt durées des segments
 * @param {Float64Array} mid milieux de segments (s)
 * @param {number} minKmh
 * @param {number} maxCv
 * @param {number} W
 */
function markLowVariance(flag, v, dt, mid, minKmh, maxCv, W) {
  const m = v.length;
  const P0 = new Float64Array(m + 1), P1 = new Float64Array(m + 1), P2 = new Float64Array(m + 1);
  for (let i = 0; i < m; i++) {
    const w = Number.isFinite(v[i]) && dt[i] > 0 ? dt[i] : 0;
    const x = w > 0 ? v[i] : 0;
    P0[i + 1] = P0[i] + w; P1[i + 1] = P1[i] + w * x; P2[i + 1] = P2[i] + w * x * x;
  }
  let a = 0, b = 0; // fenêtre de segments [a, b)
  for (let i = 0; i < m; i++) {
    while (a < i && mid[a] < mid[i] - W / 2) a++;
    if (b < i + 1) b = i + 1;
    while (b < m && mid[b] <= mid[i] + W / 2) b++;
    const T = P0[b] - P0[a];
    if (T < 0.8 * W) continue;
    const mean = (P1[b] - P1[a]) / T;
    if (mean < minKmh) continue;
    const variance = Math.max(0, (P2[b] - P2[a]) / T - mean * mean);
    if (Math.sqrt(variance) / mean < maxCv) flag[i] = 1;
  }
}

/**
 * Plages [s,e] (inclusives) de segments consécutifs à 1.
 * @param {Uint8Array} flag
 * @returns {{s:number,e:number}[]}
 */
function findRuns(flag) {
  /** @type {{s:number,e:number}[]} */
  const out = [];
  let i = 0;
  while (i < flag.length) {
    if (!flag[i]) { i++; continue; }
    let j = i;
    while (j + 1 < flag.length && flag[j + 1]) j++;
    out.push({ s: i, e: j });
    i = j + 1;
  }
  return out;
}
