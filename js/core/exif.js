// @ts-check
/**
 * exif.js — lecture d'un bloc TIFF/EXIF (position GPS + date de prise de vue). Cœur pur : ni DOM, ni réseau, ni fichier,
 * et JAMAIS de décodage d'image (docs/SPEC_SOUVENIRS.md §1a, étape S1).
 *
 * Entrée : les octets d'un bloc TIFF (commence par « II*\0 » petit-boutiste ou « MM\0* » gros-boutiste).
 * Lit uniquement : IFD0 (pointeurs 0x8769 Exif et 0x8825 GPS), IFD Exif (DateTimeOriginal 0x9003, OffsetTimeOriginal 0x9011),
 * IFD GPS (réf. et valeurs lat/lon, GPSTimeStamp 0x07, GPSDateStamp 0x1D). La vignette (IFD1) n'est jamais lue.
 *
 * Date, par ordre de qualité : 'gps' (UTC GPS) > 'offset' (DateTimeOriginal + décalage) > 'local' (DateTimeOriginal lu en
 * Europe/Paris, règle d'heure d'été UE codée à la main : pas d'Intl, résultat identique partout) > 'none' (t = null).
 *
 * Position invalide (réf. inconnue, hors bornes, dénominateur nul, NaN, ou exactement 0,0 = « pas de fix ») : ok, hasLocation:false.
 * Structure TIFF corrompue (en-tête, IFD hors du bloc) : ok:false avec un message. Aucune fonction ne lève.
 */

/** @typedef {{hasLocation:boolean, reason:string|null, lat:number|null, lon:number|null, latMicro:number|null, lonMicro:number|null,
 *   t:number|null, tq:'gps'|'offset'|'local'|'none', hasDate:boolean}} ExifData */
/** @typedef {{ok:true, error:null, data:ExifData}|{ok:false, error:string, data:null}} ExifResult */

/** Octets par valeur selon le type TIFF (1 BYTE, 2 ASCII, 3 SHORT, 4 LONG, 5 RATIONAL, 6..12 variantes). */
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
/** Garde-fou : un IFD légitime a quelques dizaines d'entrées. */
const MAX_ENTRIES = 1024;

/** Erreur interne de structure (jamais exposée : convertie en {ok:false}). */
class ExifStructError extends Error {}

/**
 * Lit un IFD à `off` (relatif au début du bloc TIFF).
 * @param {DataView} dv @param {number} off @param {boolean} le
 * @returns {Map<number,{type:number,count:number,valOff:number,size:number}>}
 */
function readIfd(dv, off, le) {
  if (!Number.isInteger(off) || off < 8 || off + 2 > dv.byteLength) throw new ExifStructError('IFD hors du bloc (offset ' + off + ')');
  const n = dv.getUint16(off, le);
  if (n > MAX_ENTRIES) throw new ExifStructError('IFD aberrant (' + n + ' entrées)');
  if (off + 2 + n * 12 > dv.byteLength) throw new ExifStructError('IFD tronqué');
  /** @type {Map<number,{type:number,count:number,valOff:number,size:number}>} */
  const map = new Map();
  for (let i = 0; i < n; i++) {
    const p = off + 2 + i * 12;
    const tag = dv.getUint16(p, le), type = dv.getUint16(p + 2, le), count = dv.getUint32(p + 4, le);
    const unit = TYPE_SIZE[type];
    if (!unit) continue; // type inconnu : entrée ignorée, pas une corruption
    const size = unit * count;
    const valOff = size <= 4 ? p + 8 : dv.getUint32(p + 8, le);
    // Une valeur hors du bloc rend CETTE entrée inutilisable ; on la saute (elle ne sera pas dans la table).
    if (valOff + size > dv.byteLength || !Number.isFinite(size)) continue;
    map.set(tag, { type, count, valOff, size });
  }
  return map;
}

