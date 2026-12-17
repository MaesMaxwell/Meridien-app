// @ts-check
/**
 * sparse-plane.js — plan de bits CREUX pour la grille mondiale par bandes (docs/SPEC_ZONE_SKI.md §1, K2).
 *
 * Même API que bitplane.js (set / get / orInto / or / clear / count / chunks / fromChunks / sameShape / chunkKeyOf) et MÊME
 * format de bloc (chunk × chunk bits, bit local = ly * chunk + lx, LSB d'abord, 512 octets pour 64), mais :
 *  - il n'y a pas de dimensions nx × ny : une cellule est (cx, cy) avec cy = LIGNE GLOBALE (voir grid-bands.js) ;
 *  - seuls les blocs TOUCHÉS sont alloués (dictionnaire clé -> 512 octets) : un joueur qui n'a exploré que l'IDF n'a que
 *    quelques milliers de blocs en mémoire, au lieu de 33 millions de cellules en plan dense ;
 *  - la clé de bloc est la clé ENTIÈRE mondiale de grid-bands.js : key = bande * 2^22 + by * 2^15 + bx (< 2^31).
 *
 * Un bloc remis à zéro n'est jamais retiré du dictionnaire par `set` (on n'efface pas de bit) ; `chunks()` n'émet que les
 * blocs non vides, comme bitplane.chunks() : un plan fraîchement reconstruit depuis des blocs a donc exactement les blocs émis.
 *
 * Contrat : aucune fonction ne lève sur coordonnée invalide (set renvoie false, get renvoie 0). Les constructeurs
 * (createSparse / fromChunks / decodeBlocks) valident leurs paramètres et renvoient {ok,error,data}.
 */

import { BAND_COUNT, KEY_BAND, KEY_ROW, MAX_BLOCK_COLS, packBlockKey, unpackBlockKey } from './grid-bands.js';

/**
 * @typedef {Object} SparsePlane
 * @property {'sparse'} kind
 * @property {number} chunk côté de bloc (puissance de 2, >= 8)
 * @property {number} shift log2(chunk)
 * @property {number} blocksPerBand lignes de blocs par bande (voir grid-bands.js)
 * @property {number} bytesPerChunk
 * @property {number} maxCx colonne maximale + 1
 * @property {number} maxCy ligne globale maximale + 1
 * @property {Map<number, Uint8Array>} blocks clé de bloc entière -> bits du bloc
 * @property {number} _lastKey dernier bloc utilisé (accélère les rafales de cellules voisines)
 * @property {Uint8Array|null} _lastBlock
 */

/** Table de popcount d'un octet. */
const POP = new Uint8Array(256);
for (let i = 1; i < 256; i++) POP[i] = (i & 1) + POP[i >> 1];

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Crée un plan creux vide.
 * @param {{chunk:number, blocksPerBand:number}} shape une BandGrid convient (champs `chunk`, `blocksPerBand`)
 * @returns {{ok:true, error:null, data:SparsePlane} | {ok:false, error:string, data:null}}
 */
