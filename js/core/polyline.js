// @ts-check
/**
 * polyline.js : encodage / decodage de polylignes (algorithme « Encoded Polyline » de Google, precision 1e5 par defaut).
 * Module pur (aucune dependance, aucun DOM, aucun reseau), partage par l'outil de build (domaines, SPEC_DOMAINE_SKI D2b) et par
 * le coeur (D3). Contrat : toute fonction publique renvoie `{ok, error, data}` et ne leve jamais.
 *
 * Format : chaque point est [lat, lon] en degres (ordre de l'algorithme de reference). Les coordonnees sont arrondies a 1/factor
 * de degre (1e-5 deg ~ 1 m), puis codees en differences avec le point precedent, en entiers signes zigzag, par groupes de 5 bits
 * (caracteres 63 a 126). Un polygone ferme (enveloppe de domaine) est code comme une polyligne ordinaire.
 */

/** Precision par defaut : 5 decimales. */
export const POLYLINE_FACTOR = 1e5;

/** @template T @typedef {{ok:true,error:null,data:T}|{ok:false,error:string,data:null}} Result */
const fail = (/** @type {string} */ error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
const okr = (/** @type {any} */ data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });

/**
 * Code un entier signe (zigzag) en caracteres.
 * @param {number} v entier (positif ou negatif)
 * @returns {string}
 */
function encodeInt(v) {
  // Zigzag sans operateur 32 bits : |v| reste largement sous 2^31 pour des degres a 1e5 (1,8e7), mais on reste en arithmetique flottante
  // pour ne rien tronquer si un facteur plus fin est demande.
  let n = v < 0 ? -2 * v - 1 : 2 * v;
  let out = '';
  while (n >= 32) {
    out += String.fromCharCode(((n % 32) | 32) + 63);
    n = Math.floor(n / 32);
  }
  return out + String.fromCharCode(n + 63);
}

/**
 * Encode une liste de points [lat, lon] en polyligne.
 * @param {number[][]} points points [lat, lon] en degres (lat dans [-90, 90], lon dans [-180, 180])
 * @param {number} [factor] 1e5 par defaut ; entier >= 1
 * @returns {Result<string>} chaine vide pour une liste vide
 */
export function encodePolyline(points, factor = POLYLINE_FACTOR) {
  try {
    if (!Array.isArray(points)) return fail('encodePolyline: points doit etre un tableau');
    if (!Number.isFinite(factor) || factor < 1 || !Number.isInteger(factor)) return fail('encodePolyline: factor invalide');
    let out = '';
    let pLat = 0, pLon = 0;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (!Array.isArray(p) || p.length < 2) return fail(`encodePolyline: point ${i} invalide`);
      const lat = p[0], lon = p[1];
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return fail(`encodePolyline: point ${i} hors limites`);
      // Math.round comme l'implementation de reference de l'algorithme.
      const la = Math.round(lat * factor), lo = Math.round(lon * factor);
      out += encodeInt(la - pLat) + encodeInt(lo - pLon);
      pLat = la; pLon = lo;
    }
    return okr(out);
  } catch (e) {
    console.error('polyline | encodePolyline | ' + (e instanceof Error ? e.message : String(e)));
    return fail('encodePolyline: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Decode une polyligne en points [lat, lon].
 * @param {string} str chaine encodee (vide autorisee : liste vide)
 * @param {number} [factor] doit etre celui de l'encodage (1e5 par defaut)
 * @returns {Result<number[][]>} `{ok:false}` si un caractere est hors de 63..126, si la chaine est tronquee ou si le nombre de valeurs est impair
 */
export function decodePolyline(str, factor = POLYLINE_FACTOR) {
  try {
    if (typeof str !== 'string') return fail('decodePolyline: la polyligne doit etre une chaine');
    if (!Number.isFinite(factor) || factor < 1 || !Number.isInteger(factor)) return fail('decodePolyline: factor invalide');
    /** @type {number[]} */ const vals = [];
    let i = 0;
    while (i < str.length) {
      let result = 0, mult = 1, c;
      do {
        if (i >= str.length) return fail('decodePolyline: chaine tronquee');
        c = str.charCodeAt(i++) - 63;
        if (c < 0 || c > 63) return fail(`decodePolyline: caractere invalide en position ${i - 1}`);
        result += (c & 31) * mult;
        mult *= 32;
        if (mult > 2 ** 40) return fail('decodePolyline: entier trop grand');
      } while (c >= 32);
      vals.push(result % 2 === 1 ? -(result + 1) / 2 : result / 2); // zigzag inverse
    }
    if (vals.length % 2 !== 0) return fail('decodePolyline: nombre de valeurs impair');
    /** @type {number[][]} */ const pts = [];
    let lat = 0, lon = 0;
    for (let k = 0; k < vals.length; k += 2) {
      lat += vals[k]; lon += vals[k + 1];
      const la = lat / factor, lo = lon / factor;
      if (la < -90 || la > 90 || lo < -180 || lo > 180) return fail(`decodePolyline: point ${k / 2} hors limites`);
      pts.push([la, lo]);
    }
    return okr(pts);
  } catch (e) {
    console.error('polyline | decodePolyline | ' + (e instanceof Error ? e.message : String(e)));
    return fail('decodePolyline: ' + (e instanceof Error ? e.message : String(e)));
  }
}
