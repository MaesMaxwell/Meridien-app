// @ts-check
/**
 * zones.js — raster cellule -> zone (commune/arrondissement), % explorés, classements (ARCHITECTURE §5, §7).
 *
 * FORMAT zones.bin (little-endian, identique à public/data/zones.bin) :
 *   octets 0-3   : magique ASCII "MZR1"
 *   octets 4-7   : Uint32 nx          octets 8-11 : Uint32 ny
 *   puis Uint32 rowOffset[ny+1]       : rowOffset[y] = INDEX (pas des octets) de la première plage de la ligne y ;
 *   puis les plages, 4 octets chacune : Uint16 xEnd (EXCLUSIF), Uint16 zone.
 *   Une ligne y est la suite de plages rowOffset[y]..rowOffset[y+1]-1 ; la 1re démarre à x=0, chaque suivante à xEnd de la
 *   précédente ; la dernière doit finir à xEnd = nx. zone = 0xFFFF => hors zone (hors Île-de-France). Indices de zone <= 0xFFFE.
 *
 * FORMAT zones.bin « MZR2 » (grille par bandes, docs/SPEC_ZONE_SKI.md K4 ; little-endian) : même principe de plages, mais
 * le raster couvre un RECTANGLE de cellules du repère GLOBAL (grid-bands.js : colonne cx, ligne globale cy) :
 *   octets 0-3   : magique ASCII "MZR2"
 *   octets 4-7   : Uint32 cx0 (colonne d'origine)    octets 8-11  : Uint32 cy0 (ligne globale d'origine)
 *   octets 12-15 : Uint32 nx (largeur)               octets 16-19 : Uint32 ny (hauteur)
 *   puis Uint32 rowOffset[ny+1]   : INDEX de la première plage de chaque ligne (ligne y = ligne globale cy0 + y) ;
 *   puis Uint32 xEnd[nRuns]       : fin EXCLUSIVE de chaque plage, en colonne ABSOLUE (cx0 <= xEnd <= cx0 + nx) : l'index de
 *                                   colonne mondial dépasse 65 535, d'où les Uint32 ;
 *   puis Uint16 zone[nRuns]       : indice de zone, 0xFFFF = hors zone.
 *   Une ligne commence à cx0, chaque plage à la fin de la précédente, la dernière finit à cx0 + nx.
 * En mémoire, `loadZoneRaster` renvoie TOUJOURS {nx, ny, cx0, cy0, rowOffset, xEnd, zone} ; pour MZR1 cx0 = cy0 = 0
 * (`xEnd` y est un Uint16Array). `zoneOf(raster, cx, cy)` prend des coordonnées GLOBALES dans les deux cas.
 *
 * FORMAT zones.json (entrée de computeStats/rankNear) : tableau indexé par zone :
 *   [{i, code (INSEE), name, dept, kind:'commune'|'arrondissement', centroid:[lat,lon], bbox:[minLon,minLat,maxLon,maxLat],
 *     accessible (nb de cellules accessibles, optionnel : recalculé sinon), poiTotal}].
 *   La position dans le tableau doit être égale à `i`.
 *
 * Pourcentage : pct = |explorées ∩ accessibles ∩ zone| / |accessibles ∩ zone|. Seul le plan `explored` compte (pas l'aperçu).
 * Écart au plan : computeStats parcourt les blocs NON VIDES du plan exploré et cherche la zone de chaque cellule explorée
 * (coût ~ nombre de cellules explorées) au lieu de balayer toutes les plages ligne par ligne (coût ~ 33 M cellules).
 * Le résultat est identique ; le balayage par plages est utilisé pour le dénominateur (countAccessible, calcul unique).
 *
 * Les fonctions ne lèvent jamais : {ok,error,data}.
 */

import { get } from './bitplane.js';
import { get as sparseGet, forEachSet } from './sparse-plane.js';
import { haversineM } from './geo.js';

