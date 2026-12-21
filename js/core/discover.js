// @ts-check
/**
 * discover.js — découverte (« dissipation du brouillard ») le long d'une trace (ARCHITECTURE §5).
 *
 * Entrées : Track (voir track-codec.js : lat/lon en micro-degrés Int32, t en secondes Int32 | null, cls par segment
 * 0 humain / 1 véhicule / 2 trou) et deux plans de bits {explored, glimpse} (bitplane.js).
 *
 * Règles :
 *  - segment humain (0)    -> plan `explored`, rayon radiusM ;
 *  - segment véhicule (1)  -> plan `glimpse`,  rayon glimpseHalfWidthM ;
 *  - segment trou (2)      -> seules les extrémités sont marquées (jamais la ligne droite entre elles) ;
 *  - tout segment plus long que maxInterpM, ou plus lent que maxGapS avec plus de gapMinDistM, est traité
 *    comme un trou même si cls dit autrement (perte GPS, tunnel, écran verrouillé).
 *
 * Test d'appartenance d'une cellule : distance(centre de cellule, segment) <= r_eff avec
 *   r_eff = max(r, cellM * sqrt(2)/2).
 * ÉCART ASSUMÉ au texte du plan (r nu) : sans ce plancher, une bande étroite (aperçu, r=10 m < cellM/2) pourrait ne
 * contenir AUCUN centre de cellule et disparaître ou devenir pointillée. Avec le plancher, toute cellule
 * traversée par le segment est marquée (la bande fait au moins une cellule de large). Pour r >= 17,7 m (cellM=25)
 * le comportement est identique au plan.
 * Les cellules contenant les extrémités d'un segment sont toujours marquées.
 *
 * GRILLE PAR BANDES (docs/SPEC_ZONE_SKI.md §1, K3) : si `grid.kind === 'bands'` (grid-bands.js), les plans sont des plans CREUX
 * (sparse-plane.js) et les cellules sont (cx, cy) avec cy = ligne globale (bande * rowStride + ligne locale). Les règles ci-dessus
 * sont inchangées (trou, plancher de rayon, extrémités toujours marquées, humanM, crochet onExplored) ; seule la géométrie change :
 *  - longueurs de segment : projection locale au cos de la latitude moyenne du segment (segmentLengthM) ;
 *  - un segment est rastérisé DANS CHAQUE BANDE que sa capsule (rayon r_eff) touche, dans le repère de cette bande, en ne
 *    marquant que les lignes de cette bande : la capsule franchit donc la frontière 45°/46° sans trou ni bord, même quand le
 *    segment est parallèle à la frontière à moins de r_eff ;
 *  - les extrémités ne sont marquées que dans la bande qui les contient ; les crochets reçoivent (cx, cy globale) ;
 *  - chaque cellule est marquée au plus une fois (une cellule appartient à une seule bande).
 * Les fonctions pour grille locale (grid.js + bitplane.js) sont strictement inchangées.
 *
 * Aucune fonction ne lève : les erreurs sont renvoyées en {ok:false,error,data:null}.
 */

import { set, get as getBit } from './bitplane.js';
import { set as sparseSet, get as sparseGet } from './sparse-plane.js';
import { toXY } from './grid.js';
import { BAND_COUNT, bandOf, segmentLengthM } from './grid-bands.js';

/**
 * @typedef {Object} Track
 * @property {Int32Array} lat micro-degrés
 * @property {Int32Array} lon micro-degrés
 * @property {Int32Array|null} t secondes depuis startTime (ou null si pas d'horodatage)
 * @property {Uint8Array} cls classe du segment i->i+1 : 0 humain, 1 véhicule, 2 trou
 */

/** Classes de segment. */
export const CLS = Object.freeze({ HUMAN: 0, VEHICLE: 1, GAP: 2 });

/**
 * Un segment de longueur distM et de durée dtS est-il un « trou » ?
 * @param {number} distM
 * @param {number|null} dtS null si pas d'horodatage
 * @param {{maxInterpM:number,maxGapS:number,gapMinDistM:number}} d section discovery de la config
 * @returns {boolean}
 */
