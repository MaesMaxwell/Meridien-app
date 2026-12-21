// @ts-check
/**
 * live-poi.js — lieux et repères « ? » EN DIRECT pendant une sortie (Lot 3, partie B ; docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md §B).
 * Cœur pur : aucun DOM, aucun réseau, aucune horloge (le temps est injecté). Ne lève jamais : {ok, error, data}.
 *
 * Constat à l'origine (spec §B.1) : pendant le direct les plans principaux ne bougent pas ; la trace en cours vit dans une
 * SUPERPOSITION (`overlay`) que seul le brouillard affichait. Les lieux et « ? » n'étaient donc calculés qu'à l'arrêt.
 *
 * Règles (aucune nouvelle divulgation par rapport au jeu) :
 *  - lieu TROUVÉ : son point central `pts[0]` est à <= zones.poiRadiusM (42 m) d'une cellule EXPLORÉE du plan principal OU de la
 *    superposition (même règle que `pointDiscovered`, centre seul, l'aperçu ne compte pas) ;
 *  - repère « ? » : lieu non découvert à <= ui.poiHintRadiusM (150 m) d'une cellule explorée (superposition comprise) ;
 *  - APPROCHE : le lieu non découvert le plus proche de la POSITION ACTUELLE à <= live.approachM (300 m) : distance + direction, SANS nom ni catégorie.
 *  Bonus de repérage (niveau du joueur) : `opts.hintRadiusM` élargit la portée des « ? » ET de l'approche (live.approachM reste le PLANCHER :
 *  portée d'approche = max(approachM, hintRadiusM)). Ni la validation d'un lieu (42 m, centre), ni l'XP ne dépendent de cette portée.
 *  Seul l'identifiant d'un lieu TROUVÉ sort du cœur (la couche de rendu en tire nom et icône, comme pour un lieu découvert).
 *
 * Coût : l'index range les centres des lieux NON découverts par blocs de 0,02° (~1,5 à 2,2 km) ; une vérification n'examine que les
 * 3x3 blocs voisins de la position (>= 1,1 km de portée, > approachM) et ne fait la recherche fine de cellules que pour les lieux à
 * <= 102 m (42 + 60) de la position (trouvés) ou <= 210 m (150 + 60) (« ? ») ; avec le bonus de repérage la portée des « ? » monte (jusqu'à 600 + 60 m au dernier palier) : les 3x3 blocs couvrent toujours >= 1,1 km. Une cellule neuve n'apparaît qu'au voisinage de la
 * position courante : examiner ce voisinage à chaque position suffit à voir passer tous les lieux.
 */

import { pointDiscovered, nearestExploredM, poiCenter } from './poi.js';

/** Côté (degrés) d'un bloc de l'index (~1,5 à 2,2 km selon la latitude : plus que approachM + marges). */
const BLOCK_DEG = 0.02;
/** Marge (m) entre la position et la cellule marquée la plus éloignée qu'une vérification doit voir (rayon de découverte + demi-cellule + précision). */
const POS_MARGIN_M = 60;
/** Mètres par degré de latitude (même constante que la grille). */
const M_PER_DEG = 111320;

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * @typedef {Object} LivePoiIndex
 * @property {Map<number, {id:string, lat:number, lon:number}[]>} blocks lieux non découverts par bloc de 0,02°
 * @property {Set<string>} excluded identifiants déjà trouvés en direct (ne sont plus candidats)
 * @property {number} size nombre de lieux indexés
 */

/**
 * Clé de bloc d'une position.
 * @param {number} lat @param {number} lon
 * @returns {number}
 */
function blockKey(lat, lon) {
  return Math.floor((lat + 90) / BLOCK_DEG) * 100000 + Math.floor((lon + 180) / BLOCK_DEG);
}

