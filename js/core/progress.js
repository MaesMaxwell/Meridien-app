// @ts-check
/**
 * progress.js — niveaux du profil et XP rétroactive (docs/SPEC_NIVEAUX_MAITRISE.md). Cœur pur : ni DOM ni réseau.
 *
 * L'XP est une donnée DÉRIVÉE des sorties stockées (voir replayProgress) : jamais saisie, jamais source de vérité.
 *
 * Contrat d'erreur : les petites fonctions numériques pures (levelFromXp, thresholds, dayKey, distanceXp) sont des
 * fonctions TOTALES : elles ne lèvent jamais et renvoient toujours une valeur du type annoncé (entrées invalides
 * ramenées à une valeur sûre, documentée). Les fonctions qui traitent des sorties (replayProgress) renvoient
 * `{ok, error, data}` comme le reste du cœur.
 */

import { newPlane, planeCount } from './world.js';
import { isBandGrid, cellOf as bandCellOf } from './grid-bands.js';
import { rasterizeTrack, sortieCfg } from './discover.js';
import { effectiveClasses } from './vehicle.js';
import { toXY } from './grid.js';
import { zoneOf } from './zones.js';
import { pointDiscovered, poiCenter } from './poi.js';
import { isMastered } from './mastery.js';
import { isoWeekKeyOfDay, weekIndexOfDay, weekCounts, activeWeeks, weekBonusPct } from './streak.js';
import { sortieStats, activityOf, profileOf } from './titles.js';

/**
 * @typedef {Object} XpConfig section `xp` de la config validée (voir config.js)
 * @property {number} levelBase @property {number} levelExp @property {number} levelMax
 */

/** Mémo des tableaux de seuils par paramètres (le tableau est figé : jamais modifié par les appelants). */
const thresholdCache = new Map();

/**
 * Seuils cumulés d'XP : `T[n-1]` est l'XP nécessaire pour atteindre le niveau n (n = 1..levelMax).
 * T(n) = round(levelBase × (n−1)^levelExp) ; niveau 1 à 0 XP. Strictement croissant : si l'arrondi produisait
 * deux seuils égaux (config dégénérée, normalement refusée par validateConfig), on impose +1 pour garder la propriété.
 * @param {{xp:XpConfig}|XpConfig} cfg config complète ou section xp
 * @returns {readonly number[]} tableau figé de longueur levelMax
 */
export function thresholds(cfg) {
  const x = /** @type {any} */ (cfg && /** @type {any} */ (cfg).xp ? /** @type {any} */ (cfg).xp : cfg);
  const base = Number(x.levelBase), exp = Number(x.levelExp), max = Math.max(1, Math.floor(Number(x.levelMax)));
  const key = base + '|' + exp + '|' + max;
  const hit = thresholdCache.get(key);
  if (hit) return hit;
  const t = [0];
  for (let n = 2; n <= max; n++) {
    const v = Math.round(base * (n - 1) ** exp);
    t.push(Math.max(v, t[t.length - 1] + 1));
  }
  Object.freeze(t);
  thresholdCache.set(key, t);
  return t;
}

/**
 * Niveau correspondant à un total d'XP.
 *  - `level` : 1..levelMax ; `floorXp` : seuil du niveau atteint ; `nextXp` : seuil du niveau suivant (null au plafond) ;
 *  - `progress` ∈ [0,1[ : avancement vers le niveau suivant (0 au plafond, où `isMax` est vrai).
 * XP non fini ou négatif => traité comme 0. Un XP non entier est conservé tel quel (les seuils sont entiers).
 * @param {number} xp
 * @param {{xp:XpConfig}|XpConfig} cfg
 * @returns {{level:number, floorXp:number, nextXp:number|null, progress:number, isMax:boolean}}
 */
export function levelFromXp(xp, cfg) {
  const t = thresholds(cfg);
  const v = Number.isFinite(xp) && xp > 0 ? xp : 0;
  // Dichotomie : plus grand i tel que t[i] <= v.
  let lo = 0, hi = t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (t[mid] <= v) lo = mid; else hi = mid - 1;
  }
  const floorXp = t[lo];
  if (lo === t.length - 1) return { level: lo + 1, floorXp, nextXp: null, progress: 0, isMax: true };
  const nextXp = t[lo + 1];
  // v < nextXp garanti => progress < 1 (min() protège d'un éventuel arrondi flottant).
  const progress = Math.min((v - floorXp) / (nextXp - floorXp), 1 - Number.EPSILON);
  return { level: lo + 1, floorXp, nextXp, progress, isMax: false };
}

// ---------------------------------------------------------------------------------------------------------------------
// Jour calendaire et XP de distance (effort)
// ---------------------------------------------------------------------------------------------------------------------