export function isGapSegment(distM, dtS, d) {
  if (!Number.isFinite(distM)) return true;
  if (distM > d.maxInterpM) return true;
  return dtS !== null && Number.isFinite(dtS) && dtS > d.maxGapS && distM > d.gapMinDistM;
}

/**
 * Marque cls=2 sur les segments qui sont des trous (n'abaisse jamais un 2 existant). Renvoie un NOUVEAU tableau.
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid grille locale ou par bandes
 * @param {{lat:number,lon:number,t:number|null}[]} points
 * @param {Uint8Array} cls longueur points.length-1 (valeurs 0/1/2)
 * @param {{maxInterpM:number,maxGapS:number,gapMinDistM:number}} d
 * @returns {{ok:true,error:null,data:Uint8Array}|{ok:false,error:string,data:null}}
 */
export function applyGaps(grid, points, cls, d) {
  try {
    const n = Math.max(0, points.length - 1);
    const out = new Uint8Array(n);
    const bands = isBands(grid);
    for (let i = 0; i < n; i++) {
      let dist;
      if (bands) {
        dist = segmentLengthM(/** @type {any} */ (grid), points[i].lat, points[i].lon, points[i + 1].lat, points[i + 1].lon);
      } else {
        const a = toXY(grid, points[i].lat, points[i].lon);
        const b = toXY(grid, points[i + 1].lat, points[i + 1].lon);
        dist = Math.hypot(b.x - a.x, b.y - a.y);
      }
      const ta = points[i].t, tb = points[i + 1].t;
      const dt = ta !== null && tb !== null ? tb - ta : null;
      out[i] = (cls[i] === 2 || isGapSegment(dist, dt, d)) ? 2 : (cls[i] === 1 ? 1 : 0);
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('applyGaps: ' + msg(e));
  }
}

/**
 * Distance au carré entre un point et un segment (coordonnées métriques).
 * @param {number} px @param {number} py point
 * @param {number} ax @param {number} ay début du segment
 * @param {number} bx @param {number} by fin du segment
 * @returns {number}
 */
function dist2PointSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = ax + t * dx - px, ey = ay + t * dy - py;
  return ex * ex + ey * ey;
}

/** @param {any} g @returns {boolean} true pour une grille par bandes */
function isBands(g) { return !!g && g.kind === 'bands'; }

/**
 * Cœur géométrique commun (grille locale et bandes) : appelle mark(cx, cy) pour chaque cellule de [0,nxMax[ x [0,nyMax[ dont le
 * centre est à <= r du segment p->q (coordonnées métriques du repère de la grille ou de la bande). Parcours ligne par ligne, avec
 * rognage du segment à la bande [yc-r, yc+r] pour ne tester que les cellules proches (coût ~ aire de la capsule).
 * @param {{x:number,y:number}} p
 * @param {{x:number,y:number}} q
 * @param {number} r rayon effectif (m)
 * @param {number} cell côté de cellule (m)
 * @param {number} nxMax nombre de colonnes valides
 * @param {number} nyMax nombre de lignes valides
 * @param {(cx:number, cy:number) => void} mark
 */
function scanCapsule(p, q, r, cell, nxMax, nyMax, mark) {
  const r2 = r * r;
  const dx = q.x - p.x, dy = q.y - p.y;
  const yMin = Math.min(p.y, q.y), yMax = Math.max(p.y, q.y);
  const cy0 = Math.max(0, Math.floor((yMin - r) / cell));
  const cy1 = Math.min(nyMax - 1, Math.floor((yMax + r) / cell));
  for (let cy = cy0; cy <= cy1; cy++) {
    const yc = (cy + 0.5) * cell;
    // Portion du segment située dans la bande horizontale [yc-r, yc+r] : bornes x pour limiter les cellules testées.
    let ta, tb;
    if (dy === 0) {
      if (Math.abs(p.y - yc) > r) continue;
      ta = 0; tb = 1;
    } else {
      const t1 = (yc - r - p.y) / dy, t2 = (yc + r - p.y) / dy;
      ta = Math.max(0, Math.min(t1, t2));
      tb = Math.min(1, Math.max(t1, t2));
      if (ta > tb) continue;
    }
    const xa = p.x + ta * dx, xb = p.x + tb * dx;
    const cx0 = Math.max(0, Math.floor((Math.min(xa, xb) - r) / cell));
    const cx1 = Math.min(nxMax - 1, Math.floor((Math.max(xa, xb) + r) / cell));
    for (let cx = cx0; cx <= cx1; cx++) {
      const xc = (cx + 0.5) * cell;
      if (dist2PointSegment(xc, yc, p.x, p.y, q.x, q.y) <= r2) mark(cx, cy);
    }
  }
}

