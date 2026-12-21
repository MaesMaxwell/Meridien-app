// @ts-check
/**
 * parse/apple-health.js — balayage en flux de export.xml (export Apple Santé) pour en extraire les séances (<Workout>)
 * et le fichier GPX de leur parcours (<FileReference path="/workout-routes/xxx.gpx"/>).
 *
 * Mémoire bornée : le fichier peut faire plusieurs Go (millions de <Record>). Seules les balises Workout, WorkoutRoute et
 * FileReference sont analysées ; tout le reste (Record, ActivitySummary...) est ignoré sans être stocké. Le texte n'est
 * jamais accumulé. Aucune donnée de santé (fréquence cardiaque, etc.) n'est lue ni conservée : seulement type, dates, chemin.
 *
 * Deux usages (même résultat) :
 *   1. Poussé (recommandé, enchaîné avec container.streamEntry) :
 *        const sc = createWorkoutScanner();
 *        await streamEntry(src, entry, (chunk) => sc.feed(chunk));   // chunk = Uint8Array
 *        const r = sc.end();
 *   2. Itérateur : `await scanExportXml(asyncIterableDeChunks)` (chunks string ou Uint8Array).
 *
 * Sortie `data` : { workouts: [{type, start, end, durationS, routeFile}], truncated:boolean, bytes:number }
 *   type       : valeur brute de workoutActivityType (ex. "HKWorkoutActivityTypeRunning") ;
 *   start/end  : secondes Unix (startDate/endDate "2023-05-01 10:00:00 +0200") ou null ;
 *   durationS  : durée en secondes (attribut duration + durationUnit min/s/h) ou null ;
 *   routeFile  : chemin dans l'archive SANS « / » initial (ex. "workout-routes/route_2023-05-01_10.00am.gpx") ou null
 *                (séance sans parcours GPS : salle, natation en bassin...).
 */

import { XmlScanner, parseAttrs, parseIsoTime } from './xml-lite.js';

/**
 * @typedef {{type:string|null, start:number|null, end:number|null, durationS:number|null, routeFile:string|null}} Workout
 */

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Crée un scanner d'export.xml à alimenter par morceaux.
 * @returns {{
 *   feed:(chunk:string|Uint8Array)=>{ok:true,error:null,data:null}|{ok:false,error:string,data:null},
 *   end:()=>{ok:true,error:null,data:{workouts:Workout[],truncated:boolean,bytes:number}}|{ok:false,error:string,data:null}
 * }}
 */
export function createWorkoutScanner() {
  /** @type {Workout[]} */
  const workouts = [];
  /** @type {Workout|null} */
  let cur = null;
  let inRoute = false;
  let bytes = 0;
  let sawRoot = false;
  const decoder = new TextDecoder('utf-8');

  const sc = new XmlScanner({
    open(tag, raw, selfClosing) {
      // Filtrage par nom AVANT toute analyse d'attributs : les <Record> sont la quasi-totalité du fichier.
      if (tag === 'Workout') {
        sawRoot = true;
        const a = parseAttrs(raw);
        let durationS = null;
        if (a.duration !== undefined && Number.isFinite(Number(a.duration))) {
          const u = (a.durationUnit || 'min').toLowerCase();
          durationS = Number(a.duration) * (u === 'h' || u === 'hr' ? 3600 : u === 's' || u === 'sec' ? 1 : 60);
        }
        cur = { type: a.workoutActivityType ?? null, start: parseIsoTime(a.startDate), end: parseIsoTime(a.endDate), durationS, routeFile: null };
        if (selfClosing) { workouts.push(cur); cur = null; }
      } else if (tag === 'WorkoutRoute' && cur) inRoute = true;
      else if (tag === 'FileReference' && cur && inRoute && cur.routeFile === null) {
        const p = parseAttrs(raw).path;
        if (p) cur.routeFile = p.replace(/^\/+/, '');
      } else if (tag === 'HealthData') sawRoot = true;
    },
    close(tag) {
      if (tag === 'WorkoutRoute') inRoute = false;
      else if (tag === 'Workout' && cur) { workouts.push(cur); cur = null; inRoute = false; }
    },
    // pas de handler `text` : le scanner ne découpe même pas le texte.
  });

  return {
    feed(chunk) {
      try {
        if (typeof chunk === 'string') { bytes += chunk.length; return sc.feed(chunk); }
        bytes += chunk.length;
        // stream:true garde les octets UTF-8 incomplets en fin de morceau pour le morceau suivant.
        return sc.feed(decoder.decode(chunk, { stream: true }));
      } catch (e) {
        return fail('export.xml: ' + (e instanceof Error ? e.message : String(e)));
      }
    },
    end() {
      try {
        const r = sc.end();
        if (!r.ok) return r;
        if (!sawRoot) return fail('ce fichier ne ressemble pas à un export Apple Santé (<HealthData> / <Workout> absents)');
        // Une séance non fermée (fichier tronqué) est tout de même conservée.
        if (cur) { workouts.push(cur); cur = null; }
        return { ok: true, error: null, data: { workouts, truncated: r.data.truncated, bytes } };
      } catch (e) {
        return fail('export.xml: ' + (e instanceof Error ? e.message : String(e)));
      }
    },
  };
}

/**
 * Balaye un itérable (asynchrone ou non) de morceaux.
 * @param {AsyncIterable<string|Uint8Array>|Iterable<string|Uint8Array>} chunks
 * @returns {Promise<{ok:true,error:null,data:{workouts:Workout[],truncated:boolean,bytes:number}}|{ok:false,error:string,data:null}>}
 */
export async function scanExportXml(chunks) {
  try {
    const sc = createWorkoutScanner();
    for await (const c of chunks) {
      const r = sc.feed(c);
      if (!r.ok) return r;
    }
    return sc.end();
  } catch (e) {
    return fail('export.xml: ' + (e instanceof Error ? e.message : String(e)));
  }
}
