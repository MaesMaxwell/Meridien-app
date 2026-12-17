// @ts-check
/**
 * souvenir-plane-worker.js — Web Worker (module ES) : rastérise le plan « souvenir » depuis les points (docs/SPEC_SOUVENIRS.md §8).
 * Même rôle que recompute-worker.js pour les traces : le thread de l'interface reste fluide (50 000 disques : ~0,2 à 0,5 s sur PC,
 * 3 à 4 fois plus sur iPhone). Aucun accès base ni réseau ; ne conserve rien.
 *
 * Protocole :
 *   UI -> worker  {type:'start', cfg, lat:Int32Array, lon:Int32Array, r:Uint16Array}   r = 0 : rayon de config (`souvenirs.radiusM`)
 *   worker -> UI  {type:'done', chunks:[{key,bits}], cells, points, skipped, ms}
 *                 {type:'fatal', error}
 */
import { gridForConfig } from '../core/grid-bands.js';
import { rasterizeSouvenirs } from '../core/souvenir-plane.js';
import { planeChunks } from '../core/world.js';

/** @param {any} m @param {Transferable[]} [transfer] */
function send(m, transfer = []) { /** @type {any} */ (self).postMessage(m, transfer); }

self.onmessage = (ev) => {
  const m = ev.data;
  if (!m || m.type !== 'start') return;
  try { run(m); } catch (e) {
    console.error('souvenir-plane-worker | échec inattendu', e);
    send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
  }
};

/** @param {{cfg:any, lat:Int32Array, lon:Int32Array, r:Uint16Array}} m */
function run(m) {
  const t0 = performance.now();
  const g = gridForConfig(m.cfg);
  if (!g.ok) { send({ type: 'fatal', error: 'grille invalide : ' + g.error }); return; }
  const n = m.lat.length;
  if (m.lon.length !== n || m.r.length !== n) { send({ type: 'fatal', error: 'tableaux de longueurs différentes' }); return; }
  // rasterizeSouvenirs ne lit que lat, lon et r de chaque point.
  const pts = new Array(n);
  for (let i = 0; i < n; i++) pts[i] = { lat: m.lat[i], lon: m.lon[i], r: m.r[i] === 0 ? null : m.r[i] };
  const r = rasterizeSouvenirs(/** @type {any} */ (g.data), pts, m.cfg);
  if (!r.ok) { send({ type: 'fatal', error: r.error }); return; }
  const chunks = planeChunks(r.data.plane);
  send({ type: 'done', chunks, cells: r.data.cells, points: r.data.points, skipped: r.data.skipped, ms: performance.now() - t0 }, chunks.map((c) => c.bits.buffer));
}
