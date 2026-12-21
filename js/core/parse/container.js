// @ts-check
/**
 * parse/container.js — conteneurs : gzip et ZIP (lecture en flux, mémoire bornée). Dépend de vendor/fflate uniquement.
 *
 * Source d'octets abstraite (pour ne jamais exiger qu'un gros fichier tienne en mémoire) :
 *   ByteSource = { size:number, read(offset:number, length:number): Promise<Uint8Array> }
 *   - Navigateur : { size: file.size, read: async (o,l) => new Uint8Array(await file.slice(o, o+l).arrayBuffer()) } (fait par js/app) ;
 *   - Mémoire / tests : `bytesSource(uint8array)` ci-dessous.
 *
 * ZIP : lecture du répertoire central (EOCD + ZIP64), méthodes 0 (stocké) et 8 (deflate). Chiffrement non supporté.
 * Les entrées sont lues par tranches de `chunkSize` (1 Mio) puis décompressées en flux par fflate.Inflate : on peut balayer
 * un export.xml de plusieurs Go sans le charger. Un plafond `maxBytes` en sortie protège des « bombes » de décompression.
 *
 * Aucune fonction asynchrone ne rejette : toutes renvoient {ok,error,data}.
 */

import { Inflate, Gunzip } from '../../../vendor/fflate/fflate.js';

/**
 * @typedef {{size:number, read:(offset:number, length:number)=>Promise<Uint8Array>}} ByteSource
 * @typedef {{name:string, method:number, compressedSize:number, size:number, localOffset:number, flags:number, isDir:boolean, encrypted:boolean}} ZipEntry
 */

/** Plafond de sortie par défaut pour une entrée / un gunzip en mémoire (512 Mio). */
export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const CHUNK = 1 << 20;
/**
 * Tranche d'entrée compressée poussée d'un coup à fflate. Une tranche de N octets peut se décompresser en ~1032*N octets
 * au pire (deflate) : 16 Kio d'entrée => au plus ~16 Mio de sortie en un morceau, quel que soit le taux de compression.
 */
const IN_SLICE = 16 * 1024;
/** Taille maximale d'un morceau transmis à onChunk (la sortie d'fflate est redécoupée en vues, sans copie). */
const OUT_PIECE = 4 * 1024 * 1024;

/**
 * Pousse `slice` dans un flux fflate par sous-tranches de IN_SLICE octets (borne la sortie instantanée).
 * @param {{push:(c:Uint8Array, final?:boolean)=>void}} stream
 * @param {Uint8Array} slice
 * @param {boolean} last true si c'est la dernière tranche du flux
 */
function pushSliced(stream, slice, last) {
  if (slice.length === 0) { stream.push(slice, last); return; }
  for (let o = 0; o < slice.length; o += IN_SLICE) {
    const e = Math.min(slice.length, o + IN_SLICE);
    stream.push(slice.subarray(o, e), last && e === slice.length);
  }
}

/**
 * Transmet `c` à onChunk en morceaux de OUT_PIECE octets au plus.
 * @param {Uint8Array} c
 * @param {(chunk:Uint8Array)=>void} onChunk
 */
function emitPieces(c, onChunk) {
  for (let o = 0; o < c.length; o += OUT_PIECE) onChunk(c.subarray(o, Math.min(c.length, o + OUT_PIECE)));
}

/**
 * Source d'octets sur un Uint8Array en mémoire.
 * @param {Uint8Array} u8
 * @returns {ByteSource}
 */
export function bytesSource(u8) {
  return { size: u8.length, read: async (o, l) => u8.subarray(o, Math.min(u8.length, o + l)) };
}

/**
 * Détecte le type d'un contenu d'après ses premiers octets (>= 12 conseillés).
 * @param {Uint8Array} head
 * @returns {'gzip'|'zip'|'fit'|'xml'|'unknown'}
 */