// "MZR1" : octets 4d 5a 52 31 ; lu en Uint32 little-endian = 0x31525a4d. "MZR2" : 0x32525a4d.
const MAGIC = 0x31525a4d;
const MAGIC2 = 0x32525a4d;
const OUTSIDE = 0xffff;

/**
 * @typedef {{nx:number, ny:number, cx0:number, cy0:number, rowOffset:Uint32Array, xEnd:Uint16Array|Uint32Array, zone:Uint16Array}} ZoneRaster
 *   cx0 / cy0 : origine du raster dans le repère global (0 pour MZR1) ; xEnd en colonnes absolues.
 * @typedef {import('./bitplane.js').Plane|import('./sparse-plane.js').SparsePlane} AnyPlane plan dense (grille locale) ou creux (bandes)
 * @typedef {{i:number, code?:string, name:string, dept:string, kind?:string, centroid:[number,number], bbox:[number,number,number,number], accessible?:number, poiTotal?:number, absent?:boolean}} Zone
 *   (zone fantôme, R4a : `{i, absent:true, accessible:0}` sans nom/dept/bbox = numéro d'un morceau non installé ; computeStats
 *   la garde dans `stats` à l'indice i avec 0/0/0 pour que stats[zone] reste valide partout, mais aggregateByDept, rankNear,
 *   sortStats et areas.aggregate l'ignorent)
 * @typedef {{zone:number, explored:number, accessible:number, pct:number, offert?:boolean, parcouru?:number}} ZoneStat
 *   offert / parcouru : commune offerte par une récompense d'itinéraire (app/zones-data.js).
 */

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Encode un raster de zones (outil de build / jeux de test).
 * @param {number} nx
 * @param {number} ny
 * @param {Uint16Array} cells nx*ny valeurs : indice de zone, ou 0xFFFF hors zone (ligne par ligne)
 * @returns {{ok:true,error:null,data:Uint8Array}|{ok:false,error:string,data:null}}
 */
export function encodeZoneRaster(nx, ny, cells) {
  try {
    if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx < 1 || ny < 1 || nx > 0xffff) return fail('encodeZoneRaster: nx/ny invalides (nx <= 65535)');
    if (!(cells instanceof Uint16Array) || cells.length !== nx * ny) return fail('encodeZoneRaster: cells doit être un Uint16Array de nx*ny valeurs');
    /** @type {number[]} */
    const ends = [], zones = [];
    const rowOffset = new Uint32Array(ny + 1);
    for (let y = 0; y < ny; y++) {
      rowOffset[y] = ends.length;
      const base = y * nx;
      let start = 0;
      for (let x = 1; x <= nx; x++) {
        if (x === nx || cells[base + x] !== cells[base + start]) { ends.push(x); zones.push(cells[base + start]); start = x; }
      }
    }
    rowOffset[ny] = ends.length;
    const out = new Uint8Array(12 + 4 * (ny + 1) + 4 * ends.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, MAGIC, true); dv.setUint32(4, nx, true); dv.setUint32(8, ny, true);
    for (let y = 0; y <= ny; y++) dv.setUint32(12 + 4 * y, rowOffset[y], true);
    const rb = 12 + 4 * (ny + 1);
    for (let k = 0; k < ends.length; k++) { dv.setUint16(rb + 4 * k, ends[k], true); dv.setUint16(rb + 4 * k + 2, zones[k], true); }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('encodeZoneRaster: ' + msg(e));
  }
}

/**
 * Encode un raster de zones au format MZR2 (grille par bandes ; outil de build / jeux de test).
 * @param {number} cx0 colonne d'origine (repère global)
 * @param {number} cy0 ligne globale d'origine
 * @param {number} nx largeur (colonnes)
 * @param {number} ny hauteur (lignes)
 * @param {Uint16Array} cells nx*ny valeurs : indice de zone, ou 0xFFFF hors zone (ligne par ligne)
 * @returns {{ok:true,error:null,data:Uint8Array}|{ok:false,error:string,data:null}}
 */
