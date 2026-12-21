// @ts-check
/**
 * halo-worker.js — Web Worker (module ES) : calcule le plan « halo » (vue d'explorateur, affichage seul) hors du fil de
 * l'interface. Même rôle que recompute-worker.js : toutes les traces sont rastérisées au rayon affiché (voir core/halo.js).
 * Aucun accès base ni réseau ; ne conserve rien.
 *
 * Protocole :
 *   UI -> worker  {type:'start', cfg, radiusM, sorties:[{id, track:{lat,lon,t,cls}, modeOverride, activityTypeRaw}]}
 *   worker -> UI  {type:'done', chunks:[{key,bits}], cells, baseCells, errors:[{id,error}], ms}   |   {type:'fatal', error}
 */
import { gridForConfig } from '../core/grid-bands.js';
import { computeHalo } from '../core/halo.js';

/** @param {any} m @param {Transferable[]} [transfer] */
function send(m, transfer = []) { /** @type {any} */ (self).postMessage(m, transfer); }

self.onmessage = (ev) => {
  const m = ev.data;
  if (!m || m.type !== 'start') return;
  try {
    const t0 = performance.now();
    const g = gridForConfig(m.cfg);
    if (!g.ok) { send({ type: 'fatal', error: 'grille invalide : ' + g.error }); return; }
    const r = computeHalo(g.data, m.sorties, m.cfg, m.radiusM);
    if (!r.ok) { send({ type: 'fatal', error: r.error }); return; }
    send({ type: 'done', chunks: r.data.chunks, cells: r.data.cells, baseCells: r.data.baseCells, errors: r.data.errors, ms: performance.now() - t0 }, r.data.chunks.map((c) => c.bits.buffer));
  } catch (e) {
    console.error('halo-worker | échec inattendu', e);
    send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
  }
};