/**
 * Marque dans `plane` toutes les cellules dont le centre est à <= r_eff du segment p->q (voir en-tête).
 * Coordonnées en mètres projetés ({x,y}). Grille LOCALE (grid.js) et plan dense (bitplane.js) ; pour la grille par bandes,
 * voir rasterizeSegmentBands.
 * @param {import('./grid.js').Grid} grid
 * @param {{x:number,y:number}} p
 * @param {{x:number,y:number}} q
 * @param {number} radiusM
 * @param {import('./bitplane.js').Plane} plane
 * @param {((cx:number, cy:number) => void)=} onNew crochet facultatif, appelé une fois pour chaque cellule NOUVELLEMENT
 *   marquée par cet appel (pas pour une cellule déjà présente dans le plan). Absent : comportement inchangé.
 * @returns {number} nombre de cellules marquées (0 si entrée invalide)
 */
export function rasterizeSegment(grid, p, q, radiusM, plane, onNew) {
  // Arithmétique pure sur des nombres finis vérifiés ci-dessous : ne peut pas lever, donc pas de try/catch.
  {
    if (![p.x, p.y, q.x, q.y, radiusM].every(Number.isFinite)) return 0;
    const cell = grid.cellM;
    const r = Math.max(radiusM, cell * Math.SQRT1_2);
    let marked = 0;
    const mark = (/** @type {number} */ cx, /** @type {number} */ cy) => {
      if (cx >= 0 && cy >= 0 && cx < grid.nx && cy < grid.ny && !getBit(plane, cx, cy)) {
        set(plane, cx, cy); marked++;
        if (onNew) onNew(cx, cy);
      }
    };
    scanCapsule(p, q, r, cell, grid.nx, grid.ny, mark);
    // Garantie : les cellules des extrémités sont toujours marquées.
    mark(Math.floor(p.x / cell), Math.floor(p.y / cell));
    mark(Math.floor(q.x / cell), Math.floor(q.y / cell));
    return marked;
  }
}

/**
 * Équivalent de rasterizeSegment pour la grille PAR BANDES et un plan creux : marque toutes les cellules dont le centre est à
 * <= r_eff du segment A->B (A, B en degrés), bande par bande (voir en-tête). Les cellules des extrémités sont toujours marquées
 * (dans la bande qui les contient).
 * @param {import('./grid-bands.js').BandGrid} grid
 * @param {{lat:number,lon:number}} a
 * @param {{lat:number,lon:number}} b
 * @param {number} radiusM
 * @param {import('./sparse-plane.js').SparsePlane} plane
 * @param {((cx:number, cy:number) => void)=} onNew appelé pour chaque cellule nouvellement marquée, avec (cx, ligne GLOBALE)
 * @returns {number} nombre de cellules marquées (0 si entrée invalide ou hors monde)
 */