export function encodeZoneRaster2(cx0, cy0, nx, ny, cells) {
  try {
    const ints = [cx0, cy0, nx, ny].every((v) => Number.isInteger(v) && v >= 0 && v < 2 ** 31);
    if (!ints || nx < 1 || ny < 1) return fail('encodeZoneRaster2: cx0/cy0 entiers >= 0 et nx/ny entiers >= 1 attendus');
    if (cx0 + nx >= 2 ** 32) return fail('encodeZoneRaster2: cx0 + nx dépasse 2^32');
    if (!(cells instanceof Uint16Array) || cells.length !== nx * ny) return fail('encodeZoneRaster2: cells doit être un Uint16Array de nx*ny valeurs');
    /** @type {number[]} */
    const ends = [], zones = [];
    const rowOffset = new Uint32Array(ny + 1);
    for (let y = 0; y < ny; y++) {
      rowOffset[y] = ends.length;
      const base = y * nx;
      let start = 0;
      for (let x = 1; x <= nx; x++) {
        if (x === nx || cells[base + x] !== cells[base + start]) { ends.push(cx0 + x); zones.push(cells[base + start]); start = x; }
      }
    }
    rowOffset[ny] = ends.length;
    const nRuns = ends.length;
    const rb = 20 + 4 * (ny + 1);
    const out = new Uint8Array(rb + 4 * nRuns + 2 * nRuns);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, MAGIC2, true); dv.setUint32(4, cx0, true); dv.setUint32(8, cy0, true); dv.setUint32(12, nx, true); dv.setUint32(16, ny, true);
    for (let y = 0; y <= ny; y++) dv.setUint32(20 + 4 * y, rowOffset[y], true);
    for (let k = 0; k < nRuns; k++) dv.setUint32(rb + 4 * k, ends[k], true);
    const zb = rb + 4 * nRuns;
    for (let k = 0; k < nRuns; k++) dv.setUint16(zb + 2 * k, zones[k], true);
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('encodeZoneRaster2: ' + msg(e));
  }
}

/**
 * Charge et valide un raster MZR2 (appelé par loadZoneRaster).
 * @param {Uint8Array} bytes
 * @returns {{ok:true,error:null,data:ZoneRaster}|{ok:false,error:string,data:null}}
 */
function loadZoneRaster2(bytes) {
  try {
    if (bytes.length < 20) return fail('zones.bin: en-tête MZR2 tronqué');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const cx0 = dv.getUint32(4, true), cy0 = dv.getUint32(8, true), nx = dv.getUint32(12, true), ny = dv.getUint32(16, true);
    if (nx < 1 || ny < 1 || cx0 + nx >= 2 ** 32) return fail('zones.bin: dimensions invalides');
    if (ny > 0x3fffffff) return fail('zones.bin: dimensions invalides');
    const rb = 20 + 4 * (ny + 1);
    if (bytes.length < rb) return fail('zones.bin: table des lignes tronquée');
    const rowOffset = new Uint32Array(ny + 1);
    for (let y = 0; y <= ny; y++) rowOffset[y] = dv.getUint32(20 + 4 * y, true);
    const nRuns = rowOffset[ny];
    if (bytes.length !== rb + 6 * nRuns) return fail('zones.bin: taille incohérente avec le nombre de plages');
    const xEnd = new Uint32Array(nRuns), zone = new Uint16Array(nRuns);
    const zb = rb + 4 * nRuns;
    for (let k = 0; k < nRuns; k++) { xEnd[k] = dv.getUint32(rb + 4 * k, true); zone[k] = dv.getUint16(zb + 2 * k, true); }
    // Validation structurelle : lignes croissantes, plages croissantes (colonnes absolues), dernière plage = cx0 + nx.
    for (let y = 0; y < ny; y++) {
      const a = rowOffset[y], b = rowOffset[y + 1];
      if (b <= a || b > nRuns) return fail(`zones.bin: ligne ${y} vide ou hors limites`);
      let prev = cx0;
      for (let k = a; k < b; k++) { if (xEnd[k] <= prev) return fail(`zones.bin: plages non croissantes à la ligne ${y}`); prev = xEnd[k]; }
      if (prev !== cx0 + nx) return fail(`zones.bin: la ligne ${y} ne couvre pas toute la largeur`);
    }
    return { ok: true, error: null, data: { nx, ny, cx0, cy0, rowOffset, xEnd, zone } };
  } catch (e) {
    return fail('loadZoneRaster: ' + msg(e));
  }
}

