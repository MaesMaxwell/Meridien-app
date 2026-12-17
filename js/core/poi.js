// @ts-check
/**
 * poi.js — points d'intérêt découverts (ARCHITECTURE §5, §7).
 *
 * FORMAT poi.json : [{id:'n123'|'w456', name, cat, zone (indice de zone), pts:[[lat,lon], ...]}]
 *   pts = 1 point (POI ponctuel) ou jusqu'à 8 points d'ancrage (surface : centroïde + points du contour).
 * Règle (décision « validation au CENTRE ») : un POI est DÉCOUVERT si son point CENTRAL `pts[0]` (le point où l'icône est posée :
 * le point lui-même, ou le centroïde d'une surface) tombe dans une cellule explorée, ou à moins de `poiRadiusM` (42 m ≈ rayon de
 * dégagement du brouillard 30 m + une demi-cellule 12,5 m) d'une cellule explorée (distance au centre de cellule). Seul le plan
 * `explored` compte, pas l'aperçu. Les autres points d'ancrage (contour des surfaces) ne servent PLUS à valider : ils restent
 * dans poi.json (format inchangé) mais sont ignorés par la découverte et les repères « ? ».
 * Les repères « ? » (hintPois) se réfèrent au même point `pts[0]` que la validation.
 *
 * Les fonctions ne lèvent jamais : {ok,error,data}.
 */

import { get } from './bitplane.js';
import { toXY } from './grid.js';
import { get as sparseGet, forEachSet } from './sparse-plane.js';
import { isBandGrid, bandOf, cellOf as bandCellOf, unpackBlockKey } from './grid-bands.js';

/**
 * Grille PAR BANDES (K5) : les trois fonctions de découverte acceptent `grid.kind === 'bands'` avec un plan creux. Les cellules
 * voisines sont cherchées dans chaque bande que le rayon touche (une cellule d'une bande voisine proche de la frontière compte).
 * Résultat identique à la grille locale à la précision d'une cellule.
 */

/**
 * Plus petite distance (m) entre un point et le centre d'une cellule à 1 d'un plan creux, dans un rayon donné.
 * 0 si la cellule du point est à 1. Interrompt la recherche dès qu'une distance <= stopM est trouvée.
 * @param {import('./grid-bands.js').BandGrid} grid
 * @param {import('./sparse-plane.js').SparsePlane} plane
 * @param {number} lat @param {number} lon @param {number} radiusM @param {number} stopM
 * @returns {number} Infinity si rien dans le rayon exploré
 */
function scanBands(grid, plane, lat, lon, radiusM, stopM) {
  const c0 = bandCellOf(grid, lat, lon);
  if (!c0.ok) return Infinity;
  if (sparseGet(plane, c0.cx, c0.cy)) return 0;
  const cell = grid.cellM;
  const span = Math.ceil(radiusM / cell) + 1;
  const dLat = (radiusM + 2 * cell) / grid.mPerDeg;
  const bLo = Math.max(0, bandOf(Math.max(-90, lat - dLat))), bHi = Math.min(179, Math.max(0, bandOf(Math.min(89.999999, lat + dLat))));
  const stop2 = stopM * stopM;
  let best = Infinity;
  for (let band = bLo; band <= bHi; band++) {
    const x = (lon + 180) * grid.kx[band], y = (lat - (band - 90)) * grid.mPerDeg;
    const cxc = Math.floor(x / cell), cyc = Math.floor(y / cell);
    const base = band * grid.rowStride, ncols = grid.cols[band];
    const r0 = Math.max(0, cyc - span), r1 = Math.min(grid.rows - 1, cyc + span);
    const k0 = Math.max(0, cxc - span), k1 = Math.min(ncols - 1, cxc + span);
    for (let r = r0; r <= r1; r++) {
      for (let k = k0; k <= k1; k++) {
        if (!sparseGet(plane, k, base + r)) continue;
        const dx = (k + 0.5) * cell - x, dy = (r + 0.5) * cell - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < best) { best = d2; if (best <= stop2) return Math.sqrt(best); }
      }
    }
  }
  return Math.sqrt(best);
}

/**
 * @typedef {{id:string, name:string, cat:string, zone:number, pts:[number,number][]}} Poi
 */

/**
 * Point central d'un lieu (`pts[0]`), seul point qui valide la découverte ; null s'il est absent ou invalide.
 * @param {any} p un lieu
 * @returns {[number,number]|null}
 */
export function poiCenter(p) {
  const c = p && Array.isArray(p.pts) ? p.pts[0] : null;
  return Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? /** @type {[number,number]} */ (c) : null;
}

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Un point (lat/lon) est-il à portée d'une cellule explorée ?
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid
 * @param {import('./bitplane.js').Plane|import('./sparse-plane.js').SparsePlane} explored
 * @param {number} lat @param {number} lon @param {number} radiusM
 * @returns {boolean}
 */
export function pointDiscovered(grid, explored, lat, lon, radiusM) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (isBandGrid(grid)) {
    if (!(radiusM > 0)) return scanBands(/** @type {any} */ (grid), /** @type {any} */ (explored), lat, lon, 0, 0) === 0;
    return scanBands(/** @type {any} */ (grid), /** @type {any} */ (explored), lat, lon, radiusM, radiusM) <= radiusM;
  }
  const { x, y } = toXY(grid, lat, lon);
  const cell = grid.cellM;
  const cx0 = Math.floor(x / cell), cy0 = Math.floor(y / cell);
  // Cellule du point elle-même (même si radiusM = 0).
  if (get(explored, cx0, cy0)) return true;
  if (radiusM <= 0) return false;
  const span = Math.ceil(radiusM / cell) + 1;
  const r2 = radiusM * radiusM;
  for (let cy = cy0 - span; cy <= cy0 + span; cy++) {
    for (let cx = cx0 - span; cx <= cx0 + span; cx++) {
      if (!get(explored, cx, cy)) continue;
      const dx = (cx + 0.5) * cell - x, dy = (cy + 0.5) * cell - y;
      if (dx * dx + dy * dy <= r2) return true;
    }
  }
  return false;
}

/**
 * Ensemble des identifiants de POI découverts.
 * @param {Poi[]} pois
 * @param {import('./bitplane.js').Plane} explored
 * @param {import('./grid.js').Grid} grid
 * @param {{zones:{poiRadiusM:number}}} cfg
 * @returns {{ok:true,error:null,data:Set<string>}|{ok:false,error:string,data:null}}
 */