export function rasterizeSegmentBands(grid, a, b, radiusM, plane, onNew) {
  // Arithmétique pure sur des nombres vérifiés : ne peut pas lever.
  if (![a.lat, a.lon, b.lat, b.lon, radiusM].every(Number.isFinite)) return 0;
  const bandA = bandOf(a.lat), bandB = bandOf(b.lat);
  if (bandA < 0 || bandB < 0 || Math.abs(a.lon) > 180 || Math.abs(b.lon) > 180) return 0;
  const cell = grid.cellM;
  const r = Math.max(radiusM, cell * Math.SQRT1_2);
  // Bandes touchées par la capsule : de la bande du point le plus au sud (moins r) à celle du plus au nord (plus r).
  const dLat = r / grid.mPerDeg;
  const bLo = Math.max(0, bandOf(Math.max(-90, Math.min(a.lat, b.lat) - dLat)));
  const bHi = Math.min(BAND_COUNT - 1, Math.max(0, bandOf(Math.min(89.999999999, Math.max(a.lat, b.lat) + dLat))));
  let marked = 0;
  for (let band = bLo; band <= bHi; band++) {
    const kx = grid.kx[band], lat0 = band - 90, base = band * grid.rowStride;
    const p = { x: (a.lon + 180) * kx, y: (a.lat - lat0) * grid.mPerDeg };
    const q = { x: (b.lon + 180) * kx, y: (b.lat - lat0) * grid.mPerDeg };
    const ncols = grid.cols[band];
    const mark = (/** @type {number} */ cx, /** @type {number} */ cyl) => {
      const cy = base + cyl;
      if (!sparseGet(plane, cx, cy)) {
        sparseSet(plane, cx, cy); marked++;
        if (onNew) onNew(cx, cy);
      }
    };
    scanCapsule(p, q, r, cell, ncols, grid.rows, mark);
    // Garantie : les cellules des extrémités sont toujours marquées, dans leur propre bande seulement.
    const edge = (/** @type {{x:number,y:number}} */ pt) => {
      const cx = Math.min(ncols - 1, Math.floor(pt.x / cell)), cyl = Math.min(grid.rows - 1, Math.floor(pt.y / cell));
      if (cx >= 0 && cyl >= 0) mark(cx, cyl);
    };
    if (bandA === band) edge(p);
    if (bandB === band) edge(q);
  }
  return marked;
}

/**
 * Config à utiliser pour UNE sortie : celle fournie, sauf pour une « sortie photo » dérivée (Lot 3, core/photo-trace.js) qui porte son
 * propre rayon dévoilé (`radiusM`, marqueur `pseudoPhoto: true`) : une copie de la config dont seul `discovery.radiusM` change est alors
 * renvoyée. Le rayon des vraies traces (`discovery.radiusM`, 30 m) et la clé de grille ne changent JAMAIS ; `rasterizeTrack` n'est pas modifié.
 * Fonction totale : entrée invalide => config inchangée.
 * @template {{discovery:any}} C
 * @param {{pseudoPhoto?:boolean, radiusM?:number}|null|undefined} sortie
 * @param {C} cfg
 * @returns {C}
 */
export function sortieCfg(sortie, cfg) {
  if (sortie && sortie.pseudoPhoto === true && typeof sortie.radiusM === 'number' && Number.isFinite(sortie.radiusM) && sortie.radiusM > 0 && cfg && cfg.discovery) {
    return /** @type {C} */ ({ ...cfg, discovery: { ...cfg.discovery, radiusM: sortie.radiusM } });
  }
  return cfg;
}

/**
 * Dissipe une trace complète dans les plans.
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid grille locale (plans denses) ou par bandes (plans creux)
 * @param {Track} track
 * @param {{discovery:{radiusM:number,glimpseHalfWidthM:number,maxInterpM:number,maxGapS:number,gapMinDistM:number}}} cfg
 * @param {{explored:import('./bitplane.js').Plane|import('./sparse-plane.js').SparsePlane, glimpse:import('./bitplane.js').Plane|import('./sparse-plane.js').SparsePlane}} planes
 *   plans de la nature de la grille : denses pour grid.js, creux (sparse-plane.js) pour grid-bands.js
 * @param {{onExplored?:(cx:number, cy:number)=>void}=} hooks facultatif. Si fourni (même `{}`) :
 *   - `hooks.onExplored(cx,cy)` est appelé pour chaque cellule du plan EXPLORÉ nouvellement marquée par cette trace
 *     (jamais pour le plan aperçu, jamais pour une cellule déjà explorée) ;
 *   - `data.humanM` (mètres) est ajouté : somme des segments humains effectifs (hors véhicule et hors trous).
 *   Sans `hooks`, la sortie et le comportement sont strictement identiques à avant (aucun champ ajouté).
 *   Un crochet qui lève fait échouer l'appel ({ok:false}) : l'appelant doit fournir un crochet qui ne lève pas.
 * @returns {{ok:true,error:null,data:{segments:number,gaps:number,vehicleSegments:number,humanM?:number}}|{ok:false,error:string,data:null}}
 */