/**
 * Construit l'index des lieux NON découverts (une fois, au démarrage de la sortie). Identifiants et coordonnées seulement : ni nom ni
 * catégorie ne sont copiés.
 * @param {{id:string, pts?:any}[]} pois tous les lieux (poi.json)
 * @param {Set<string>} discoveredIds lieux déjà découverts (exclus)
 * @returns {{ok:true,error:null,data:LivePoiIndex}|{ok:false,error:string,data:null}}
 */
export function buildLivePoiIndex(pois, discoveredIds) {
  try {
    if (!Array.isArray(pois)) return fail('buildLivePoiIndex: pois doit être un tableau');
    if (!(discoveredIds instanceof Set)) return fail('buildLivePoiIndex: discoveredIds doit être un Set');
    /** @type {Map<number, {id:string, lat:number, lon:number}[]>} */
    const blocks = new Map();
    let size = 0;
    for (const p of pois) {
      if (!p || discoveredIds.has(p.id)) continue;
      const c = poiCenter(p); // centre seul : même point que la validation du jeu
      if (!c) continue;
      const k = blockKey(c[0], c[1]);
      const e = { id: p.id, lat: c[0], lon: c[1] };
      const a = blocks.get(k);
      if (a) a.push(e); else blocks.set(k, [e]);
      size++;
    }
    return { ok: true, error: null, data: { blocks, excluded: new Set(), size } };
  } catch (e) {
    console.error('live-poi | index impossible', e);
    return fail('buildLivePoiIndex: ' + msg(e));
  }
}

/**
 * Direction (degrés, 0 = nord, sens horaire) du point A vers le point B (approximation locale, valable à quelques km).
 * @param {number} lat1 @param {number} lon1 @param {number} lat2 @param {number} lon2
 * @returns {number} [0, 360)
 */
export function bearingDeg(lat1, lon1, lat2, lon2) {
  const dy = lat2 - lat1;
  const dx = (lon2 - lon1) * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  const b = (Math.atan2(dx, dy) * 180) / Math.PI;
  return ((b % 360) + 360) % 360;
}

const POINTS = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest'];
/**
 * Libellé de direction (huit secteurs de 45°) d'un cap en degrés.
 * @param {number} deg
 * @returns {string}
 */
export function bearingLabel(deg) {
  const d = Number.isFinite(deg) ? ((deg % 360) + 360) % 360 : 0;
  return POINTS[Math.round(d / 45) % 8];
}

/**
 * Marque un lieu comme déjà trouvé en direct : il n'est plus candidat (ni « trouvé » à nouveau, ni « ? », ni approche).
 * @param {LivePoiIndex} index @param {string} id
 */
export function markFound(index, id) { index.excluded.add(id); }

/**
 * Vérification EN DIRECT autour d'une position.
 * @param {LivePoiIndex} index
 * @param {{lat:number, lon:number}} pos position courante
 * @param {{grid:any, planes:{explored:any}, overlay:{explored:any}|null}} world grille, plans principaux et superposition de la sortie
 * @param {{zones:{poiRadiusM:number}, ui:{poiHintRadiusM:number}, live:{approachM:number}}} cfg
 * @param {{vehicle?:boolean, approach?:boolean, hintRadiusM?:number}} [opts] vehicle : aucune « approche » ni lieu trouvé ; approach:false : pas de recherche d'approche (mode économie) ; hintRadiusM : portée (m) des « ? » issue du niveau (bonus de repérage), ignorée si inférieure à la base
 * @returns {{ok:true,error:null,data:{found:string[], hints:{lat:number,lon:number,distM:number}[], approach:{lat:number,lon:number,distM:number,bearingDeg:number}|null}}|{ok:false,error:string,data:null}}
 */
