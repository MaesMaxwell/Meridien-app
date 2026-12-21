// @ts-check
/**
 * world.js — façade « plan de découverte » indépendante de la grille (docs/SPEC_ZONE_SKI.md K5).
 *
 * Deux familles de plans coexistent :
 *  - grille LOCALE (grid.js, config grid.kind = 'local') : plans DENSES de bitplane.js, bloc = `by * ncx + bx` ;
 *  - grille PAR BANDES (grid-bands.js, kind = 'bands', défaut) : plans CREUX de sparse-plane.js, clé de bloc entière mondiale.
 * Les deux ont le même format de bloc (512 octets pour 64 : bit local = ly * chunk + lx, LSB d'abord). Ce module donne aux
 * couches app / workers une seule façon de créer, énumérer, lire et écrire des blocs, sans `if (grille par bandes)` partout.
 *
 * Contrat : les constructeurs renvoient {ok,error,data} ; les lecteurs ne lèvent pas (valeur neutre sur entrée invalide).
 */

import * as dense from './bitplane.js';
import * as sparse from './sparse-plane.js';
import { isBandGrid, cellOf as bandCellOf } from './grid-bands.js';
import { cellOf as localCellOf } from './grid.js';

/** @typedef {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} AnyGrid */
/** @typedef {import('./bitplane.js').Plane|import('./sparse-plane.js').SparsePlane} AnyPlane */

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/** @param {any} p @returns {boolean} true pour un plan creux */
export function isSparse(p) { return !!p && p.kind === 'sparse'; }

/**
 * Plan vide adapté à la grille.
 * @param {AnyGrid} grid
 * @returns {{ok:true,error:null,data:AnyPlane}|{ok:false,error:string,data:null}}
 */
export function newPlane(grid) {
  return isBandGrid(grid) ? sparse.createSparse(/** @type {any} */ (grid)) : dense.createPlane(/** @type {any} */ (grid).nx, /** @type {any} */ (grid).ny, grid.chunk);
}

/**
 * Deux plans vides (exploré, aperçu).
 * @param {AnyGrid} grid
 * @returns {{ok:true,error:null,data:{explored:AnyPlane,glimpse:AnyPlane}}|{ok:false,error:string,data:null}}
 */
export function newPlanes(grid) {
  const e = newPlane(grid), g = newPlane(grid);
  if (!e.ok) return e;
  if (!g.ok) return g;
  return { ok: true, error: null, data: { explored: e.data, glimpse: g.data } };
}

/**
 * Reconstruit un plan depuis des blocs {key, bits}.
 * @param {AnyGrid} grid
 * @param {{key:number,bits:Uint8Array}[]} list
 * @returns {{ok:true,error:null,data:AnyPlane}|{ok:false,error:string,data:null}}
 */
export function planeFromChunks(grid, list) {
  return isBandGrid(grid) ? sparse.fromChunks(/** @type {any} */ (grid), list) : dense.fromChunks(/** @type {any} */ (grid).nx, /** @type {any} */ (grid).ny, grid.chunk, list);
}

/** @param {AnyPlane} p @returns {{key:number,bits:Uint8Array}[]} blocs non vides (copies) */
export function planeChunks(p) { return isSparse(p) ? sparse.chunks(/** @type {any} */ (p)) : dense.chunks(/** @type {any} */ (p)); }

/** @param {AnyPlane} p @returns {number} cellules à 1 */
export function planeCount(p) { return isSparse(p) ? sparse.count(/** @type {any} */ (p)) : dense.count(/** @type {any} */ (p)); }

/** @param {AnyPlane} p remet le plan à zéro (en place) */
export function planeClear(p) { if (isSparse(p)) sparse.clear(/** @type {any} */ (p)); else dense.clear(/** @type {any} */ (p)); }

/** @param {AnyPlane} p @returns {number} taille d'un bloc en octets */
export function bytesPerChunk(p) { return p.bytesPerChunk; }

/**
 * La clé est-elle un numéro de bloc valide pour ce plan ?
 * @param {AnyPlane} p @param {number} key
 * @returns {boolean}
 */
export function validKey(p, key) {
  if (!Number.isInteger(key) || key < 0) return false;
  if (isSparse(p)) return sparse.unpackBlockKey(/** @type {any} */ (p).blocksPerBand, key).band >= 0;
  const d = /** @type {import('./bitplane.js').Plane} */ (p);
  return key < d.ncx * d.ncy;
}

/**
 * Copie des bits d'un bloc (des zéros si le bloc est absent ou la clé invalide).
 * @param {AnyPlane} p @param {number} key
 * @returns {Uint8Array}
 */
export function blockBits(p, key) {
  const bpc = p.bytesPerChunk;
  if (!validKey(p, key)) return new Uint8Array(bpc);
  if (isSparse(p)) { const b = /** @type {any} */ (p).blocks.get(key); return b ? b.slice() : new Uint8Array(bpc); }
  const d = /** @type {import('./bitplane.js').Plane} */ (p);
  return d.data.slice(key * bpc, key * bpc + bpc);
}

/**
 * Écrase un bloc en place (plan creux : un bloc nul est retiré).
 * @param {AnyPlane} p @param {number} key @param {Uint8Array} bits
 * @returns {boolean} false si la clé ou la taille est invalide
 */
export function setBlock(p, key, bits) {
  if (!validKey(p, key) || !(bits instanceof Uint8Array) || bits.length !== p.bytesPerChunk) return false;
  if (isSparse(p)) {
    const sp = /** @type {any} */ (p);
    let any = false;
    for (let i = 0; i < bits.length; i++) if (bits[i]) { any = true; break; }
    if (any) sp.blocks.set(key, bits.slice()); else sp.blocks.delete(key);
    sp._lastKey = -1; sp._lastBlock = null; // le cache de dernier bloc pourrait pointer vers un bloc remplacé
    return true;
  }
  const d = /** @type {import('./bitplane.js').Plane} */ (p);
  d.data.set(bits, key * p.bytesPerChunk);
  return true;
}

/**
 * Remplace tout le contenu d'un plan par une liste de blocs (en place : les objets plans partagés avec le brouillard restent valides).
 * @param {AnyPlane} p @param {{key:number,bits:Uint8Array}[]} list
 */
export function replaceChunks(p, list) {
  planeClear(p);
  for (const c of list) setBlock(p, c.key, c.bits);
}

/**
 * Cellule (cx, cy) d'un point selon la grille (cy = ligne globale pour les bandes).
 * @param {AnyGrid} grid @param {number} lat @param {number} lon
 * @returns {{cx:number,cy:number,ok:boolean}}
 */
export function cellAt(grid, lat, lon) {
  return isBandGrid(grid) ? bandCellOf(/** @type {any} */ (grid), lat, lon) : localCellOf(/** @type {any} */ (grid), lat, lon);
}

/**
 * Lit une cellule.
 * @param {AnyPlane} p @param {number} cx @param {number} cy
 * @returns {0|1}
 */
export function planeGet(p, cx, cy) { return isSparse(p) ? sparse.get(/** @type {any} */ (p), cx, cy) : dense.get(/** @type {any} */ (p), cx, cy); }
