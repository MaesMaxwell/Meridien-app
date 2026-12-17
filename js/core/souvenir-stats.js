// @ts-check
/**
 * souvenir-stats.js — pourcentage « souvenirs » par zone et par nœud de la hiérarchie, mode libre (docs/SPEC_SOUVENIRS.md §5-§6 ;
 * étape S6 + cœur de S14). Cœur pur : aucun DOM, aucune base, aucune horloge.
 *
 * FORMULE (SPEC §5) : souv(z) = |S ∩ A ∩ z ∖ E| / |A ∩ z|
 *   S = plan souvenir, A = plan accessible, E = plan EXPLORÉ de base (le seul qui compte pour l'XP), z = zone.
 * On compte le COMPLÉMENT de l'exploré (S ∖ E) et non S seul : pct(z) + souv(z) = % de l'union <= 100 %, jamais de double
 * comptage, et le chiffre baisse quand on explore pour de vrai (voulu : « le mesuré prime sur le souvenir »).
 * Nœuds (département, intercommunalité, région) : Σ numérateurs / Σ dénominateurs, jamais une moyenne de pourcentages (règle
 * A.3) ; l'agrégation réutilise `aggregate` d'areas.js (même chaîne feuille -> nœuds), sans le modifier.
 *
 * MODE LIBRE (SPEC §6, désactivé par défaut) : seul effet = les % AFFICHÉS (et la couleur de la carte des zones) deviennent
 * l'union pct + souv, avec la mention « avec souvenirs ». Il ne touche JAMAIS l'XP, le niveau, les lieux, la maîtrise, les
 * titres, la série ni les records : ce module ne reçoit aucun de ces objets et ne produit que des `ZoneStat` d'affichage.
 *
 * Plans creux uniquement (grille par bandes) : S, A et E partagent la même clé de bloc entière mondiale, donc la combinaison se
 * fait bloc par bloc (S & ~E & A) sans lire cellule par cellule.
 *
 * Contrat : aucune fonction ne lève ; {ok, error, data}.
 */

import { unpackBlockKey } from './grid-bands.js';
import { zoneOf, countAccessible } from './zones.js';
import { aggregate } from './areas.js';

/** Clé du réglage joueur « mode libre » (objet `settings` du magasin `meta`) ; absent ou autre que `true` = désactivé. */
export const FREE_MODE_SETTING = 'souvenirsFreeMode';