export function liveCheck(index, pos, world, cfg, opts = {}) {
  try {
    if (!index || !index.blocks) return fail('liveCheck: index invalide');
    if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon)) return fail('liveCheck: position invalide');
    // Bonus de repérage : portée des « ? » = max(base, palier de niveau) ; l'approche garde approachM comme plancher. Borne à 1000 m : les blocs de 0,02° (>= 1,5 km) restent suffisants.
    const bonusR = Number.isFinite(opts.hintRadiusM) ? Math.min(1000, /** @type {number} */ (opts.hintRadiusM)) : 0;
    const poiR = cfg.zones.poiRadiusM, hintR = Math.max(cfg.ui.poiHintRadiusM, bonusR), apR = Math.max(cfg.live.approachM, bonusR);
    const mLon = M_PER_DEG * Math.cos(pos.lat * Math.PI / 180);
    const foundR2 = (poiR + POS_MARGIN_M) ** 2, hintR2 = (hintR + POS_MARGIN_M) ** 2, apR2 = apR * apR;
    /** @type {string[]} */ const found = [];
    /** @type {{lat:number,lon:number,distM:number}[]} */ const hints = [];
    /** @type {{lat:number,lon:number,distM:number,bearingDeg:number}|null} */
    let approach = null, apD2 = Infinity;
    const bLat = Math.floor((pos.lat + 90) / BLOCK_DEG), bLon = Math.floor((pos.lon + 180) / BLOCK_DEG);
    const ov = world.overlay ? world.overlay.explored : null;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = index.blocks.get((bLat + dy) * 100000 + (bLon + dx));
        if (!list) continue;
        for (const e of list) {
          if (index.excluded.has(e.id)) continue;
          const ey = (e.lat - pos.lat) * M_PER_DEG, ex = (e.lon - pos.lon) * mLon;
          const d2 = ex * ex + ey * ey;
          // Lieu trouvé : centre à <= 42 m d'une cellule explorée (plan principal puis superposition). Pas en véhicule.
          if (!opts.vehicle && d2 <= foundR2) {
            if ((ov && pointDiscovered(world.grid, ov, e.lat, e.lon, poiR)) || pointDiscovered(world.grid, world.planes.explored, e.lat, e.lon, poiR)) { found.push(e.id); continue; }
          }
          // Repère « ? » : à <= 150 m d'une cellule explorée de la superposition (ceux du plan principal sont déjà affichés par la carte).
          if (ov && d2 <= hintR2 && hintR > 0 && !pointDiscovered(world.grid, world.planes.explored, e.lat, e.lon, hintR)) {
            const nd = nearestExploredM(world.grid, ov, e.lat, e.lon, hintR);
            if (nd !== null) hints.push({ lat: e.lat, lon: e.lon, distM: nd });
          }
          // Approche : le plus proche à <= approachM de la position, hors véhicule.
          if (opts.approach !== false && !opts.vehicle && d2 <= apR2 && d2 < apD2) {
            apD2 = d2;
            approach = { lat: e.lat, lon: e.lon, distM: Math.sqrt(d2), bearingDeg: bearingDeg(pos.lat, pos.lon, e.lat, e.lon) };
          }
        }
      }
    }
    // Un lieu trouvé n'est plus une « approche ».
    return { ok: true, error: null, data: { found, hints, approach } };
  } catch (e) {
    console.error('live-poi | vérification impossible', e);
    return fail('liveCheck: ' + msg(e));
  }
}

/**
 * Vitesse lissée à partir des positions successives (fenêtre glissante) et durée passée « à l'arrêt ». Pure : l'horloge est injectée.
 */
export class SpeedTracker {
  /** @param {{windowS?:number}} [o] */
  constructor(o = {}) {
    this.windowS = o.windowS ?? 10;
    /** @type {{t:number, lat:number, lon:number}[]} */ this.pts = [];
    /** Vitesse lissée (km/h), 0 tant qu'on n'a pas deux positions. */ this.kmh = 0;
    /** Instant (s) depuis lequel la vitesse lissée est restée sous le seuil « lent » (null sinon). @type {number|null} */ this.slowSince = null;
  }

