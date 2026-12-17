// @ts-check
/**
 * souvenir-plane.js — plan de bits « souvenir » DÉRIVÉ des points (docs/SPEC_SOUVENIRS.md §3-§5 ; étapes S5-S6). Cœur pur.
 *
 * Source de vérité = les points (souvenirs.js). Le plan est un cache recalculable : disque de rayon `r` autour de chaque point
 * (`r` du point, sinon `cfg.souvenirs.radiusM`), rastérisé avec le MÊME outil que les traces (`rasterizeSegmentBands` d'un point
 * à lui-même = disque, avec le plancher de rayon cellM*sqrt(2)/2 des autres plans). Les points ne sont JAMAIS reliés entre eux.
 *
 * Grille : par bandes uniquement (plans creux, grille mondiale). Aucun point n'est perdu parce qu'il tombe hors d'une zone
 * installée : la grille couvre le monde, le plan contient donc le disque de Bali comme celui de Paris ; « hors carte » est une
 * notion de ZONES (aucune commune installée sous le point), comptée à part par `countOutsideMap`. Le plan n'a aucun rôle dans
 * l'XP, les lieux ni la maîtrise (voir souvenirs.js).
 *
 * Hors `configGridKey` : le rayon des souvenirs n'est PAS dans la clé de grille ; le plan a sa propre signature
 * (`souvenirPlaneSignature`), à hacher par l'appelant (SHA-256, asynchrone) pour décider de réutiliser le cache ou de recalculer.
 *
 * Contrat : aucune fonction ne lève ; {ok, error, data}.
 */

import { rasterizeSegmentBands } from './discover.js';
import { createSparse, count as sparseCount } from './sparse-plane.js';
import { isBandGrid, cellOf } from './grid-bands.js';
import { zoneOf } from './zones.js';

