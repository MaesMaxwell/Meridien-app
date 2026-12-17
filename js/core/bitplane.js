// @ts-check
/**
 * bitplane.js — plan de bits nx × ny stocké par BLOCS (ARCHITECTURE §3, §6).
 *
 * Disposition mémoire (identique à celle des blocs persistés, pour que chunks()/fromChunks() soient de simples copies) :
 *  - le plan est découpé en blocs de `chunk` × `chunk` cellules (64 par défaut) ;
 *  - bloc (bx, by) -> clé `key = by * ncx + bx`, avec ncx = ceil(nx / chunk) ;
 *  - un bloc occupe chunk*chunk/8 octets (512 pour 64) ; bit local = ly * chunk + lx ;
 *  - dans un octet, le bit de poids faible est la cellule d'indice le plus petit (LSB first) ;
 *  - les cellules du bord hors emprise (lx/ly au-delà de nx/ny) ne sont jamais mises à 1.
 * Format de bloc sérialisé : {key:number, bits:Uint8Array(chunk*chunk/8)} — little-endian sans objet, portable.
 *
 * Contrat : aucune fonction ne lève sur coordonnée invalide ; set renvoie false, get renvoie 0.
 * Seules les fonctions de construction (createPlane / fromChunks) valident leurs paramètres et renvoient {ok,error,data}.
 */

/**
 * @typedef {Object} Plane
 * @property {number} nx
 * @property {number} ny
 * @property {number} chunk côté de bloc (puissance de 2, >= 8)
 * @property {number} shift log2(chunk)
 * @property {number} ncx nombre de blocs en x
 * @property {number} ncy nombre de blocs en y
 * @property {number} bytesPerChunk
 * @property {Uint8Array} data ncx*ncy*bytesPerChunk octets
 */

/** Table de popcount d'un octet. */
const POP = new Uint8Array(256);
for (let i = 1; i < 256; i++) POP[i] = (i & 1) + POP[i >> 1];

/**
 * Crée un plan vide.
 * @param {number} nx
 * @param {number} ny
 * @param {number} [chunk=64]
 * @returns {{ok:true, error:null, data:Plane} | {ok:false, error:string, data:null}}
 */
