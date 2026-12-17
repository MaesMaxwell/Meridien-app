// @ts-check
/**
 * photo-meta.js — extraction de la position et de la date d'un fichier JPEG ou HEIC/HEIF à partir de ses premiers octets
 * (docs/SPEC_SOUVENIRS.md §1a, étape S2). Cœur pur : aucun DOM, aucun réseau, aucune image décodée, aucune vignette lue.
 *
 * Deux niveaux d'API :
 *  1. `inspectHead(buf)` : SYNCHRONE, travaille sur les premiers octets (ex. 64 Kio). Rend soit un résultat final, soit une
 *     demande de seconde lecture ciblée `{offset, length}` quand l'Exif est hors de la fenêtre.
 *  2. `readPhotoMeta(readRange, opts)` : ASYNCHRONE, orchestre au plus DEUX lectures (la fenêtre initiale, puis la plage ciblée).
 *     `readRange(offset, length)` est INJECTÉ : `blobReader(file)` en navigateur (File.slice), `bufferReader(u8)` en Node.
 *     Jamais plus de `readBytes` octets par lecture.
 *
 * JPEG : on parcourt les marqueurs jusqu'à l'APP1 « Exif\0\0 » (arrêt au SOS : pas d'Exif). HEIC : boîtes ISOBMFF
 * ftyp > meta > iinf (item de type 'Exif') + iloc (offset/longueur ; méthode 0 = fichier, 1 = idat), puis les 4 octets
 * d'en-tête (décalage du TIFF) avant le bloc TIFF lu par exif.js. Seule la première extension (extent) de l'item est suivie.
 *
 * Résultat : {ok, error, data}. ok:true avec hasLocation:false pour tout fichier lisible sans position (sans Exif, PNG,
 * GPS invalide...) ; ok:false seulement pour une lecture impossible ou une structure Exif corrompue. Ne lève jamais.
 */

import { parseTiff } from './exif.js';

/** @typedef {import('./exif.js').ExifData} ExifData */
/** @typedef {ExifData & {format:'jpeg'|'heic'|'png'|'unknown', hasExif:boolean, reads:number}} PhotoMeta */
/** @typedef {{ok:true, error:null, data:PhotoMeta}|{ok:false, error:string, data:null}} PhotoMetaResult */
/** @typedef {{offset:number, length:number}} ReadRange */
/** @typedef {(offset:number, length:number)=>Promise<ArrayBuffer|Uint8Array>} RangeReader */

/** Taille de la fenêtre de lecture par défaut (config souvenirs.readBytes). */
export const DEFAULT_READ_BYTES = 65536;
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'avif', 'avis']);

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function fail(error) { return { ok: false, error, data: null }; }
/** @param {Uint8Array} u @param {number} p @returns {string} 4 caractères ASCII */
function fourcc(u, p) { return String.fromCharCode(u[p], u[p + 1], u[p + 2], u[p + 3]); }
/** @param {ArrayBuffer|Uint8Array} b @returns {Uint8Array} */
function asU8(b) { return b instanceof Uint8Array ? b : new Uint8Array(b); }

/** Résultat « fichier lisible sans position » (ok) pour un format et un motif donnés. */
function noLocation(/** @type {PhotoMeta['format']} */ format, /** @type {string} */ reason, hasExif, reads) {
  return /** @type {PhotoMetaResult} */ ({
    ok: true, error: null,
    data: { format, hasExif, reads, hasLocation: false, reason, lat: null, lon: null, latMicro: null, lonMicro: null, t: null, tq: 'none', hasDate: false },
  });
}