export function sniff(head) {
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5) && (head[3] === 4 || head[3] === 6)) return 'zip';
  // FIT : en-tête de 12/14 octets, signature ASCII ".FIT" aux octets 8..11.
  if (head.length >= 12 && head[8] === 0x2e && head[9] === 0x46 && head[10] === 0x49 && head[11] === 0x54) return 'fit';
  // XML / texte : on saute BOM et blancs, on cherche '<'.
  let i = 0;
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) i = 3;
  while (i < head.length && (head[i] === 0x20 || head[i] === 0x0a || head[i] === 0x0d || head[i] === 0x09)) i++;
  if (head[i] === 0x3c) return 'xml';
  return 'unknown';
}

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Le trailer gzip contient la taille d'origine modulo 2^32 (little-endian).
 * @param {Uint8Array} last 4 derniers octets
 * @param {number} total octets décompressés
 */
function isizeMatches(last, total) {
  if (last.length < 4) return false;
  const isize = (last[0] | (last[1] << 8) | (last[2] << 16) | (last[3] << 24)) >>> 0;
  return isize === total % 4294967296;
}

/**
 * Décompresse du gzip EN MÉMOIRE (fichiers de trace de taille raisonnable), avec plafond de sortie.
 * @param {Uint8Array} bytes
 * @param {{maxBytes?:number}} [opts]
 * @returns {{ok:true,error:null,data:Uint8Array}|{ok:false,error:string,data:null}}
 */
export function gunzip(bytes, opts = {}) {
  try {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!(bytes instanceof Uint8Array)) return fail('gunzip: Uint8Array attendu');
    if (sniff(bytes) !== 'gzip') return fail('gunzip: ce n\'est pas un flux gzip (signature 1f 8b absente)');
    /** @type {Uint8Array[]} */
    const parts = [];
    let total = 0;
    let over = false;
    const g = new Gunzip((chunk) => {
      total += chunk.length;
      if (total > maxBytes) { over = true; throw new Error('sortie gzip au-delà du plafond'); }
      parts.push(chunk);
    });
    try {
      for (let o = 0; o < bytes.length; o += CHUNK) pushSliced(g, bytes.subarray(o, Math.min(bytes.length, o + CHUNK)), o + CHUNK >= bytes.length);
    } catch (e) {
      return fail(over ? `gunzip: contenu décompressé > ${maxBytes} octets (refusé)` : 'gunzip: données corrompues (' + msg(e) + ')');
    }
    // Détection de troncature : ISIZE (4 derniers octets, taille d'origine mod 2^32) doit égaler la sortie.
    if (!isizeMatches(bytes.subarray(bytes.length - 4), total)) return fail('gunzip: flux gzip tronqué ou corrompu (taille finale incohérente)');
    const out = new Uint8Array(total);
    let p = 0;
    for (const c of parts) { out.set(c, p); p += c.length; }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('gunzip: ' + msg(e));
  }
}

/**
 * Décompresse un gzip en flux depuis une source ; chaque morceau décompressé est transmis à onChunk (synchrone).
 * @param {ByteSource} source
 * @param {(chunk:Uint8Array)=>void} onChunk
 * @param {{maxBytes?:number}} [opts]
 * @returns {Promise<{ok:true,error:null,data:{bytes:number}}|{ok:false,error:string,data:null}>}
 */
export async function streamGunzip(source, onChunk, opts = {}) {
  try {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    let total = 0;
    /** @type {string|null} */
    let stop = null;
    const g = new Gunzip((chunk) => {
      total += chunk.length;
      if (total > maxBytes) { stop = `contenu décompressé > ${maxBytes} octets (refusé)`; throw new Error(stop); }
      emitPieces(chunk, onChunk);
    });
    for (let o = 0; o < source.size; o += CHUNK) {
      const slice = await source.read(o, Math.min(CHUNK, source.size - o));
      try { pushSliced(g, slice, o + CHUNK >= source.size); } catch (e) { return fail('streamGunzip: ' + (stop ?? 'données corrompues (' + msg(e) + ')')); }
    }
    if (source.size < 4 || !isizeMatches(await source.read(source.size - 4, 4), total)) return fail('streamGunzip: flux gzip tronqué ou corrompu (taille finale incohérente)');
    return { ok: true, error: null, data: { bytes: total } };
  } catch (e) {
    return fail('streamGunzip: ' + msg(e));
  }
}

// ---------------------------------------------------------------- ZIP

const SIG_EOCD = 0x06054b50, SIG_EOCD64 = 0x06064b50, SIG_LOC64 = 0x07064b50, SIG_CEN = 0x02014b50, SIG_LOC = 0x04034b50;
const MAX_ENTRIES = 2_000_000;
const MAX_CD_BYTES = 512 * 1024 * 1024;

