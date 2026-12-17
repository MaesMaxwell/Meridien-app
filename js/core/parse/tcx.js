// @ts-check
/**
 * parse/tcx.js — lecture de fichiers TCX (Garmin Training Center XML), sans DOM.
 *
 * Structure lue : Activity[@Sport] > Lap > Track > Trackpoint > {Time, Position > {LatitudeDegrees, LongitudeDegrees}}.
 * Sortie (`data`) : même forme que parseGpx :
 *   points, segmentStarts (nouvelle <Track> ou nouvelle <Activity> : coupure, donc trou potentiel),
 *   activityTypeRaw (attribut Sport de la 1re Activity : "Running", "Biking", "Other"...), name (<Id> de la 1re Activity,
 *   sinon null), skipped (Trackpoint sans <Position> — séances en salle, pertes GPS — ou coordonnées invalides), warnings.
 * Les Trackpoint sans position sont ignorés, pas interpolés. Zéro point => {ok:false}.
 */

import { XmlScanner, parseAttrs, parseIsoTime, decodeEntities } from './xml-lite.js';

/**
 * @typedef {{lat:number, lon:number, t:number|null}} Point
 * @typedef {{points:Point[], segmentStarts:number[], activityTypeRaw:string|null, name:string|null, skipped:number, warnings:string[]}} TcxData
 */

/**
 * Parse un fichier TCX.
 * @param {string|Uint8Array} textOrBytes
 * @returns {{ok:true,error:null,data:TcxData}|{ok:false,error:string,data:null}}
 */
export function parseTcx(textOrBytes) {
  try {
    const text = typeof textOrBytes === 'string' ? textOrBytes : new TextDecoder('utf-8').decode(textOrBytes);
    /** @type {Point[]} */
    const points = [];
    /** @type {number[]} */
    const segmentStarts = [];
    /** @type {string[]} */
    const warnings = [];
    let sawRoot = false, inAct = false, inTp = false, inPos = false;
    let pendingBreak = false, skipped = 0, actCount = 0;
    /** @type {string|null} */
    let sport = null, name = null;
    /** @type {{t:number|null, lat:number|null, lon:number|null}|null} */
    let cur = null;
    /** @type {string|null} */
    let want = null;
    let textBuf = '';

    const sc = new XmlScanner({
      open(tag, raw) {
        if (tag === 'TrainingCenterDatabase') sawRoot = true;
        else if (tag === 'Activity') {
          inAct = true; pendingBreak = true; actCount++;
          if (sport === null) { const s = parseAttrs(raw).Sport; if (s) sport = s; }
        } else if (tag === 'Track') pendingBreak = true;
        else if (tag === 'Trackpoint') { inTp = true; cur = { t: null, lat: null, lon: null }; }
        else if (tag === 'Position' && inTp) inPos = true;
        else if ((tag === 'Time' && inTp) || (tag === 'LatitudeDegrees' && inPos) || (tag === 'LongitudeDegrees' && inPos)
          || (tag === 'Id' && inAct && !inTp && actCount === 1 && name === null)) { want = tag; textBuf = ''; }
      },
      close(tag) {
        if (want === tag) {
          const v = decodeEntities(textBuf).trim();
          if (cur) {
            if (tag === 'Time') cur.t = parseIsoTime(v);
            else if (tag === 'LatitudeDegrees') cur.lat = v === '' ? null : Number(v);
            else if (tag === 'LongitudeDegrees') cur.lon = v === '' ? null : Number(v);
          }
          if (tag === 'Id' && v) name = v;
          want = null;
        }
        if (tag === 'Position') inPos = false;
        else if (tag === 'Activity') inAct = false;
        else if (tag === 'Trackpoint' && inTp) {
          const c = cur;
          if (c && c.lat !== null && c.lon !== null && Number.isFinite(c.lat) && Number.isFinite(c.lon)
            && Math.abs(c.lat) <= 90 && Math.abs(c.lon) <= 180 && !(c.lat === 0 && c.lon === 0)) {
            if (pendingBreak && points.length > 0) segmentStarts.push(points.length);
            pendingBreak = false;
            points.push({ lat: c.lat, lon: c.lon, t: c.t });
          } else skipped++;
          cur = null; inTp = false; inPos = false;
        }
      },
      text(t) { if (want) textBuf += t; },
    });
    const f = sc.feed(text);
    if (!f.ok) return fail(`TCX illisible : ${f.error}`);
    const e = sc.end();
    if (!e.ok) return fail(`TCX illisible : ${e.error}`);
    if (!sawRoot) return fail('ce fichier n\'est pas un TCX (balise <TrainingCenterDatabase> absente)');
    if (e.data.truncated) warnings.push('fichier TCX tronqué : points lus jusqu\'à la coupure');
    if (points.length === 0) return fail('TCX sans aucun point avec position GPS exploitable');
    return { ok: true, error: null, data: { points, segmentStarts, activityTypeRaw: sport, name, skipped, warnings } };
  } catch (e) {
    return fail('TCX: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
