// @ts-check
/**
 * lines-data.js — outils GÉNÉRIQUES sur des lignes (docs/SPEC_DOMAINE_SKI.md §5, étape D3) : projection plane locale, échantillonnage
 * en stations, index spatial par seaux, union d'intervalles. Cœur pur : aucun DOM, aucun réseau, aucune dépendance de projet.
 * Réutilisé tel quel par les itinéraires (Lot B, routes-data.js) : rien ici ne parle de ski.
 *
 * Contrat : toute fonction publique qui peut échouer renvoie {ok, error, data} et ne lève jamais ; les fonctions « totales »
 * (distances, requêtes) renvoient toujours une valeur typée.
 *
 * Vocabulaire :
 *   - projection : plan local équirectangulaire centré sur (lat0, lon0), en mètres (x vers l'est, y vers le nord) ;
 *   - station    : point d'échantillonnage d'une ligne, tous les `stepM` mètres depuis son début (+ sa fin) ;
 *   - LineSet    : ensemble de lignes (une ligne = une ou plusieurs parties disjointes, numérotation de stations continue d'une
 *                  partie à la suivante) avec index spatial (seaux de 200 m) ;
 *   - intervalle : [a, b] de numéros de stations ENTIERS, bornes comprises.
 */

/** Mètres par degré de latitude (même constante que ski.js / vehicle.js). */
const M_PER_DEG = 111320;
/** Taille des seaux de l'index spatial (m) [D, spec §5]. */
export const BUCKET_M = 200;

/** @template T @typedef {{ok:true,error:null,data:T}|{ok:false,error:string,data:null}} Result */
const fail = (/** @type {string} */ error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
const okr = (/** @type {any} */ data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });
/** @param {unknown} e */
const emsg = (e) => (e instanceof Error ? e.message : String(e));

/**
 * @typedef {{lat0:number, lon0:number, kx:number, ky:number}} Projection
 */

/**
 * Projection plane locale centrée sur (lat0, lon0).
 * @param {number} lat0 @param {number} lon0 degrés
 * @returns {Result<Projection>}
 */
export function makeProjection(lat0, lon0) {
  if (!Number.isFinite(lat0) || !Number.isFinite(lon0) || Math.abs(lat0) > 89 || Math.abs(lon0) > 180) return fail('makeProjection: centre invalide');
  return okr({ lat0, lon0, kx: M_PER_DEG * Math.cos((lat0 * Math.PI) / 180), ky: M_PER_DEG });
}

/**
 * Distance (m) du point (px, py) au segment [(ax, ay), (bx, by)] et abscisse réduite u (0..1) du pied de la perpendiculaire.
 * Fonction totale ; segment dégénéré => distance au point, u = 0. `out` (facultatif) reçoit u pour éviter une allocation.
 * @param {number} px @param {number} py @param {number} ax @param {number} ay @param {number} bx @param {number} by
 * @param {{u:number}} [out]
 * @returns {number}
 */
export function distToSegment(px, py, ax, ay, bx, by, out) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let u = 0;
  if (l2 > 1e-12) { u = ((px - ax) * dx + (py - ay) * dy) / l2; u = u < 0 ? 0 : u > 1 ? 1 : u; }
  if (out) out.u = u;
  return Math.hypot(px - (ax + u * dx), py - (ay + u * dy));
}

/**
 * Distance (m) du point à une polyligne projetée (tableaux x, y). Moins de 2 points : distance au point seul ; vide : Infinity.
 * @param {ArrayLike<number>} xs @param {ArrayLike<number>} ys @param {number} px @param {number} py
 * @returns {number}
 */
