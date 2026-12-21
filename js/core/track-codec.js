// @ts-check
/**
 * track-codec.js — conversion Point[] <-> Track compact (ARCHITECTURE §4).
 *
 * Format Track (portable, sans Map/Set) :
 *   lat, lon : Int32Array en micro-degrés (round(deg * 1e6), précision ~0,11 m) ;
 *   t        : Int32Array de secondes depuis `startTime` (secondes Unix du premier point), ou null si AU MOINS UN point
 *              n'a pas d'horodatage (un horodatage partiel serait inexploitable pour la vitesse) ;
 *   cls      : Uint8Array de longueur n-1 ; cls[i] = classe du segment i->i+1 (0 humain, 1 véhicule, 2 trou).
 * `startTime` n'est PAS dans Track : il vit dans la Sortie. encodeTrack le renvoie à côté (null si pas d'horodatage).
 * Les heures sont arrondies à la seconde. Taille ~ 12 octets par point (+1 de classe).
 */

/**
 * @typedef {{lat:number, lon:number, t:number|null}} Point
 * @typedef {{lat:Int32Array, lon:Int32Array, t:Int32Array|null, cls:Uint8Array}} Track
 */

/**
 * Encode des points en Track.
 * @param {Point[]} points lat/lon finis dans [-90,90]/[-180,180]
 * @param {Uint8Array|number[]|null} [cls] longueur points.length-1 ; absent => tout 0 (humain)
 * @returns {{ok:true,error:null,data:{track:Track,startTime:number|null}}|{ok:false,error:string,data:null}}
 */
export function encodeTrack(points, cls = null) {
  try {
    if (!Array.isArray(points)) return fail('encodeTrack: points doit être un tableau');
    const n = points.length;
    const nseg = Math.max(0, n - 1);
    if (cls && cls.length !== nseg) return fail(`encodeTrack: cls de longueur ${cls.length} au lieu de ${nseg}`);
    const lat = new Int32Array(n), lon = new Int32Array(n);
    let timed = n > 0;
    for (let i = 0; i < n; i++) {
      const p = points[i];
      if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon) || Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180) {
        return fail(`encodeTrack: point ${i} invalide`);
      }
      lat[i] = Math.round(p.lat * 1e6);
      lon[i] = Math.round(p.lon * 1e6);
      if (p.t === null || p.t === undefined || !Number.isFinite(p.t)) timed = false;
    }
    /** @type {Int32Array|null} */
    let t = null;
    /** @type {number|null} */
    let startTime = null;
    if (timed) {
      startTime = Math.round(points[0].t ?? 0);
      t = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const dt = Math.round(/** @type {number} */ (points[i].t)) - startTime;
        if (Math.abs(dt) > 2147483647) return fail('encodeTrack: écart de temps hors limites');
        t[i] = dt;
      }
    }
    const outCls = new Uint8Array(nseg);
    if (cls) for (let i = 0; i < nseg; i++) outCls[i] = cls[i] === 1 || cls[i] === 2 ? cls[i] : 0;
    return { ok: true, error: null, data: { track: { lat, lon, t, cls: outCls }, startTime } };
  } catch (e) {
    return fail('encodeTrack: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Décode une Track en points.
 * @param {Track} track
 * @param {number|null} [startTime] secondes Unix du premier point ; si null, `t` des points sera null
 * @returns {{ok:true,error:null,data:{points:Point[],cls:Uint8Array}}|{ok:false,error:string,data:null}}
 */
export function decodeTrack(track, startTime = null) {
  try {
    if (!track || !(track.lat instanceof Int32Array) || !(track.lon instanceof Int32Array)) return fail('decodeTrack: Track invalide');
    const n = track.lat.length;
    if (track.lon.length !== n) return fail('decodeTrack: lat/lon de longueurs différentes');
    if (track.t && track.t.length !== n) return fail('decodeTrack: t de longueur différente');
    /** @type {Point[]} */
    const points = new Array(n);
    const useT = track.t !== null && startTime !== null && Number.isFinite(startTime);
    for (let i = 0; i < n; i++) {
      points[i] = {
        lat: track.lat[i] / 1e6,
        lon: track.lon[i] / 1e6,
        t: useT ? /** @type {number} */ (startTime) + /** @type {Int32Array} */ (track.t)[i] : null,
      };
    }
    return { ok: true, error: null, data: { points, cls: track.cls.slice() } };
  } catch (e) {
    return fail('decodeTrack: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