/** @typedef {import('./sparse-plane.js').SparsePlane} SparsePlane */
/** @typedef {import('./souvenirs.js').Souvenir} Souvenir */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function fail(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Rastérise les disques souvenir dans un plan creux (le crée s'il n'est pas fourni ; sinon ajoute dedans : OU en place).
 * @param {import('./grid-bands.js').BandGrid} grid grille par bandes
 * @param {Souvenir[]} points
 * @param {{souvenirs:{radiusM:number}}} cfg
 * @param {SparsePlane} [plane] plan creux existant à compléter
 * @returns {{ok:true,error:null,data:{plane:SparsePlane, points:number, skipped:number, cells:number}}|{ok:false,error:string,data:null}}
 *   points : disques posés ; skipped : points inutilisables (non finis, hors du monde) ; cells : cellules à 1 dans le plan
 */
export function rasterizeSouvenirs(grid, points, cfg, plane) {
  try {
    if (!isBandGrid(grid)) return fail('rasterizeSouvenirs: grille par bandes attendue (les souvenirs ne sont pas pris en charge en grille locale)');
    if (!Array.isArray(points)) return fail('rasterizeSouvenirs: tableau de points attendu');
    const radiusM = cfg && cfg.souvenirs ? cfg.souvenirs.radiusM : NaN;
    if (!Number.isFinite(radiusM) || radiusM <= 0) return fail('rasterizeSouvenirs: souvenirs.radiusM invalide');
    let p = plane;
    if (p) {
      if (p.kind !== 'sparse' || p.chunk !== grid.chunk || p.blocksPerBand !== grid.blocksPerBand) return fail('rasterizeSouvenirs: plan de géométrie différente de la grille');
    } else {
      const c = createSparse(grid);
      if (!c.ok) return c;
      p = c.data;
    }
    let done = 0, skipped = 0;
    for (const s of points) {
      const r = s.r === null || s.r === undefined ? radiusM : s.r;
      const pt = { lat: s.lat / 1e6, lon: s.lon / 1e6 };
      // Un point isolé : rasterizeSegmentBands(a, a) = disque ; renvoie 0 si le point est hors du monde ou non fini
      // (mais aussi 0 si toutes ses cellules sont déjà marquées : on vérifie donc la validité à part).
      if (!Number.isFinite(pt.lat) || !Number.isFinite(pt.lon) || Math.abs(pt.lat) >= 90 || Math.abs(pt.lon) > 180) { skipped++; continue; }
      rasterizeSegmentBands(grid, pt, pt, r, p);
      done++;
    }
    return { ok: true, error: null, data: { plane: p, points: done, skipped, cells: sparseCount(p) } };
  } catch (e) {
    return fail('rasterizeSouvenirs: ' + msg(e));
  }
}

/**
 * Compte les points situés hors de toute zone installée (aucune commune sous leur cellule) : « hors carte » du Profil et du
 * Carnet. Ils restent conservés et rendus sur le plan ; ils n'entrent simplement dans aucun pourcentage de zone.
 * @param {import('./grid-bands.js').BandGrid} grid
 * @param {import('./zones.js').ZoneRaster} raster raster de zones (MZR1 ou MZR2)
 * @param {Souvenir[]} points
 * @returns {{ok:true,error:null,data:{inMap:number, outside:number}}|{ok:false,error:string,data:null}}
 */
export function countOutsideMap(grid, raster, points) {
  try {
    if (!isBandGrid(grid)) return fail('countOutsideMap: grille par bandes attendue');
    if (!raster || !Array.isArray(points)) return fail('countOutsideMap: raster et points attendus');
    let inMap = 0, outside = 0;
    for (const s of points) {
      const c = cellOf(grid, s.lat / 1e6, s.lon / 1e6);
      if (c.ok && zoneOf(raster, c.cx, c.cy) >= 0) inMap++; else outside++;
    }
    return { ok: true, error: null, data: { inMap, outside } };
  } catch (e) {
    return fail('countOutsideMap: ' + msg(e));
  }
}

/**
 * Fabrique le « localisateur » utilisé par la revue d'import : (latMicro, lonMicro) => le point est-il dans une zone installée ?
 * (même règle que countOutsideMap). Renvoie toujours false pour un point hors du monde ; ne lève jamais.
 * @param {import('./grid-bands.js').BandGrid} grid
 * @param {import('./zones.js').ZoneRaster} raster
 * @returns {(latMicro:number, lonMicro:number)=>boolean}
 */
export function makeLocator(grid, raster) {
  return (latMicro, lonMicro) => {
    try {
      const c = cellOf(grid, latMicro / 1e6, lonMicro / 1e6);
      return !!c.ok && zoneOf(raster, c.cx, c.cy) >= 0;
    } catch (e) {
      console.error('souvenir-plane | localisation impossible', e);
      return false;
    }
  };
}

/**
 * Signature canonique du plan souvenir : tout ce qui peut le changer (grille, rayon de config, ensemble des points et leur
 * rayon propre — le rayon propre est dans l'identifiant d'un point déclaré). À hacher en SHA-256 par l'appelant ; deux
 * signatures égales => plan identique (le cache peut être réutilisé). Indépendante de l'ordre des points.
 * @param {string} gridKey configGridKey(cfg)
 * @param {number} radiusM souvenirs.radiusM
 * @param {Souvenir[]} points
 * @returns {{ok:true,error:null,data:string}|{ok:false,error:string,data:null}}
 */
export function souvenirPlaneSignature(gridKey, radiusM, points) {
  try {
    if (typeof gridKey !== 'string' || !gridKey || !Number.isFinite(radiusM) || !Array.isArray(points)) return fail('souvenirPlaneSignature: arguments invalides');
    const ids = points.map((p) => p.id);
    ids.sort();
    return { ok: true, error: null, data: `souv1\n${gridKey}\n${radiusM}\n${ids.join('\n')}` };
  } catch (e) {
    return fail('souvenirPlaneSignature: ' + msg(e));
  }
}