/**
 * Liste les entrées d'un ZIP via son répertoire central (ZIP64 géré). Ne lit que la fin du fichier + le répertoire.
 * @param {ByteSource} source
 * @returns {Promise<{ok:true,error:null,data:ZipEntry[]}|{ok:false,error:string,data:null}>}
 */
export async function listEntries(source) {
  try {
    if (!source || !Number.isFinite(source.size) || typeof source.read !== 'function') return fail('listEntries: source invalide');
    if (source.size < 22) return fail('ZIP invalide : fichier trop court');
    const tailLen = Math.min(source.size, 22 + 65535 + 20 + 56);
    const tailStart = source.size - tailLen;
    const tail = await source.read(tailStart, tailLen);
    const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tv.getUint32(i, true) === SIG_EOCD) { e = i; break; }
    }
    if (e < 0) return fail('ZIP invalide : fin de répertoire central introuvable (fichier tronqué ou pas un ZIP)');
    let count = tv.getUint16(e + 10, true);
    let cdSize = tv.getUint32(e + 12, true);
    let cdOffset = tv.getUint32(e + 16, true);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      // ZIP64 : le localisateur (20 octets) précède l'EOCD ; il pointe l'EOCD64.
      if (e < 20 || tv.getUint32(e - 20, true) !== SIG_LOC64) return fail('ZIP64 invalide : localisateur absent');
      const off64 = Number(tv.getBigUint64(e - 20 + 8, true));
      const h = await source.read(off64, 56);
      const hv = new DataView(h.buffer, h.byteOffset, h.byteLength);
      if (h.length < 56 || hv.getUint32(0, true) !== SIG_EOCD64) return fail('ZIP64 invalide : EOCD64 illisible');
      count = Number(hv.getBigUint64(32, true));
      cdSize = Number(hv.getBigUint64(40, true));
      cdOffset = Number(hv.getBigUint64(48, true));
    }
    if (count > MAX_ENTRIES) return fail(`ZIP refusé : ${count} entrées (plafond ${MAX_ENTRIES})`);
    if (cdSize > MAX_CD_BYTES || cdOffset + cdSize > source.size) return fail('ZIP invalide : répertoire central hors fichier');
    const cd = await source.read(cdOffset, cdSize);
    if (cd.length < cdSize) return fail('ZIP invalide : répertoire central tronqué');
    const dv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    /** @type {ZipEntry[]} */
    const out = [];
    let p = 0;
    while (p + 46 <= cd.length && dv.getUint32(p, true) === SIG_CEN) {
      const flags = dv.getUint16(p + 8, true);
      const method = dv.getUint16(p + 10, true);
      let compressedSize = dv.getUint32(p + 20, true);
      let size = dv.getUint32(p + 24, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      let localOffset = dv.getUint32(p + 42, true);
      if (p + 46 + nameLen + extraLen + commentLen > cd.length) return fail('ZIP invalide : entrée de répertoire tronquée');
      const nameBytes = cd.subarray(p + 46, p + 46 + nameLen);
      // Champ extra ZIP64 (id 0x0001) : valeurs présentes seulement pour les champs à 0xFFFFFFFF, dans cet ordre.
      let x = p + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);
        if (id === 0x0001) {
          let q = x + 4;
          if (size === 0xffffffff && q + 8 <= x + 4 + len) { size = Number(dv.getBigUint64(q, true)); q += 8; }
          if (compressedSize === 0xffffffff && q + 8 <= x + 4 + len) { compressedSize = Number(dv.getBigUint64(q, true)); q += 8; }
          if (localOffset === 0xffffffff && q + 8 <= x + 4 + len) { localOffset = Number(dv.getBigUint64(q, true)); q += 8; }
        }
        x += 4 + len;
      }
      const name = decodeName(nameBytes, (flags & 0x800) !== 0);
      out.push({ name, method, compressedSize, size, localOffset, flags, isDir: name.endsWith('/'), encrypted: (flags & 1) !== 0 });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('listEntries: ' + msg(e));
  }
}