export function rasterizeTrack(grid, track, cfg, planes, hooks) {
  try {
    if (isBands(grid)) {
      return rasterizeTrackBands(/** @type {any} */ (grid), track, cfg, /** @type {any} */ (planes), hooks);
    }
    const onExp = hooks && typeof hooks.onExplored === 'function' ? hooks.onExplored : undefined;
    let humanM = 0;
    const n = track.lat.length;
    if (track.lon.length !== n) return fail('rasterizeTrack: lat et lon de longueurs différentes');
    if (track.t && track.t.length !== n) return fail('rasterizeTrack: t de longueur différente');
    const d = cfg.discovery;
    const xy = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) {
      const p = toXY(grid, track.lat[i] / 1e6, track.lon[i] / 1e6);
      xy[2 * i] = p.x; xy[2 * i + 1] = p.y;
    }
    // Classe effective de chaque segment (cls déclaré, durci par la règle de trou).
    const nseg = Math.max(0, n - 1);
    const eff = new Uint8Array(nseg);
    let gaps = 0, veh = 0;
    for (let i = 0; i < nseg; i++) {
      const dist = Math.hypot(xy[2 * i + 2] - xy[2 * i], xy[2 * i + 3] - xy[2 * i + 1]);
      const dt = track.t ? track.t[i + 1] - track.t[i] : null;
      const c = i < track.cls.length ? track.cls[i] : 0;
      eff[i] = (c === 2 || isGapSegment(dist, dt, d)) ? 2 : (c === 1 ? 1 : 0);
      if (eff[i] === 2) gaps++; else if (eff[i] === 1) veh++; else humanM += dist;
    }
    if (n === 1) {
      rasterizeSegment(grid, { x: xy[0], y: xy[1] }, { x: xy[0], y: xy[1] }, d.radiusM, planes.explored, onExp);
    }
    for (let i = 0; i < nseg; i++) {
      const p = { x: xy[2 * i], y: xy[2 * i + 1] }, q = { x: xy[2 * i + 2], y: xy[2 * i + 3] };
      if (eff[i] === 2) {
        // Trou : on ne marque que les extrémités, selon la classe du segment voisin non-trou le plus proche de ce côté.
        const before = i > 0 && eff[i - 1] !== 2 ? eff[i - 1] : 0;
        const after = i + 1 < nseg && eff[i + 1] !== 2 ? eff[i + 1] : 0;
        endpoint(grid, p, before, d, planes, onExp);
        endpoint(grid, q, after, d, planes, onExp);
      } else if (eff[i] === 1) {
        rasterizeSegment(grid, p, q, d.glimpseHalfWidthM, planes.glimpse);
      } else {
        rasterizeSegment(grid, p, q, d.radiusM, planes.explored, onExp);
      }
    }
    /** @type {{segments:number,gaps:number,vehicleSegments:number,humanM?:number}} */
    const data = { segments: nseg, gaps, vehicleSegments: veh };
    if (hooks) data.humanM = humanM; // champ ajouté seulement à la demande (sortie existante inchangée)
    return { ok: true, error: null, data };
  } catch (e) {
    return fail('rasterizeTrack: ' + msg(e));
  }
}

/**
 * Marque un point isolé (extrémité d'un trou) dans le plan correspondant à la classe voisine.
 * @param {import('./grid.js').Grid} grid
 * @param {{x:number,y:number}} p
 * @param {number} cls 0 ou 1
 * @param {{radiusM:number,glimpseHalfWidthM:number}} d
 * @param {{explored:import('./bitplane.js').Plane, glimpse:import('./bitplane.js').Plane}} planes
 * @param {((cx:number, cy:number) => void)=} onExp crochet des cellules explorées nouvelles
 */
function endpoint(grid, p, cls, d, planes, onExp) {
  if (cls === 1) rasterizeSegment(grid, p, p, d.glimpseHalfWidthM, planes.glimpse);
  else rasterizeSegment(grid, p, p, d.radiusM, planes.explored, onExp);
}

