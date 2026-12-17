// @ts-check
/**
 * grid.js — grille carrée sur projection locale équirectangulaire (ARCHITECTURE §3).
 *
 * Projection (mètres) : x = (lon - lon0) * mPerDeg * cos(latRef) ; y = (lat - lat0) * mPerDeg.
 * Cellule : cx = floor(x / cellM), cy = floor(y / cellM) ; id = cy * nx + cx (entier < 2^32).
 * Bloc (chunk) : (cx >> log2(chunk), cy >> log2(chunk)), 64 par défaut.
 * Format grid.json : {version, lat0, lon0, latRef, cellM, nx, ny, chunk, mPerDeg?}.
 *
 * Aucune fonction de ce module ne lève : entrées non finies ou hors emprise => `ok:false` / false.
 */

/**
 * @typedef {Object} Grid
 * @property {number} lat0 latitude du coin sud-ouest (°)
 * @property {number} lon0 longitude du coin sud-ouest (°)
 * @property {number} latRef latitude de référence pour cos (°)
 * @property {number} cellM côté de cellule (m)
 * @property {number} nx nombre de colonnes
 * @property {number} ny nombre de lignes
 * @property {number} chunk côté d'un bloc, en cellules (puissance de 2)
 * @property {number} mPerDeg mètres par degré de latitude
 * @property {number} kx mètres par degré de longitude (= mPerDeg * cos(latRef))
 */

/**
 * Construit une grille à partir d'un objet grid.json (champs requis : lat0, lon0, latRef, cellM, nx, ny ; chunk=64, mPerDeg=111320 par défaut).
 * @param {any} gridJson
 * @returns {{ok:true, error:null, data:Grid} | {ok:false, error:string, data:null}}
 */