export function createSparse(shape) {
  try {
    if (!shape || typeof shape !== 'object') return bad('createSparse: forme attendue');
    const { chunk, blocksPerBand } = shape;
    if (!Number.isInteger(chunk) || chunk < 8 || (chunk & (chunk - 1)) !== 0) return bad('createSparse: chunk puissance de 2 >= 8 attendu');
    if (!Number.isInteger(blocksPerBand) || blocksPerBand < 1 || blocksPerBand > 128) return bad('createSparse: blocksPerBand entier entre 1 et 128 attendu');
    return {
      ok: true, error: null,
      data: {
        kind: 'sparse', chunk, shift: Math.round(Math.log2(chunk)), blocksPerBand, bytesPerChunk: (chunk * chunk) >> 3,
        maxCx: MAX_BLOCK_COLS * chunk, maxCy: BAND_COUNT * blocksPerBand * chunk, blocks: new Map(), _lastKey: -1, _lastBlock: null,
      },
    };
  } catch (e) {
    return bad('createSparse: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Clé de bloc d'une cellule ; -1 si hors limites. (Interne : valide les entiers.)
 * @param {SparsePlane} p @param {number} cx @param {number} cy
 * @returns {number}
 */
export function chunkKeyOf(p, cx, cy) {
  if (!(cx >= 0 && cy >= 0 && cx < p.maxCx && cy < p.maxCy) || cx !== Math.floor(cx) || cy !== Math.floor(cy)) return -1;
  const bx = cx >> p.shift, byG = cy >> p.shift;
  const band = Math.floor(byG / p.blocksPerBand);
  return band * KEY_BAND + (byG - band * p.blocksPerBand) * KEY_ROW + bx;
}

/**
 * Met une cellule à 1.
 * @param {SparsePlane} p
 * @param {number} cx
 * @param {number} cy ligne globale
 * @returns {boolean} true si la cellule est dans les limites (et donc a été mise à 1)
 */
export function set(p, cx, cy) {
  const key = chunkKeyOf(p, cx, cy);
  if (key < 0) return false;
  let b;
  if (key === p._lastKey && p._lastBlock) b = p._lastBlock;
  else {
    b = p.blocks.get(key);
    if (!b) { b = new Uint8Array(p.bytesPerChunk); p.blocks.set(key, b); }
    p._lastKey = key; p._lastBlock = b;
  }
  const m = p.chunk - 1;
  const bit = (cy & m) * p.chunk + (cx & m);
  b[bit >> 3] |= 1 << (bit & 7);
  return true;
}

/**
 * Lit une cellule.
 * @param {SparsePlane} p
 * @param {number} cx
 * @param {number} cy
 * @returns {0|1} 0 si hors limites ou bloc absent
 */
export function get(p, cx, cy) {
  const key = chunkKeyOf(p, cx, cy);
  if (key < 0) return 0;
  const b = key === p._lastKey && p._lastBlock ? p._lastBlock : p.blocks.get(key);
  if (!b) return 0;
  const m = p.chunk - 1;
  const bit = (cy & m) * p.chunk + (cx & m);
  return /** @type {0|1} */ ((b[bit >> 3] >> (bit & 7)) & 1);
}

/**
 * Deux plans ont-ils la même géométrie de blocs ?
 * @param {SparsePlane} a @param {SparsePlane} b
 * @returns {boolean}
 */
export function sameShape(a, b) { return a.chunk === b.chunk && a.blocksPerBand === b.blocksPerBand; }

/**
 * OU en place : dst |= src. Renvoie false (sans rien modifier) si les géométries diffèrent.
 * @param {SparsePlane} dst @param {SparsePlane} src
 * @returns {boolean}
 */
export function orInto(dst, src) {
  if (!sameShape(dst, src)) return false;
  for (const [key, sb] of src.blocks) {
    let db = dst.blocks.get(key);
    if (!db) { db = new Uint8Array(dst.bytesPerChunk); dst.blocks.set(key, db); }
    for (let i = 0; i < sb.length; i++) db[i] |= sb[i];
  }
  return true;
}

/**
 * OU de deux plans -> nouveau plan. `ok:false` si géométries différentes.
 * @param {SparsePlane} a @param {SparsePlane} b
 * @returns {{ok:true, error:null, data:SparsePlane} | {ok:false, error:string, data:null}}
 */
export function or(a, b) {
  if (!sameShape(a, b)) return bad('or: plans de géométries différentes');
  const r = createSparse(a);
  if (!r.ok) return r;
  orInto(r.data, a);
  orInto(r.data, b);
  return r;
}

/**
 * Remet le plan à zéro (libère tous les blocs).
 * @param {SparsePlane} p
 */
export function clear(p) { p.blocks.clear(); p._lastKey = -1; p._lastBlock = null; }

/**
 * Nombre de cellules à 1.
 * @param {SparsePlane} p
 * @returns {number}
 */
export function count(p) {
  let n = 0;
  for (const b of p.blocks.values()) for (let i = 0; i < b.length; i++) n += POP[b[i]];
  return n;
}

/**
 * Nombre de blocs alloués (y compris vides s'il y en a : un bloc n'est alloué que par set / orInto / fromChunks).
 * @param {SparsePlane} p
 * @returns {number}
 */
export function blockCount(p) { return p.blocks.size; }

/**
 * Liste des blocs NON vides, copiés (modifier le plan ensuite ne change pas le résultat), triés par clé croissante
 * (ordre déterministe, comme bitplane.chunks()).
 * @param {SparsePlane} p
 * @returns {{key:number, bits:Uint8Array}[]}
 */
export function chunks(p) {
  /** @type {{key:number, bits:Uint8Array}[]} */
  const out = [];
  for (const [key, b] of p.blocks) {
    let nonEmpty = false;
    for (let i = 0; i < b.length; i++) if (b[i] !== 0) { nonEmpty = true; break; }
    if (nonEmpty) out.push({ key, bits: b.slice() });
  }
  out.sort((x, y) => x.key - y.key);
  return out;
}

/**
 * Reconstruit un plan depuis des blocs (inverse de chunks). Les blocs absents sont vides ; les blocs vides sont ignorés.
 * @param {{chunk:number, blocksPerBand:number}} shape
 * @param {{key:number, bits:Uint8Array}[]} list
 * @returns {{ok:true, error:null, data:SparsePlane} | {ok:false, error:string, data:null}}
 */
export function fromChunks(shape, list) {
  try {
    const r = createSparse(shape);
    if (!r.ok) return r;
    const p = r.data;
    if (!Array.isArray(list)) return bad('fromChunks: liste attendue');
    for (const c of list) {
      if (!c || !Number.isInteger(c.key) || c.key < 0 || unpackBlockKey(p.blocksPerBand, c.key).band < 0) return bad(`fromChunks: clé de bloc invalide ${c && c.key}`);
      if (!(c.bits instanceof Uint8Array) || c.bits.length !== p.bytesPerChunk) return bad(`fromChunks: bloc ${c.key} de taille invalide`);
      let nonEmpty = false;
      for (let i = 0; i < c.bits.length; i++) if (c.bits[i] !== 0) { nonEmpty = true; break; }
      if (!nonEmpty) continue;
      const dst = new Uint8Array(p.bytesPerChunk);
      dst.set(c.bits);
      const old = p.blocks.get(c.key);
      if (old) for (let i = 0; i < dst.length; i++) dst[i] |= old[i];
      p.blocks.set(c.key, dst);
    }
    return r;
  } catch (e) {
    return bad('fromChunks: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Appelle fn(cx, cy) pour chaque cellule à 1, bloc par bloc dans l'ordre des clés croissantes, puis dans l'ordre des bits
 * du bloc (ligne locale puis colonne locale). Ne lève pas si fn ne lève pas.
 * @param {SparsePlane} p
 * @param {(cx:number, cy:number) => void} fn
 */
export function forEachSet(p, fn) {
  const keys = [...p.blocks.keys()].sort((a, b) => a - b);
  const ch = p.chunk, nbits = ch * ch;
  for (const key of keys) {
    const b = /** @type {Uint8Array} */ (p.blocks.get(key));
    const { bx, byG } = unpackBlockKey(p.blocksPerBand, key);
    if (bx < 0) continue;
    for (let i = 0; i < b.length; i++) {
      let v = b[i];
      if (v === 0) continue;
      for (let k = 0; k < 8; k++) {
        if (!((v >> k) & 1)) continue;
        const bit = i * 8 + k;
        if (bit < nbits) fn(bx * ch + (bit % ch), byG * ch + Math.floor(bit / ch));
      }
    }
  }
}

/**
 * Cellules à 1 sous forme de tableau [cx, cy, cx, cy, ...] (ordre de forEachSet).
 * @param {SparsePlane} p
 * @returns {number[]}
 */
export function cellsOf(p) {
  /** @type {number[]} */
  const out = [];
  forEachSet(p, (cx, cy) => { out.push(cx, cy); });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Fichier de blocs (accessible.bin.gz après gzip) — format « MBL1 », little-endian :
//   0-3   magique ASCII "MBL1"
//   4-7   Uint32 bytesPerChunk (512 pour chunk 64)
//   8-11  Uint32 n = nombre de blocs
//   puis  Uint32 key[n] (clés entières mondiales, croissantes strictement)
//   puis  n * bytesPerChunk octets de bits (même ordre que les clés)
// ---------------------------------------------------------------------------------------------------------------------

const MAGIC_MBL1 = 0x314c424d; // "MBL1" lu en Uint32 little-endian

/**
 * Encode une liste de blocs (sortie de `chunks`) au format MBL1 (non compressé).
 * @param {{key:number, bits:Uint8Array}[]} list triée par clé croissante, tous les blocs de même taille
 * @returns {{ok:true, error:null, data:Uint8Array} | {ok:false, error:string, data:null}}
 */
export function encodeBlocks(list) {
  try {
    if (!Array.isArray(list)) return bad('encodeBlocks: liste attendue');
    const bpc = list.length ? list[0].bits.length : 512;
    const out = new Uint8Array(12 + list.length * (4 + bpc));
    const dv = new DataView(out.buffer);
    dv.setUint32(0, MAGIC_MBL1, true); dv.setUint32(4, bpc, true); dv.setUint32(8, list.length, true);
    let prev = -1;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!Number.isInteger(c.key) || c.key <= prev || c.key >= 2 ** 31) return bad('encodeBlocks: clés non strictement croissantes ou hors limites');
      if (!(c.bits instanceof Uint8Array) || c.bits.length !== bpc) return bad('encodeBlocks: blocs de tailles différentes');
      prev = c.key;
      dv.setUint32(12 + 4 * i, c.key, true);
      out.set(c.bits, 12 + 4 * list.length + i * bpc);
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return bad('encodeBlocks: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Décode un fichier MBL1 en liste de blocs. Valide la taille exacte et l'ordre des clés.
 * @param {Uint8Array} bytes
 * @returns {{ok:true, error:null, data:{key:number, bits:Uint8Array}[]} | {ok:false, error:string, data:null}}
 */
export function decodeBlocks(bytes) {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length < 12) return bad('decodeBlocks: fichier trop court');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== MAGIC_MBL1) return bad('decodeBlocks: signature "MBL1" absente');
    const bpc = dv.getUint32(4, true), n = dv.getUint32(8, true);
    if (bpc < 1 || bpc > 1 << 20) return bad('decodeBlocks: taille de bloc invalide');
    if (bytes.length !== 12 + n * (4 + bpc)) return bad('decodeBlocks: taille incohérente avec le nombre de blocs');
    /** @type {{key:number, bits:Uint8Array}[]} */
    const out = [];
    let prev = -1;
    for (let i = 0; i < n; i++) {
      const key = dv.getUint32(12 + 4 * i, true);
      if (key <= prev || key >= 2 ** 31) return bad('decodeBlocks: clés non strictement croissantes');
      prev = key;
      const off = 12 + 4 * n + i * bpc;
      out.push({ key, bits: bytes.slice(off, off + bpc) });
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return bad('decodeBlocks: ' + (e instanceof Error ? e.message : String(e)));
  }
}

// Ré-export pratique pour les appelants qui n'ont que le plan sous la main.
export { packBlockKey, unpackBlockKey };