export function createPlane(nx, ny, chunk = 64) {
  try {
    if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx < 1 || ny < 1) return bad('createPlane: nx/ny entiers >= 1 attendus');
    if (!Number.isInteger(chunk) || chunk < 8 || (chunk & (chunk - 1)) !== 0) return bad('createPlane: chunk puissance de 2 >= 8 attendu');
    const shift = Math.log2(chunk);
    const ncx = Math.ceil(nx / chunk);
    const ncy = Math.ceil(ny / chunk);
    const bytesPerChunk = (chunk * chunk) >> 3;
    const total = ncx * ncy * bytesPerChunk;
    if (total > 2 ** 31) return bad('createPlane: plan trop grand');
    return { ok: true, error: null, data: { nx, ny, chunk, shift, ncx, ncy, bytesPerChunk, data: new Uint8Array(total) } };
  } catch (e) {
    return bad('createPlane: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Position (octet, masque) d'une cellule ; octet = -1 si hors plan.
 * @param {Plane} p
 * @param {number} cx
 * @param {number} cy
 * @returns {number} offset dans p.data, ou -1 ; le masque se déduit via bitMask
 */
function byteIndex(p, cx, cy) {
  if (!(cx >= 0 && cy >= 0 && cx < p.nx && cy < p.ny) || cx !== (cx | 0) || cy !== (cy | 0)) return -1;
  const m = p.chunk - 1;
  const key = (cy >> p.shift) * p.ncx + (cx >> p.shift);
  const bit = (cy & m) * p.chunk + (cx & m);
  return key * p.bytesPerChunk + (bit >> 3);
}

/**
 * Met une cellule à 1.
 * @param {Plane} p
 * @param {number} cx
 * @param {number} cy
 * @returns {boolean} true si la cellule est dans le plan (et donc a été mise à 1)
 */
export function set(p, cx, cy) {
  const i = byteIndex(p, cx, cy);
  if (i < 0) return false;
  p.data[i] |= 1 << ((((cy & (p.chunk - 1)) * p.chunk) + (cx & (p.chunk - 1))) & 7);
  return true;
}

/**
 * Lit une cellule.
 * @param {Plane} p
 * @param {number} cx
 * @param {number} cy
 * @returns {0|1} 0 si hors plan
 */
export function get(p, cx, cy) {
  const i = byteIndex(p, cx, cy);
  if (i < 0) return 0;
  return /** @type {0|1} */ ((p.data[i] >> ((((cy & (p.chunk - 1)) * p.chunk) + (cx & (p.chunk - 1))) & 7)) & 1);
}

/**
 * Deux plans ont-ils la même géométrie ?
 * @param {Plane} a
 * @param {Plane} b
 * @returns {boolean}
 */
export function sameShape(a, b) {
  return a.nx === b.nx && a.ny === b.ny && a.chunk === b.chunk;
}

/**
 * OU en place : dst |= src. Renvoie false (sans rien modifier) si les géométries diffèrent.
 * @param {Plane} dst
 * @param {Plane} src
 * @returns {boolean}
 */
export function orInto(dst, src) {
  if (!sameShape(dst, src)) return false;
  const d = dst.data, s = src.data;
  for (let i = 0; i < d.length; i++) d[i] |= s[i];
  return true;
}

/**
 * OU de deux plans -> nouveau plan. `ok:false` si géométries différentes.
 * @param {Plane} a
 * @param {Plane} b
 * @returns {{ok:true, error:null, data:Plane} | {ok:false, error:string, data:null}}
 */
export function or(a, b) {
  if (!sameShape(a, b)) return bad('or: plans de géométries différentes');
  const r = createPlane(a.nx, a.ny, a.chunk);
  if (!r.ok) return r;
  r.data.data.set(a.data);
  orInto(r.data, b);
  return r;
}

/**
 * Remet le plan à zéro.
 * @param {Plane} p
 */
export function clear(p) { p.data.fill(0); }

/**
 * Nombre de cellules à 1.
 * @param {Plane} p
 * @returns {number}
 */
export function count(p) {
  let n = 0;
  const d = p.data;
  for (let i = 0; i < d.length; i++) n += POP[d[i]];
  return n;
}

/**
 * Liste des blocs NON vides, copiés (modifier le plan ensuite ne change pas le résultat).
 * @param {Plane} p
 * @returns {{key:number, bits:Uint8Array}[]}
 */
export function chunks(p) {
  /** @type {{key:number, bits:Uint8Array}[]} */
  const out = [];
  const n = p.ncx * p.ncy;
  const b = p.bytesPerChunk;
  for (let key = 0; key < n; key++) {
    const off = key * b;
    let nonEmpty = false;
    for (let i = 0; i < b; i++) if (p.data[off + i] !== 0) { nonEmpty = true; break; }
    if (nonEmpty) out.push({ key, bits: p.data.slice(off, off + b) });
  }
  return out;
}

/**
 * Reconstruit un plan depuis des blocs (inverse de chunks). Les blocs absents sont vides.
 * Les bits des cellules hors emprise (bord) sont effacés par sécurité.
 * @param {number} nx
 * @param {number} ny
 * @param {number} chunk
 * @param {{key:number, bits:Uint8Array}[]} list
 * @returns {{ok:true, error:null, data:Plane} | {ok:false, error:string, data:null}}
 */
export function fromChunks(nx, ny, chunk, list) {
  try {
    const r = createPlane(nx, ny, chunk);
    if (!r.ok) return r;
    const p = r.data;
    if (!Array.isArray(list)) return bad('fromChunks: liste attendue');
    for (const c of list) {
      if (!c || !Number.isInteger(c.key) || c.key < 0 || c.key >= p.ncx * p.ncy) return bad(`fromChunks: clé de bloc invalide ${c && c.key}`);
      if (!(c.bits instanceof Uint8Array) || c.bits.length !== p.bytesPerChunk) return bad(`fromChunks: bloc ${c.key} de taille invalide`);
      p.data.set(c.bits, c.key * p.bytesPerChunk);
    }
    maskOutside(p);
    return r;
  } catch (e) {
    return bad('fromChunks: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Efface les bits situés hors de l'emprise nx × ny (cellules de remplissage des blocs de bord).
 * @param {Plane} p
 */
function maskOutside(p) {
  if (p.nx % p.chunk === 0 && p.ny % p.chunk === 0) return;
  for (let by = 0; by < p.ncy; by++) {
    for (let bx = 0; bx < p.ncx; bx++) {
      const edgeX = (bx + 1) * p.chunk > p.nx;
      const edgeY = (by + 1) * p.chunk > p.ny;
      if (!edgeX && !edgeY) continue;
      const base = (by * p.ncx + bx) * p.bytesPerChunk;
      for (let ly = 0; ly < p.chunk; ly++) {
        for (let lx = 0; lx < p.chunk; lx++) {
          if (bx * p.chunk + lx >= p.nx || by * p.chunk + ly >= p.ny) {
            const bit = ly * p.chunk + lx;
            p.data[base + (bit >> 3)] &= ~(1 << (bit & 7));
          }
        }
      }
    }
  }
}

/**
 * Construit un plan depuis un bitmap « ligne par ligne » (format de accessible.bin : nx*ny bits,
 * cellule (cx,cy) = bit cy*nx+cx, LSB first dans chaque octet, sans remplissage entre lignes).
 * @param {number} nx
 * @param {number} ny
 * @param {number} chunk
 * @param {Uint8Array} bytes longueur >= ceil(nx*ny/8)
 * @returns {{ok:true, error:null, data:Plane} | {ok:false, error:string, data:null}}
 */
export function fromRowMajor(nx, ny, chunk, bytes) {
  try {
    const r = createPlane(nx, ny, chunk);
    if (!r.ok) return r;
    if (!(bytes instanceof Uint8Array) || bytes.length < Math.ceil((nx * ny) / 8)) return bad('fromRowMajor: octets insuffisants');
    const p = r.data;
    for (let cy = 0; cy < ny; cy++) {
      const rowBase = cy * nx;
      for (let cx = 0; cx < nx; cx++) {
        const bit = rowBase + cx;
        if ((bytes[bit >> 3] >> (bit & 7)) & 1) set(p, cx, cy);
      }
    }
    return r;
  } catch (e) {
    return bad('fromRowMajor: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Clé de bloc contenant une cellule ; -1 si hors plan.
 * @param {Plane} p
 * @param {number} cx
 * @param {number} cy
 * @returns {number}
 */
export function chunkKeyOf(p, cx, cy) {
  if (!(cx >= 0 && cy >= 0 && cx < p.nx && cy < p.ny)) return -1;
  return (Math.floor(cy) >> p.shift) * p.ncx + (Math.floor(cx) >> p.shift);
}