/** @param {DataView} dv @param {{valOff:number,count:number}|undefined} e @returns {string|null} chaîne ASCII jusqu'au premier NUL */
function asciiOf(dv, e) {
  if (!e) return null;
  let s = '';
  for (let i = 0; i < e.count; i++) {
    const c = dv.getUint8(e.valOff + i);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

/** @param {DataView} dv @param {{type:number,valOff:number,count:number}|undefined} e @param {boolean} le @returns {number[]|null} RATIONAL en nombres (NaN si dénominateur nul) */
function rationalsOf(dv, e, le) {
  if (!e || e.type !== 5) return null;
  const out = [];
  for (let i = 0; i < e.count; i++) {
    const num = dv.getUint32(e.valOff + i * 8, le), den = dv.getUint32(e.valOff + i * 8 + 4, le);
    out.push(den === 0 ? NaN : num / den);
  }
  return out;
}

/** @param {DataView} dv @param {{type:number,valOff:number}|undefined} e @param {boolean} le @returns {number|null} entier SHORT/LONG */
function uintOf(dv, e, le) {
  if (!e) return null;
  if (e.type === 3) return dv.getUint16(e.valOff, le);
  if (e.type === 4) return dv.getUint32(e.valOff, le);
  return null;
}

/** Dernier dimanche du mois (1..12) à 01:00 UTC, en ms Unix. */
function lastSundayUtc(year, month) {
  const last = new Date(Date.UTC(year, month, 0)); // jour 0 du mois suivant = dernier jour du mois
  const d = last.getUTCDate() - last.getUTCDay();
  return Date.UTC(year, month - 1, d, 1, 0, 0);
}

/**
 * Convertit une date « murale » Europe/Paris en secondes Unix (UTC). Règle UE : heure d'été du dernier dimanche de mars
 * 01:00 UTC au dernier dimanche d'octobre 01:00 UTC. Heure ambiguë/inexistante : tolérée (effet nul sur la carte).
 * @param {number} y @param {number} mo @param {number} d @param {number} h @param {number} mi @param {number} s
 */
export function parisLocalToUnix(y, mo, d, h, mi, s) {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const dstStart = lastSundayUtc(y, 3), dstEnd = lastSundayUtc(y, 10);
  const asSummer = wall - 2 * 3600e3; // hypothèse « heure d'été »
  const utc = asSummer >= dstStart && asSummer < dstEnd ? asSummer : wall - 3600e3;
  return Math.floor(utc / 1000);
}

/**
 * Découpe « YYYY:MM:DD[ HH:MM:SS] » ; null si format ou valeurs invalides (ex. « 0000:00:00 00:00:00 »).
 * @param {string|null} s @param {boolean} withTime
 * @returns {{y:number,mo:number,d:number,h:number,mi:number,s:number}|null}
 */
function parseExifDate(s, withTime) {
  if (!s) return null;
  const m = (withTime ? /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/ : /^(\d{4})[:\-](\d{2})[:\-](\d{2})/).exec(s.trim());
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const h = withTime ? +m[4] : 0, mi = withTime ? +m[5] : 0, sec = withTime ? +m[6] : 0;
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 60) return null;
  return { y, mo, d, h, mi, s: Math.min(sec, 59) };
}

/**
 * Choisit la meilleure date disponible.
 * @param {{gpsDate:string|null, gpsTime:number[]|null, dto:string|null, offset:string|null}} src
 * @returns {{t:number|null, tq:'gps'|'offset'|'local'|'none'}}
 */
export function resolveDate(src) {
  const gd = parseExifDate(src.gpsDate, false);
  const gt = src.gpsTime;
  if (gd && gt && gt.length >= 3 && gt.every((v) => Number.isFinite(v)) && gt[0] < 24 && gt[1] < 60 && gt[2] < 61) {
    return { t: Math.floor(Date.UTC(gd.y, gd.mo - 1, gd.d, gt[0], gt[1], Math.floor(gt[2])) / 1000), tq: 'gps' };
  }
  const dt = parseExifDate(src.dto, true);
  if (!dt) return { t: null, tq: 'none' };
  const om = src.offset ? /^([+-])(\d{2}):(\d{2})$/.exec(src.offset.trim()) : null;
  if (om && +om[2] <= 14 && +om[3] <= 59) {
    const sign = om[1] === '-' ? -1 : 1;
    const wall = Date.UTC(dt.y, dt.mo - 1, dt.d, dt.h, dt.mi, dt.s);
    return { t: Math.floor((wall - sign * (+om[2] * 3600 + +om[3] * 60) * 1000) / 1000), tq: 'offset' };
  }
  return { t: parisLocalToUnix(dt.y, dt.mo, dt.d, dt.h, dt.mi, dt.s), tq: 'local' };
}

/**
 * Degrés décimaux depuis [deg, min, sec] et la référence ; null si invalide.
 * @param {number[]|null} dms @param {string|null} ref @param {'lat'|'lon'} axis
 */
function toDegrees(dms, ref, axis) {
  if (!dms || dms.length < 3 || !dms.every((v) => Number.isFinite(v) && v >= 0)) return null;
  const r = (ref || '').trim().toUpperCase();
  const neg = axis === 'lat' ? (r === 'S' ? true : r === 'N' ? false : null) : (r === 'W' ? true : r === 'E' ? false : null);
  if (neg === null) return null;
  const v = dms[0] + dms[1] / 60 + dms[2] / 3600;
  const lim = axis === 'lat' ? 90 : 180;
  if (v > lim) return null;
  return neg ? -v : v;
}

/**
 * Analyse un bloc TIFF/EXIF.
 * @param {Uint8Array} bytes octets du bloc, TIFF à l'indice 0
 * @param {{truncated?:boolean}} [opts] truncated : le bloc a été coupé par la fenêtre de lecture ; un sous-IFD (Exif/GPS)
 *   hors du bloc donne alors « pas de donnée » (reason 'exif_tronque') au lieu d'une erreur de structure.
 * @returns {ExifResult}
 */
export function parseTiff(bytes, opts = {}) {
  try {
    if (!(bytes instanceof Uint8Array)) return { ok: false, error: 'exif: entrée non binaire', data: null };
    if (bytes.length < 8) return { ok: false, error: 'exif: bloc TIFF trop court', data: null };
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const bo = String.fromCharCode(bytes[0], bytes[1]);
    if (bo !== 'II' && bo !== 'MM') return { ok: false, error: 'exif: ordre des octets inconnu', data: null };
    const le = bo === 'II';
    if (dv.getUint16(2, le) !== 42) return { ok: false, error: 'exif: marqueur TIFF 42 absent', data: null };
    const ifd0 = readIfd(dv, dv.getUint32(4, le), le);

    let reason = null;
    /** Lit un sous-IFD ; en cas de troncature autorisée, renvoie une table vide. */
    const sub = (/** @type {number|null} */ ptr) => {
      if (ptr === null) return new Map();
      try { return readIfd(dv, ptr, le); } catch (e) {
        if (opts.truncated && e instanceof ExifStructError) { reason = 'exif_tronque'; return new Map(); }
        throw e;
      }
    };
    const exifIfd = sub(uintOf(dv, ifd0.get(0x8769), le));
    const gpsIfd = sub(uintOf(dv, ifd0.get(0x8825), le));

    const lat = toDegrees(rationalsOf(dv, gpsIfd.get(2), le), asciiOf(dv, gpsIfd.get(1)), 'lat');
    const lon = toDegrees(rationalsOf(dv, gpsIfd.get(4), le), asciiOf(dv, gpsIfd.get(3)), 'lon');
    const date = resolveDate({
      gpsDate: asciiOf(dv, gpsIfd.get(0x1d)),
      gpsTime: rationalsOf(dv, gpsIfd.get(7), le),
      dto: asciiOf(dv, exifIfd.get(0x9003)),
      offset: asciiOf(dv, exifIfd.get(0x9011)),
    });

    let hasLocation = lat !== null && lon !== null;
    if (hasLocation && lat === 0 && lon === 0) { hasLocation = false; reason = 'position_nulle'; } // 0,0 = « pas de fix »
    else if (!hasLocation && !reason) reason = gpsIfd.has(2) || gpsIfd.has(4) ? 'position_invalide' : 'sans_gps';
    return {
      ok: true, error: null,
      data: {
        hasLocation, reason: hasLocation ? null : reason,
        lat: hasLocation ? lat : null, lon: hasLocation ? lon : null,
        latMicro: hasLocation ? Math.round(/** @type {number} */ (lat) * 1e6) : null,
        lonMicro: hasLocation ? Math.round(/** @type {number} */ (lon) * 1e6) : null,
        t: date.t, tq: date.tq, hasDate: date.t !== null,
      },
    };
  } catch (e) {
    return { ok: false, error: 'exif: ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}
