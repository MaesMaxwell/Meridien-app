// @ts-check
/**
 * parse/gpx.js — lecture de traces GPX 1.0 / 1.1 (sans DOM, via xml-lite).
 *
 * Entrée : texte ou octets UTF-8 (BOM toléré).
 * Sortie (`data` de `{ok,error,data}`) :
 *   points        : Point[] {lat, lon, t|null} dans l'ordre du fichier ; t en secondes Unix (fractions possibles) ;
 *   segmentStarts : indices (>0) des points qui ouvrent un nouveau <trkseg> ou <trk> : le trait qui relie le point
 *                   précédent à celui-ci n'a PAS été parcouru en continu (import.js le marquera comme « trou ») ;
 *   activityTypeRaw : contenu de <trk><type> (Strava : "running", "cycling"...) sinon null ;
 *   name          : nom de la trace (<trk><name>, sinon <metadata><name>) sinon null ;
 *   skipped       : nombre de <trkpt> ignorés (coordonnées absentes, hors bornes, ou point nul 0,0) ;
 *   warnings      : messages (ex. fichier tronqué).
 * Seules les traces <trk> sont lues ; les <wpt> (points d'intérêt) et <rte> (itinéraires prévus) sont ignorés :
 * ils ne représentent pas un parcours effectué.
 * Fichier corrompu / pas du GPX / zéro point => {ok:false, error:"..."} (jamais d'exception).
 */

import { XmlScanner, parseAttrs, parseIsoTime, decodeEntities } from './xml-lite.js';

/**
 * @typedef {{lat:number, lon:number, t:number|null}} Point
 * @typedef {{points:Point[], segmentStarts:number[], activityTypeRaw:string|null, name:string|null, skipped:number, warnings:string[]}} GpxData
 */

/**
 * Parse un fichier GPX.
 * @param {string|Uint8Array} textOrBytes
 * @returns {{ok:true,error:null,data:GpxData}|{ok:false,error:string,data:null}}
 */
export function parseGpx(textOrBytes) {
  try {
    const text = typeof textOrBytes === 'string' ? textOrBytes : new TextDecoder('utf-8').decode(textOrBytes);
    /** @type {Point[]} */
    const points = [];
    /** @type {number[]} */
    const segmentStarts = [];
    /** @type {string[]} */
    const warnings = [];
    let sawGpx = false, inTrk = false, inMeta = false, inPt = false;
    let pendingBreak = false; // un nouveau trkseg/trk vient de s'ouvrir
    let skipped = 0;
    /** @type {string|null} */
    let name = null, metaName = null, type = null;
    /** @type {{lat:number,lon:number,t:number|null}|null} */
    let cur = null;
    /** @type {string|null} élément dont on collecte le texte */
    let want = null;
    let textBuf = '';

    const sc = new XmlScanner({
      open(tag, raw) {
        if (tag === 'gpx') sawGpx = true;
        else if (tag === 'trk') { inTrk = true; pendingBreak = true; }
        else if (tag === 'trkseg') pendingBreak = true;
        else if (tag === 'metadata') inMeta = true;
        else if (tag === 'trkpt' && inTrk) {
          inPt = true;
          const a = parseAttrs(raw);
          const lat = Number(a.lat), lon = Number(a.lon);
          cur = a.lat !== undefined && a.lon !== undefined && validCoord(lat, lon) ? { lat, lon, t: null } : null;
          if (!cur) skipped++;
        } else if (tag === 'time' && inPt) { want = 'time'; textBuf = ''; }
        else if ((tag === 'name' || tag === 'type') && !inPt && (inTrk || (inMeta && tag === 'name'))) { want = tag; textBuf = ''; }
      },
      close(tag) {
        if (want === tag) {
          const v = decodeEntities(textBuf).trim();
          if (tag === 'time' && cur) cur.t = parseIsoTime(v);
          else if (tag === 'name') { if (inTrk) { if (name === null && v) name = v; } else if (metaName === null && v) metaName = v; }
          else if (tag === 'type' && inTrk && type === null && v) type = v;
          want = null;
        }
        if (tag === 'trkpt' && inPt) {
          if (cur && !(cur.lat === 0 && cur.lon === 0)) {
            if (pendingBreak && points.length > 0) segmentStarts.push(points.length);
            pendingBreak = false;
            points.push(cur);
          } else if (cur) skipped++;
          cur = null; inPt = false;
        } else if (tag === 'trk') inTrk = false;
        else if (tag === 'metadata') inMeta = false;
      },
      text(t) { if (want) textBuf += t; },
    });
    const f = sc.feed(text);
    if (!f.ok) return fail(`GPX illisible : ${f.error}`);
    const e = sc.end();
    if (!e.ok) return fail(`GPX illisible : ${e.error}`);
    if (!sawGpx) return fail('ce fichier n\'est pas un GPX (balise <gpx> absente)');
    if (e.data.truncated) warnings.push('fichier GPX tronqué : points lus jusqu\'à la coupure');
    if (points.length === 0) return fail('GPX sans aucun point de trace (<trkpt>) exploitable');
    return { ok: true, error: null, data: { points, segmentStarts, activityTypeRaw: type, name: name ?? metaName, skipped, warnings } };
  } catch (e) {
    return fail('GPX: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @param {number} lat @param {number} lon */
function validCoord(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
