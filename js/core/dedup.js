// @ts-check
/**
 * dedup.js — dédoublonnage des sorties (ARCHITECTURE §5).
 *
 * Deux niveaux :
 *  (a) contenu : SHA-256 des octets décompressés (`contentHash`, via crypto.subtle : navigateur HTTPS et Node >= 20).
 *      Identique => doublon exact.
 *  (b) empreinte (`fingerprint`) : même sortie vue par deux sources (Strava + Santé).
 *      - avec horodatage : départ à +/- startToleranceS, durée à +/- durationTolerance, distance à +/- distanceTolerance
 *        (tolérances RELATIVES au plus grand des deux) ;
 *      - sans horodatage (l'un des deux) : géométrie : premier ET dernier point à <= geoRoundM l'un de l'autre, et distance
 *        à +/- geoDistanceTolerance. (Variante du plan « arrondis à 50 m » : une distance <= 50 m évite les ruptures aux
 *        frontières d'arrondi.)
 * On garde la première sortie importée : l'appelant n'ajoute pas un doublon à l'index.
 *
 * Index (objet simple, sérialisable) : { byHash: Record<hash,id>, timed: [{id,fp}] trié par startTime, untimed: [{id,fp}] }.
 * Les fonctions ne lèvent jamais ; erreurs en {ok:false,error,data:null}.
 */

import { haversineM, pathLengthM } from './geo.js';

/**
 * @typedef {Object} Fingerprint
 * @property {string|null} contentHash
 * @property {number|null} startTime secondes Unix ou null
 * @property {number} durationS
 * @property {number} distanceM
 * @property {{lat:number,lon:number}|null} first
 * @property {{lat:number,lon:number}|null} last
 *
 * @typedef {{byHash:Record<string,string>, timed:{id:string,fp:Fingerprint}[], untimed:{id:string,fp:Fingerprint}[]}} DedupIndex
 * @typedef {{startToleranceS:number,durationTolerance:number,distanceTolerance:number,geoRoundM:number,geoDistanceTolerance:number}} DedupCfg
 */

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * SHA-256 hexadécimal du contenu.
 * @param {Uint8Array} bytes
 * @returns {Promise<{ok:true,error:null,data:string}|{ok:false,error:string,data:null}>}
 */