/** Drapeau anti-bruit : un seul log (appelé pour chaque entrée d'archive). */
let nameDecodeLogged = false;

/**
 * Décode un nom d'entrée : UTF-8 si le drapeau est posé ou si c'est de l'UTF-8 valide, sinon latin-1.
 * @param {Uint8Array} b
 * @param {boolean} utf8Flag
 */
function decodeName(b, utf8Flag) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (e) {
    // Attendu pour les archives non UTF-8 (repli latin1) : trace unique, sans nom de fichier.
    if (!nameDecodeLogged) { nameDecodeLogged = true; console.debug('container | nom d\'entrée non UTF-8, repli de décodage | ' + (e instanceof Error ? e.message : String(e))); }
    if (utf8Flag) return new TextDecoder('utf-8').decode(b);
    return new TextDecoder('latin1').decode(b);
  }
}

/**
 * Lit une entrée en flux : onChunk reçoit les morceaux décompressés (synchrone, dans l'ordre).
 * @param {ByteSource} source
 * @param {ZipEntry} entry
 * @param {(chunk:Uint8Array)=>void} onChunk
 * @param {{maxBytes?:number}} [opts]
 * @returns {Promise<{ok:true,error:null,data:{bytes:number}}|{ok:false,error:string,data:null}>}
 */
export async function streamEntry(source, entry, onChunk, opts = {}) {
  try {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    if (entry.isDir) return fail(`streamEntry: "${entry.name}" est un dossier`);
    if (entry.encrypted) return fail(`streamEntry: "${entry.name}" est chiffré (non supporté)`);
    if (entry.method !== 0 && entry.method !== 8) return fail(`streamEntry: méthode de compression ${entry.method} non supportée ("${entry.name}")`);
    if (entry.size > maxBytes) return fail(`streamEntry: "${entry.name}" fait ${entry.size} octets (> plafond ${maxBytes})`);
    const hd = await source.read(entry.localOffset, 30);
    const hv = new DataView(hd.buffer, hd.byteOffset, hd.byteLength);
    if (hd.length < 30 || hv.getUint32(0, true) !== SIG_LOC) return fail(`streamEntry: en-tête local invalide pour "${entry.name}"`);
    const dataStart = entry.localOffset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > source.size) return fail(`streamEntry: données de "${entry.name}" hors fichier (ZIP tronqué)`);
    let total = 0;
    /** @type {string|null} */
    let stop = null;
    const emit = (/** @type {Uint8Array} */ c) => {
      total += c.length;
      if (total > maxBytes) { stop = `"${entry.name}" décompressé > ${maxBytes} octets (refusé)`; throw new Error(stop); }
      emitPieces(c, onChunk);
    };
    const inf = entry.method === 8 ? new Inflate((c) => emit(c)) : null;
    // Entrée vide : rien à décompresser.
    for (let o = dataStart; o < dataEnd; o += CHUNK) {
      const len = Math.min(CHUNK, dataEnd - o);
      const slice = await source.read(o, len);
      if (slice.length !== len) return fail(`streamEntry: lecture incomplète de "${entry.name}"`);
      const last = o + len >= dataEnd;
      try {
        if (inf) pushSliced(inf, slice, last); else emit(slice);
      } catch (e) {
        return fail(`streamEntry: ${stop ?? 'données corrompues dans "' + entry.name + '" (' + msg(e) + ')'}`);
      }
    }
    return { ok: true, error: null, data: { bytes: total } };
  } catch (e) {
    return fail('streamEntry: ' + msg(e));
  }
}

/**
 * Lit une entrée entière en mémoire (traces de taille raisonnable).
 * @param {ByteSource} source
 * @param {ZipEntry} entry
 * @param {{maxBytes?:number}} [opts]
 * @returns {Promise<{ok:true,error:null,data:Uint8Array}|{ok:false,error:string,data:null}>}
 */
export async function readEntry(source, entry, opts = {}) {
  /** @type {Uint8Array[]} */
  const parts = [];
  const r = await streamEntry(source, entry, (c) => { parts.push(c.slice()); }, opts);
  if (!r.ok) return r;
  const out = new Uint8Array(r.data.bytes);
  let p = 0;
  for (const c of parts) { out.set(c, p); p += c.length; }
  return { ok: true, error: null, data: out };
}