  /**
   * Ajoute une position acceptée.
   * @param {number} t secondes @param {number} lat @param {number} lon
   * @param {number} slowKmh seuil « à l'arrêt »
   * @returns {number} vitesse lissée (km/h)
   */
  push(t, lat, lon, slowKmh) {
    this.pts.push({ t, lat, lon });
    while (this.pts.length > 2 && t - this.pts[1].t >= this.windowS) this.pts.shift();
    const a = this.pts[0], b = this.pts[this.pts.length - 1];
    const dt = b.t - a.t;
    if (this.pts.length >= 2 && dt > 0) {
      const dy = (b.lat - a.lat) * M_PER_DEG, dx = (b.lon - a.lon) * M_PER_DEG * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
      this.kmh = (Math.hypot(dx, dy) / dt) * 3.6;
    } else this.kmh = 0;
    if (this.kmh < slowKmh) { if (this.slowSince === null) this.slowSince = t; } else this.slowSince = null;
    return this.kmh;
  }

  /** @returns {number} durée (s) passée sous le seuil « lent » à l'instant t (0 si en mouvement). @param {number} t */
  slowFor(t) { return this.slowSince === null ? 0 : Math.max(0, t - this.slowSince); }
}

/**
 * File d'annonces : décide QUAND une annonce (bannière) peut être affichée. Pure (horloge injectée).
 * Règles (spec §B.4) : jamais en véhicule ; mode « Aucune » : rien ; mode « Toutes » (défaut) bascule d'office sur « à l'arrêt » au-dessus
 * de fastKmh ; « à l'arrêt » : vitesse lissée < slowKmh pendant slowS secondes ; au plus une bannière toutes les announceMinGapS secondes,
 * les annonces en attente étant REGROUPÉES. Une annonce en attente de plus de `maxAgeS` secondes est abandonnée (périmée).
 */
export class Announcer {
  /** @param {{announceMinGapS:number, fastKmh:number, slowKmh:number, slowS:number}} live @param {{maxAgeS?:number}} [o] */
  constructor(live, o = {}) {
    this.live = live;
    this.maxAgeS = o.maxAgeS ?? 180;
    /** @type {{t:number, text:string}[]} */ this.queue = [];
    /** @type {number} */ this.lastShownT = -Infinity;
    /** Bascule « à l'arrêt » : posée dès que la vitesse dépasse fastKmh, levée seulement à l'arrêt (kmh < slowKmh pendant slowS) : pas d'annonce à 14 km/h juste après une descente à 30. */
    this.fastLatched = false;
  }

  /** Ajoute une annonce. @param {number} t secondes @param {string} text */
  add(t, text) { this.queue.push({ t, text }); }

  /** Vide la file (fin de sortie, mode « Aucune »). */
  clear() { this.queue.length = 0; }

  /**
   * Y a-t-il une annonce à afficher maintenant ?
   * @param {number} t secondes
   * @param {{mode:'all'|'stop'|'none', vehicle:boolean, kmh:number, slowFor:number}} st
   * @returns {string[]|null} textes regroupés à afficher (la file est alors vidée), ou null
   */
  poll(t, st) {
    const L = this.live;
    const stopped = st.kmh < L.slowKmh && st.slowFor >= L.slowS;
    if (st.kmh > L.fastKmh) this.fastLatched = true; else if (stopped) this.fastLatched = false;
    this.queue = this.queue.filter((q) => t - q.t <= this.maxAgeS);
    if (this.queue.length === 0) return null;
    if (st.mode === 'none') { this.queue.length = 0; return null; }
    if (st.vehicle) return null;
    // « Toutes » : suspendu depuis le dépassement de fastKmh jusqu'à l'arrêt ; « à l'arrêt » : toujours exigé arrêté.
    const mustBeStopped = st.mode === 'stop' || this.fastLatched;
    if (mustBeStopped && !stopped) return null;
    if (t - this.lastShownT < L.announceMinGapS) return null;
    const out = this.queue.map((q) => q.text);
    this.queue.length = 0;
    this.lastShownT = t;
    return out;
  }
}