/**
 * Charge et valide zones.bin (formats MZR1 et MZR2, reconnus à la signature).
 * @param {Uint8Array} bytes
 * @returns {{ok:true,error:null,data:ZoneRaster}|{ok:false,error:string,data:null}}
 */
export function loadZoneRaster(bytes) {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length < 12) return fail('zones.bin: fichier trop court');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) === MAGIC2) return loadZoneRaster2(bytes);
    if (dv.getUint32(0, true) !== MAGIC) return fail('zones.bin: signature "MZR1" absente');
    const nx = dv.getUint32(4, true), ny = dv.getUint32(8, true);
    if (nx < 1 || ny < 1 || nx > 0xffff) return fail('zones.bin: dimensions invalides');
    const rbytes = 12 + 4 * (ny + 1);
    if (bytes.length < rbytes) return fail('zones.bin: table des lignes tronquée');
    const rowOffset = new Uint32Array(ny + 1);
    for (let y = 0; y <= ny; y++) rowOffset[y] = dv.getUint32(12 + 4 * y, true);
    const nRuns = rowOffset[ny];
    if (bytes.length !== rbytes + 4 * nRuns) return fail('zones.bin: taille incohérente avec le nombre de plages');
    const xEnd = new Uint16Array(nRuns), zone = new Uint16Array(nRuns);
    for (let k = 0; k < nRuns; k++) { xEnd[k] = dv.getUint16(rbytes + 4 * k, true); zone[k] = dv.getUint16(rbytes + 4 * k + 2, true); }
    // Validation structurelle : lignes croissantes, plages croissantes, dernière plage de chaque ligne = nx.
    for (let y = 0; y < ny; y++) {
      const a = rowOffset[y], b = rowOffset[y + 1];
      if (b <= a || b > nRuns) return fail(`zones.bin: ligne ${y} vide ou hors limites`);
      let prev = 0;
      for (let k = a; k < b; k++) { if (xEnd[k] <= prev) return fail(`zones.bin: plages non croissantes à la ligne ${y}`); prev = xEnd[k]; }
      if (prev !== nx) return fail(`zones.bin: la ligne ${y} ne couvre pas toute la largeur`);
    }
    return { ok: true, error: null, data: { nx, ny, cx0: 0, cy0: 0, rowOffset, xEnd, zone } };
  } catch (e) {
    return fail('loadZoneRaster: ' + msg(e));
  }
}

/**
 * Zone d'une cellule (coordonnées GLOBALES : colonne cx, ligne globale cy ; pour MZR1, origine 0 donc inchangé).
 * @param {ZoneRaster} r
 * @param {number} cx
 * @param {number} cy
 * @returns {number} indice de zone, ou -1 (hors zone / hors raster)
 */
export function zoneOf(r, cx, cy) {
  const cx0 = r.cx0 ?? 0, cy0 = r.cy0 ?? 0;
  if (!(cx >= cx0 && cy >= cy0 && cx < cx0 + r.nx && cy < cy0 + r.ny) || !Number.isInteger(cx) || !Number.isInteger(cy)) return -1;
  const y = cy - cy0;
  let lo = r.rowOffset[y], hi = r.rowOffset[y + 1] - 1;
  // Première plage dont xEnd > cx.
  while (lo < hi) { const mid = (lo + hi) >> 1; if (r.xEnd[mid] > cx) hi = mid; else lo = mid + 1; }
  const z = r.zone[lo];
  return z === OUTSIDE ? -1 : z;
}