/** Détecte le format depuis la signature. @param {Uint8Array} u @returns {'jpeg'|'heic'|'png'|'unknown'} */
export function detectFormat(u) {
  if (u.length >= 3 && u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return 'jpeg';
  if (u.length >= 8 && u[0] === 0x89 && fourcc(u, 1) === 'PNG\r') return 'png';
  if (u.length >= 12 && fourcc(u, 4) === 'ftyp') {
    const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
    const size = Math.min(dv.getUint32(0), u.length);
    if (HEIF_BRANDS.has(fourcc(u, 8))) return 'heic';
    for (let p = 16; p + 4 <= size; p += 4) if (HEIF_BRANDS.has(fourcc(u, p))) return 'heic'; // marques compatibles
  }
  return 'unknown';
}

/**
 * Parcourt les segments JPEG à partir de `pos` jusqu'à l'APP1 Exif.
 * @param {Uint8Array} u @param {number} pos début d'un segment (0xFF attendu) @param {number} base décalage absolu de u[0] dans le fichier
 * @param {number} maxLen longueur maximale d'une lecture
 * @returns {{kind:'found', tiff:Uint8Array, truncated:boolean}|{kind:'need', range:ReadRange}|{kind:'none'}}
 */
function walkJpeg(u, pos, base, maxLen) {
  const need = (/** @type {number} */ p, /** @type {number} */ len) => /** @type {const} */ ({ kind: 'need', range: { offset: base + p, length: Math.min(Math.max(len, 4), maxLen) } });
  for (let guard = 0; guard < 4096; guard++) {
    if (pos + 2 > u.length) return need(pos, maxLen);
    if (u[pos] !== 0xff) return { kind: 'none' }; // désynchronisé : pas de poursuite
    let m = u[pos + 1];
    while (m === 0xff && pos + 2 < u.length) { pos++; m = u[pos + 1]; } // octets de remplissage
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { pos += 2; continue; } // marqueurs sans longueur
    if (m === 0xd9 || m === 0xda) return { kind: 'none' }; // EOI / début des données image
    if (pos + 4 > u.length) return need(pos, maxLen);
    const segLen = (u[pos + 2] << 8) | u[pos + 3]; // inclut ces 2 octets
    if (segLen < 2) return { kind: 'none' };
    const segEnd = pos + 2 + segLen;
    if (m === 0xe1) {
      if (pos + 10 > u.length) return need(pos, maxLen);
      if (fourcc(u, pos + 4) === 'Exif' && u[pos + 8] === 0 && u[pos + 9] === 0) {
        if (segEnd <= u.length) return { kind: 'found', tiff: u.subarray(pos + 10, segEnd), truncated: false };
        if (base > 0) return { kind: 'found', tiff: u.subarray(pos + 10, u.length), truncated: true }; // 2e lecture : on prend ce qu'on a
        return need(pos, segLen + 2); // segment coupé par la fenêtre : 2e lecture ciblée de CE segment
      }
    }
    pos = segEnd;
  }
  return { kind: 'none' };
}

/**
 * Cherche l'item Exif d'un HEIC dans les boîtes visibles.
 * @param {Uint8Array} u
 * @returns {{kind:'found', offset:number, length:number}|{kind:'idat', tiffAt:number, length:number}|{kind:'none', reason:string}}
 */
function findHeicExif(u) {
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  /** @param {number} start @param {number} end @param {(type:string, ps:number, pe:number, realEnd:number)=>void} cb */
  const boxes = (start, end, cb) => {
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p), hdr = 8;
      const type = fourcc(u, p + 4);
      if (size === 1) { if (p + 16 > end) break; size = dv.getUint32(p + 8) * 4294967296 + dv.getUint32(p + 12); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr) break;
      cb(type, p + hdr, Math.min(p + size, end), p + size);
      p += size;
    }
  };
  /** @type {number|null} */ let exifId = null;
  /** @type {{id:number, method:number, off:number, len:number}[]} */ const locs = [];
  let idatStart = -1;
  let metaSeen = false;
  boxes(0, u.length, (type, ps, pe) => {
    if (type !== 'meta') return;
    metaSeen = true;
    boxes(ps + 4, pe, (t2, ps2, pe2) => { // meta est une « full box » : 4 octets version/flags
      if (t2 === 'idat') idatStart = ps2;
      else if (t2 === 'iinf') {
        const v = u[ps2];
        boxes(ps2 + 4 + (v === 0 ? 2 : 4), pe2, (t3, ps3, pe3) => {
          if (t3 !== 'infe' || exifId !== null) return;
          const iv = u[ps3];
          if (iv < 2 || ps3 + (iv === 2 ? 12 : 14) > pe3) return;
          const id = iv === 2 ? dv.getUint16(ps3 + 4) : dv.getUint32(ps3 + 4);
          if (fourcc(u, ps3 + (iv === 2 ? 8 : 10)) === 'Exif') exifId = id;
        });
      } else if (t2 === 'iloc') {
        const v = u[ps2];
        if (v > 2 || ps2 + 8 > pe2) return;
        const offSz = u[ps2 + 4] >> 4, lenSz = u[ps2 + 4] & 15, baseSz = u[ps2 + 5] >> 4, idxSz = v >= 1 ? u[ps2 + 5] & 15 : 0;
        /** @param {number} p @param {number} n */
        const rd = (p, n) => (n === 0 ? 0 : n === 4 ? dv.getUint32(p) : n === 8 ? dv.getUint32(p) * 4294967296 + dv.getUint32(p + 4) : -1);
        let p = ps2 + 6;
        let count;
        if (v < 2) { count = dv.getUint16(p); p += 2; } else { count = dv.getUint32(p); p += 4; }
        for (let i = 0; i < count && p < pe2; i++) {
          const id = v < 2 ? dv.getUint16(p) : dv.getUint32(p); p += v < 2 ? 2 : 4;
          let method = 0;
          if (v >= 1) { method = dv.getUint16(p) & 15; p += 2; }
          p += 2; // data_reference_index
          const baseOff = rd(p, baseSz); p += baseSz;
          const ec = dv.getUint16(p); p += 2;
          let first = null;
          for (let e = 0; e < ec; e++) {
            if (v >= 1 && idxSz) p += idxSz;
            const eo = rd(p, offSz); p += offSz;
            const el = rd(p, lenSz); p += lenSz;
            if (p > pe2 || eo < 0 || el < 0 || baseOff < 0) { first = first || null; break; }
            if (!first) first = { id, method, off: baseOff + eo, len: el };
          }
          if (first) locs.push(first);
        }
      }
    });
  });
  if (!metaSeen) return { kind: 'none', reason: 'meta_hors_fenetre' };
  if (exifId === null) return { kind: 'none', reason: 'sans_exif' };
  const loc = locs.find((l) => l.id === exifId);
  if (!loc || loc.len < 8) return { kind: 'none', reason: 'sans_exif' };
  if (loc.method === 1) return idatStart >= 0 ? { kind: 'idat', tiffAt: idatStart + loc.off, length: loc.len } : { kind: 'none', reason: 'exif_hors_fenetre' };
  if (loc.method !== 0) return { kind: 'none', reason: 'exif_methode_non_geree' };
  return { kind: 'found', offset: loc.off, length: loc.len };
}

