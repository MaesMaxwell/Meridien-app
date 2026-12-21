// @ts-check
/**
 * poi-select.js — anti-encombrement des repères de lieux : QUELS lieux afficher à un zoom et une vue donnés.
 * Module pur (aucun DOM, aucune carte) : la projection en pixels est fournie par l'appelant.
 *
 * Règles :
 *  - chaque lieu a une priorité (« palier » 1 = le plus important) d'après sa catégorie ; un palier n'apparaît qu'à partir d'un
 *    zoom minimal (les monuments avant les églises) ;
 *  - parmi les lieux admis, on retient les plus prioritaires d'abord ; un lieu trop proche (en pixels) d'un lieu déjà retenu est
 *    MASQUÉ (le plus important gagne) : pas de superposition ;
 *  - un plafond borne le nombre de repères retenus (plus bas aux petits zooms) ;
 *  - un zoom plancher optionnel (`minZoom`) s'applique à TOUS les paliers : poi-layer.js le règle sur le zoom d'apparition des
 *    repères « ? » (`HINT_MIN_ZOOM`), de sorte qu'une icône de lieu découvert n'apparaît jamais à un zoom plus large que les « ? »
 *    (retour terrain du 2026-12-13 : les icônes arrivaient trop tôt). Les paliers 1 et 2 (monuments, gares…) sont donc ramenés à ce
 *    plancher ; le palier 4 (mémoriaux, lieux de culte) reste plus tardif (14,4). La priorité entre paliers (qui gagne en cas de
 *    chevauchement) est inchangée.
 *  - un plafond SÉPARÉ (`maxHints`, bonus de repérage) borne les repères « ? » (éléments de `kind` 'h') : quand la portée des « ? » grandit avec
 *    le niveau, ils ne doivent ni saturer l'écran ni chasser les icônes de lieux découverts du palier 4 (les « ? » sont du palier 3).
 *    Les « ? » les plus proches d'une trace (rang le plus bas) sont gardés en premier.
 * La sélection est déterministe : même entrée => même sortie ; elle ne dépend pas de la translation de la vue (distance
 * euclidienne, pas de grille alignée sur l'écran), donc un léger déplacement ne fait pas clignoter les repères.
 */

/** Palier d'importance par catégorie de poi.json (1 = très visible, 4 = détail). Catégorie inconnue -> palier 3. */
export const CAT_TIER = Object.freeze(/** @type {Record<string, number>} */ ({
  castle: 1, museum: 1, attraction: 1,
  monument: 2, station: 2, viewpoint: 2, forest: 2, park: 2, peak: 2, refuge: 2,
  water: 3, square: 3, culture: 3,
  memorial: 4, religion: 4,
}));
/** Palier du repère « ? » (lieu non découvert proche d'une trace). */
export const HINT_TIER = 3;

/** Zoom minimal d'apparition de chaque palier. */
export const TIER_MIN_ZOOM = Object.freeze(/** @type {Record<number, number>} */ ({ 1: 10, 2: 12, 3: 13.2, 4: 14.4 }));
/** Zoom d'apparition des repères « ? » (= celui de leur palier) : plancher commun de toutes les icônes de lieux découverts. */
export const HINT_MIN_ZOOM = TIER_MIN_ZOOM[HINT_TIER];
/** Distance minimale (px écran) entre deux repères retenus. */
export const MIN_DIST_PX = 34;

/**
 * Palier d'une catégorie.
 * @param {string} cat
 * @returns {number}
 */
export function tierOf(cat) { return CAT_TIER[cat] ?? 3; }

/**
 * Nombre maximal de repères retenus à ce zoom (zone visible + marge comprises). Avec le plancher des « ? » (13,2), seuls les deux
 * derniers plafonds (110 de 13,2 à 15, puis 160) sont atteints en pratique ; les petits plafonds restent pour un appel sans plancher.
 * @param {number} zoom
 * @returns {number}
 */
export function capForZoom(zoom) {
  if (!(zoom >= 11)) return 24;
  if (zoom < 13) return 60;
  if (zoom < 15) return 110;
  return 160;
}