/**
 * Nombre de cellules accessibles par zone, par balayage des plages ligne par ligne (calcul unique, côté build ou 1er lancement).
 * @param {ZoneRaster} r
 * @param {AnyPlane|null} accessible null => toutes les cellules comptent ; plan dense (MZR1) ou creux (MZR2, coordonnées globales)
 * @param {number} nZones
 * @returns {{ok:true,error:null,data:Float64Array}|{ok:false,error:string,data:null}}
 */
export function countAccessible(r, accessible, nZones) {
  try {
    const out = new Float64Array(nZones);
    const cx0 = r.cx0 ?? 0, cy0 = r.cy0 ?? 0;
    const sparse = !!accessible && accessible.kind === 'sparse';
    for (let y = 0; y < r.ny; y++) {
      let x0 = cx0; // colonnes absolues
      for (let k = r.rowOffset[y]; k < r.rowOffset[y + 1]; k++) {
        const x1 = r.xEnd[k], z = r.zone[k];
        if (z !== OUTSIDE && z < nZones) {
          if (!accessible) out[z] += x1 - x0;
          else if (sparse) for (let x = x0; x < x1; x++) out[z] += sparseGet(/** @type {any} */ (accessible), x, cy0 + y);
          else for (let x = x0; x < x1; x++) out[z] += get(/** @type {any} */ (accessible), x, cy0 + y);
        }
        x0 = x1;
      }
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('countAccessible: ' + msg(e));
  }
}

/**
 * Fusionne plusieurs rasters de zones (un par région : IDF, paquet Alpes...) en UN seul raster en mémoire, dans le repère GLOBAL
 * de la grille par bandes. Le raster obtenu a la même forme qu'un MZR2 chargé (`loadZoneRaster`) : `zoneOf` « choisit » donc le
 * bon raster par construction (la ligne et la colonne désignent la région), et tous les consommateurs qui lisent directement
 * rowOffset / xEnd / zone (brouillard des zones maîtrisées, rejeu d'XP en Worker, souvenirs) fonctionnent sans changement.
 * Les indices de zone sont ceux des rasters d'entrée (indices GLOBAUX : le paquet est numéroté à la suite des zones IDF).
 * Pour chaque ligne globale couverte par au moins un raster : plages de chaque raster, trous remplis par « hors zone »,
 * plages voisines de même zone fusionnées. Deux plages de zones de deux rasters qui se chevauchent => échec franc (jamais de
 * choix silencieux). Une seule entrée : renvoyée telle quelle.
 * @param {ZoneRaster[]} rasters rasters MZR2 (au moins un)
 * @returns {{ok:true,error:null,data:ZoneRaster}|{ok:false,error:string,data:null}}
 */
export function mergeZoneRasters(rasters) {
  try {
    if (!Array.isArray(rasters) || rasters.length === 0) return fail('mergeZoneRasters: au moins un raster attendu');
    if (rasters.length === 1) return { ok: true, error: null, data: rasters[0] };
    let cx0 = Infinity, cx1 = -Infinity, cy0 = Infinity, cy1 = -Infinity;
    for (const r of rasters) {
      cx0 = Math.min(cx0, r.cx0); cx1 = Math.max(cx1, r.cx0 + r.nx);
      cy0 = Math.min(cy0, r.cy0); cy1 = Math.max(cy1, r.cy0 + r.ny);
    }
    const nx = cx1 - cx0, ny = cy1 - cy0;
    if (!(nx >= 1 && ny >= 1) || ny > 0x3fffffff || cx1 >= 2 ** 32) return fail('mergeZoneRasters: dimensions invalides');
    // Écriture dans des tableaux typés dimensionnés au pire cas, sans objet ni tri par ligne : ce code tourne sur le fil principal
    // avec des millions de plages (toutes les régions installées). Chaque plage d'entrée produit au plus 2 plages (trou + zone).
    let maxRuns = ny;
    for (const r of rasters) maxRuns += 2 * r.rowOffset[r.ny];
    const rowOffset = new Uint32Array(ny + 1);
    const ends = new Uint32Array(maxRuns);
    const zs = new Uint16Array(maxRuns);
    let n = 0; // nombre de plages écrites
    const order = rasters.slice().sort((p, q) => p.cx0 - q.cx0);
    // Prochaine plage de zone (hors « hors zone ») de chaque raster sur la ligne : indice k, fin de ligne, début a.
    const at = new Int32Array(order.length), stop = new Int32Array(order.length), from = new Float64Array(order.length), act = new Int32Array(order.length);
    const top = Int32Array.from(order, (r) => r.cy0), high = Int32Array.from(order, (r) => r.ny);
    for (let y = 0; y < ny; y++) {
      const first = n;
      rowOffset[y] = first;
      const gy = cy0 + y;
      let live = 0; // rasters ayant encore une plage de zone sur cette ligne (leurs indices : act[0..live-1])
      for (let i = 0; i < order.length; i++) {
        const ry = gy - top[i];
        if (ry < 0 || ry >= high[i]) continue;
        const r = order[i];
        let k = r.rowOffset[ry], x0 = r.cx0;
        const end = r.rowOffset[ry + 1];
        while (k < end && r.zone[k] === OUTSIDE) x0 = r.xEnd[k++];
        at[i] = k; stop[i] = end; from[i] = x0;
        if (k < end) act[live++] = i;
      }
      let x = cx0;
      const push = (/** @type {number} */ end, /** @type {number} */ z) => {
        if (end <= x) return;
        if (n > first && zs[n - 1] === z) ends[n - 1] = end; // même zone que la plage précédente : on l'étend
        else { ends[n] = end; zs[n] = z; n++; }
        x = end;
      };
      while (live > 0) {
        // Fusion des listes déjà triées : la plage qui commence le plus à gauche passe la première.
        let q = 0;
        for (let i = 1; i < live; i++) if (from[act[i]] < from[act[q]]) q = i;
        const j = act[q];
        const r = order[j];
        let k = at[j];
        const a = from[j], b = r.xEnd[k], z = r.zone[k];
        if (a < x) return fail(`mergeZoneRasters: rasters qui se chevauchent à la ligne globale ${gy} (colonne ${a})`);
        push(a, OUTSIDE); // trou avant la plage
        push(b, z);
        let x0 = b;
        k++;
        while (k < stop[j] && r.zone[k] === OUTSIDE) x0 = r.xEnd[k++];
        at[j] = k; from[j] = x0;
        if (k >= stop[j]) act[q] = act[--live];
      }
      push(cx1, OUTSIDE);
    }
    rowOffset[ny] = n;
    return { ok: true, error: null, data: { nx, ny, cx0, cy0, rowOffset, xEnd: ends.slice(0, n), zone: zs.slice(0, n) } };
  } catch (e) {
    return fail('mergeZoneRasters: ' + msg(e));
  }
}

/**
 * Statistiques par zone.
 * @param {AnyPlane} explored plan exploré (l'aperçu n'est pas compté) ; dense (grille locale) ou creux (bandes)
 * @param {ZoneRaster} raster
 * @param {AnyPlane|null} accessible null => tout est accessible ; de même nature que `explored`
 * @param {Zone[]} zones tableau indexé par indice de zone
 * @returns {{ok:true,error:null,data:ZoneStat[]}|{ok:false,error:string,data:null}}
 */
export function computeStats(explored, raster, accessible, zones) {
  try {
    const nZ = zones.length;
    const num = new Float64Array(nZ);
    if (explored.kind === 'sparse') {
      // Plan creux (grille par bandes) : on parcourt les cellules explorées (coordonnées globales).
      if (accessible && accessible.kind !== 'sparse') return fail('computeStats: plans de natures différentes (creux / dense)');
      forEachSet(explored, (cx, cy) => {
        if (accessible && !sparseGet(/** @type {any} */ (accessible), cx, cy)) return;
        const z = zoneOf(raster, cx, cy);
        if (z >= 0 && z < nZ) num[z]++;
      });
      return finishStats(num, raster, accessible, zones);
    }
    if (accessible && accessible.kind === 'sparse') return fail('computeStats: plans de natures différentes (creux / dense)');
    const exp = /** @type {import('./bitplane.js').Plane} */ (explored);
    const acc = /** @type {import('./bitplane.js').Plane|null} */ (accessible);
    if (exp.nx !== raster.nx || exp.ny !== raster.ny) return fail('computeStats: le plan et le raster de zones n\'ont pas les mêmes dimensions');
    if (acc && (acc.nx !== exp.nx || acc.ny !== exp.ny)) return fail('computeStats: plan accessible de dimensions différentes');
    // Numérateur : on parcourt les cellules explorées (blocs non vides seulement).
    const ch = exp.chunk, bpc = exp.bytesPerChunk;
    for (let key = 0; key < exp.ncx * exp.ncy; key++) {
      const off = key * bpc;
      let any = false;
      for (let i = 0; i < bpc; i++) if (exp.data[off + i]) { any = true; break; }
      if (!any) continue;
      const bx = key % exp.ncx, by = (key - bx) / exp.ncx;
      for (let bit = 0; bit < ch * ch; bit++) {
        if (!((exp.data[off + (bit >> 3)] >> (bit & 7)) & 1)) continue;
        const cx = bx * ch + (bit % ch), cy = by * ch + Math.floor(bit / ch);
        if (cx >= exp.nx || cy >= exp.ny) continue;
        if (acc && !get(acc, cx, cy)) continue;
        const z = zoneOf(raster, cx, cy);
        if (z >= 0 && z < nZ) num[z]++;
      }
    }
    return finishStats(num, raster, accessible, zones);
  } catch (e) {
    return fail('computeStats: ' + msg(e));
  }
}

/**
 * Fin de computeStats (commune aux plans denses et creux) : dénominateur par zone (valeur de zones.json, sinon calcul unique
 * par plages) et pourcentage.
 * @param {Float64Array} num numérateur par zone (cellules explorées ∩ accessibles)
 * @param {ZoneRaster} raster
 * @param {AnyPlane|null} accessible
 * @param {Zone[]} zones
 * @returns {{ok:true,error:null,data:ZoneStat[]}|{ok:false,error:string,data:null}}
 */
function finishStats(num, raster, accessible, zones) {
  try {
    const nZ = zones.length;
    /** @type {Float64Array|null} */
    let computed = null;
    const stats = [];
    for (let z = 0; z < nZ; z++) {
      // Zone fantôme (accessible:0) : stat 0/0/0 conservée à l'indice z (stats[zone] est lu partout) ; les consommateurs
      // du cœur (aggregateByDept, rankNear, sortStats, areas.aggregate) l'ignorent via zones[z].absent.
      let den = zones[z].accessible;
      if (typeof den !== 'number' || !Number.isFinite(den)) {
        if (!computed) { const c = countAccessible(raster, accessible, nZ); if (!c.ok) return c; computed = c.data; }
        den = computed[z];
      }
      const e = Math.min(num[z], den); // garde-fou : jamais > 100 % si les données sont incohérentes
      stats.push({ zone: z, explored: e, accessible: den, pct: den > 0 ? e / den : 0 });
    }
    return { ok: true, error: null, data: stats };
  } catch (e) {
    return fail('computeStats: ' + msg(e));
  }
}

/**
 * Agrège par département (somme des numérateurs et des dénominateurs, pas moyenne des pourcentages).
 * @param {ZoneStat[]} stats
 * @param {Zone[]} zones
 * @returns {{dept:string, explored:number, accessible:number, pct:number}[]} trié par code de département
 */
export function aggregateByDept(stats, zones) {
  /** @type {Map<string,{explored:number,accessible:number}>} */
  const m = new Map();
  for (const s of stats) {
    const z = zones[s.zone];
    if (!z || z.absent === true) continue; // fantôme (morceau non installé) : pas de département
    const a = m.get(z.dept) ?? { explored: 0, accessible: 0 };
    a.explored += s.explored; a.accessible += s.accessible;
    m.set(z.dept, a);
  }
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([dept, a]) => ({ dept, explored: a.explored, accessible: a.accessible, pct: a.accessible > 0 ? a.explored / a.accessible : 0 }));
}

