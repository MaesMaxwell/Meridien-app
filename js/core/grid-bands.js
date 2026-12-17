// @ts-check
/**
 * grid-bands.js — grille MONDIALE par bandes de latitude de 1° (docs/SPEC_ZONE_SKI.md §1, K1 ; SPEC_EVOLUTIONS_POC2 §B.2).
 *
 * Principe :
 *  - le monde est découpé en 180 bandes de 1° de latitude (bande b = floor(lat) + 90, de 0 à 179) ;
 *  - la HAUTEUR de cellule est fixe (cellM, 25 m) ; la LARGEUR est fixée par bande au cos de sa latitude centrale :
 *    x = (lon + 180) * mPerDeg * cos(b - 90 + 0,5) ; y = (lat - (b - 90)) * mPerDeg (mètres, dans le repère de la bande) ;
 *  - cellule d'une bande : (cx, cyLocal) = (floor(x / cellM), floor(y / cellM)) ; il y a `rows` lignes par bande ;
 *  - pour que le reste du code garde des couples d'entiers (comme avec grid.js), la ligne GLOBALE est
 *    `cy = bande * rowStride + cyLocal`, avec rowStride = blocksPerBand * chunk (4 480 pour 25 m / 64) : la ligne globale
 *    est toujours un multiple de bloc par bande, donc un bloc ne chevauche jamais deux bandes ;
 *  - bloc (chunk 64) : (bx, byG) = (cx >> shift, cy >> shift) ; clé de bloc ENTIÈRE mondiale
 *      key = bande * 2^22 + by * 2^15 + bx      avec by = byG - bande * blocksPerBand (<= 127) et bx <= 32 767,
 *    donc key < 180 * 2^22 ≈ 7,55e8 < 2^31 : un entier sûr pour IndexedDB (voir store-idb.js, clés de blocs entières).
 *
 * Distorsion : dans une bande de 1°, la largeur vraie d'une cellule diffère de cellM d'au plus tan(lat) * 0,0087 ≈ 1,5 % à 60°.
 * Écart connu : la dernière ligne d'une bande peut déborder de quelques mètres sur la bande voisine (2 cellules de bandes
 * différentes peuvent se recouvrir sur < cellM) : sans conséquence sur la découverte.
 *
 * Ce module NE remplace PAS grid.js (grille locale IDF, conservée). Les fonctions ne lèvent jamais : entrée non finie ou
 * hors du monde (|lat| >= 90, |lon| > 180) => `ok:false`.
 */

import { gridFromConfig } from './grid.js';

/** Nombre de bandes de 1° (de -90° à +90°). */
export const BAND_COUNT = 180;
/** Poids de la bande dans la clé de bloc : 2^22 (22 bits pour by (7) et bx (15)). */
export const KEY_BAND = 4194304;
/** Poids de la ligne de blocs (by) dans la clé de bloc : 2^15. */
export const KEY_ROW = 32768;
/** Plafonds de la clé : by < 128, bx < 32 768. */
export const MAX_BLOCK_ROWS = 128;
export const MAX_BLOCK_COLS = 32768;

/**
 * @typedef {Object} BandGrid
 * @property {'bands'} kind discriminant (une grille locale grid.js n'a pas de `kind`)
 * @property {number} cellM côté de cellule (m)
 * @property {number} chunk côté d'un bloc, en cellules (puissance de 2 >= 8)
 * @property {number} shift log2(chunk)
 * @property {number} mPerDeg mètres par degré de latitude
 * @property {number} rows lignes de cellules par bande (centres de cellule dans la bande)
 * @property {number} blocksPerBand lignes de blocs par bande (= ceil(rows / chunk))
 * @property {number} rowStride lignes globales réservées par bande (= blocksPerBand * chunk)
 * @property {Float64Array} kx mètres par degré de longitude, par bande (180 valeurs)
 * @property {Int32Array} cols colonnes de cellules du tour du monde, par bande (180 valeurs)
 */

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Construit la grille mondiale par bandes. Valide que la clé de bloc entière tient (by < 128, bx < 32 768).
 * @param {{cellM:number, chunk?:number, mPerDeg?:number}} o
 * @returns {{ok:true, error:null, data:BandGrid} | {ok:false, error:string, data:null}}
 */