/** Parse un payload d'item Exif HEIC : 4 octets (décalage du TIFF) puis les données. @returns {PhotoMetaResult} */
function parseHeicItem(/** @type {Uint8Array} */ item, /** @type {boolean} */ truncated, /** @type {number} */ reads) {
  if (item.length < 12) return fail('photo-meta: item Exif HEIC trop court');
  const skip = new DataView(item.buffer, item.byteOffset, item.byteLength).getUint32(0);
  if (4 + skip + 8 > item.length) return fail('photo-meta: décalage TIFF HEIC invalide');
  return fromTiff('heic', item.subarray(4 + skip), truncated, reads);
}

/** @returns {PhotoMetaResult} */
function fromTiff(/** @type {PhotoMeta['format']} */ format, /** @type {Uint8Array} */ tiff, /** @type {boolean} */ truncated, /** @type {number} */ reads) {
  const r = parseTiff(tiff, { truncated });
  if (!r.ok) return fail(`photo-meta: ${format}: ${r.error}`);
  return { ok: true, error: null, data: { ...r.data, format, hasExif: true, reads } };
}

/**
 * Analyse les premiers octets d'un fichier.
 * @param {ArrayBuffer|Uint8Array} head premiers octets (jusqu'à `readBytes`)
 * @param {{readBytes?:number}} [opts]
 * @returns {{ok:true, error:null, data:{state:'done', result:PhotoMetaResult}|{state:'need', format:'jpeg'|'heic', range:ReadRange, jpegPos:number}}|{ok:false, error:string, data:null}}
 */