export function distToPolyline(xs, ys, px, py) {
  const n = xs.length;
  if (n === 0) return Infinity;
  if (n === 1) return Math.hypot(px - xs[0], py - ys[0]);
  let best = Infinity;
  for (let i = 0; i + 1 < n; i++) {
    const d = distToSegment(px, py, xs[i], ys[i], xs[i + 1], ys[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Projette une liste de points [lat, lon].
 * @param {number[][]} pts @param {Projection} proj
 * @returns {{x:Float64Array, y:Float64Array}}
 */
export function projectPoints(pts, proj) {
  const x = new Float64Array(pts.length), y = new Float64Array(pts.length);
  for (let i = 0; i < pts.length; i++) { x[i] = (pts[i][1] - proj.lon0) * proj.kx; y[i] = (pts[i][0] - proj.lat0) * proj.ky; }
  return { x, y };
}

/**
 * Échantillonne UNE polyligne projetée en stations : une station au début, puis tous les `stepM` mètres le long de la ligne (écart
 * exact `stepM`, sauf le dernier), et une station à la fin si le reste dépasse 1 m. Une ligne de moins de 1 m donne 2 stations
 * confondues (jamais moins de 2). Le résultat est déterministe.
 * @param {ArrayLike<number>} xs @param {ArrayLike<number>} ys points projetés (au moins 1)
 * @param {number} stepM pas (> 0)
 * @returns {Result<{x:number[], y:number[], lenM:number}>}
 */
export function sampleStations(xs, ys, stepM) {
  try {
    const n = xs.length;
    if (n < 1 || ys.length !== n) return fail('sampleStations: au moins un point (x et y de même longueur) attendu');
    if (!(stepM > 0) || !Number.isFinite(stepM)) return fail('sampleStations: pas invalide');
    /** @type {number[]} */ const ox = [xs[0]], oy = [ys[0]];
    let walked = 0;          // longueur parcourue jusqu'au début du segment courant
    let nextAt = stepM;      // abscisse de la prochaine station
    for (let i = 0; i + 1 < n; i++) {
      const dx = xs[i + 1] - xs[i], dy = ys[i + 1] - ys[i];
      const L = Math.hypot(dx, dy);
      if (L <= 0) continue;
      while (nextAt <= walked + L + 1e-9) {
        const u = Math.min(1, (nextAt - walked) / L);
        ox.push(xs[i] + u * dx); oy.push(ys[i] + u * dy);
        nextAt += stepM;
      }
      walked += L;
    }
    const lastAt = nextAt - stepM; // abscisse de la dernière station posée
    if (walked - lastAt >= 1 || ox.length < 2) { ox.push(xs[n - 1]); oy.push(ys[n - 1]); }
    return okr({ x: ox, y: oy, lenM: walked });
  } catch (e) {
    console.error('lines-data | sampleStations | %s', emsg(e));
    return fail('sampleStations: ' + emsg(e));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Index spatial par seaux
// ---------------------------------------------------------------------------------------------------------------------

/**
 * @typedef {{cell:number, map:Map<number, number[]>}} BucketIndex
 */

/** Clé de seau : unique tant que |iy| < 50 000 (un domaine tient largement). */
const bkey = (/** @type {number} */ ix, /** @type {number} */ iy) => ix * 100003 + iy;

/**
 * Index de points : seaux de `cell` mètres, contenant les NUMÉROS des points.
 * @param {ArrayLike<number>} xs @param {ArrayLike<number>} ys @param {number} [cell]
 * @returns {Result<BucketIndex>}
 */
export function buildPointIndex(xs, ys, cell = BUCKET_M) {
  try {
    if (xs.length !== ys.length) return fail('buildPointIndex: x et y de longueurs différentes');
    if (!(cell > 0)) return fail('buildPointIndex: taille de seau invalide');
    /** @type {Map<number, number[]>} */ const map = new Map();
    for (let i = 0; i < xs.length; i++) {
      if (!Number.isFinite(xs[i]) || !Number.isFinite(ys[i])) continue; // point non fini : jamais indexé
      const k = bkey(Math.floor(xs[i] / cell), Math.floor(ys[i] / cell));
      const a = map.get(k);
      if (a) a.push(i); else map.set(k, [i]);
    }
    return okr({ cell, map });
  } catch (e) {
    console.error('lines-data | buildPointIndex | %s', emsg(e));
    return fail('buildPointIndex: ' + emsg(e));
  }
}

/**
 * Numéros des points de l'index dans les seaux qui couvrent le carré [x-r, x+r] x [y-r, y+r] (superset du disque : l'appelant
 * filtre par la distance exacte). Fonction totale.
 * @param {BucketIndex} idx @param {number} x @param {number} y @param {number} r
 * @param {(i:number)=>void} cb
 */
export function forEachNear(idx, x, y, r, cb) {
  const c = idx.cell;
  const x0 = Math.floor((x - r) / c), x1 = Math.floor((x + r) / c), y0 = Math.floor((y - r) / c), y1 = Math.floor((y + r) / c);
  for (let ix = x0; ix <= x1; ix++) {
    for (let iy = y0; iy <= y1; iy++) {
      const a = idx.map.get(bkey(ix, iy));
      if (a) for (let k = 0; k < a.length; k++) cb(a[k]);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Ensemble de lignes
// ---------------------------------------------------------------------------------------------------------------------

/**
 * @typedef {Object} LineSet
 * @property {Projection} proj
 * @property {number} stepM
 * @property {number} nLines
 * @property {Int32Array} first        numéro (global) de la première station de chaque ligne, longueur nLines + 1
 * @property {Float64Array} x           stations projetées (global)
 * @property {Float64Array} y
 * @property {Int32Array} lineOf        ligne de chaque station
 * @property {Uint8Array} brk           brk[g] = 1 si la station g est la dernière de sa PARTIE (pas de segment g -> g+1)
 * @property {Float64Array} lenM        longueur (m) de chaque ligne
 * @property {BucketIndex} index
 * @property {Float64Array} _best       tampons de requête (réutilisés)
 * @property {Float64Array} _pos
 * @property {Int32Array} _stamp
 * @property {{epoch:number}} _st
 */

/**
 * Construit un ensemble de lignes échantillonnées avec index spatial.
 * @param {{parts:number[][][]}[]} lines chaque ligne = liste de parties, chaque partie = points [lat, lon] (au moins 1)
 * @param {Projection} proj @param {number} stepM pas des stations (m)
 * @param {number} [cell] taille des seaux (m)
 * @returns {Result<LineSet>}
 */
export function buildLineSet(lines, proj, stepM, cell = BUCKET_M) {
  try {
    if (!Array.isArray(lines)) return fail('buildLineSet: lines doit être un tableau');
    const nL = lines.length;
    /** @type {number[]} */ const gx = [], gy = [], lineOfA = [], brkA = [];
    const first = new Int32Array(nL + 1), lenM = new Float64Array(nL);
    for (let L = 0; L < nL; L++) {
      first[L] = gx.length;
      const parts = lines[L] && lines[L].parts;
      if (!Array.isArray(parts) || parts.length === 0) return fail(`buildLineSet: ligne ${L} sans partie`);
      let total = 0;
      for (let p = 0; p < parts.length; p++) {
        const pr = projectPoints(parts[p], proj);
        const st = sampleStations(pr.x, pr.y, stepM);
        if (!st.ok) return fail(`buildLineSet: ligne ${L} partie ${p} : ${st.error}`);
        total += st.data.lenM;
        for (let i = 0; i < st.data.x.length; i++) { gx.push(st.data.x[i]); gy.push(st.data.y[i]); lineOfA.push(L); brkA.push(i === st.data.x.length - 1 ? 1 : 0); }
      }
      lenM[L] = total;
    }
    first[nL] = gx.length;
    const x = Float64Array.from(gx), y = Float64Array.from(gy);
    const ix = buildPointIndex(x, y, cell);
    if (!ix.ok) return fail('buildLineSet: ' + ix.error);
    return okr({
      proj, stepM, nLines: nL, first, x, y, lineOf: Int32Array.from(lineOfA), brk: Uint8Array.from(brkA), lenM, index: ix.data,
      _best: new Float64Array(nL), _pos: new Float64Array(nL), _stamp: new Int32Array(nL), _st: { epoch: 0 },
    });
  } catch (e) {
    console.error('lines-data | buildLineSet | %s', emsg(e));
    return fail('buildLineSet: ' + emsg(e));
  }
}

/** Nombre de stations de la ligne `L`. @param {LineSet} ls @param {number} L @returns {number} */
export function stationCount(ls, L) { return ls.first[L + 1] - ls.first[L]; }

/**
 * Pour chaque ligne passant à moins de `r` mètres du point (x, y) : distance minimale et position (numéro de station fractionnaire
 * LOCAL à la ligne : k + u pour un point qui se projette à la fraction u du segment k -> k+1). La distance est mesurée au SEGMENT
 * entre stations consécutives (pas à la station la plus proche : à 41 m de la ligne le point reste dans une tolérance de 42 m
 * quelle que soit sa position entre deux stations). Fonction totale ; ne conserve aucun état entre deux appels.
 * @param {LineSet} ls @param {number} x @param {number} y @param {number} r
 * @returns {{line:number, dist:number, pos:number}[]}
 */
export function queryLines(ls, x, y, r) {
  /** @type {{line:number, dist:number, pos:number}[]} */
  const out = [];
  const st = ls._st;
  st.epoch++;
  if (st.epoch > 2e9) { ls._stamp.fill(0); st.epoch = 1; }
  const ep = st.epoch;
  const u = { u: 0 };
  // Segment g1 -> g2 (stations consécutives d'une même partie) de la ligne L, dont g1 porte le numéro local `local`.
  const seg = (/** @type {number} */ g1, /** @type {number} */ g2, /** @type {number} */ L, /** @type {number} */ local) => {
    const d = distToSegment(x, y, ls.x[g1], ls.y[g1], ls.x[g2], ls.y[g2], u);
    if (d > r) return;
    if (ls._stamp[L] !== ep) { ls._stamp[L] = ep; ls._best[L] = d; ls._pos[L] = local + u.u; out.push({ line: L, dist: d, pos: 0 }); }
    else if (d < ls._best[L]) { ls._best[L] = d; ls._pos[L] = local + u.u; }
  };
  // Rayon de recherche r + stepM : un segment (g, g+1) à <= r du point a son début g à <= r + stepM du point (écart <= stepM le long du
  // segment), donc chaque segment utile est évalué UNE fois, depuis son début.
  forEachNear(ls.index, x, y, r + ls.stepM, (g) => {
    const L = ls.lineOf[g], k = g - ls.first[L];
    if (g + 1 < ls.x.length && !ls.brk[g] && ls.lineOf[g + 1] === L) seg(g, g + 1, L, k);
  });
  for (let i = 0; i < out.length; i++) { out[i].dist = ls._best[out[i].line]; out[i].pos = ls._pos[out[i].line]; }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Union d'intervalles
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Union d'intervalles d'ENTIERS [a, b] (bornes comprises). Fusionne les intervalles qui se chevauchent ou qui se touchent
 * (b + 1 >= a suivant), quel que soit l'ordre d'entrée. Résultat trié, sans chevauchement, nouveaux tableaux (l'entrée n'est pas modifiée).
 * Un élément mal formé (non entier, a > b, non fini) fait échouer l'appel : jamais d'intervalle ignoré en silence.
 * @param {number[][]} list
 * @returns {Result<number[][]>}
 */
export function unionIntervals(list) {
  try {
    if (!Array.isArray(list)) return fail('unionIntervals: liste attendue');
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!Array.isArray(e) || e.length !== 2 || !Number.isInteger(e[0]) || !Number.isInteger(e[1]) || e[0] > e[1]) return fail(`unionIntervals: intervalle ${i} invalide (entiers [a, b] avec a <= b attendus)`);
    }
    const s = list.map((e) => [e[0], e[1]]).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    /** @type {number[][]} */ const out = [];
    for (const e of s) {
      const last = out.length ? out[out.length - 1] : null;
      if (last && e[0] <= last[1] + 1) { if (e[1] > last[1]) last[1] = e[1]; } else out.push(e);
    }
    return okr(out);
  } catch (e) {
    console.error('lines-data | unionIntervals | %s', emsg(e));
    return fail('unionIntervals: ' + emsg(e));
  }
}

/**
 * Nombre de stations couvertes par une liste d'intervalles DÉJÀ fusionnée (sortie de `unionIntervals`). Fonction totale.
 * @param {number[][]} merged
 * @returns {number}
 */
export function intervalsCount(merged) {
  let n = 0;
  if (!Array.isArray(merged)) return 0;
  for (const e of merged) if (Array.isArray(e) && Number.isFinite(e[0]) && Number.isFinite(e[1]) && e[1] >= e[0]) n += e[1] - e[0] + 1;
  return n;
}