/** @typedef {import('./sparse-plane.js').SparsePlane} SparsePlane */
/** @typedef {{zone:number, souv:number, accessible:number, pct:number}} SouvZoneStat souv = |S ∩ A ∩ z ∖ E| ; pct = souv / accessible */
/** @typedef {{ok:true,error:null,data:any}|{ok:false,error:string,data:null}} Result */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function fail(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Le mode libre est-il activé ? Seule la valeur booléenne `true` l'active (jamais « truthy »).
 * @param {any} settings objet de réglages (Store.getSettings)
 * @returns {boolean}
 */
export function isFreeMode(settings) {
  return !!settings && typeof settings === 'object' && settings[FREE_MODE_SETTING] === true;
}

/**
 * Statistiques souvenir par zone.
 * @param {SparsePlane} souvenir plan souvenir (rasterizeSouvenirs)
 * @param {SparsePlane} explored plan exploré de base
 * @param {import('./zones.js').ZoneRaster} raster
 * @param {SparsePlane|null} accessible null => tout est accessible
 * @param {import('./zones.js').Zone[]} zones tableau indexé par indice de zone (dénominateur : `accessible` de zones.json, sinon calculé)
 * @param {import('./zones.js').ZoneStat[]} [base] stats de base (computeStats) : sert de garde-fou, souv <= accessible - explorées
 * @returns {{ok:true,error:null,data:SouvZoneStat[]}|{ok:false,error:string,data:null}}
 */
export function souvenirStats(souvenir, explored, raster, accessible, zones, base) {
  try {
    for (const [name, p] of /** @type {[string, any][]} */ ([['souvenir', souvenir], ['explored', explored]])) {
      if (!p || p.kind !== 'sparse') return fail(`souvenirStats: plan ${name} creux attendu`);
    }
    if (accessible && accessible.kind !== 'sparse') return fail('souvenirStats: plan accessible creux attendu');
    if (souvenir.chunk !== explored.chunk || souvenir.blocksPerBand !== explored.blocksPerBand || (accessible && (accessible.chunk !== souvenir.chunk || accessible.blocksPerBand !== souvenir.blocksPerBand))) {
      return fail('souvenirStats: plans de géométries différentes');
    }
    if (!raster || !Array.isArray(zones)) return fail('souvenirStats: raster et zones attendus');
    const nZ = zones.length;
    if (base && base.length !== nZ) return fail('souvenirStats: stats de base de longueur différente des zones');
    const num = new Float64Array(nZ);
    const ch = souvenir.chunk;
    for (const [key, sb] of souvenir.blocks) {
      const eb = explored.blocks.get(key) ?? null;
      const ab = accessible ? accessible.blocks.get(key) : null;
      if (accessible && !ab) continue; // aucun cellule accessible dans ce bloc
      const { bx, byG } = unpackBlockKey(souvenir.blocksPerBand, key);
      if (bx < 0) continue;
      for (let i = 0; i < sb.length; i++) {
        let v = sb[i];
        if (!v) continue;
        if (eb) v &= ~eb[i];
        if (ab) v &= ab[i];
        if (!v) continue;
        for (let k = 0; k < 8; k++) {
          if (!((v >> k) & 1)) continue;
          const bit = i * 8 + k;
          const z = zoneOf(raster, bx * ch + (bit % ch), byG * ch + Math.floor(bit / ch));
          if (z >= 0 && z < nZ) num[z]++;
        }
      }
    }
    /** @type {Float64Array|null} */
    let computed = null;
    /** @type {SouvZoneStat[]} */
    const out = [];
    for (let z = 0; z < nZ; z++) {
      let den = zones[z].accessible;
      if (typeof den !== 'number' || !Number.isFinite(den)) {
        if (!computed) { const c = countAccessible(raster, accessible, nZ); if (!c.ok) return c; computed = c.data; }
        den = computed[z];
      }
      // Garde-fou : jamais plus que ce qui reste hors de l'exploré (si zones.json et les plans divergeaient).
      const room = base ? Math.max(0, den - base[z].explored) : den;
      const s = Math.min(num[z], room);
      out.push({ zone: z, souv: s, accessible: den, pct: den > 0 ? s / den : 0 });
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('souvenirStats: ' + msg(e));
  }
}

/**
 * Habille les stats souvenir au format `ZoneStat` (explored = numérateur souvenir) pour réutiliser `aggregate` d'areas.js.
 * @param {SouvZoneStat[]} sstats
 * @returns {import('./zones.js').ZoneStat[]}
 */
export function souvenirsAsZoneStats(sstats) {
  return sstats.map((s) => ({ zone: s.zone, explored: s.souv, accessible: s.accessible, pct: s.pct }));
}

/**
 * Agrégats souvenir de TOUS les nœuds et feuilles : Σ numérateurs / Σ dénominateurs.
 * @param {import('./areas.js').AreaTree} tree
 * @param {SouvZoneStat[]} sstats une entrée par zone
 * @returns {{ok:true,error:null,data:Map<string,{id:string, souv:number, accessible:number, pct:number|null}>}|{ok:false,error:string,data:null}}
 */
export function aggregateSouvenirs(tree, sstats) {
  try {
    const r = aggregate(tree, souvenirsAsZoneStats(sstats), null);
    if (!r.ok) return r;
    /** @type {Map<string,{id:string, souv:number, accessible:number, pct:number|null}>} */
    const out = new Map();
    for (const [id, a] of r.data) out.set(id, { id, souv: a.explored, accessible: a.accessible, pct: a.pct });
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('aggregateSouvenirs: ' + msg(e));
  }
}

/**
 * Stats d'UNION (mode libre) : explorées + souvenir par zone (disjoints par construction), plafonnées à l'accessible.
 * Même forme que `computeStats`, donc utilisable partout où un `ZoneStat` l'est (liste, choroplèthe, `aggregate`).
 * @param {import('./zones.js').ZoneStat[]} stats
 * @param {SouvZoneStat[]} sstats
 * @returns {{ok:true,error:null,data:import('./zones.js').ZoneStat[]}|{ok:false,error:string,data:null}}
 */
export function unionZoneStats(stats, sstats) {
  try {
    if (!Array.isArray(stats) || !Array.isArray(sstats) || stats.length !== sstats.length) return fail('unionZoneStats: tableaux de même longueur attendus');
    const out = stats.map((s, i) => {
      const e = Math.min(s.accessible, s.explored + sstats[i].souv);
      return { zone: s.zone, explored: e, accessible: s.accessible, pct: s.accessible > 0 ? e / s.accessible : 0 };
    });
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('unionZoneStats: ' + msg(e));
  }
}

/**
 * Stats à AFFICHER selon le mode libre. Mode normal : `stats` rendu tel quel (même référence), `withSouvenirs:false`.
 * Mode libre : union, `withSouvenirs:true` (l'interface ajoute alors « avec souvenirs »). Ne modifie jamais ses entrées.
 * Ne sert QU'À l'affichage : l'XP, les lieux, la maîtrise, les titres et la série ne passent pas par ici.
 * @param {import('./zones.js').ZoneStat[]} stats
 * @param {SouvZoneStat[]|null} sstats null si aucun souvenir calculé
 * @param {boolean} freeMode
 * @returns {{ok:true,error:null,data:{stats:import('./zones.js').ZoneStat[], withSouvenirs:boolean}}|{ok:false,error:string,data:null}}
 */
export function displayStats(stats, sstats, freeMode) {
  try {
    if (freeMode !== true || !sstats) return { ok: true, error: null, data: { stats, withSouvenirs: false } };
    const u = unionZoneStats(stats, sstats);
    if (!u.ok) return u;
    return { ok: true, error: null, data: { stats: u.data, withSouvenirs: true } };
  } catch (e) {
    return fail('displayStats: ' + msg(e));
  }
}

/**
 * Communes « vues en souvenir » (collection du POC, compteur seulement, ne débloque rien) : |S ∩ A ∩ z ∖ E| >= zoneEnterMinCells.
 * @param {SouvZoneStat[]} sstats
 * @param {{xp:{zoneEnterMinCells:number}}} cfg
 * @returns {{ok:true,error:null,data:{count:number, zones:number[]}}|{ok:false,error:string,data:null}}
 */
export function souvenirCommunes(sstats, cfg) {
  try {
    const min = cfg && cfg.xp ? cfg.xp.zoneEnterMinCells : NaN;
    if (!Number.isFinite(min) || !Array.isArray(sstats)) return fail('souvenirCommunes: arguments invalides');
    const zones = sstats.filter((s) => s.souv >= min).map((s) => s.zone);
    return { ok: true, error: null, data: { count: zones.length, zones } };
  } catch (e) {
    return fail('souvenirCommunes: ' + msg(e));
  }
}

/**
 * Ligne de synthèse du Profil : « 1 240 points · 18 communes · +0,4 % de l'IDF · 3 120 hors carte » (valeurs brutes ; la mise en
 * forme est faite par l'interface).
 * @param {{points:{prov:string}[], sstats:SouvZoneStat[], outside:number, cfg:{xp:{zoneEnterMinCells:number}}}} a
 * @returns {{ok:true,error:null,data:{points:number, photos:number, declared:number, communes:number, outside:number, souvCells:number, accessibleCells:number, pctTotal:number}}|{ok:false,error:string,data:null}}
 *   pctTotal : Σ souv / Σ accessibles sur toutes les zones installées (0 si aucune)
 */
export function summarizeSouvenirs(a) {
  try {
    const c = souvenirCommunes(a.sstats, a.cfg);
    if (!c.ok) return c;
    let photos = 0, declared = 0;
    for (const p of a.points) { if (p.prov === 'photo') photos++; else declared++; }
    let souv = 0, den = 0;
    for (const s of a.sstats) { souv += s.souv; den += s.accessible; }
    return { ok: true, error: null, data: { points: a.points.length, photos, declared, communes: c.data.count, outside: a.outside, souvCells: souv, accessibleCells: den, pctTotal: den > 0 ? souv / den : 0 } };
  } catch (e) {
    return fail('summarizeSouvenirs: ' + msg(e));
  }
}