/**
 * Distance (km) d'un point à la boîte englobante d'une zone (0 si dedans).
 * @param {Zone} z @param {number} lat @param {number} lon
 */
function distToBboxKm(z, lat, lon) {
  const [minLon, minLat, maxLon, maxLat] = z.bbox;
  const cl = Math.min(Math.max(lat, minLat), maxLat);
  const co = Math.min(Math.max(lon, minLon), maxLon);
  return haversineM(lat, lon, cl, co) / 1000;
}

/**
 * Zones « près de moi » : à moins de `nearKm` du point (distance à la boîte englobante), triées par cellules restantes
 * décroissantes (accessibles - explorées), puis par nom.
 * @param {ZoneStat[]} stats
 * @param {Zone[]} zones
 * @param {number} lat
 * @param {number} lon
 * @param {{zones:{nearKm:number}}} cfg
 * @returns {{ok:true,error:null,data:{zone:number,name:string,dept:string,distKm:number,remaining:number,pct:number}[]}|{ok:false,error:string,data:null}}
 */
export function rankNear(stats, zones, lat, lon, cfg) {
  try {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return fail('rankNear: position invalide');
    const out = [];
    for (const s of stats) {
      const z = zones[s.zone];
      if (!z || z.absent === true) continue; // fantôme : pas de bbox
      const d = distToBboxKm(z, lat, lon);
      if (d <= cfg.zones.nearKm) out.push({ zone: s.zone, name: z.name, dept: z.dept, distKm: d, remaining: s.accessible - s.explored, pct: s.pct });
    }
    out.sort((a, b) => b.remaining - a.remaining || byName(a.name, b.name));
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('rankNear: ' + msg(e));
  }
}