/** Formateur partagé (construction coûteuse) : composantes de la date civile à Paris. */
const PARIS_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Jour civil (fuseau Europe/Paris) d'un horodatage de départ, sous la forme 'AAAA-MM-JJ'.
 * Utilise Intl (base de fuseaux du moteur JS) : les changements d'heure (nuits de 23 h / 25 h) sont gérés par le
 * calendrier, pas par une arithmétique de 24 h. Une sortie qui chevauche minuit appartient au jour de son DÉPART.
 * Fonction totale : `startTime` null / non fini / hors plage => null (l'appelant traite la sortie comme un « jour isolé »).
 * @param {number|null|undefined} startTime secondes Unix du premier point
 * @returns {string|null}
 */
export function dayKey(startTime) {
  if (typeof startTime !== 'number' || !Number.isFinite(startTime)) return null;
  const d = new Date(startTime * 1000);
  if (Number.isNaN(d.getTime())) return null; // hors plage de Date (±8,64e15 ms)
  const parts = PARIS_DAY.formatToParts(d);
  let y = '', m = '', dd = '';
  for (const p of parts) { if (p.type === 'year') y = p.value; else if (p.type === 'month') m = p.value; else if (p.type === 'day') dd = p.value; }
  return y && m && dd ? `${y}-${m}-${dd}` : null;
}

/**
 * Clé de semaine ISO 'AAAA-Www' (lundi-dimanche, Europe/Paris) d'un horodatage de départ : sert à la clé de cache de la
 * progression (les titres et la série changent d'une semaine à l'autre). Fonction totale : horodatage invalide => null.
 * @param {number|null|undefined} startTime secondes Unix
 * @returns {string|null}
 */
export function weekKey(startTime) {
  return isoWeekKeyOfDay(dayKey(startTime));
}

/**
 * XP d'effort cumulée pour `km` kilomètres humains dans UNE journée : plein tarif (perHumanKm/km) jusqu'à dayFullKm,
 * puis perHumanKm × dayReducedFactor par km jusqu'à dayCapKm, puis 0. Fonction continue, croissante, concave.
 * @param {number} km (non fini ou négatif => 0)
 * @param {{xp:{perHumanKm:number,dayFullKm:number,dayReducedFactor:number,dayCapKm:number}}|{perHumanKm:number,dayFullKm:number,dayReducedFactor:number,dayCapKm:number}} cfg
 * @returns {number}
 */
export function dayXpForKm(km, cfg) {
  const x = /** @type {any} */ (cfg && /** @type {any} */ (cfg).xp ? /** @type {any} */ (cfg).xp : cfg);
  const k = Number.isFinite(km) && km > 0 ? km : 0;
  const full = Math.min(k, x.dayFullKm);
  const reduced = Math.max(0, Math.min(k, x.dayCapKm) - x.dayFullKm);
  return x.perHumanKm * (full + x.dayReducedFactor * reduced);
}

/**
 * XP d'effort de chaque sortie d'UNE même journée, dans l'ordre donné. L'allocation est marginale :
 * xp[i] = F(cumul après i) − F(cumul avant i), avec F = dayXpForKm. Propriété : la SOMME ne dépend que du total de
 * kilomètres de la journée, pas de l'ordre ni du découpage ; seule la répartition entre sorties dépend de l'ordre.
 * @param {number[]} dayKm km humains de chaque sortie du jour (chronologique) ; valeur invalide => 0 km
 * @param {{xp:any}|any} cfg
 * @returns {number[]} même longueur que dayKm (tableau vide si entrée non tableau)
 */
export function distanceXp(dayKm, cfg) {
  if (!Array.isArray(dayKm)) return [];
  const out = new Array(dayKm.length);
  let cum = 0, prev = 0;
  for (let i = 0; i < dayKm.length; i++) {
    const k = Number.isFinite(dayKm[i]) && dayKm[i] > 0 ? dayKm[i] : 0;
    cum += k;
    const f = dayXpForKm(cum, cfg);
    out[i] = f - prev;
    prev = f;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Index des lieux et rejeu rétroactif
// ---------------------------------------------------------------------------------------------------------------------

/**
 * @typedef {Object} PoiIndex
 * @property {Map<number, number[]>} byBlock numéro de bloc (by*ncx+bx, blocs de `chunk` cellules) -> indices (dans `pois`)
 *   des lieux dont le CENTRE (pts[0]) est dans ce bloc (une fois par lieu et par bloc)
 * @property {number} chunk côté de bloc (cellules) ; @property {number} ncx @property {number} ncy
 * @property {number} nPois nombre de lieux indexés (garde-fou : l'index doit correspondre au tableau `pois` fourni)
 * @property {(Int32Array|null)[]} cells par lieu : [cx0,cy0,cx1,cy1,...] cellule (non bornée à la grille) de chaque ancre valide,
 *   pour écarter vite les lieux trop loin de toute cellule neuve (filtre nécessaire, jamais suffisant)
 */

/**
 * Construit l'index spatial des lieux (une seule fois ; réutilisable pour plusieurs rejeux avec la même grille).
 * Un point d'ancrage hors grille est rattaché au bloc le plus proche (clamp) : un lieu à moins de `poiRadiusM` du bord
 * de la grille reste ainsi trouvable, comme avec `discoveredPois`.
 * Grille PAR BANDES : les blocs sont repérés par (cx >> shift, ligne globale >> shift) avec ncx = 2^22 (clé = by * ncx + bx, sans
 * bornes de grille) ; une ancre proche du bord d'une bande est AUSSI enregistrée comme cellule de la bande voisine (indice de
 * ligne en dehors de [0, rows[, dans le remplissage de la bande), pour qu'une cellule neuve de la bande voisine la trouve.
 * @param {import('./poi.js').Poi[]} pois
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid
 * @param {number} [radiusM=150] rayon de découverte de lieu (m), utilisé pour la marge de bord de bande
 * @returns {{ok:true,error:null,data:PoiIndex}|{ok:false,error:string,data:null}}
 */
export function buildPoiIndex(pois, grid, radiusM = 150) {
  try {
    if (!Array.isArray(pois)) return pfail('buildPoiIndex: pois doit être un tableau');
    if (isBandGrid(grid)) return buildPoiIndexBands(pois, /** @type {any} */ (grid), radiusM);
    const dg = /** @type {import('./grid.js').Grid} */ (grid);
    grid = dg;
    const chunk = grid.chunk, shift = Math.round(Math.log2(chunk));
    const ncx = Math.ceil(dg.nx / chunk), ncy = Math.ceil(dg.ny / chunk);
    /** @type {Map<number, number[]>} */
    const byBlock = new Map();
    /** @type {(Int32Array|null)[]} */
    const cells = new Array(pois.length).fill(null);
    for (let i = 0; i < pois.length; i++) {
      const p = pois[i];
      if (!p || !Array.isArray(p.pts)) continue;
      /** @type {number[]} */
      const ac = [];
      let lastKey = -1; // déduplication des ancres consécutives du même bloc (cas fréquent)
      /** @type {Set<number>|null} */
      let seen = null;
      for (const pt of [poiCenter(p)]) { // centre seul : les autres ancres ne valident plus
        if (!pt) continue;
        const { x, y } = toXY(grid, pt[0], pt[1]);
        ac.push(Math.floor(x / grid.cellM), Math.floor(y / grid.cellM));
        const cx = Math.min(grid.nx - 1, Math.max(0, Math.floor(x / grid.cellM)));
        const cy = Math.min(grid.ny - 1, Math.max(0, Math.floor(y / grid.cellM)));
        const key = (cy >> shift) * ncx + (cx >> shift);
        if (key === lastKey) continue;
        if (seen && seen.has(key)) continue;
        (seen ??= new Set()).add(key);
        lastKey = key;
        const list = byBlock.get(key);
        if (list) list.push(i); else byBlock.set(key, [i]);
      }
      if (ac.length) cells[i] = Int32Array.from(ac);
    }
    return { ok: true, error: null, data: { byBlock, chunk, ncx, ncy, nPois: pois.length, cells } };
  } catch (e) {
    return pfail('buildPoiIndex: ' + perr(e));
  }
}

/**
 * buildPoiIndex pour la grille par bandes (voir buildPoiIndex).
 * @param {import('./poi.js').Poi[]} pois
 * @param {import('./grid-bands.js').BandGrid} grid
 * @param {number} radiusM
 * @returns {{ok:true,error:null,data:PoiIndex}|{ok:false,error:string,data:null}}
 */
function buildPoiIndexBands(pois, grid, radiusM) {
  const chunk = grid.chunk, shift = grid.shift, ncx = 4194304, ncy = 1 << 30;
  const margin = Math.ceil(radiusM / grid.cellM) + 3;
  /** @type {Map<number, number[]>} */
  const byBlock = new Map();
  /** @type {(Int32Array|null)[]} */
  const cells = new Array(pois.length).fill(null);
  for (let i = 0; i < pois.length; i++) {
    const p = pois[i];
    if (!p || !Array.isArray(p.pts)) continue;
    /** @type {number[]} */
    const ac = [];
    /** @type {Set<number>} */
    const seen = new Set();
    /** @param {number} cx @param {number} cy */
    const add = (cx, cy) => {
      ac.push(cx, cy);
      const key = Math.max(0, cy >> shift) * ncx + Math.max(0, cx >> shift);
      if (seen.has(key)) return;
      seen.add(key);
      const list = byBlock.get(key);
      if (list) list.push(i); else byBlock.set(key, [i]);
    };
    for (const pt of [poiCenter(p)]) { // centre seul : les autres ancres ne valident plus
      if (!pt) continue;
      const c = bandCellOf(grid, pt[0], pt[1]);
      if (!c.ok) continue;
      add(c.cx, c.cy);
      const local = c.cy - c.band * grid.rowStride;
      for (const nb of local < margin ? [c.band - 1] : local >= grid.rows - margin ? [c.band + 1] : []) {
        if (nb < 0 || nb > 179) continue;
        // Cellule de l'ancre dans le repère de la bande voisine (ligne locale hors de [0, rows[ : remplissage de la bande).
        const x = (pt[1] + 180) * grid.kx[nb], y = (pt[0] - (nb - 90)) * grid.mPerDeg;
        add(Math.floor(x / grid.cellM), nb * grid.rowStride + Math.floor(y / grid.cellM));
      }
    }
    if (ac.length) cells[i] = Int32Array.from(ac);
  }
  return { ok: true, error: null, data: { byBlock, chunk, ncx, ncy, nPois: pois.length, cells } };
}

/** @param {string} error */
function pfail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function perr(e) { return e instanceof Error ? e.message : String(e); }
/** XP -> millièmes d'XP entiers (toute l'arithmétique du rejeu est entière : le total est EXACTEMENT indépendant de l'ordre). */
const toMilli = (/** @type {number} */ v) => Math.round(v * 1000);
const SOURCES = /** @type {const} */ (['cells', 'effort', 'poi', 'zone', 'mastery']);

/**
 * @typedef {Object} ReplayInput
 * @property {{id:string, startTime:number|null, track:import('./discover.js').Track, modeOverride?:'humain'|'vehicule'|null, activityTypeRaw?:string|null, durationS?:number|null, pseudoPhoto?:boolean, radiusM?:number}[]} sorties
 *   Lot 3 : une « sortie photo » dérivée (core/photo-trace.js : `pseudoPhoto:true`, classes toutes = 2, rayon propre `radiusM`) est rejouée comme une
 *   sortie : nouveauté, lieux, communes, maîtrise, records ; 0 XP d'effort (aucun segment humain), pas de titre, ne rend pas une semaine active.
 *   `track.cls` = classes STOCKÉES ; la piste effective = `effectiveClasses` (vehicle.js : correction du joueur prioritaire, sinon règle ski pour les sorties de ski, trous conservés).
 *   `activityTypeRaw` (type d'activité importé) et `durationS` (durée de la sortie) servent aux TITRES seulement (facultatifs :
 *   absents => activité déduite de la vitesse) ; ils ne changent ni l'XP de base ni les plans.
 * @property {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid grille locale ou par bandes (plans denses / creux)
 * @property {import('./zones.js').ZoneRaster} raster (MZR1 ou MZR2 ; `cx0` / `cy0` facultatifs = 0)
 * @property {import('./zones.js').Zone[]} zones tableau indexé par indice de zone
 * @property {import('./poi.js').Poi[]} pois
 * @property {PoiIndex=} poiIndex index déjà construit par `buildPoiIndex(pois, grid)` (sinon construit ici)
 * @property {number=} todayS date du jour INJECTÉE (secondes Unix) pour les titres et la série ; absente => horodatage de la
 * @property {Record<string, number>} [nulsRecus]  lieux nuls : id -> moment de réception par l'appareil (secondes Unix)
 *   sortie la plus récente (déterministe, jamais l'horloge)
 * @property {(string|null)[]=} zoneDepts département de chaque zone (indice = indice de zone), pour la règle « randonnée hors
 *   Petite Couronne » ; absent => cette règle ne s'applique pas
 */

/**
 * Rejoue TOUTES les sorties dans l'ordre chronologique et calcule XP, niveaux, découvertes et records.
 * Pure et déterministe : mêmes entrées + même config => même résultat. N'altère pas `input`.
 *
 * Ordre : sorties datées par `startTime` croissant (égalité : `id` croissant, comparaison binaire), puis les sorties
 * SANS horodatage rejouées en dernier (par `id`), chacune formant son propre « jour » ; elles ne volent donc pas la
 * nouveauté des sorties datées. Une sortie dont le rejeu échoue est ignorée et listée dans `errors` (non fatal).
 *
 * XP (toutes quantités en millièmes d'XP entiers en interne, exposées en XP = milli/1000) :
 *  - nouveauté  = perNewCell × cellules du plan EXPLORÉ nouvellement marquées (le véhicule ne marque que l'aperçu => 0) ;
 *  - effort     = marginale de dayXpForKm sur les km humains (mètres entiers) cumulés du jour Paris (hors véhicule et trous) ;
 *  - premier lieu : poiFirst par lieu devenu découvert (règle de poi.js, plan exploré seul) ;
 *  - première commune : zoneFirst quand le cumul de cellules explorées d'une zone atteint zoneEnterMinCells ;
 *  - maîtrise   : masteryBase + masteryPerPoi × nb de lieux, une fois, quand la zone devient maîtrisée (mastery.js isMastered).
 *  - série      : bonus hebdomadaire (cfg.streak, streak.js) = min(maxBonusPct, bonusPerWeekPct × semaines actives consécutives
 *                 précédentes) % de (nouveauté + effort) de la sortie, arrondi au millième d'XP ; `streak.maxBonusPct` = 0 (ou
 *                 section absente) => 0 pour toutes les sorties : l'XP est EXACTEMENT celle d'avant le bonus.
 * Invariants : totalXp, bySource, nombre de lieux/communes/maîtrises ne dépendent pas de l'ordre des sorties (seules les
 * dates, la répartition par sortie et la frise en dépendent) ; un véhicule rapporte 0 XP de tout type.
 *
 * Sortie `data` (voir aussi le journal) :
 *  {
 *   totalXp, level:{level,floorXp,nextXp,progress,isMax},
 *   bySource:{cells,effort,poi,zone,mastery},                       // XP par source (le bonus de série est REPLIÉ dans cells et effort)
 *   perSortie:[{id, startTime, date, xp, parts:{cells,effort,poi,zone,mastery}, newCells, humanKm,
 *               pois:[id de lieu], zonesFirst:[indice de zone], masteries:[indice de zone],
 *               levelBefore, levelAfter, totalAfter, topZone, topSource}],   // ordre = ordre de rejeu
 *   events:[{type:'zone'|'mastery'|'level'|'record', sortieId, date, startTime, ...}],  // chronologique
 *       zone    : {zone}             mastery : {zone, bonus}
 *       level   : {level, totalXp}   (un événement par niveau franchi)
 *       record  : {kind:'discovery'|'zones'|'distance', value}
 *   records:{bestDiscovery:{sortieId,newCells,hectares}|null, mostZones:{sortieId,count}|null,
 *            longestHuman:{sortieId,km}|null, bestDay:{day,xp}|null},
 *   finalExploredCount, discoveredPoiCount, masteredZones:[indice de zone], errors:[{id,error}],
 *   zoneCells:Uint32Array,   // cellules explorées cumulées par zone (Lot 3 : estimation des communes touchées ; non conservé dans le cache allégé)
 *   titles:{...}|null,   // profileOf (titles.js) : titre, rang, qualificatif, prochain palier, série ; null si cfg.titles absent
 *   bonus:{streak:{enabled, xp, pctNow}}   // xp = XP totale du bonus de série ; pctNow = bonus valable pour la semaine du « jour »
 *  }
 *  perSortie gagne `streakPct` (bonus appliqué, en %) et `streakXp` (XP de bonus comprise dans `xp`).
 *  `date` = jour civil 'AAAA-MM-JJ' (Europe/Paris) ou null (sortie sans horodatage). `topZone` = zone ayant reçu le plus
 *  de cellules neuves (indice, ou null), `topSource` = plus grosse source d'XP de la sortie (ou null si 0 XP).
 *
 * Lieux nuls (`poi.retire`, lot Z9) : `input.nulsRecus[id]` est le moment (secondes Unix) où CET appareil a reçu le retrait. Seules
 * les sorties commencées au plus tard à ce moment (ou sans date) découvrent encore le lieu. Sans ce moment, rien n'est bloqué : la
 * date de cochage de `retire` précède la mise à jour du joueur et lui ferait perdre une découverte acquise.
 * Trouvés, ils comptent comme les autres et sont listés dans `retiresAcquis` (champ absent sinon) ; non trouvés, ils ne comptent nulle
 * part. Un second passage n'a lieu que si l'un d'eux est acquis (les totaux par commune en dépendent).
 *
 * @param {ReplayInput} input
 * @param {any} cfg config validée (sections discovery, zones, xp)
 * @returns {{ok:true,error:null,data:any}|{ok:false,error:string,data:null}}
 */
export function replayProgress(input, cfg) {
  const premier = rejouer(input, cfg, null);
  if (!premier.ok || !premier.data.retiresAcquis) return premier;
  return rejouer(input, cfg, new Set(premier.data.retiresAcquis));
}

/** Un passage du rejeu (voir `replayProgress`). @param {ReplayInput} input @param {any} cfg @param {Set<string>|null} acquis lieux retirés à compter */
function rejouer(input, cfg, acquis) {
  try {
    if (!input || !Array.isArray(input.sorties) || !input.grid || !input.raster || !Array.isArray(input.zones) || !Array.isArray(input.pois)) {
      return pfail('replayProgress: input incomplet (sorties, grid, raster, zones, pois attendus)');
    }
    if (!cfg || !cfg.xp || !cfg.zones || !cfg.discovery) return pfail('replayProgress: config incomplète (xp, zones, discovery)');
    const { grid, raster, zones, pois } = input;
    const bands = isBandGrid(grid);
    if (!bands && (raster.nx !== /** @type {any} */ (grid).nx || raster.ny !== /** @type {any} */ (grid).ny)) return pfail('replayProgress: raster de zones et grille de dimensions différentes');
    const rcx0 = raster.cx0 ?? 0, rcy0 = raster.cy0 ?? 0; // origine du raster dans le repère global (0 pour MZR1)
    const xp = cfg.xp;
    const nZ = zones.length;
    let pidx = input.poiIndex;
    if (pidx && pidx.nPois !== pois.length) return pfail('replayProgress: poiIndex ne correspond pas à pois');
    if (!pidx) {
      const r = buildPoiIndex(pois, grid, cfg.zones.poiRadiusM);
      if (!r.ok) return r;
      pidx = r.data;
    }
    const planeE = newPlane(grid), planeG = newPlane(grid);
    if (!planeE.ok) return pfail('replayProgress: ' + planeE.error);
    if (!planeG.ok) return pfail('replayProgress: ' + planeG.error);
    const explored = planeE.data, glimpse = planeG.data;

    // --- Ordre de rejeu : datées d'abord (startTime, id), sans date ensuite (id). ---
    const prep = input.sorties.map((s, k) => {
      const day = s && typeof s.startTime === 'number' ? dayKey(s.startTime) : null;
      return { s, k, day, id: String(s?.id ?? ''), t: day !== null ? /** @type {number} */ (s.startTime) : 0 };
    });
    prep.sort((a, b) => {
      if ((a.day === null) !== (b.day === null)) return a.day === null ? 1 : -1;
      if (a.t !== b.t) return a.t - b.t;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : a.k - b.k;
    });

    // --- Prépasse TITRES / SÉRIE : temps humain, vitesse médiane, département de départ ; semaines actives. Ne touche à aucun plan.
    //     Désactivée si la config n'a pas les sections titles / streak (appelants anciens) : alors ni titres ni bonus. ---
    const withTitles = !!(cfg.titles && cfg.streak);
    /** @type {Map<number, {st:any, startDept:string|null}>} */
    const info = new Map();
    /** @type {Set<number>} */
    let activeSet = new Set();
    /** @type {{day:string|null, humanS:number}[]} */
    const weekEntries = [];
    if (withTitles) {
      for (const it of prep) {
        const s = it.s;
        if (!s || !s.track || !(s.track.lat instanceof Int32Array) || !(s.track.cls instanceof Uint8Array)) continue;
        if (s.pseudoPhoto === true) continue; // « sortie photo » dérivée (Lot 3) : ni titre, ni semaine active, ni temps de mouvement (0 km, aucun segment humain)
        const eff = { lat: s.track.lat, lon: s.track.lon, t: s.track.t ?? null, cls: effectiveClasses(s.track, s, cfg) };
        const st = sortieStats(grid, eff, cfg);
        if (!st) continue;
        /** @type {string|null} */
        let startDept = null;
        if (Array.isArray(input.zoneDepts) && eff.lat.length > 0) {
          let z = -1;
          if (bands) { const c = bandCellOf(/** @type {any} */ (grid), eff.lat[0] / 1e6, eff.lon[0] / 1e6); if (c.ok) z = zoneOf(raster, c.cx, c.cy); }
          else { const q = toXY(/** @type {any} */ (grid), eff.lat[0] / 1e6, eff.lon[0] / 1e6); z = zoneOf(raster, Math.floor(q.x / grid.cellM), Math.floor(q.y / grid.cellM)); }
          startDept = z >= 0 ? (input.zoneDepts[z] ?? '') : ''; // '' = hors de la zone cartographiée
        }
        info.set(it.k, { st, startDept });
        weekEntries.push({ day: it.day, humanS: st.humanS });
      }
      activeSet = activeWeeks(weekCounts(weekEntries, cfg.streak), cfg.streak);
    }
    const streakOn = withTitles && cfg.streak.maxBonusPct > 0 && cfg.streak.bonusPerWeekPct > 0;
    /** @type {any[]} */ const titleList = [];

    // --- Constantes en millièmes d'XP, tableaux par zone / par lieu. ---
    const mCell = toMilli(xp.perNewCell), mPoi = toMilli(xp.poiFirst), mZone = toMilli(xp.zoneFirst);
    const mMasteryBase = toMilli(xp.masteryBase), mMasteryPoi = toMilli(xp.masteryPerPoi);
    const minPoi = cfg.zones.masteryMinPoi ?? 1;
    const totalByZone = new Uint32Array(nZ), foundByZone = new Uint32Array(nZ);
    for (const p of pois) if (p && (!p.retire || acquis?.has(p.id)) && Number.isInteger(p.zone) && p.zone >= 0 && p.zone < nZ) totalByZone[p.zone]++;
    /** @type {string[]} */ const retiresAcquis = [];
    const cumByZone = new Uint32Array(nZ);
    const zoneEntered = new Uint8Array(nZ), zoneMastered = new Uint8Array(nZ);
    const poiFound = new Uint8Array(pois.length);
    const newByZone = new Uint32Array(nZ);
    const cellM = grid.cellM, shift = Math.round(Math.log2(pidx.chunk));
    // Étendue de voisinage en blocs : une cellule neuve influe sur les lieux dont le centre (pts[0]) est à <= poiRadiusM.
    const spanCells = Math.ceil(cfg.zones.poiRadiusM / cellM) + 1;
    const spanBlocks = Math.ceil(spanCells / pidx.chunk);

    /** @type {Map<string, number>} */
    const dayCumM = new Map(); // jour -> mètres humains cumulés (jour isolé 'u:<id>' pour une sortie sans date)
    /** @type {Map<string, number>} */
    const dayXpM = new Map();
    const bySourceM = { cells: 0, effort: 0, poi: 0, zone: 0, mastery: 0 };
    let streakTotalM = 0; // part de bonus de série comprise dans cells + effort (information : n'ajoute rien au total)
    let totalM = 0;
    let prevLevel = levelFromXp(0, cfg).level;
    /** @type {any[]} */ const perSortie = [];
    /** @type {any[]} */ const events = [];
    /** @type {{id:string,error:string}[]} */ const errors = [];
    /** @type {number[]} */ const masteredZones = [];
    let discoveredPoiCount = 0;
    const rec = { disc: 0, zones: 0, dist: 0 };
    /** @type {any} */ const records = { bestDiscovery: null, mostZones: null, longestHuman: null, bestDay: null };

    for (const it of prep) {
      const s = it.s;
      const sid = it.id;
      try {
        if (!s || !s.track || !(s.track.lat instanceof Int32Array) || !(s.track.cls instanceof Uint8Array)) {
          errors.push({ id: sid, error: 'track invalide' });
          continue;
        }
        const track = { lat: s.track.lat, lon: s.track.lon, t: s.track.t ?? null, cls: effectiveClasses(s.track, s, cfg) };
        // Crochet : cellule neuve -> zone (cumul) et bloc touché (candidats lieux). Ne lève jamais.
        const touchedZones = [];
        const blocks = new Set();
        let newCells = 0, lastBlock = -1, runY = -1, runK = 0;
        let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity; // emprise des cellules neuves
        const onExplored = (/** @type {number} */ cx, /** @type {number} */ cy) => {
          newCells++;
          if (cx < bx0) bx0 = cx; if (cx > bx1) bx1 = cx; if (cy < by0) by0 = cy; if (cy > by1) by1 = cy;
          // Les cellules arrivent ligne par ligne : on réutilise la dernière plage du raster tant que (cx,cy) y reste
          // (évite la dichotomie de zoneOf pour la grande majorité des cellules). Résultat identique à zoneOf.
          let z;
          if (cy === runY && cx < raster.xEnd[runK] && (runK === raster.rowOffset[cy - rcy0] || cx >= raster.xEnd[runK - 1])) {
            z = raster.zone[runK] === 0xffff ? -1 : raster.zone[runK];
          } else {
            z = zoneOf(raster, cx, cy);
            runY = -1;
            if (z !== -1 || (cx >= rcx0 && cy >= rcy0 && cx < rcx0 + raster.nx && cy < rcy0 + raster.ny)) {
              // Retrouve l'indice de plage de (cx,cy) pour le cache (même dichotomie que zoneOf).
              let lo = raster.rowOffset[cy - rcy0], hi = raster.rowOffset[cy - rcy0 + 1] - 1;
              while (lo < hi) { const mid = (lo + hi) >> 1; if (raster.xEnd[mid] > cx) hi = mid; else lo = mid + 1; }
              runY = cy; runK = lo;
            }
          }
          if (z >= 0 && z < nZ) { if (newByZone[z] === 0) touchedZones.push(z); newByZone[z]++; }
          const b = (cy >> shift) * pidx.ncx + (cx >> shift);
          if (b !== lastBlock) { blocks.add(b); lastBlock = b; }
        };
        const r = rasterizeTrack(grid, track, sortieCfg(s, cfg), { explored, glimpse }, { onExplored }); // sortie photo : rayon propre (50 m), sinon cfg inchangée
        if (!r.ok) {
          // Les erreurs de rasterizeTrack surviennent à la validation (avant tout marquage) ou sur exception rare.
          errors.push({ id: sid, error: r.error });
          console.error('replayProgress | sortie en erreur | id=%s error=%s', sid, r.error);
          newByZone.fill(0);
          continue; // sortie ignorée (non fatal) : aucune contribution, absente de perSortie
        }
        const humanM = Math.round(r.data.humanM ?? 0);

        // --- Communes : cumul de cellules et franchissement du seuil d'entrée. ---
        /** @type {number[]} */ const zonesFirst = [];
        let topZone = null, topCount = 0;
        touchedZones.sort((a, b) => a - b);
        for (const z of touchedZones) {
          if (newByZone[z] > topCount) { topCount = newByZone[z]; topZone = z; }
          cumByZone[z] += newByZone[z];
          newByZone[z] = 0;
          if (!zoneEntered[z] && cumByZone[z] >= xp.zoneEnterMinCells) { zoneEntered[z] = 1; zonesFirst.push(z); }
        }

        // --- Lieux : candidats = lieux dont une ancre est proche d'un bloc touché ; test sur le plan CUMULÉ. ---
        /** @type {string[]} */ const poisNow = [];
        /** @type {number[]} */ const zonesWithNewPoi = [];
        if (newCells > 0) {
          const cand = new Set();
          for (const b of blocks) {
            const bx = b % pidx.ncx, by = (b - bx) / pidx.ncx;
            for (let dy = -spanBlocks; dy <= spanBlocks; dy++) {
              const yy = by + dy;
              if (yy < 0 || yy >= pidx.ncy) continue;
              for (let dx = -spanBlocks; dx <= spanBlocks; dx++) {
                const xx = bx + dx;
                if (xx < 0 || xx >= pidx.ncx) continue;
                const list = pidx.byBlock.get(yy * pidx.ncx + xx);
                if (list) for (const pi of list) if (!poiFound[pi]) cand.add(pi);
              }
            }
          }
          const order = [...cand].sort((a, b) => a - b); // ordre déterministe
          for (const pi of order) {
            const p = pois[pi];
            // Lieu nul : plus découvrable par les sorties postérieures à sa réception par l'appareil.
            const recu = p.retire ? input.nulsRecus?.[p.id] : undefined;
            if (recu !== undefined && it.day !== null && it.t > recu) continue;
            // Filtre nécessaire : une ancre n'est découverte que si une cellule neuve est à <= spanCells d'elle.
            const ac = pidx.cells[pi];
            if (ac) {
              let near = false;
              for (let q = 0; q < ac.length; q += 2) {
                if (ac[q] >= bx0 - spanCells && ac[q] <= bx1 + spanCells && ac[q + 1] >= by0 - spanCells && ac[q + 1] <= by1 + spanCells) { near = true; break; }
              }
              if (!near) continue;
            }
            const ctr = poiCenter(p); // centre seul (pts[0])
            const hit = !!ctr && pointDiscovered(grid, explored, ctr[0], ctr[1], cfg.zones.poiRadiusM);
            if (!hit) continue;
            poiFound[pi] = 1;
            discoveredPoiCount++;
            poisNow.push(p.id);
            if (p.retire) retiresAcquis.push(p.id);
            if (Number.isInteger(p.zone) && p.zone >= 0 && p.zone < nZ) {
              foundByZone[p.zone]++;
              zonesWithNewPoi.push(p.zone);
            }
          }
        }

        // --- Maîtrises : zones ayant reçu un lieu dans cette sortie et désormais complètes (une seule fois). ---
        /** @type {number[]} */ const masteries = [];
        let masteryM = 0;
        /** @type {Map<number, number>} */ const bonusOf = new Map();
        for (const z of [...new Set(zonesWithNewPoi)].sort((a, b) => a - b)) {
          if (!zoneMastered[z] && isMastered(totalByZone[z], foundByZone[z], minPoi)) {
            zoneMastered[z] = 1;
            masteries.push(z);
            masteredZones.push(z);
            const bonus = mMasteryBase + totalByZone[z] * mMasteryPoi;
            bonusOf.set(z, bonus);
            masteryM += bonus;
          }
        }

        // --- Effort : marginale du jour (jour isolé si pas de date). ---
        const dKey = it.day ?? 'u:' + sid + ':' + it.k;
        const before = dayCumM.get(dKey) ?? 0;
        const after = before + humanM;
        dayCumM.set(dKey, after);
        const fBefore = toMilli(dayXpForKm(before / 1000, xp)), fAfter = toMilli(dayXpForKm(after / 1000, xp));
        const effortM = fAfter - fBefore;

        // Bonus de série : % de la semaine de la sortie appliqué à nouveauté + effort (millièmes entiers, arrondi au plus proche).
        const wk = it.day !== null ? weekIndexOfDay(it.day) : null;
        const streakPct = streakOn && wk !== null ? weekBonusPct(activeSet, wk, cfg.streak) : 0;
        // Le bonus est REPLIÉ dans les sources « nouveauté » et « effort » (chacune arrondie au millième) : `bySource` garde ses
        // cinq clés et sa somme égale toujours `totalXp` ; la part de bonus est exposée à part (`streakXp`, `bonus.streak.xp`).
        const cellBonusM = streakPct > 0 ? Math.round((newCells * mCell * streakPct) / 100) : 0;
        const effortBonusM = streakPct > 0 ? Math.round((effortM * streakPct) / 100) : 0;
        const streakM = cellBonusM + effortBonusM;
        const partsM = { cells: newCells * mCell + cellBonusM, effort: effortM + effortBonusM, poi: poisNow.length * mPoi, zone: zonesFirst.length * mZone, mastery: masteryM };
        const xpM = partsM.cells + partsM.effort + partsM.poi + partsM.zone + partsM.mastery;
        for (const k of SOURCES) bySourceM[k] += partsM[k];
        streakTotalM += streakM;
        const levelBefore = prevLevel;
        totalM += xpM;
        const lv = levelFromXp(totalM / 1000, cfg);
        dayXpM.set(it.day ?? dKey, (dayXpM.get(it.day ?? dKey) ?? 0) + xpM);

        let topSource = null, topVal = 0;
        for (const k of SOURCES) if (partsM[k] > topVal) { topVal = partsM[k]; topSource = k; }
        const parts = { cells: partsM.cells / 1000, effort: partsM.effort / 1000, poi: partsM.poi / 1000, zone: partsM.zone / 1000, mastery: partsM.mastery / 1000 };
        const base = { sortieId: sid, date: it.day, startTime: it.day !== null ? s.startTime : null };
        for (const z of zonesFirst) events.push({ type: 'zone', zone: z, ...base });
        for (const z of masteries) events.push({ type: 'mastery', zone: z, bonus: /** @type {number} */ (bonusOf.get(z)) / 1000, ...base });
        const humanKm = humanM / 1000;
        // Records (strictement supérieurs : à égalité on garde la plus ancienne).
        if (newCells > rec.disc) {
          rec.disc = newCells;
          records.bestDiscovery = { sortieId: sid, newCells, hectares: (newCells * cellM * cellM) / 10000 };
          events.push({ type: 'record', kind: 'discovery', value: newCells, ...base });
        }
        if (zonesFirst.length > rec.zones) {
          rec.zones = zonesFirst.length;
          records.mostZones = { sortieId: sid, count: zonesFirst.length };
          events.push({ type: 'record', kind: 'zones', value: zonesFirst.length, ...base });
        }
        if (humanM > rec.dist) {
          rec.dist = humanM;
          records.longestHuman = { sortieId: sid, km: humanKm };
          events.push({ type: 'record', kind: 'distance', value: humanKm, ...base });
        }
        for (let n = levelBefore + 1; n <= lv.level; n++) events.push({ type: 'level', level: n, totalXp: totalM / 1000, ...base });
        prevLevel = lv.level;
        perSortie.push({
          id: sid, startTime: base.startTime, date: it.day, xp: xpM / 1000, parts, newCells, humanKm,
          pois: poisNow, zonesFirst, masteries, levelBefore, levelAfter: lv.level, totalAfter: totalM / 1000, topZone, topSource, streakPct, streakXp: streakM / 1000,
        });
        // Entrée des titres : activité, temps retenu (ski : durée de la sortie, sinon temps humain), km humains.
        const inf = info.get(it.k);
        if (inf) {
          const act = activityOf({ activityTypeRaw: s.activityTypeRaw ?? null, humanKm, medianKmh: inf.st.medianKmh, humanS: inf.st.humanS, startDept: inf.startDept }, cfg.titles);
          const dur = Number.isFinite(s.durationS) && /** @type {number} */ (s.durationS) > 0 ? /** @type {number} */ (s.durationS) : inf.st.humanS;
          titleList.push({ activity: act, timeS: act === 'ski' ? dur : inf.st.humanS, km: humanKm, day: it.day, newCells, humanS: inf.st.humanS });
        }
      } catch (e) {
        console.error('replayProgress | sortie ignorée | id=%s', sid, e);
        newByZone.fill(0); // un crochet interrompu ne doit pas polluer la sortie suivante
        errors.push({ id: sid, error: perr(e) });
      }
    }

    // Meilleure journée (XP), jours triés pour un résultat déterministe ; à égalité le jour le plus ancien.
    for (const [day, v] of [...dayXpM.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      if (v > 0 && (!records.bestDay || v / 1000 > records.bestDay.xp)) records.bestDay = { day: day.startsWith('u:') ? null : day, xp: v / 1000 };
    }
    // Titres : « aujourd'hui » est INJECTÉ (todayS) ; à défaut, la sortie datée la plus récente (jamais l'horloge).
    /** @type {any} */ let titles = null;
    if (withTitles) {
      try {
        let todayS = Number.isFinite(input.todayS) ? /** @type {number} */ (input.todayS) : null;
        if (todayS === null) for (const it of prep) if (it.day !== null && (todayS === null || it.t > todayS)) todayS = it.t;
        titles = profileOf(titleList, cfg, todayS !== null ? dayKey(todayS) : null);
      } catch (e) {
        console.error('replayProgress | titres non calculés (non fatal)', e);
      }
    }
    return {
      ok: true, error: null,
      data: {
        titles,
        bonus: { streak: { enabled: streakOn, xp: streakTotalM / 1000, pctNow: titles?.streak?.bonusPct ?? 0 } },
        totalXp: totalM / 1000,
        level: levelFromXp(totalM / 1000, cfg),
        bySource: { cells: bySourceM.cells / 1000, effort: bySourceM.effort / 1000, poi: bySourceM.poi / 1000, zone: bySourceM.zone / 1000, mastery: bySourceM.mastery / 1000 },
        perSortie, events, records,
        finalExploredCount: planeCount(explored), discoveredPoiCount, masteredZones, errors,
        ...(retiresAcquis.length ? { retiresAcquis } : {}),
        // Cellules explorées cumulées par zone (indice = indice de zone) : sert à l'estimation « communes touchées » (revue d'import, migration photos).
        zoneCells: cumByZone,
      },
    };
  } catch (e) {
    console.error('replayProgress | échec inattendu', e);
    return pfail('replayProgress: ' + perr(e));
  }
}
