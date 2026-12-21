// @ts-check
/**
 * ski.js — règle de classement des sorties de SKI (docs/SPEC_ZONE_SKI.md §3). Cœur pur : aucun DOM, aucun réseau.
 *
 * Pour une sortie dont le type d'activité est un type de ski (activity-types.js `isSkiType`), les vitesses « véhicule » de
 * vehicle.js ne s'appliquent PAS (une descente à 60 km/h est de l'exploration). À la place, trois cas :
 *   - REMONTÉE MÉCANIQUE : plage de segments quasi rectiligne (tous les points à <= ski.liftStraightM de la corde de la plage),
 *     à vitesse lissée comprise entre ski.liftMinKmh et ski.liftMaxKmh, de vitesse régulière (coefficient de variation
 *     <= ski.liftMaxCv) pendant au moins ski.liftMinS secondes  => classe 1 (aperçu, « vu depuis un véhicule ») ;
 *   - vitesse lissée > ski.maxKmh (voiture, train, avion...)  => classe 1 (véhicule : même classe stockée que l'aperçu) ;
 *   - tout le reste (descentes, fond, montée à pied ou en peaux, pauses)  => classe 0 (exploré), quelle que soit la vitesse.
 * Les classes sont 0 / 1 seulement ; les trous (2) sont posés ailleurs (discover.applyGaps) et jamais par ce module.
 * Sans horodatage complet, la vitesse est inconnue : tout est exploré (`timed:false`).
 * Limite connue : une marche très régulière en ligne droite entre liftMinKmh et liftMaxKmh pendant liftMinS ressemble à une
 * remontée (corrigeable par modeOverride). Les seuils sont à calibrer sur de vraies traces.
 *
 * Fonctionne indifféremment sur la trace brute (import) et sur la trace simplifiée stockée (rejeu) : les vitesses sont des
 * distances / durées entre points conservés, la rectitude est mesurée sur les points conservés.
 */

import { haversineM } from './geo.js';

/**
 * @typedef {{maxKmh:number,liftMinKmh:number,liftMaxKmh:number,liftMinS:number,liftStraightM:number,liftMaxCv:number,smoothWindowS:number}} SkiCfg
 * @typedef {{cls:Uint8Array, modeAuto:'humain'|'mixte'|'vehicule', vehicleShare:number, timed:boolean}} SkiClassification
 */

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Classe les segments d'une sortie de ski.
 * @param {{lat:number,lon:number,t:number|null}[]} points
 * @param {{ski:SkiCfg, vehicle?:{vehicleShare:number}}} cfg config validée (sections `ski`, et `vehicle.vehicleShare` pour le mode global)
 * @returns {{ok:true,error:null,data:SkiClassification}|{ok:false,error:string,data:null}}
 */
