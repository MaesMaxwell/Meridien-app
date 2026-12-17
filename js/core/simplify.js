// @ts-check
/**
 * simplify.js — simplification Douglas-Peucker en mètres (ARCHITECTURE §5, D20).
 *
 * Les points sont projetés localement (équirectangulaire centrée sur la latitude/longitude moyenne) ; la tolérance est
 * donc une vraie distance en mètres. Itératif (pile explicite) : pas de risque de dépassement de pile sur 100 000 points.
 * Les horodatages des points conservés sont conservés tels quels (on ne fait que retirer des points).
 *
 * Contraintes ajoutées par rapport à Douglas-Peucker pur (sinon le résultat serait mal interprété par discover.js) :
 *  - un segment conservé ne doit pas devenir un « trou » au sens de discover.isGapSegment : on force la coupure si
 *    la distance dépasse `maxInterpM`, ou si Δt > `maxGapS` avec distance > `gapMinDistM` (cas d'un marcheur lent
 *    ou d'une pause en ligne droite). Un segment d'origine déjà « trou » reste tel quel.
 *  - `simplifyClassed` ne supprime jamais une frontière de classe (humain/véhicule/trou) : chaque plage de classe
 *    constante est simplifiée séparément.
 *
 * Format Point : {lat:number, lon:number, t:number|null}.
 * Les points doivent avoir lat/lon finis (les parseurs écartent les points invalides) : sinon `ok:false`.
 */

const M_PER_DEG = 111320;

/**
 * @typedef {{lat:number, lon:number, t:number|null}} Point
 * @typedef {{maxInterpM:number, maxGapS:number, gapMinDistM:number}} GapLimits
 */

/**
 * Simplifie une polyligne.
 * @param {Point[]} points
 * @param {number} toleranceM >= 0 (0 = ne retire que les points strictement alignés/doublons)
 * @param {GapLimits|null} [limits] si fourni, empêche de créer des segments "trou" (voir en-tête)
 * @returns {{ok:true,error:null,data:Point[]}|{ok:false,error:string,data:null}}
 */
export function simplify(points, toleranceM, limits = null) {
  try {
    const r = run(points, toleranceM, limits);
    if (!r.ok) return r;
    return { ok: true, error: null, data: r.keep.map((i) => points[i]) };
  } catch (e) {
    return fail('simplify: ' + msg(e));
  }
}

/**
 * Simplifie une polyligne avec ses classes de segments, en préservant les frontières de classe.
 * @param {Point[]} points
 * @param {Uint8Array} cls longueur points.length-1
 * @param {number} toleranceM
 * @param {GapLimits|null} [limits]
 * @returns {{ok:true,error:null,data:{points:Point[], cls:Uint8Array}}|{ok:false,error:string,data:null}}
 */
export function simplifyClassed(points, cls, toleranceM, limits = null) {
  try {
    if (!Array.isArray(points)) return fail('simplifyClassed: points doit être un tableau');
    const n = points.length;
    if (n < 2) return { ok: true, error: null, data: { points: points.slice(), cls: new Uint8Array(0) } };
    if (!cls || cls.length !== n - 1) return fail(`simplifyClassed: cls de longueur ${cls ? cls.length : 'null'} au lieu de ${n - 1}`);
    /** @type {number[]} */
    const keep = [0];
    /** @type {number[]} */
    const outCls = [];
    // Plages de segments consécutifs de même classe : chacune est simplifiée séparément, ses extrémités sont conservées.
    let s = 0;
    while (s < n - 1) {
      let e = s;
      while (e + 1 < n - 1 && cls[e + 1] === cls[s]) e++;
      const r = run(points.slice(s, e + 2), toleranceM, limits);
      if (!r.ok) return r;
      for (let k = 1; k < r.keep.length; k++) { keep.push(s + r.keep[k]); outCls.push(cls[s]); }
      s = e + 1;
    }
    return { ok: true, error: null, data: { points: keep.map((i) => points[i]), cls: Uint8Array.from(outCls) } };
  } catch (e) {
    return fail('simplifyClassed: ' + msg(e));
  }
}

/**
 * Coeur Douglas-Peucker itératif. Renvoie les indices conservés (triés, incluant 0 et n-1).
 * @param {Point[]} points
 * @param {number} tol
 * @param {GapLimits|null} limits
 * @returns {{ok:true,keep:number[]}|{ok:false,error:string,data:null}}
 */
function run(points, tol, limits) {
  if (!Array.isArray(points)) return fail('simplify: points doit être un tableau');
  if (typeof tol !== 'number' || !Number.isFinite(tol) || tol < 0) return fail('simplify: tolérance >= 0 attendue');
  const n = points.length;
  if (n <= 2) return { ok: true, keep: points.map((_, i) => i) };
  // Projection locale centrée sur la moyenne (suffit largement pour des traces de quelques dizaines de km).
  let sLat = 0, sLon = 0;
  for (const p of points) {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return fail('simplify: point à coordonnées non finies');
    sLat += p.lat; sLon += p.lon;
  }
  const kx = M_PER_DEG * Math.cos(((sLat / n) * Math.PI) / 180);
  const lon0 = sLon / n;
  const x = new Float64Array(n), y = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = (points[i].lon - lon0) * kx; y[i] = points[i].lat * M_PER_DEG; }

  const marked = new Uint8Array(n);
  marked[0] = 1; marked[n - 1] = 1;
  /** @type {number[]} */
  const stack = [0, n - 1];
  while (stack.length) {
    const j = /** @type {number} */ (stack.pop());
    const i = /** @type {number} */ (stack.pop());
    if (j - i < 2) continue;
    let maxD = -1, idx = -1;
    for (let k = i + 1; k < j; k++) {
      const d = distToSeg(x[k], y[k], x[i], y[i], x[j], y[j]);
      if (d > maxD) { maxD = d; idx = k; }
    }
    let split = maxD > tol;
    if (!split && limits) {
      // Empêche de fabriquer un segment « trou » à partir de points qui n'en formaient pas.
      const dist = Math.hypot(x[j] - x[i], y[j] - y[i]);
      const ti = points[i].t, tj = points[j].t;
      const dt = ti !== null && tj !== null ? tj - ti : null;
      if (dist > limits.maxInterpM || (dt !== null && dt > limits.maxGapS && dist > limits.gapMinDistM)) split = true;
    }
    if (split) {
      marked[idx] = 1;
      stack.push(i, idx, idx, j);
    }
  }
  const keep = [];
  for (let i = 0; i < n; i++) if (marked[i]) keep.push(i);
  return { ok: true, keep };
}

/** Distance (m) d'un point à un segment. */
function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(ax + t * dx - px, ay + t * dy - py);
}

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }
