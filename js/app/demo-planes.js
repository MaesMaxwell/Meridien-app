// @ts-check
/**
 * demo-planes.js — plans FACTICES pour tester le brouillard (activés par `?demo` dans l'URL, jamais en usage normal).
 * Dessine à la main quelques parcours fictifs autour de Paris avec le vrai rastériseur du cœur :
 *  - une boucle « exploré » autour du centre de Paris, une ligne vers Versailles, un quadrillage dans le 11e ;
 *  - une ligne « aperçu » (train) vers Saint-Germain-en-Laye et une vers Melun ;
 *  - une grosse marche aléatoire (beaucoup de blocs) pour mesurer le coût de rendu.
 * Aucune donnée personnelle : tout est calculé.
 */
import { newPlane } from '../core/world.js';
import { rasterizeSegment, rasterizeSegmentBands } from '../core/discover.js';
import { toXY } from '../core/grid.js';
import { isBandGrid } from '../core/grid-bands.js';

/**
 * @typedef {import('../core/world.js').AnyGrid} Grid
 * @typedef {import('../core/world.js').AnyPlane} Plane
 */

/**
 * Trace une polyligne [lat,lon] dans un plan avec un rayon donné.
 * @param {Grid} grid @param {Plane} plane @param {[number,number][]} pts @param {number} radiusM
 */
function polyline(grid, plane, pts, radiusM) {
  for (let i = 0; i + 1 < pts.length; i++) {
    if (isBandGrid(grid)) { // grille par bandes : segments en degrés, plan creux
      rasterizeSegmentBands(/** @type {any} */ (grid), { lat: pts[i][0], lon: pts[i][1] }, { lat: pts[i + 1][0], lon: pts[i + 1][1] }, radiusM, /** @type {any} */ (plane));
      continue;
    }
    const p = toXY(/** @type {any} */ (grid), pts[i][0], pts[i][1]);
    const q = toXY(/** @type {any} */ (grid), pts[i + 1][0], pts[i + 1][1]);
    rasterizeSegment(/** @type {any} */ (grid), p, q, radiusM, /** @type {any} */ (plane));
  }
}

/**
 * Génère des plans factices.
 * @param {Grid} grid
 * @param {{radiusM:number, glimpseHalfWidthM:number}} d rayons issus de la config (discovery)
 * @returns {{ok:true,error:null,data:{explored:Plane, glimpse:Plane}}|{ok:false,error:string,data:null}}
 */
export function makeDemoPlanes(grid, d) {
  try {
    const e = newPlane(grid);
    const g = newPlane(grid);
    if (!e.ok) return e;
    if (!g.ok) return g;
    const explored = e.data, glimpse = g.data;
    // Boucle autour du centre de Paris.
    polyline(grid, explored, [[48.8566, 2.3522], [48.8738, 2.2950], [48.8867, 2.3431], [48.8800, 2.3900], [48.8420, 2.3950], [48.8300, 2.3300], [48.8566, 2.3522]], d.radiusM);
    // Paris -> Versailles à pied (ligne droite fictive).
    polyline(grid, explored, [[48.8566, 2.3522], [48.8300, 2.2700], [48.8049, 2.1204]], d.radiusM);
    // Quadrillage dans le 11e.
    for (let i = 0; i < 8; i++) {
      const lat = 48.8530 + i * 0.0012;
      polyline(grid, explored, [[lat, 2.3650], [lat, 2.3900]], d.radiusM);
      const lon = 2.3650 + i * 0.0035;
      polyline(grid, explored, [[48.8530, lon], [48.8620, lon]], d.radiusM);
    }
    // Aperçus (véhicule) : bande étroite.
    polyline(grid, glimpse, [[48.8566, 2.3522], [48.8980, 2.2000], [48.8980, 2.0700]], d.glimpseHalfWidthM);
    polyline(grid, glimpse, [[48.8420, 2.3950], [48.7400, 2.5000], [48.5400, 2.6600]], d.glimpseHalfWidthM);
    // Grosse marche aléatoire déterministe (autour de Vincennes) : beaucoup de blocs non vides.
    let a = 123456789;
    const rnd = () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; };
    let lat = 48.8300, lon = 2.4400, dirn = 0;
    for (let i = 0; i < 1500; i++) {
      dirn += (rnd() - 0.5) * 1.2;
      const nlat = lat + Math.sin(dirn) * 0.0012, nlon = lon + Math.cos(dirn) * 0.0018;
      polyline(grid, explored, [[lat, lon], [nlat, nlon]], d.radiusM);
      lat = Math.min(48.90, Math.max(48.78, nlat)); lon = Math.min(2.58, Math.max(2.40, nlon));
    }
    return { ok: true, error: null, data: { explored, glimpse } };
  } catch (err) {
    console.error('demo-planes | génération impossible', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err), data: null };
  }
}