/**
 * Comparaison de noms de zones : français, sans tenir compte de la casse ni des accents, et numérique
 * (« Paris 2e » avant « Paris 10e »). Intl.Collator est déterministe pour une locale donnée.
 */
const NAME_COLLATOR = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
/** @param {string} a @param {string} b @returns {number} */
function byName(a, b) { return NAME_COLLATOR.compare(a, b); }

/**
 * Autres tris de la liste de zones.
 * @param {ZoneStat[]} stats
 * @param {Zone[]} zones
 * @param {'pctAsc'|'pctDesc'|'name'|'dept'|'remainingDesc'} by
 * @returns {ZoneStat[]} nouveau tableau trié ('dept' : département puis nom)
 */
export function sortStats(stats, zones, by) {
  const nm = (/** @type {ZoneStat} */ s) => zones[s.zone]?.name ?? '';
  const dp = (/** @type {ZoneStat} */ s) => zones[s.zone]?.dept ?? '';
  // Les fantômes (morceau non installé) n'ont ni nom ni département : exclus de toute liste triée.
  const out = stats.filter((s) => zones[s.zone]?.absent !== true);
  switch (by) {
    case 'pctAsc': out.sort((a, b) => a.pct - b.pct || byName(nm(a), nm(b))); break;
    case 'pctDesc': out.sort((a, b) => b.pct - a.pct || byName(nm(a), nm(b))); break;
    case 'name': out.sort((a, b) => byName(nm(a), nm(b))); break;
    case 'dept': out.sort((a, b) => (dp(a) < dp(b) ? -1 : dp(a) > dp(b) ? 1 : byName(nm(a), nm(b)))); break;
    case 'remainingDesc': out.sort((a, b) => (b.accessible - b.explored) - (a.accessible - a.explored) || byName(nm(a), nm(b))); break;
    default: break;
  }
  return out;
}
