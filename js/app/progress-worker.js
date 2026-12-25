// @ts-check
/**
 * progress-worker.js — Web Worker (module ES) : rejeu rétroactif de la progression (XP, niveaux, maîtrises) hors du fil de
 * l'interface (docs/SPEC_NIVEAUX_MAITRISE.md §5). Appelle `replayProgress` du cœur, sans accès réseau ni base.
 *
 * Protocole :
 *   UI -> worker  {type:'start', cfg, raster:{nx,ny,cx0,cy0,rowOffset,xEnd,zone}, nZones, pois, sorties:[{id,startTime,track,modeOverride,activityTypeRaw,durationS}],
 *                  zoneDepts:(string|null)[] (département de chaque zone), todayS (date du jour injectée, s Unix), nulsRecus (lieux nuls)}
 *   worker -> UI  {type:'done', result, ms}   |   {type:'fatal', error}
 */
import { replayProgress } from '../core/progress.js';
import { gridForConfig } from '../core/grid-bands.js';

/** @param {any} m */
function send(m) { /** @type {any} */ (self).postMessage(m); }

self.onmessage = (ev) => {
  const m = ev.data;
  if (!m || m.type !== 'start') return;
  try {
    const t0 = performance.now();
    const g = gridForConfig(m.cfg);
    if (!g.ok) { send({ type: 'fatal', error: 'grille invalide : ' + g.error }); return; }
    // Le rejeu n'utilise que la LONGUEUR du tableau de zones : on évite de transférer zones.json.
    const zones = new Array(m.nZones).fill(null);
    const r = replayProgress({ sorties: m.sorties, grid: g.data, raster: m.raster, zones, pois: m.pois, zoneDepts: m.zoneDepts, todayS: m.todayS, nulsRecus: m.nulsRecus }, m.cfg);
    if (!r.ok) { send({ type: 'fatal', error: r.error }); return; }
    send({ type: 'done', result: r.data, ms: performance.now() - t0 });
  } catch (e) {
    console.error('progress-worker | échec inattendu', e);
    send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
  }
};
