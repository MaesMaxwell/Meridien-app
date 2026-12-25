// @ts-check
/**
 * routes-layer.js — tracés des itinéraires sur la carte (docs/CONCEPTION_ITINERAIRES_GPX.md §6.3, étape T10).
 * L'état d'une portion se lit SANS la couleur : validée = trait plein épais, commencée = tirets serrés, à faire = pointillé fin.
 * Rien n'est construit tant que la vue « Itinéraires » n'est pas ouverte ; `hide()` vide la source. Aucun réseau, aucune écriture.
 * Contrat : aucune exception ne sort ; une panne de couche est loguée et la carte continue.
 */
import { PALETTE } from './map-style.js';
import { isSurimpression } from './skin.js';

/** Ce qui reste à parcourir : orange avec l'habillage (le fait reste prune), sinon l'encre d'origine. */
const TODO_COLOR = isSurimpression() ? PALETTE.vermilion : PALETTE.ink;

const SRC = 'routes-src';
/** Identifiants des couches, de bas en haut. */
export const ROUTE_LAYER_IDS = Object.freeze(['routes-casing', 'routes-todo', 'routes-part', 'routes-done']);
/** Largeur d'un trait selon le zoom : [z, px, z, px, ...]. */
const lw = (/** @type {number[]} */ s) => ['interpolate', ['exponential', 1.4], ['zoom'], ...s];

/**
 * Entités GeoJSON à afficher (pur : testable sans carte).
 * @param {any} data données chargées (`loadRoutes`)
 * @param {any} result résultat de `cumulerRoutes` (null : tout est « à faire »)
 * @param {string|null} routeId itinéraire ouvert en fiche (null : tous)
 * @returns {{type:'FeatureCollection', features:any[]}}
 */
export function buildRouteFeatures(data, result, routeId) {
  const byId = new Map((result && result.routes ? result.routes : []).map((/** @type {any} */ r) => [r.id, r]));
  /** @type {any[]} */ const features = [];
  for (const route of data.routes) {
    if (routeId !== null && route.id !== routeId) continue;
    const res = /** @type {any} */ (byId.get(route.id));
    route.portions.forEach((/** @type {any} */ p, /** @type {number} */ i) => {
      const r = res ? res.portions[i] : null;
      const st = r && r.id === p.id ? (r.done ? 'done' : r.ratio > 0 ? 'part' : 'todo') : 'todo';
      features.push({ type: 'Feature', properties: { st, route: route.id, portion: p.id }, geometry: { type: 'LineString', coordinates: p.pts.map((/** @type {number[]} */ q) => [q[1], q[0]]) } });
    });
  }
  return { type: 'FeatureCollection', features };
}

/** Le segment [x1,y1]-[x2,y2] touche-t-il le rectangle ? (découpage de Liang-Barsky) */
function segmentDans(x1, y1, x2, y2, /** @type {number[]} */ [ouest, sud, est, nord]) {
  let t0 = 0, t1 = 1;
  const dx = x2 - x1, dy = y2 - y1;
  for (const [p, q] of [[-dx, x1 - ouest], [dx, est - x1], [-dy, y1 - sud], [dy, nord - y1]]) {
    if (p === 0) { if (q < 0) return false; continue; } // parallèle à ce bord et dehors
    const t = q / p;
    if (p < 0) { if (t > t0) t0 = t; } else if (t < t1) t1 = t;
    if (t0 > t1) return false;
  }
  return true;
}