export function makeGrid(gridJson) {
  try {
    if (!gridJson || typeof gridJson !== 'object') return bad('grid: objet attendu');
    const g = gridJson;
    const mPerDeg = g.mPerDeg ?? 111320;
    const chunk = g.chunk ?? 64;
    for (const k of ['lat0', 'lon0', 'latRef', 'cellM']) {
      if (typeof g[k] !== 'number' || !Number.isFinite(g[k])) return bad(`grid.${k}: nombre fini attendu`);
    }
    if (!(g.cellM > 0)) return bad('grid.cellM: doit être > 0');
    if (!Number.isInteger(g.nx) || g.nx < 1 || !Number.isInteger(g.ny) || g.ny < 1) return bad('grid.nx/ny: entiers >= 1 attendus');
    if (g.nx * g.ny >= 2 ** 32) return bad('grid: nx*ny doit rester < 2^32');
    if (!Number.isInteger(chunk) || chunk < 1 || (chunk & (chunk - 1)) !== 0) return bad('grid.chunk: puissance de 2 attendue');
    if (typeof mPerDeg !== 'number' || !(mPerDeg > 0)) return bad('grid.mPerDeg: nombre > 0 attendu');
    return {
      ok: true, error: null,
      data: {
        lat0: g.lat0, lon0: g.lon0, latRef: g.latRef, cellM: g.cellM, nx: g.nx, ny: g.ny,
        chunk, mPerDeg, kx: mPerDeg * Math.cos((g.latRef * Math.PI) / 180),
      },
    };
  } catch (e) {
    return bad('grid: exception ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Calcule la grille (nx, ny) à partir de la section `grid` d'une Config validée.
 * @param {import('./config.js').Config} cfg
 * @returns {{ok:true, error:null, data:Grid} | {ok:false, error:string, data:null}}
 */
export function gridFromConfig(cfg) {
  try {
    const c = cfg.grid;
    const kx = c.mPerDeg * Math.cos((c.latRef * Math.PI) / 180);
    const nx = Math.ceil(((c.lonMax - c.lon0) * kx) / c.cellM);
    const ny = Math.ceil(((c.latMax - c.lat0) * c.mPerDeg) / c.cellM);
    return makeGrid({ lat0: c.lat0, lon0: c.lon0, latRef: c.latRef, cellM: c.cellM, nx, ny, chunk: c.chunk, mPerDeg: c.mPerDeg });
  } catch (e) {
    return bad('gridFromConfig: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Représentation grid.json (pour public/data/grid.json).
 * @param {Grid} grid
 */
export function gridToJson(grid) {
  return { version: 1, lat0: grid.lat0, lon0: grid.lon0, latRef: grid.latRef, cellM: grid.cellM, nx: grid.nx, ny: grid.ny, chunk: grid.chunk, mPerDeg: grid.mPerDeg };
}

/**
 * Projette lat/lon (°) en mètres locaux. Toujours un objet ; NaN si entrée non finie.
 * @param {Grid} grid
 * @param {number} lat
 * @param {number} lon
 * @returns {{x:number,y:number}}
 */
export function toXY(grid, lat, lon) {
  return { x: (lon - grid.lon0) * grid.kx, y: (lat - grid.lat0) * grid.mPerDeg };
}

/**
 * Projection inverse : mètres locaux -> lat/lon (°).
 * @param {Grid} grid
 * @param {number} x
 * @param {number} y
 * @returns {{lat:number,lon:number}}
 */
export function fromXY(grid, x, y) {
  return { lat: grid.lat0 + y / grid.mPerDeg, lon: grid.lon0 + x / grid.kx };
}

/**
 * Cellule contenant un point. `ok` est false (cx=cy=-1) si entrée non finie ou hors emprise.
 * @param {Grid} grid
 * @param {number} lat
 * @param {number} lon
 * @returns {{cx:number,cy:number,ok:boolean}}
 */
export function cellOf(grid, lat, lon) {
  const { x, y } = toXY(grid, lat, lon);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { cx: -1, cy: -1, ok: false };
  const cx = Math.floor(x / grid.cellM);
  const cy = Math.floor(y / grid.cellM);
  if (!inBounds(grid, cx, cy)) return { cx: -1, cy: -1, ok: false };
  return { cx, cy, ok: true };
}

/**
 * Cellule (éventuellement hors emprise) pour des coordonnées métriques ; sans test de bornes.
 * Utile à la rastérisation qui borne elle-même.
 * @param {Grid} grid
 * @param {number} x
 * @param {number} y
 * @returns {{cx:number,cy:number}}
 */
export function cellOfXY(grid, x, y) {
  return { cx: Math.floor(x / grid.cellM), cy: Math.floor(y / grid.cellM) };
}

/**
 * Centre d'une cellule, en mètres et en degrés.
 * @param {Grid} grid
 * @param {number} cx
 * @param {number} cy
 * @returns {{x:number,y:number,lat:number,lon:number}}
 */
export function cellCenter(grid, cx, cy) {
  const x = (cx + 0.5) * grid.cellM;
  const y = (cy + 0.5) * grid.cellM;
  const { lat, lon } = fromXY(grid, x, y);
  return { x, y, lat, lon };
}

/**
 * @param {Grid} grid
 * @param {number} cx
 * @param {number} cy
 * @returns {boolean} true si (cx,cy) est une cellule entière de la grille
 */
export function inBounds(grid, cx, cy) {
  return Number.isInteger(cx) && Number.isInteger(cy) && cx >= 0 && cy >= 0 && cx < grid.nx && cy < grid.ny;
}

/**
 * Identifiant linéaire d'une cellule (cy*nx+cx) ; -1 si hors emprise.
 * @param {Grid} grid
 * @param {number} cx
 * @param {number} cy
 * @returns {number}
 */
export function cellId(grid, cx, cy) {
  return inBounds(grid, cx, cy) ? cy * grid.nx + cx : -1;
}

/**
 * Inverse de cellId ; cx=cy=-1 si id invalide.
 * @param {Grid} grid
 * @param {number} id
 * @returns {{cx:number,cy:number}}
 */
export function idToCell(grid, id) {
  if (!Number.isInteger(id) || id < 0 || id >= grid.nx * grid.ny) return { cx: -1, cy: -1 };
  const cy = Math.floor(id / grid.nx);
  return { cx: id - cy * grid.nx, cy };
}