export async function contentHash(bytes) {
  try {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle) return fail('contentHash: crypto.subtle indisponible (contexte non sécurisé ?)');
    const d = new Uint8Array(await subtle.digest('SHA-256', bytes));
    let hex = '';
    for (let i = 0; i < d.length; i++) hex += d[i].toString(16).padStart(2, '0');
    return { ok: true, error: null, data: hex };
  } catch (e) {
    return fail('contentHash: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Empreinte d'une sortie (champs : contentHash, startTime, durationS, distanceM, track).
 * @param {{contentHash?:string|null, startTime:number|null, durationS:number, distanceM?:number|null, track:{lat:Int32Array,lon:Int32Array}}} sortie
 * @returns {{ok:true,error:null,data:Fingerprint}|{ok:false,error:string,data:null}}
 */
export function fingerprint(sortie) {
  try {
    const tr = sortie.track;
    const n = tr.lat.length;
    const pt = (/** @type {number} */ i) => ({ lat: tr.lat[i] / 1e6, lon: tr.lon[i] / 1e6 });
    let distanceM = sortie.distanceM;
    if (distanceM === null || distanceM === undefined || !Number.isFinite(distanceM)) {
      /** @type {{lat:number,lon:number}[]} */
      const pts = [];
      for (let i = 0; i < n; i++) pts.push(pt(i));
      distanceM = pathLengthM(pts);
    }
    return {
      ok: true, error: null,
      data: {
        contentHash: sortie.contentHash ?? null,
        startTime: Number.isFinite(sortie.startTime) ? sortie.startTime : null,
        durationS: Number.isFinite(sortie.durationS) ? sortie.durationS : 0,
        distanceM,
        first: n > 0 ? pt(0) : null,
        last: n > 0 ? pt(n - 1) : null,
      },
    };
  } catch (e) {
    return fail('fingerprint: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @returns {DedupIndex} index vide */
export function createIndex() { return { byHash: {}, timed: [], untimed: [] }; }

/**
 * Ajoute une sortie à l'index (le tableau `timed` reste trié par startTime).
 * @param {DedupIndex} index
 * @param {string} id
 * @param {Fingerprint} fp
 * @returns {boolean} true si ajoutée
 */
export function addToIndex(index, id, fp) {
  if (!index || !fp || typeof id !== 'string') return false;
  if (fp.contentHash) index.byHash[fp.contentHash] = id;
  if (fp.startTime === null) { index.untimed.push({ id, fp }); return true; }
  // Insertion triée par recherche dichotomique.
  const arr = index.timed;
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (/** @type {number} */ (arr[mid].fp.startTime) <= fp.startTime) lo = mid + 1; else hi = mid; }
  arr.splice(lo, 0, { id, fp });
  return true;
}

/**
 * @param {number} a @param {number} b @param {number} tol tolérance relative
 * @returns {boolean} |a-b| <= tol * max(a,b)  (a = b = 0 => true)
 */
function close(a, b, tol) {
  return Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b));
}

/**
 * Deux empreintes décrivent-elles la même sortie ? (hors hash)
 * @param {Fingerprint} a
 * @param {Fingerprint} b
 * @param {DedupCfg} cfg
 */
function similar(a, b, cfg) {
  if (a.startTime !== null && b.startTime !== null) {
    return Math.abs(a.startTime - b.startTime) <= cfg.startToleranceS
      && close(a.durationS, b.durationS, cfg.durationTolerance)
      && close(a.distanceM, b.distanceM, cfg.distanceTolerance);
  }
  if (!a.first || !b.first || !a.last || !b.last) return false;
  return haversineM(a.first.lat, a.first.lon, b.first.lat, b.first.lon) <= cfg.geoRoundM
    && haversineM(a.last.lat, a.last.lon, b.last.lat, b.last.lon) <= cfg.geoRoundM
    && close(a.distanceM, b.distanceM, cfg.geoDistanceTolerance);
}

/**
 * Cherche un doublon dans l'index.
 * @param {Fingerprint} fp
 * @param {DedupIndex} index
 * @param {DedupCfg} cfg section `dedup` de la config
 * @returns {{ok:true,error:null,data:{id:string|null, reason:'hash'|'fingerprint'|'geometry'|null}}|{ok:false,error:string,data:null}}
 */
export function isDuplicate(fp, index, cfg) {
  try {
    if (fp.contentHash && Object.prototype.hasOwnProperty.call(index.byHash, fp.contentHash)) {
      return { ok: true, error: null, data: { id: index.byHash[fp.contentHash], reason: 'hash' } };
    }
    if (fp.startTime !== null) {
      // Fenêtre [start - tol, start + tol] dans le tableau trié.
      const arr = index.timed;
      const lowT = fp.startTime - cfg.startToleranceS;
      let lo = 0, hi = arr.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (/** @type {number} */ (arr[mid].fp.startTime) < lowT) lo = mid + 1; else hi = mid; }
      for (let i = lo; i < arr.length && /** @type {number} */ (arr[i].fp.startTime) <= fp.startTime + cfg.startToleranceS; i++) {
        if (similar(fp, arr[i].fp, cfg)) return { ok: true, error: null, data: { id: arr[i].id, reason: 'fingerprint' } };
      }
      // Sorties existantes sans horodatage : comparaison géométrique.
      for (const e of index.untimed) {
        if (similar(fp, e.fp, cfg)) return { ok: true, error: null, data: { id: e.id, reason: 'geometry' } };
      }
    } else {
      for (const e of index.untimed) if (similar(fp, e.fp, cfg)) return { ok: true, error: null, data: { id: e.id, reason: 'geometry' } };
      for (const e of index.timed) if (similar(fp, e.fp, cfg)) return { ok: true, error: null, data: { id: e.id, reason: 'geometry' } };
    }
    return { ok: true, error: null, data: { id: null, reason: null } };
  } catch (e) {
    return fail('isDuplicate: ' + (e instanceof Error ? e.message : String(e)));
  }
}