/** Emprise [minLon, minLat, maxLon, maxLat] qui recouvre au moins en partie le rectangle. */
const seRecoupent = (/** @type {number[]} */ a, /** @type {number[]} */ b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

/**
 * Itinéraires dont le TRACÉ passe dans le rectangle (pur). L'emprise ne sert qu'à écarter vite : un grand itinéraire peut entourer
 * le rectangle sans y passer.
 * @param {any} data données chargées (`loadRoutes`) @param {number[]} boite [ouest, sud, est, nord] en degrés
 * @returns {{ok:boolean, error:string|null, data:string[]|null}} data : identifiants, dans l'ordre des données
 */
export function routesInBounds(data, boite) {
  try {
    if (!Array.isArray(boite) || boite.length !== 4 || !boite.every(Number.isFinite)) throw new Error('rectangle invalide');
    const ids = data.routes.filter((/** @type {any} */ r) => r.portions.some((/** @type {any} */ p) => {
      if (p.ext && !seRecoupent(p.ext, boite)) return false;
      // Points publiés en [lat, lon].
      return p.pts.some((/** @type {number[]} */ q, /** @type {number} */ i) => i > 0 && segmentDans(p.pts[i - 1][1], p.pts[i - 1][0], q[1], q[0], boite));
    })).map((/** @type {any} */ r) => r.id);
    return { ok: true, error: null, data: ids };
  } catch (e) {
    console.error('routes-layer | itinéraires de la zone introuvables | boite=%s', boite, e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}

/**
 * @param {{map:any, getSnapshot:()=>any, getData:()=>Promise<any>}} ctx
 * @returns {{show:(f:{routeId:string|null})=>void, only:(ids:string[]|null)=>void, extents:()=>number[][], hide:()=>void, refresh:()=>void, stats:()=>{n:number, shown:boolean}}}
 */
export function setupRoutesLayer(ctx) {
  const map = ctx.map;
  let ready = false, failed = false, shown = false, seq = 0, n = 0;
  /** @type {string|null} */ let routeId = null;
  /** itinéraires à dessiner quand aucun n'est ouvert en fiche (null : tous) */
  /** @type {string[]|null} */ let seul = null;
  /** dernières données peintes, pour connaître l'emprise des tracés affichés */
  /** @type {any} */ let last = null;

  /** Crée source et couches à la première demande. Une panne désactive la couche seule. */
  function ensure() {
    if (ready) return true;
    if (failed) return false;
    try {
      if (!map.getSource(SRC)) map.addSource(SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      const is = (/** @type {string} */ s) => ['==', ['get', 'st'], s];
      const round = { 'line-cap': 'round', 'line-join': 'round' };
      /** @type {any[]} */
      const layers = [
        // Liseré crème sous tous les tracés : lisibles sur le voile parchemin comme sur la carte dévoilée.
        { id: 'routes-casing', type: 'line', source: SRC, layout: round, paint: { 'line-color': PALETTE.halo, 'line-opacity': 0.85, 'line-width': lw([5, 3, 8, 4.5, 13, 8, 16, 11]) } },
        { id: 'routes-todo', type: 'line', source: SRC, filter: is('todo'), layout: round, paint: { 'line-color': TODO_COLOR, 'line-width': lw([5, 1.2, 8, 1.6, 13, 2.4, 16, 3]), 'line-dasharray': [0.1, 2.4] } },
        { id: 'routes-part', type: 'line', source: SRC, filter: is('part'), layout: { 'line-join': 'round' }, paint: { 'line-color': TODO_COLOR, 'line-width': lw([5, 1.6, 8, 2.4, 13, 3.6, 16, 4.5]), 'line-dasharray': [1.8, 1] } },
        { id: 'routes-done', type: 'line', source: SRC, filter: is('done'), layout: round, paint: { 'line-color': PALETTE.ink, 'line-width': lw([5, 2.2, 8, 3.4, 13, 6, 16, 8]) } },
      ];
      for (const l of layers) if (!map.getLayer(l.id)) map.addLayer({ ...l, layout: { ...l.layout, visibility: 'none' } });
      ready = true;
      return true;
    } catch (e) { failed = true; console.error('routes-layer | couches des itinéraires indisponibles', e); return false; }
  }

  /** @param {boolean} on */
  function setVisible(on) {
    for (const id of ROUTE_LAYER_IDS) { try { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); } catch (e) { console.error('routes-layer | visibilité de %s impossible', id, e); } }
  }

  /** Remplace le contenu de la source. @param {any} fc */
  function setData(fc) { const s = map.getSource(SRC); if (s) s.setData(fc); n = fc.features.length; }

  async function paint() {
    const my = ++seq;
    try {
      if (!shown) return;
      const snap = ctx.getSnapshot();
      if (!snap || !snap.sha256) { if (ready) setData({ type: 'FeatureCollection', features: [] }); return; }
      const r = await ctx.getData();
      if (my !== seq || !shown) return; // une demande plus récente a pris le relais
      if (!r.ok) { console.error('routes-layer | données indisponibles | %s', r.error); return; }
      if (!ensure()) return;
      last = r.data;
      const fc = buildRouteFeatures(r.data, snap.result, routeId);
      // La fiche montre toujours son itinéraire : le filtre ne vaut que pour la vue d'ensemble.
      if (routeId === null && seul) { const g = new Set(seul); fc.features = fc.features.filter((f) => g.has(f.properties.route)); }
      setData(fc);
      setVisible(true);
    } catch (e) { console.error('routes-layer | tracé des itinéraires impossible', e); }
  }

  return {
    /** Affiche tous les itinéraires, ou le seul ouvert en fiche. @param {{routeId:string|null}} f */
    show(f) { shown = true; routeId = f.routeId; void paint(); },
    /**
     * Limite la vue d'ensemble à ces itinéraires (null : tous). Oublié par `hide()`. Ne redessine que si la liste change.
     * Une entrée qui n'est ni un tableau ni null est journalisée et ignorée : le filtre en place reste.
     * @param {string[]|null} ids
     */
    only(ids) {
      try {
        if (ids !== null && !Array.isArray(ids)) { console.error('routes-layer | filtre refusé : ni tableau ni null | ids=%s', ids); return; }
        if (String(ids) === String(seul) && (ids === null) === (seul === null)) return;
        seul = ids ? [...ids] : null;
        if (shown) void paint();
      } catch (e) { console.error('routes-layer | filtre des itinéraires impossible', e); }
    },
    /**
     * Emprises des tracés de la vue (vide si la couche est masquée ou pas encore peinte). `only()` ne les réduit pas : le recentrage
     * doux de la carte doit laisser aller vers un itinéraire hors de la zone affichée.
     */
    extents() {
      try {
        if (!shown || !last) return [];
        return last.routes.filter((/** @type {any} */ r) => routeId === null || r.id === routeId).map((/** @type {any} */ r) => r.ext);
      } catch (e) { console.error('routes-layer | emprises indisponibles', e); return []; }
    },
    /** Retire les tracés. */
    hide() {
      shown = false; seq++; seul = null;
      try { if (ready) { setVisible(false); setData({ type: 'FeatureCollection', features: [] }); } } catch (e) { console.error('routes-layer | masquage impossible', e); }
    },
    /** Nouvel état : redessine si la couche est affichée. */
    refresh() { if (shown) void paint(); },
    stats: () => ({ n, shown }),
  };
}