export function skiClasses(points, cfg) {
  try {
    if (!Array.isArray(points)) return fail('skiClasses: points doit être un tableau');
    const c = cfg && cfg.ski;
    if (!c) return fail('skiClasses: config.ski absente');
    const n = points.length;
    const m = Math.max(0, n - 1);
    const timed = n >= 2 && points.every((p) => p.t !== null && Number.isFinite(p.t));
    if (!timed) return { ok: true, error: null, data: { cls: new Uint8Array(m), modeAuto: 'humain', vehicleShare: 0, timed: false } };

    // Temps croissants (on écrase les reculs d'horloge), distances cumulées, milieux et vitesses instantanées.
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
    const v = smooth(tt, cum, mid, inst, c.smoothWindowS);

    const cls = new Uint8Array(m);
    // 1. Véhicule : vitesse lissée au-delà du plafond.
    for (let i = 0; i < m; i++) if (Number.isFinite(v[i]) && v[i] > c.maxKmh) cls[i] = 1;
    // 2. Remontées mécaniques.
    markLifts(cls, points, tt, dt, v, c);

    // Mode global (même convention que vehicle.classify : part mesurée en durée).
    let tot = 0, veh = 0, nVeh = 0;
    for (let i = 0; i < m; i++) { tot += dt[i]; if (cls[i]) { veh += dt[i]; nVeh++; } }
    const share = tot > 0 ? veh / tot : (m > 0 ? nVeh / m : 0);
    const limit = cfg.vehicle ? cfg.vehicle.vehicleShare : 0.8;
    const modeAuto = nVeh === 0 ? 'humain' : share > limit ? 'vehicule' : 'mixte';
    return { ok: true, error: null, data: { cls, modeAuto, vehicleShare: share, timed: true } };
  } catch (e) {
    return fail('skiClasses: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Cherche les plages de remontée et les marque à 1 dans `cls`. Balayage glouton : une plage démarre au premier segment dont la
 * vitesse est dans la plage, s'étend tant que la vitesse reste dans la plage, que les points restent à <= liftStraightM de la
 * corde, et (dès que la plage dure au moins une fenêtre de lissage) que le coefficient de variation reste <= liftMaxCv.
 * La plage n'est retenue que si elle dure >= liftMinS. Coût O(L²) par plage (L = nombre de segments, petit en pratique).
 * @param {Uint8Array} cls @param {{lat:number,lon:number}[]} pts @param {Float64Array} tt @param {Float64Array} dt
 * @param {Float64Array} v vitesses lissées (km/h) @param {SkiCfg} c
 */
function markLifts(cls, pts, tt, dt, v, c) {
  const m = v.length;
  const inRange = (/** @type {number} */ x) => Number.isFinite(x) && x >= c.liftMinKmh && x <= c.liftMaxKmh;
  let a = 0;
  while (a < m) {
    if (!inRange(v[a]) || dt[a] <= 0) { a++; continue; }
    let b = a;
    let sw = dt[a], s1 = dt[a] * v[a], s2 = dt[a] * v[a] * v[a]; // sommes pondérées par la durée (moyenne, variance)
    while (b + 1 < m && inRange(v[b + 1]) && dt[b + 1] > 0) {
      const k = b + 1;
      const nw = sw + dt[k], n1 = s1 + dt[k] * v[k], n2 = s2 + dt[k] * v[k] * v[k];
      if (tt[k + 1] - tt[a] >= c.smoothWindowS) {
        const mean = n1 / nw;
        const sd = Math.sqrt(Math.max(0, n2 / nw - mean * mean));
        if (mean <= 0 || sd / mean > c.liftMaxCv) break;
      }
      if (maxDeviationM(pts, a, k + 1) > c.liftStraightM) break;
      sw = nw; s1 = n1; s2 = n2; b = k;
    }
    if (tt[b + 1] - tt[a] >= c.liftMinS) for (let i = a; i <= b; i++) cls[i] = 1;
    a = b + 1;
  }
}

/**
 * Écart maximal (m) des points i0..i1 à la corde i0 -> i1, en projection plane locale centrée sur le point i0.
 * @param {{lat:number,lon:number}[]} pts @param {number} i0 @param {number} i1 indices de points (i1 > i0)
 * @returns {number}
 */
function maxDeviationM(pts, i0, i1) {
  const lat0 = pts[i0].lat, lon0 = pts[i0].lon;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180), ky = 111320;
  const bx = (pts[i1].lon - lon0) * kx, by = (pts[i1].lat - lat0) * ky;
  const len = Math.hypot(bx, by);
  let worst = 0;
  for (let i = i0 + 1; i < i1; i++) {
    const px = (pts[i].lon - lon0) * kx, py = (pts[i].lat - lat0) * ky;
    // Distance au segment (pas à la droite : un aller-retour doit compter comme un écart).
    const d = len < 1e-9 ? Math.hypot(px, py) : (() => {
      const u = Math.max(0, Math.min(1, (px * bx + py * by) / (len * len)));
      return Math.hypot(px - u * bx, py - u * by);
    })();
    if (d > worst) worst = d;
  }
  return worst;
}

/**
 * Vitesse (km/h) par segment sur une fenêtre glissante centrée de W secondes (distance du chemin / durée) ; repli sur la
 * vitesse instantanée si la fenêtre est de durée nulle. Même principe que vehicle.js (recopié : pas de dépendance circulaire).
 * @param {Float64Array} tt @param {Float64Array} cum @param {Float64Array} mid @param {Float64Array} inst @param {number} W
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