export function inspectHead(head, opts = {}) {
  try {
    if (!(head instanceof ArrayBuffer || head instanceof Uint8Array)) return fail('photo-meta: entrée non binaire');
    const u = asU8(head);
    const maxLen = opts.readBytes || DEFAULT_READ_BYTES;
    if (u.length === 0) return fail('photo-meta: fichier vide');
    const format = detectFormat(u);
    const done = (/** @type {PhotoMetaResult} */ result) => /** @type {const} */ ({ ok: true, error: null, data: { state: 'done', result } });
    if (format === 'png' || format === 'unknown') return done(noLocation(format, 'sans_metadonnees', false, 1));
    if (format === 'jpeg') {
      const w = walkJpeg(u, 2, 0, maxLen);
      if (w.kind === 'found') return done(fromTiff('jpeg', w.tiff, w.truncated, 1));
      if (w.kind === 'need') return { ok: true, error: null, data: { state: 'need', format: 'jpeg', range: w.range, jpegPos: w.range.offset } };
      return done(noLocation('jpeg', 'sans_exif', false, 1));
    }
    const h = findHeicExif(u);
    if (h.kind === 'none') return done(noLocation('heic', h.reason, false, 1));
    if (h.kind === 'idat') {
      const end = Math.min(h.tiffAt + h.length, u.length);
      if (h.tiffAt >= u.length) return done(noLocation('heic', 'exif_hors_fenetre', true, 1));
      return done(parseHeicItem(u.subarray(h.tiffAt, end), h.tiffAt + h.length > u.length, 1));
    }
    const want = Math.min(h.length, maxLen); // jamais plus de readBytes : le reste (vignette) ne nous sert pas
    if (h.offset + want <= u.length) return done(parseHeicItem(u.subarray(h.offset, h.offset + want), want < h.length, 1));
    return { ok: true, error: null, data: { state: 'need', format: 'heic', range: { offset: h.offset, length: want }, jpegPos: 0 } };
  } catch (e) {
    return fail('photo-meta: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Termine l'analyse avec la plage de la seconde lecture ciblée.
 * @param {'jpeg'|'heic'} format @param {ReadRange} range plage demandée par inspectHead @param {ArrayBuffer|Uint8Array} buf octets lus
 * @returns {PhotoMetaResult}
 */
export function finishWithRange(format, range, buf) {
  try {
    const u = asU8(buf);
    if (u.length === 0) return noLocation(format, 'exif_hors_fenetre', false, 2);
    if (format === 'heic') return parseHeicItem(u, u.length < range.length, 2);
    // JPEG : la plage commence à une frontière de segment ; on reprend le parcours (une seule relecture autorisée).
    const w = walkJpeg(u, 0, range.offset, range.length);
    if (w.kind === 'found') return fromTiff('jpeg', w.tiff, w.truncated, 2);
    return noLocation('jpeg', w.kind === 'need' ? 'exif_hors_fenetre' : 'sans_exif', false, 2);
  } catch (e) {
    return fail('photo-meta: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Lit position + date d'un fichier via un lecteur de plages injecté (au plus 2 lectures).
 * @param {RangeReader} readRange
 * @param {{readBytes?:number}} [opts]
 * @returns {Promise<PhotoMetaResult>}
 */
export async function readPhotoMeta(readRange, opts = {}) {
  try {
    const readBytes = opts.readBytes || DEFAULT_READ_BYTES;
    if (typeof readRange !== 'function') return fail('photo-meta: lecteur absent');
    const head = await readRange(0, readBytes);
    const first = inspectHead(head, { readBytes });
    if (!first.ok) return fail(first.error);
    if (first.data.state === 'done') return first.data.result;
    const second = await readRange(first.data.range.offset, first.data.range.length);
    return finishWithRange(first.data.format, first.data.range, second);
  } catch (e) {
    return fail('photo-meta: lecture impossible: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** Lecteur de plages pour un Blob/File du navigateur (File.slice ; aucune copie du fichier entier). @param {Blob} blob @returns {RangeReader} */
export function blobReader(blob) {
  return (offset, length) => blob.slice(offset, offset + length).arrayBuffer();
}

/** Lecteur de plages pour un tampon en mémoire (Node, tests). @param {Uint8Array} u8 @returns {RangeReader} */
export function bufferReader(u8) {
  return async (offset, length) => u8.slice(offset, offset + length);
}

/**
 * Résumé d'un lot : « sur N fichiers, M avec position, K sans ». Les fichiers illisibles (ok:false) sont comptés à part.
 * @param {PhotoMetaResult[]} results
 * @returns {{ok:true, error:null, data:{total:number, withLocation:number, withoutLocation:number, withDate:number, errors:number,
 *   byFormat:{jpeg:number,heic:number,png:number,unknown:number}, verdict:'empty'|'none'|'partial'|'all', text:string}}|{ok:false,error:string,data:null}}
 */
export function summarizePhotoResults(results) {
  try {
    if (!Array.isArray(results)) return fail('summary: liste attendue');
    const byFormat = { jpeg: 0, heic: 0, png: 0, unknown: 0 };
    let withLocation = 0, withoutLocation = 0, withDate = 0, errors = 0;
    for (const r of results) {
      if (!r || !r.ok || !r.data) { errors++; continue; }
      byFormat[r.data.format] = (byFormat[r.data.format] || 0) + 1;
      if (r.data.hasLocation) withLocation++; else withoutLocation++;
      if (r.data.hasDate) withDate++;
    }
    const total = results.length;
    const verdict = total === 0 ? 'empty' : withLocation === 0 ? 'none' : withLocation + errors === total && withoutLocation === 0 ? 'all' : 'partial';
    let text = `Sur ${total} fichier${total > 1 ? 's' : ''}, ${withLocation} avec position, ${withoutLocation} sans`;
    if (errors > 0) text += `, ${errors} illisible${errors > 1 ? 's' : ''}`;
    return { ok: true, error: null, data: { total, withLocation, withoutLocation, withDate, errors, byFormat, verdict, text } };
  } catch (e) {
    return fail('summary: ' + (e instanceof Error ? e.message : String(e)));
  }
}
