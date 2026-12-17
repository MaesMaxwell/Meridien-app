// @ts-check
/**
 * recompute-worker.js — Web Worker (module ES) : recalcul COMPLET de la découverte à partir des géométries conservées
 * (ARCHITECTURE §5 « Recalcul »). Utilisé après une correction de mode, un changement de configuration de grille, ou un
 * réimport. Le thread de l'interface reste fluide pendant que les ~N sorties sont rastérisées.
 *
 * Protocole :
 *   UI -> worker  {type:'start', cfg, sorties:[{id, track:{lat,lon,t,cls}, modeOverride, activityTypeRaw, pseudoPhoto?, radiusM?}]}
 *                 (Lot 3 : une « sortie photo » dérivée porte `pseudoPhoto:true` et son rayon propre `radiusM`, lus par `sortieCfg` ; classes toutes = 2)
 *   worker -> UI  {type:'progress', done, total} (au plus ~10 / s)
 *                 {type:'done', explored:[{key,bits}], glimpse:[{key,bits}], total, errors:[{id,error}], ms}
 *                 {type:'fatal', error}
 * La piste effective d'une sortie = `effectiveClasses` du cœur (correction du joueur prioritaire ; sinon règle ski pour un type de
 * ski ; trous conservés), puis `rasterizeTrack` : exactement le calcul d'un import neuf. Aucun accès réseau ni base.
 */
import { newPlanes, planeChunks } from '../core/world.js';
import { rasterizeTrack, sortieCfg } from '../core/discover.js';
import { effectiveClasses } from '../core/vehicle.js';
import { gridForConfig } from '../core/grid-bands.js';

/** @param {any} m @param {Transferable[]} [transfer] */
function send(m, transfer = []) { /** @type {any} */ (self).postMessage(m, transfer); }

self.onmessage = (ev) => {
  const m = ev.data;
  if (!m || m.type !== 'start') return;
  try { run(m); } catch (e) {
    console.error('recompute-worker | échec inattendu', e);
    send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
  }
};

/** @param {{cfg:any, sorties:any[]}} m */
function run(m) {
  const t0 = performance.now();
  const g = gridForConfig(m.cfg); // grille par bandes (plans creux) ou locale (plans denses) selon cfg.grid.kind
  if (!g.ok) { send({ type: 'fatal', error: 'grille invalide : ' + g.error }); return; }
  const grid = g.data;
  const tmp = newPlanes(grid);
  if (!tmp.ok) { send({ type: 'fatal', error: 'plans impossibles à créer : ' + tmp.error }); return; }
  const pe = { data: tmp.data.explored }, pg = { data: tmp.data.glimpse };
  /** @type {{id:string,error:string}[]} */
  const errors = [];
  const total = m.sorties.length;
  let last = 0;
  for (let i = 0; i < total; i++) {
    const s = m.sorties[i];
    try {
      const track = { lat: s.track.lat, lon: s.track.lon, t: s.track.t, cls: effectiveClasses(s.track, s, m.cfg) };
      const r = rasterizeTrack(grid, track, sortieCfg(s, m.cfg), { explored: pe.data, glimpse: pg.data });
      if (!r.ok) errors.push({ id: s.id, error: r.error });
    } catch (e) {
      console.error('recompute-worker | sortie ignorée | id=%s', s && s.id, e);
      errors.push({ id: s && s.id, error: e instanceof Error ? e.message : String(e) });
    }
    const now = performance.now();
    if (now - last > 100) { last = now; send({ type: 'progress', done: i + 1, total }); }
  }
  const ex = planeChunks(pe.data), gl = planeChunks(pg.data);
  send({ type: 'done', explored: ex, glimpse: gl, total, errors, ms: performance.now() - t0 },
    [...ex.map((c) => c.bits.buffer), ...gl.map((c) => c.bits.buffer)]);
}