/**
 * rasterizeTrack pour la grille par bandes (mêmes règles, voir l'en-tête du module). Appelée par rasterizeTrack.
 * @param {import('./grid-bands.js').BandGrid} grid
 * @param {Track} track
 * @param {{discovery:{radiusM:number,glimpseHalfWidthM:number,maxInterpM:number,maxGapS:number,gapMinDistM:number}}} cfg
 * @param {{explored:import('./sparse-plane.js').SparsePlane, glimpse:import('./sparse-plane.js').SparsePlane}} planes
 * @param {{onExplored?:(cx:number, cy:number)=>void}=} hooks
 * @returns {{ok:true,error:null,data:{segments:number,gaps:number,vehicleSegments:number,humanM?:number}}|{ok:false,error:string,data:null}}
 */
function rasterizeTrackBands(grid, track, cfg, planes, hooks) {
  try {
    const onExp = hooks && typeof hooks.onExplored === 'function' ? hooks.onExplored : undefined;
    let humanM = 0;
    const n = track.lat.length;
    if (track.lon.length !== n) return fail('rasterizeTrack: lat et lon de longueurs différentes');
    if (track.t && track.t.length !== n) return fail('rasterizeTrack: t de longueur différente');
    if (!planes || planes.explored?.kind !== 'sparse' || planes.glimpse?.kind !== 'sparse') return fail('rasterizeTrack: plans creux attendus avec une grille par bandes');
    const d = cfg.discovery;
    const lat = new Float64Array(n), lon = new Float64Array(n);
    for (let i = 0; i < n; i++) { lat[i] = track.lat[i] / 1e6; lon[i] = track.lon[i] / 1e6; }
    // Classe effective de chaque segment (cls déclaré, durci par la règle de trou) — même règle que la grille locale.
    const nseg = Math.max(0, n - 1);
    const eff = new Uint8Array(nseg);
    let gaps = 0, veh = 0;
    for (let i = 0; i < nseg; i++) {
      const dist = segmentLengthM(grid, lat[i], lon[i], lat[i + 1], lon[i + 1]);
      const dt = track.t ? track.t[i + 1] - track.t[i] : null;
      const c = i < track.cls.length ? track.cls[i] : 0;
      eff[i] = (c === 2 || isGapSegment(dist, dt, d)) ? 2 : (c === 1 ? 1 : 0);
      if (eff[i] === 2) gaps++; else if (eff[i] === 1) veh++; else humanM += dist;
    }
    if (n === 1) {
      const pt = { lat: lat[0], lon: lon[0] };
      rasterizeSegmentBands(grid, pt, pt, d.radiusM, planes.explored, onExp);
    }
    for (let i = 0; i < nseg; i++) {
      const p = { lat: lat[i], lon: lon[i] }, q = { lat: lat[i + 1], lon: lon[i + 1] };
      if (eff[i] === 2) {
        // Trou : extrémités seulement, selon la classe du segment voisin non-trou le plus proche de ce côté.
        const before = i > 0 && eff[i - 1] !== 2 ? eff[i - 1] : 0;
        const after = i + 1 < nseg && eff[i + 1] !== 2 ? eff[i + 1] : 0;
        for (const [pt, cls] of /** @type {[{lat:number,lon:number},number][]} */ ([[p, before], [q, after]])) {
          if (cls === 1) rasterizeSegmentBands(grid, pt, pt, d.glimpseHalfWidthM, planes.glimpse);
          else rasterizeSegmentBands(grid, pt, pt, d.radiusM, planes.explored, onExp);
        }
      } else if (eff[i] === 1) {
        rasterizeSegmentBands(grid, p, q, d.glimpseHalfWidthM, planes.glimpse);
      } else {
        rasterizeSegmentBands(grid, p, q, d.radiusM, planes.explored, onExp);
      }
    }
    /** @type {{segments:number,gaps:number,vehicleSegments:number,humanM?:number}} */
    const data = { segments: nseg, gaps, vehicleSegments: veh };
    if (hooks) data.humanM = humanM; // champ ajouté seulement à la demande (comme pour la grille locale)
    return { ok: true, error: null, data };
  } catch (e) {
    return fail('rasterizeTrack: ' + msg(e));
  }
}

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }
