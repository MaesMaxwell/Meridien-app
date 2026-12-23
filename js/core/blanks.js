// @ts-check
/**
 * blanks.js — « blancs les plus proches » de l'accueil (docs/CONCEPTION_INTERFACE_PLAQUE.md §5.2).
 * Cœur pur : aucun DOM, aucun réseau, aucune horloge, aucun stockage. Ne lève jamais : {ok, error, data}.
 *
 * Reprend le calcul de la boussole (unexploredPatches, en parcours exhaustif `visit` : ni classement ni espacement) à 2, puis 5, puis
 * 10 km, garde pour chaque commune son bloc jamais vu le plus proche, trie par distance à vol d'oiseau et s'arrête à 6. Le parcours
 * cesse dès qu'aucun bloc plus lointain ne peut changer les 6 retenus : le résultat est celui de la recherche complète.
 */
import { unexploredPatches } from './compass.js';

/** Rayons essayés (m), du plus serré au plus large : on élargit tant qu'il n'y a pas assez de communes. */
export const BLANK_RADII_M = [2000, 5000, 10000];
/** Nombre maximal de blancs. */
export const BLANK_LIMIT = 6;

/**
 * @typedef {{zone:number, name:string, lat:number, lon:number, distM:number, bearingDeg:number, cells:number, share:number}} Blank
 */

/**
 * @param {Object} o
 * @param {any} o.grid grille
 * @param {any} o.accessible plan des cellules accessibles
 * @param {any} o.explored plan exploré (ou liste de plans)
 * @param {{lat:number, lon:number}} o.pos point de départ
 * @param {(lat:number, lon:number)=>number} o.zoneAt indice de la commune d'un point, ou -1
 * @param {(zone:number)=>(string|null)} o.zoneName nom de la commune
 * @param {number} [o.minCells] cellules jamais vues à partir desquelles un bloc compte (compass.minCells)
 * @returns {{ok:true, error:null, data:{blanks:Blank[], radiusM:number, accessibleSeen:number, unnamed:number}}|{ok:false, error:string, data:null}}
 *   accessibleSeen = 0 : aucune donnée de voies ici ; unnamed > 0 sans aucun blanc : des blocs existent mais dans aucune commune installée.
 */
export function findBlanks(o) {
  try {
    if (!o || typeof o.zoneAt !== 'function' || typeof o.zoneName !== 'function') return { ok: false, error: 'findBlanks: communes indisponibles', data: null };
    let out = { blanks: /** @type {Blank[]} */ ([]), radiusM: 0, accessibleSeen: 0, unnamed: 0 };
    for (const radiusM of BLANK_RADII_M) {
      /** @type {Map<number, Blank>} une entrée par commune : la plus proche */
      const byZone = new Map();
      let unnamed = 0;
      /** Distance de la 6e commune (Infinity tant qu'il y en a moins) : au-delà, plus rien ne peut entrer. */
      let sixth = Infinity;
      const r = unexploredPatches(o.grid, o.accessible, o.explored, o.pos, radiusM, {
        minCells: o.minCells,
        visit: (p) => {
          const zone = o.zoneAt(p.lat, p.lon);
          const name = zone >= 0 ? o.zoneName(zone) : null;
          if (!name) { unnamed++; return sixth; }
          const seen = byZone.get(zone);
          if (!seen || p.distM < seen.distM || (p.distM === seen.distM && p.cells > seen.cells)) {
            byZone.set(zone, { zone, name, lat: p.lat, lon: p.lon, distM: p.distM, bearingDeg: p.bearingDeg, cells: p.cells, share: p.share });
            if (byZone.size >= BLANK_LIMIT) sixth = [...byZone.values()].map((z) => z.distM).sort((a, b) => a - b)[BLANK_LIMIT - 1];
          }
          return sixth;
        },
      });
      // Une exception de zoneAt / zoneName pendant le parcours est rattrapée par la boussole et revient ici en {ok:false}.
      if (!r.ok) return { ok: false, error: r.error, data: null };
      // Égalité de distance : le plus grand blanc d'abord, puis le nom (ordre stable d'un appel à l'autre).
      const blanks = [...byZone.values()].sort((a, b) => a.distM - b.distM || b.cells - a.cells || a.name.localeCompare(b.name, 'fr')).slice(0, BLANK_LIMIT);
      out = { blanks, radiusM, accessibleSeen: r.data.accessibleSeen, unnamed };
      if (blanks.length >= BLANK_LIMIT) break;
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    console.error('blanks | calcul impossible', e);
    return { ok: false, error: 'findBlanks: ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}