export function discoveredPois(pois, explored, grid, cfg) {
  try {
    if (!Array.isArray(pois)) return fail('discoveredPois: pois doit être un tableau');
    const found = new Set();
    const r = cfg.zones.poiRadiusM;
    for (const p of pois) {
      const c = poiCenter(p); // centre seul : les autres ancres ne valident plus
      if (c && pointDiscovered(grid, explored, c[0], c[1], r)) found.add(p.id);
    }
    return { ok: true, error: null, data: found };
  } catch (e) {
    return fail('discoveredPois: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Totaux et découverts par zone.
 * @param {Poi[]} pois
 * @param {Set<string>} discovered
 * @param {number} nZones
 * @returns {{ok:true,error:null,data:{zone:number,total:number,found:number}[]}|{ok:false,error:string,data:null}}
 */
export function countByZone(pois, discovered, nZones) {
  try {
    if (!Number.isInteger(nZones) || nZones < 0) return fail('countByZone: nZones invalide');
    const out = Array.from({ length: nZones }, (_, zone) => ({ zone, total: 0, found: 0 }));
    for (const p of pois) {
      if (!Number.isInteger(p.zone) || p.zone < 0 || p.zone >= nZones) continue;
      out[p.zone].total++;
      if (discovered.has(p.id)) out[p.zone].found++;
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('countByZone: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** Côté (en cellules, puissance de 2) des blocs d'occupation servant de pré-filtre à `hintPois`. */
const HINT_BLOCK_SHIFT = 4;

/** Drapeau anti-bruit : un seul log (appelé à chaque requête). */
let distLogged = false;

/**
 * Distance (m) entre un point et la cellule EXPLORÉE la plus proche (au centre de cellule), cherchée dans un rayon donné.
 * Sert d'ordre de grandeur de « distance à la trace » (précision ~ une demi-cellule). Ne lève jamais.
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid
 * @param {import('./bitplane.js').Plane|import('./sparse-plane.js').SparsePlane} explored
 * @param {number} lat @param {number} lon @param {number} radiusM
 * @returns {number|null} distance en mètres, 0 si la cellule du point est explorée ; null si rien dans le rayon
 */
export function nearestExploredM(grid, explored, lat, lon, radiusM) {
  try {
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(radiusM >= 0)) return null;
    if (isBandGrid(grid)) {
      const d = scanBands(/** @type {any} */ (grid), /** @type {any} */ (explored), lat, lon, radiusM, 0);
      return Number.isFinite(d) && d <= radiusM ? d : null;
    }
    const { x, y } = toXY(grid, lat, lon);
    const cell = grid.cellM;
    const cx0 = Math.floor(x / cell), cy0 = Math.floor(y / cell);
    if (get(explored, cx0, cy0)) return 0;
    const span = Math.ceil(radiusM / cell) + 1;
    let best = Infinity;
    for (let cy = cy0 - span; cy <= cy0 + span; cy++) {
      for (let cx = cx0 - span; cx <= cx0 + span; cx++) {
        if (!get(explored, cx, cy)) continue;
        const dx = (cx + 0.5) * cell - x, dy = (cy + 0.5) * cell - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < best) best = d2;
      }
    }
    const d = Math.sqrt(best);
    return Number.isFinite(d) && d <= radiusM ? d : null;
  } catch (e) {
    if (!distLogged) { distLogged = true; console.error('poi | calcul de distance en échec | ' + (e instanceof Error ? e.message : String(e))); }
    return null;
  }
}

/**
 * Comme `nearestExploredM`, mais cherche d'abord dans un rayon réduit (radiusM / PROGRESSIVE_DIV) puis seulement, si rien n'y est, dans le
 * rayon complet. Résultat IDENTIQUE (la cellule la plus proche trouvée dans le petit rayon est aussi la plus proche du grand), mais bien
 * moins coûteux quand la portée est grande (bonus de repérage, 600 m) et que la trace est proche : le balayage coûte ~ rayon².
 * @param {any} grid @param {any} explored @param {number} lat @param {number} lon @param {number} radiusM
 * @returns {number|null}
 */
function nearestExploredProgressive(grid, explored, lat, lon, radiusM) {
  // Rayons croissants (radiusM / 16, / 4, puis complet) : la première cellule trouvée dans un petit rayon est aussi la plus proche du grand.
  for (let div = PROGRESSIVE_DIV * PROGRESSIVE_DIV; div > 1; div /= PROGRESSIVE_DIV) {
    const r1 = radiusM / div;
    if (r1 < grid.cellM) continue;
    const d1 = nearestExploredM(grid, explored, lat, lon, r1);
    if (d1 !== null) return d1;
  }
  return nearestExploredM(grid, explored, lat, lon, radiusM);
}
/** Facteur de réduction entre deux rayons successifs de `nearestExploredProgressive` (optimisation pure, sans effet sur le résultat). */
const PROGRESSIVE_DIV = 4;

/**
 * Remplit `occ` avec les blocs de 2^sh x 2^sh cellules contenant au moins une cellule explorée (clé = by * 4194304 + bx).
 * Même résultat que `forEachSet` cellule par cellule, mais lu OCTET par octet : un bloc stocke ses lignes de `chunk` bits à la suite,
 * donc un octet non nul ne couvre que 8 cellules d'une même ligne, dans un seul sous-bloc dès que 2^sh est un multiple de 8. C'est
 * ~10x moins coûteux que la boucle par bit (577 000 cellules : 20 ms -> ~2 ms) ; repli sur `forEachSet` si la géométrie ne s'y prête pas.
 * @param {import('./sparse-plane.js').SparsePlane} p @param {number} sh @param {Set<number>} occ
 */
function occupancyBlocks(p, sh, occ) {
  const ch = p.chunk;
  if (!(sh >= 3) || ch % 8 !== 0) { forEachSet(p, (cx, cy) => { occ.add((cy >> sh) * 4194304 + (cx >> sh)); }); return; }
  const bytesPerRow = ch >> 3;
  for (const [key, b] of p.blocks) {
    const { bx, byG } = unpackBlockKey(p.blocksPerBand, key);
    if (bx < 0) continue;
    const bpc = Math.min(b.length, (ch * ch) >> 3);
    for (let i = 0; i < bpc; i++) {
      if (b[i] === 0) continue;
      const row = (i / bytesPerRow) | 0, cxByte = (i - row * bytesPerRow) << 3; // colonne (en cellules) du premier bit de l'octet
      occ.add(((byG * ch + row) >> sh) * 4194304 + ((bx * ch + cxByte) >> sh));
    }
  }
}

/**
 * Comme `nearestExploredM` pour la grille par bandes, mais ne regarde que les blocs de 2^sh cellules marqués occupés dans `occ` et saute
 * ceux dont le point le plus proche est déjà plus loin que le meilleur candidat. Résultat IDENTIQUE au balayage complet (mêmes cellules,
 * même formule de distance, même filtre <= rayon) ; n'est valable que pour une ancre intérieure à une bande (fenêtre sans débordement
 * sur la bande voisine : l'appelant l'a vérifié). Ne lève jamais (sinon null, l'appelant retombe sur le balayage complet).
 * @param {import('./grid-bands.js').BandGrid} grid @param {import('./sparse-plane.js').SparsePlane} plane @param {Set<number>} occ
 * @param {number} sh @param {number} lat @param {number} lon @param {number} band bande de l'ancre @param {number} radiusM
 * @returns {number|null} distance (m) ou null si rien dans le rayon
 */
function nearestExploredInBlocks(grid, plane, occ, sh, lat, lon, band, radiusM) {
  const cell = grid.cellM;
  const x = (lon + 180) * grid.kx[band], y = (lat - (band - 90)) * grid.mPerDeg;
  const cxc = Math.floor(x / cell), cyc = Math.floor(y / cell);
  const base = band * grid.rowStride;
  if (sparseGet(plane, Math.min(grid.cols[band] - 1, cxc), base + Math.min(grid.rows - 1, cyc))) return 0;
  const span = Math.ceil(radiusM / cell) + 1;
  const r0 = Math.max(0, cyc - span), r1 = Math.min(grid.rows - 1, cyc + span);
  const k0 = Math.max(0, cxc - span), k1 = Math.min(grid.cols[band] - 1, cxc + span);
  const bs = 1 << sh;
  let best = Infinity;
  for (let by = (base + r0) >> sh; by <= (base + r1) >> sh; by++) {
    const gy0 = by << sh, ry0 = Math.max(r0, gy0 - base), ry1 = Math.min(r1, gy0 + bs - 1 - base);
    // distance verticale minimale entre le point et la bande de lignes du bloc (en m) : prune les blocs trop loin
    const dyMin = Math.max(0, (ry0 + 0.5) * cell - y, y - (ry1 + 0.5) * cell);
    if (dyMin * dyMin >= best) continue;
    for (let bx = k0 >> sh; bx <= k1 >> sh; bx++) {
      if (!occ.has(by * 4194304 + bx)) continue;
      const kx0 = Math.max(k0, bx << sh), kx1 = Math.min(k1, (bx << sh) + bs - 1);
      const dxMin = Math.max(0, (kx0 + 0.5) * cell - x, x - (kx1 + 0.5) * cell);
      if (dxMin * dxMin + dyMin * dyMin >= best) continue;
      for (let r = ry0; r <= ry1; r++) {
        for (let k = kx0; k <= kx1; k++) {
          if (!sparseGet(plane, k, base + r)) continue;
          const dx = (k + 0.5) * cell - x, dy = (r + 0.5) * cell - y;
          const d2 = dx * dx + dy * dy;
          if (d2 < best) best = d2;
        }
      }
    }
  }
  const d = Math.sqrt(best);
  return Number.isFinite(d) && d <= radiusM ? d : null;
}

/** Variante progressive (rayons / 16, / 4, complet) de `nearestExploredInBlocks` : même résultat, balayage borné par la proximité de la trace. */
function nearestExploredInBlocksProgressive(grid, plane, occ, sh, lat, lon, band, radiusM) {
  for (let div = PROGRESSIVE_DIV * PROGRESSIVE_DIV; div > 1; div /= PROGRESSIVE_DIV) {
    const r1 = radiusM / div;
    if (r1 < grid.cellM) continue;
    const d1 = nearestExploredInBlocks(grid, plane, occ, sh, lat, lon, band, r1);
    if (d1 !== null) return d1;
  }
  return nearestExploredInBlocks(grid, plane, occ, sh, lat, lon, band, radiusM);
}

/**
 * hintPois pour la grille par bandes : même résultat, pré-filtre d'occupation par blocs de 16x16 cellules (dans la bande de
 * l'ancrage ; sans pré-filtre pour une ancre à moins de radiusM + 2 cellules d'un bord de bande, car des cellules de la bande
 * voisine ont d'autres indices de colonne).
 * @param {Poi[]} pois @param {Set<string>} discovered
 * @param {import('./sparse-plane.js').SparsePlane} explored @param {import('./grid-bands.js').BandGrid} grid @param {number} radiusM
 * @returns {{ok:true,error:null,data:{lat:number,lon:number,distM:number}[]}|{ok:false,error:string,data:null}}
 */
function hintPoisBands(pois, discovered, explored, grid, radiusM) {
  const sh = HINT_BLOCK_SHIFT;
  /** @type {Set<number>} */
  const occ = new Set();
  occupancyBlocks(explored, sh, occ);
  const nb = Math.ceil(radiusM / (grid.cellM << sh));
  const edge = Math.ceil(radiusM / grid.cellM) + 2;
  /** @type {{lat:number,lon:number,distM:number}[]} */
  const out = [];
  for (const p of pois) {
    if (!p || !Array.isArray(p.pts) || discovered.has(p.id)) continue;
    let bestD = Infinity, bestPt = null;
    for (const pt of [poiCenter(p)]) { // centre seul (même point que la validation)
      if (!pt) continue;
      const c = bandCellOf(grid, pt[0], pt[1]);
      if (!c.ok) continue;
      const local = c.cy - c.band * grid.rowStride;
      if (local > edge && local < grid.rows - edge) {
        const bx = c.cx >> sh, by = c.cy >> sh;
        let near = false;
        for (let yy = by - nb; yy <= by + nb && !near; yy++) for (let xx = bx - nb; xx <= bx + nb; xx++) { if (occ.has(yy * 4194304 + xx)) { near = true; break; } }
        if (!near) continue;
        // Ancre intérieure : balayage limité aux blocs occupés (résultat identique au balayage complet).
        const dq = nearestExploredInBlocksProgressive(grid, explored, occ, sh, pt[0], pt[1], c.band, radiusM);
        if (dq !== null && dq < bestD) { bestD = dq; bestPt = pt; }
        continue;
      }
      const d = nearestExploredProgressive(grid, explored, pt[0], pt[1], radiusM);
      if (d !== null && d < bestD) { bestD = d; bestPt = pt; }
    }
    if (bestPt) out.push({ lat: bestPt[0], lon: bestPt[1], distM: bestD });
  }
  return { ok: true, error: null, data: out };
}

/**
 * Lieux NON découverts mais proches d'une trace (repères « ? »). Pour chaque lieu non découvert, son point central `pts[0]`
 * est retenu s'il est à moins de `radiusM` d'une cellule explorée. On ne renvoie NI nom NI catégorie NI identifiant :
 * uniquement la position de l'ancrage retenu et la distance indicative à la trace (le résultat peut donc être confié à la
 * couche de rendu sans rien révéler d'un lieu non découvert).
 * Pré-filtre : une grille d'occupation en blocs de 16x16 cellules (construite une fois, coût proportionnel au terrain exploré)
 * évite d'examiner finement les lieux éloignés de toute trace.
 * @param {Poi[]} pois
 * @param {Set<string>} discovered identifiants déjà découverts (exclus)
 * @param {import('./bitplane.js').Plane|import('./sparse-plane.js').SparsePlane} explored
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid
 * @param {number} radiusM rayon d'indice (m) ; <= 0 : aucun repère
 * @returns {{ok:true,error:null,data:{lat:number,lon:number,distM:number}[]}|{ok:false,error:string,data:null}}
 */
export function hintPois(pois, discovered, explored, grid, radiusM) {
  try {
    if (!Array.isArray(pois)) return fail('hintPois: pois doit être un tableau');
    if (!(discovered instanceof Set)) return fail('hintPois: discovered doit être un Set');
    if (!Number.isFinite(radiusM)) return fail('hintPois: radiusM invalide');
    /** @type {{lat:number,lon:number,distM:number}[]} */
    const out = [];
    if (radiusM <= 0) return { ok: true, error: null, data: out };
    if (isBandGrid(grid)) return hintPoisBands(pois, discovered, /** @type {any} */ (explored), /** @type {any} */ (grid), radiusM);
    // Occupation par blocs de 2^HINT_BLOCK_SHIFT cellules : on ne parcourt que les octets non nuls du plan.
    const sh = HINT_BLOCK_SHIFT;
    const bw = (explored.nx >> sh) + 1, bh = (explored.ny >> sh) + 1;
    const occ = new Uint8Array(bw * bh);
    const bpc = explored.bytesPerChunk, chunk = explored.chunk, nChunks = explored.ncx * explored.ncy;
    for (let key = 0; key < nChunks; key++) {
      const bx = key % explored.ncx, by = (key - bx) / explored.ncx;
      const off = key * bpc;
      for (let i = 0; i < bpc; i++) {
        const v = explored.data[off + i];
        if (v === 0) continue;
        for (let b = 0; b < 8; b++) {
          if (!((v >> b) & 1)) continue;
          const bit = (i << 3) | b;
          const cx = bx * chunk + (bit % chunk), cy = by * chunk + ((bit / chunk) | 0);
          occ[(cy >> sh) * bw + (cx >> sh)] = 1;
        }
      }
    }
    const nb = Math.ceil(radiusM / (grid.cellM << sh)); // blocs voisins à examiner autour de l'ancrage
    for (const p of pois) {
      if (!p || !Array.isArray(p.pts) || discovered.has(p.id)) continue;
      let bestD = Infinity, bestPt = null;
      for (const pt of [poiCenter(p)]) { // centre seul (même point que la validation)
        if (!pt) continue;
        const { x, y } = toXY(grid, pt[0], pt[1]);
        const bx = Math.floor(x / grid.cellM) >> sh, by = Math.floor(y / grid.cellM) >> sh;
        let near = false;
        for (let yy = by - nb; yy <= by + nb && !near; yy++) {
          if (yy < 0 || yy >= bh) continue;
          for (let xx = bx - nb; xx <= bx + nb; xx++) { if (xx >= 0 && xx < bw && occ[yy * bw + xx]) { near = true; break; } }
        }
        if (!near) continue;
        const d = nearestExploredProgressive(grid, explored, pt[0], pt[1], radiusM);
        if (d !== null && d < bestD) { bestD = d; bestPt = pt; }
      }
      if (bestPt) out.push({ lat: bestPt[0], lon: bestPt[1], distM: bestD });
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('hintPois: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * « Flair » (bonus de repérage, dernier palier) : le lieu NON découvert le plus proche d'une position, dans un rayon donné. Ne renvoie QUE sa
 * position et sa distance : ni nom, ni catégorie, ni identifiant (même règle de confidentialité que les repères « ? »). Pré-filtre par
 * boîte englobante (degrés) puis distance à vol d'oiseau (approximation locale, valable à quelques km). Ne lève jamais.
 * @param {Poi[]} pois @param {Set<string>} discovered identifiants déjà découverts (exclus)
 * @param {number} lat @param {number} lon position de départ @param {number} maxM portée (m) ; <= 0 : aucun résultat
 * @returns {{ok:true,error:null,data:{lat:number,lon:number,distM:number}|null}|{ok:false,error:string,data:null}}
 */
export function nearestUnknownPoi(pois, discovered, lat, lon, maxM) {
  try {
    if (!Array.isArray(pois)) return fail('nearestUnknownPoi: pois doit être un tableau');
    if (!(discovered instanceof Set)) return fail('nearestUnknownPoi: discovered doit être un Set');
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(maxM)) return fail('nearestUnknownPoi: paramètres invalides');
    if (maxM <= 0) return { ok: true, error: null, data: null };
    const M_DEG = 111320, mLon = M_DEG * Math.cos(lat * Math.PI / 180);
    const dLat = maxM / M_DEG, dLon = maxM / Math.max(1, mLon);
    let best = Infinity, bl = 0, bo = 0;
    for (const p of pois) {
      if (!p || discovered.has(p.id)) continue;
      const c = poiCenter(p);
      if (!c || Math.abs(c[0] - lat) > dLat || Math.abs(c[1] - lon) > dLon) continue;
      const dy = (c[0] - lat) * M_DEG, dx = (c[1] - lon) * mLon, d2 = dx * dx + dy * dy;
      if (d2 < best) { best = d2; bl = c[0]; bo = c[1]; }
    }
    const d = Math.sqrt(best);
    return { ok: true, error: null, data: Number.isFinite(d) && d <= maxM ? { lat: bl, lon: bo, distM: d } : null };
  } catch (e) {
    return fail('nearestUnknownPoi: ' + (e instanceof Error ? e.message : String(e)));
  }
}