export function makeBandGrid(o) {
  try {
    if (!o || typeof o !== 'object') return bad('bandGrid: objet attendu');
    const cellM = o.cellM, chunk = o.chunk ?? 64, mPerDeg = o.mPerDeg ?? 111320;
    if (typeof cellM !== 'number' || !Number.isFinite(cellM) || !(cellM > 0)) return bad('bandGrid.cellM: nombre > 0 attendu');
    if (!Number.isInteger(chunk) || chunk < 8 || (chunk & (chunk - 1)) !== 0) return bad('bandGrid.chunk: puissance de 2 >= 8 attendue');
    if (typeof mPerDeg !== 'number' || !Number.isFinite(mPerDeg) || !(mPerDeg > 0)) return bad('bandGrid.mPerDeg: nombre > 0 attendu');
    // Lignes dont le centre est dans la bande : (r + 0,5) * cellM < mPerDeg.
    const rows = Math.max(1, Math.ceil(mPerDeg / cellM - 0.5));
    const blocksPerBand = Math.ceil(rows / chunk);
    const kx = new Float64Array(BAND_COUNT);
    const cols = new Int32Array(BAND_COUNT);
    let maxCols = 0;
    for (let b = 0; b < BAND_COUNT; b++) {
      kx[b] = mPerDeg * Math.cos(((b - 90 + 0.5) * Math.PI) / 180);
      cols[b] = Math.max(1, Math.ceil((360 * kx[b]) / cellM));
      if (cols[b] > maxCols) maxCols = cols[b];
    }
    if (blocksPerBand > MAX_BLOCK_ROWS) return bad(`bandGrid: ${blocksPerBand} lignes de blocs par bande > ${MAX_BLOCK_ROWS} (augmenter cellM ou chunk)`);
    if (Math.ceil(maxCols / chunk) > MAX_BLOCK_COLS) return bad(`bandGrid: ${Math.ceil(maxCols / chunk)} colonnes de blocs > ${MAX_BLOCK_COLS} (augmenter cellM ou chunk)`);
    return {
      ok: true, error: null,
      data: { kind: 'bands', cellM, chunk, shift: Math.round(Math.log2(chunk)), mPerDeg, rows, blocksPerBand, rowStride: blocksPerBand * chunk, kx, cols },
    };
  } catch (e) {
    return bad('bandGrid: exception ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * @param {any} g
 * @returns {boolean} true si `g` est une grille par bandes
 */
export function isBandGrid(g) { return !!g && g.kind === 'bands'; }

/**
 * Grille de la configuration : par bandes si `cfg.grid.kind === 'bands'`, sinon la grille locale de grid.js.
 * (`gridFromConfig` de grid.js, lui, renvoie TOUJOURS la grille locale IDF.)
 * @param {import('./config.js').Config} cfg
 * @returns {{ok:true, error:null, data:BandGrid|import('./grid.js').Grid} | {ok:false, error:string, data:null}}
 */
export function gridForConfig(cfg) {
  try {
    const g = cfg.grid;
    if (g.kind === 'bands') return makeBandGrid({ cellM: g.cellM, chunk: g.chunk, mPerDeg: g.mPerDeg });
    return gridFromConfig(cfg);
  } catch (e) {
    return bad('gridForConfig: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Description JSON d'une grille par bandes (champ `grid` de public/data/grid.json).
 * @param {BandGrid} g
 */
export function bandGridToJson(g) {
  return { kind: 'bands', cellM: g.cellM, chunk: g.chunk, mPerDeg: g.mPerDeg, rows: g.rows, blocksPerBand: g.blocksPerBand, rowStride: g.rowStride };
}

/**
 * Index de bande d'une latitude (0..179) ; -1 si lat non finie ou hors de [-90, 90[.
 * @param {number} lat
 * @returns {number}
 */
export function bandOf(lat) {
  if (!Number.isFinite(lat) || lat < -90 || lat >= 90) return -1;
  return Math.floor(lat) + 90;
}

/**
 * Latitude du bord sud d'une bande (°).
 * @param {number} band
 * @returns {number}
 */
export function bandLat0(band) { return band - 90; }

/**
 * Projette (lat, lon) dans le repère d'une bande donnée (mètres). La latitude peut sortir de la bande
 * (y < 0 ou y > mPerDeg) : utile pour rasteriser une capsule qui déborde sur la bande voisine.
 * @param {BandGrid} g
 * @param {number} band
 * @param {number} lat
 * @param {number} lon
 * @returns {{x:number,y:number}}
 */
export function toBandXY(g, band, lat, lon) {
  return { x: (lon + 180) * g.kx[band], y: (lat - (band - 90)) * g.mPerDeg };
}

/**
 * Cellule contenant un point. `ok` est false (cx=cy=-1, band=-1) si entrée non finie ou hors du monde.
 * `cy` est la ligne GLOBALE (bande * rowStride + ligne locale).
 * @param {BandGrid} g
 * @param {number} lat
 * @param {number} lon
 * @returns {{cx:number, cy:number, band:number, ok:boolean}}
 */
export function cellOf(g, lat, lon) {
  const band = bandOf(lat);
  if (band < 0 || !Number.isFinite(lon) || lon < -180 || lon > 180) return { cx: -1, cy: -1, band: -1, ok: false };
  const x = (lon + 180) * g.kx[band];
  const y = (lat - (band - 90)) * g.mPerDeg;
  const cx = Math.min(g.cols[band] - 1, Math.floor(x / g.cellM));
  const cyl = Math.min(g.rows - 1, Math.floor(y / g.cellM));
  return { cx, cy: band * g.rowStride + cyl, band, ok: true };
}

/**
 * Bande et ligne locale d'une ligne globale ; band = -1 si la ligne est invalide ou dans le remplissage d'une bande.
 * @param {BandGrid} g
 * @param {number} cy ligne globale
 * @returns {{band:number, cyl:number}}
 */
export function splitRow(g, cy) {
  if (!Number.isInteger(cy) || cy < 0) return { band: -1, cyl: -1 };
  const band = Math.floor(cy / g.rowStride);
  const cyl = cy - band * g.rowStride;
  if (band >= BAND_COUNT || cyl >= g.rows) return { band: -1, cyl: -1 };
  return { band, cyl };
}

/**
 * Centre d'une cellule (lat/lon en degrés, x/y dans le repère de sa bande). ok:false si la cellule n'existe pas.
 * @param {BandGrid} g
 * @param {number} cx
 * @param {number} cy ligne globale
 * @returns {{ok:boolean, lat:number, lon:number, x:number, y:number, band:number}}
 */
export function cellCenter(g, cx, cy) {
  const { band, cyl } = splitRow(g, cy);
  if (band < 0 || !Number.isInteger(cx) || cx < 0 || cx >= g.cols[band]) return { ok: false, lat: NaN, lon: NaN, x: NaN, y: NaN, band: -1 };
  const x = (cx + 0.5) * g.cellM, y = (cyl + 0.5) * g.cellM;
  return { ok: true, lat: band - 90 + y / g.mPerDeg, lon: x / g.kx[band] - 180, x, y, band };
}

/**
 * Longueur approchée (m) du segment A->B : projection équirectangulaire locale au cos de la latitude MOYENNE du segment
 * (sert aux règles de trou et à la distance humaine, indépendantes des bandes).
 * @param {BandGrid} g
 * @param {number} latA @param {number} lonA @param {number} latB @param {number} lonB
 * @returns {number} NaN si une entrée n'est pas finie
 */
export function segmentLengthM(g, latA, lonA, latB, lonB) {
  const dy = (latB - latA) * g.mPerDeg;
  const dx = (lonB - lonA) * g.mPerDeg * Math.cos((((latA + latB) / 2) * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/**
 * Clé de bloc entière mondiale (key = bande * 2^22 + by * 2^15 + bx) d'un bloc donné par (bx, byG) = indices de bloc GLOBAUX.
 * @param {number} blocksPerBand
 * @param {number} bx colonne de bloc
 * @param {number} byG ligne de bloc globale (= cy >> shift)
 * @returns {number} -1 si hors limites
 */
export function packBlockKey(blocksPerBand, bx, byG) {
  if (!Number.isInteger(bx) || !Number.isInteger(byG) || bx < 0 || byG < 0 || bx >= MAX_BLOCK_COLS) return -1;
  const band = Math.floor(byG / blocksPerBand);
  if (band >= BAND_COUNT) return -1;
  return band * KEY_BAND + (byG - band * blocksPerBand) * KEY_ROW + bx;
}

/**
 * Inverse de packBlockKey.
 * @param {number} blocksPerBand
 * @param {number} key
 * @returns {{bx:number, byG:number, band:number}} band = -1 si la clé est invalide
 */
export function unpackBlockKey(blocksPerBand, key) {
  if (!Number.isInteger(key) || key < 0) return { bx: -1, byG: -1, band: -1 };
  const band = Math.floor(key / KEY_BAND);
  const rem = key - band * KEY_BAND;
  const by = Math.floor(rem / KEY_ROW), bx = rem - by * KEY_ROW;
  if (band >= BAND_COUNT || by >= blocksPerBand) return { bx: -1, byG: -1, band: -1 };
  return { bx, byG: band * blocksPerBand + by, band };
}

/**
 * Clé de bloc de la cellule (cx, cy globale) ; -1 si hors limites.
 * @param {BandGrid} g
 * @param {number} cx
 * @param {number} cy
 * @returns {number}
 */
export function chunkKeyOfCell(g, cx, cy) {
  if (!Number.isInteger(cx) || !Number.isInteger(cy) || cx < 0 || cy < 0) return -1;
  return packBlockKey(g.blocksPerBand, cx >> g.shift, cy >> g.shift);
}

/**
 * Plus petit rectangle de cellules (repère global : cx0, cy0, nx, ny) contenant une boîte lat/lon, en tenant compte de
 * toutes les bandes traversées (chaque bande a ses propres colonnes : le rectangle est l'union). Sert aux données
 * embarquées (zones.bin MZR2, accessible) : `cx0` / `cy0` sont l'origine du raster.
 * @param {BandGrid} g
 * @param {{minLat:number, minLon:number, maxLat:number, maxLon:number}} bb
 * @returns {{ok:true, error:null, data:{cx0:number, cy0:number, nx:number, ny:number, bandMin:number, bandMax:number}} | {ok:false, error:string, data:null}}
 */
export function boxOfBBox(g, bb) {
  const bLo = bandOf(bb.minLat), bHi = bandOf(bb.maxLat);
  if (bLo < 0 || bHi < 0 || !(bb.maxLat > bb.minLat) || !(bb.maxLon > bb.minLon) || bb.minLon < -180 || bb.maxLon > 180) return bad('boxOfBBox: boîte invalide');
  let cx0 = Infinity, cx1 = -Infinity, cy0 = Infinity, cy1 = -Infinity;
  for (let b = bLo; b <= bHi; b++) {
    const latLo = Math.max(bb.minLat, b - 90), latHi = Math.min(bb.maxLat, b - 89);
    const lo = cellOf(g, latLo, bb.minLon), hiPt = cellOf(g, Math.min(latHi, b - 89 - 1e-9), bb.maxLon);
    if (!lo.ok || !hiPt.ok) return bad('boxOfBBox: cellule hors monde');
    cx0 = Math.min(cx0, lo.cx); cx1 = Math.max(cx1, hiPt.cx);
    cy0 = Math.min(cy0, lo.cy); cy1 = Math.max(cy1, hiPt.cy);
  }
  return { ok: true, error: null, data: { cx0, cy0, nx: cx1 - cx0 + 1, ny: cy1 - cy0 + 1, bandMin: bLo, bandMax: bHi } };
}