/**
 * @typedef {Object} SelItem
 * @property {number} lon
 * @property {number} lat
 * @property {number} tier   1..4
 * @property {number} rank   départage dans un palier (plus petit = prioritaire)
 */

/**
 * Sélectionne les repères à afficher.
 * @template {SelItem} T
 * @param {T[]} items
 * @param {{zoom:number, project:(lon:number, lat:number)=>({x:number,y:number}|null), width:number, height:number, margin?:number, minDistPx?:number, cap?:number, minZoom?:number, maxHints?:number}} o
 *   margin : marge (px) autour de l'écran où l'on retient aussi des lieux (déplacements courts sans attendre une nouvelle sélection) ;
 *   minZoom : zoom plancher commun à tous les paliers (défaut : aucun, chaque palier garde son zoom) ;
 *   maxHints : nombre maximal d'éléments `kind === 'h'` retenus (défaut : aucune limite propre)
 * @returns {{ok:true,error:null,data:{item:T,x:number,y:number}[]}|{ok:false,error:string,data:null}}
 */
export function selectVisible(items, o) {
  try {
    if (!Array.isArray(items)) return { ok: false, error: 'selectVisible: items doit être un tableau', data: null };
    if (!Number.isFinite(o.zoom) || !(o.width > 0) || !(o.height > 0) || typeof o.project !== 'function') return { ok: false, error: 'selectVisible: paramètres invalides', data: null };
    const margin = o.margin ?? 0.5 * Math.min(o.width, o.height);
    const minD = o.minDistPx ?? MIN_DIST_PX;
    const cap = o.cap ?? capForZoom(o.zoom);
    const floor = Number.isFinite(o.minZoom) ? /** @type {number} */ (o.minZoom) : -Infinity;
    /** @type {{item:T,x:number,y:number,i:number}[]} */
    const cand = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (o.zoom < Math.max(TIER_MIN_ZOOM[it.tier] ?? 99, floor)) continue;
      const p = o.project(it.lon, it.lat);
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      if (p.x < -margin || p.y < -margin || p.x > o.width + margin || p.y > o.height + margin) continue;
      cand.push({ item: it, x: p.x, y: p.y, i });
    }
    // Priorité : palier, rang, puis ordre d'origine (stable).
    cand.sort((a, b) => a.item.tier - b.item.tier || a.item.rank - b.item.rank || a.i - b.i);
    // Accélération : grille de hachage de côté minD (on ne compare qu'aux 9 cases voisines).
    /** @type {Map<number, {x:number,y:number}[]>} */
    const grid = new Map();
    const key = (/** @type {number} */ gx, /** @type {number} */ gy) => (gx + 4096) * 8192 + (gy + 4096);
    const d2 = minD * minD;
    const maxHints = Number.isFinite(o.maxHints) ? /** @type {number} */ (o.maxHints) : Infinity;
    let nHints = 0;
    /** @type {{item:T,x:number,y:number}[]} */
    const out = [];
    for (const c of cand) {
      if (out.length >= cap) break;
      const isHint = /** @type {any} */ (c.item).kind === 'h';
      if (isHint && nHints >= maxHints) continue; // plafond des « ? » atteint : on poursuit pour les lieux découverts des paliers suivants
      const gx = Math.floor(c.x / minD), gy = Math.floor(c.y / minD);
      let clash = false;
      for (let yy = gy - 1; yy <= gy + 1 && !clash; yy++) {
        for (let xx = gx - 1; xx <= gx + 1; xx++) {
          const a = grid.get(key(xx, yy));
          if (!a) continue;
          for (const q of a) { const dx = q.x - c.x, dy = q.y - c.y; if (dx * dx + dy * dy < d2) { clash = true; break; } }
          if (clash) break;
        }
      }
      if (clash) continue;
      if (isHint) nHints++;
      const k = key(gx, gy);
      const a = grid.get(k);
      if (a) a.push(c); else grid.set(k, [c]);
      out.push({ item: c.item, x: c.x, y: c.y });
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return { ok: false, error: 'selectVisible: ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}
