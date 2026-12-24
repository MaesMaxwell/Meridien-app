// @ts-check
/**
 * domains-layer.js — carte « Domaines skiables » (docs/SPEC_DOMAINE_SKI.md §6, étape D8) : trace sur la carte (MapLibre, fond Alpes) les
 * pistes et remontées d'un domaine selon ce que le joueur a fait, et ses médailles.
 *
 *  - piste déjà skiée (validée) : trait PLEIN épais, couleur de difficulté, liseré crème ;
 *  - piste commencée : tirets serrés ; piste restante : tirets fins et pâles ;
 *  - remontée prise : trait plein encre ; remontée à prendre : pointillé gris ;
 *  - médaille atteinte : icône de sa catégorie (sommet / point de vue) + son NOM (seulement alors) ; médaille non atteinte : repère « ? »
 *    SANS nom ni catégorie (même règle que les lieux : rien ne se révèle avant la découverte).
 * L'état n'est jamais porté par la couleur seule : plein / tirets / pointillé / icône se lisent en niveaux de gris.
 *
 * Deux régimes : un domaine ouvert en fiche (tout son contenu, ou un seul secteur) ; sinon, vue d'ensemble légère (seulement ce qui a été
 * fait : pistes validées, remontées prises, médailles atteintes de tous les domaines entamés). Rien n'est construit si la bascule « Domaines
 * skiables » n'est pas affichée ; `hide()` vide la source. Aucun réseau (les données viennent de domains-state.js), aucune écriture.
 *
 * Contrat : aucune exception ne sort ; une panne de couche est loguée une fois et la carte continue.
 */
import { makePoiCanvas, HINT_CAT } from './poi-icons.js';
import { diffGroupOf, DIFF_GROUPS } from './domains-model.js';
import { PALETTE, PISTE_COLORS, setSkiLook } from './map-style.js';
import { isSurimpression } from './skin.js';

/** Habillage de la nouvelle interface : liseré blanc sous toutes les pistes, restantes en tirets francs. */
const SKINNED = isSurimpression();

const SRC = 'domains-src';
/** Identifiants des couches, de bas en haut. */
export const DOMAIN_LAYER_IDS = Object.freeze(['domains-piste-casing', 'domains-piste-todo', 'domains-piste-part', 'domains-piste-done', 'domains-lift-todo', 'domains-lift-done', 'domains-medal']);
const FONT = ['Noto Sans Regular'];
/** Largeur d'un trait selon le zoom : [z, px, z, px, ...]. */
const lw = (/** @type {number[]} */ s) => ['interpolate', ['exponential', 1.4], ['zoom'], ...s];
/** Couleur de piste d'après le groupe de difficulté. */
const GROUP_COLOR = ['match', ['get', 'g'], ...DIFF_GROUPS.flatMap((g) => [g.key, PISTE_COLORS[/** @type {keyof typeof PISTE_COLORS} */ (g.key)]]), PALETTE.pisteOther];

/**
 * @typedef {Object} DomainsLayerCtx
 * @property {any} map
 * @property {()=>import('./domains-state.js').DomainsSnapshot|null} getSnapshot
 * @property {()=>Promise<{ok:true,error:null,data:any}|{ok:false,error:string,data:null}>} getData
 */

/**
 * Construit les entités GeoJSON à afficher (pur : testable sans carte).
 * @param {any} data domaines.json parsé (`loadDomains`)
 * @param {any} result résultat de `replayDomains`
 * @param {string|null} domainId domaine ouvert (null : vue d'ensemble des domaines entamés)
 * @param {string|null} sectorId secteur filtré
 * @returns {{type:'FeatureCollection', features:any[]}}
 */
export function buildDomainFeatures(data, result, domainId, sectorId) {
  /** @type {any[]} */ const features = [];
  const results = /** @type {any[]} */ (result && result.domains ? result.domains : []);
  const overview = domainId === null;
  for (const r of results) {
    if (overview ? r.state === 'inconnu' : r.id !== domainId) continue;
    const di = data.domainById.get(r.id);
    if (di === undefined) continue;
    const d = data.domains[di];
    const pT = new Map(r.touched.pistes.map((/** @type {any} */ p) => [p.id, p]));
    const lT = new Set(r.touched.lifts.map((/** @type {any} */ l) => l.id));
    const mT = new Set(r.touched.medals.map((/** @type {any} */ m) => m.id));
    for (const gi of d.pistes) {
      const p = data.pistes[gi];
      if (sectorId && p.sector !== sectorId) continue;
      const t = /** @type {any} */ (pT.get(p.id));
      const st = t && t.doneAt ? 'done' : t ? 'part' : 'todo';
      if (overview && st !== 'done') continue;
      features.push({ type: 'Feature', properties: { k: 'p', st, g: diffGroupOf(p.diff) }, geometry: { type: 'MultiLineString', coordinates: p.parts.map((/** @type {number[][]} */ part) => part.map((q) => [q[1], q[0]])) } });
    }
    for (const gi of d.lifts) {
      const l = data.lifts[gi];
      if (sectorId && l.sector !== sectorId) continue;
      const st = lT.has(l.id) ? 'done' : 'todo';
      if (overview && st !== 'done') continue;
      features.push({ type: 'Feature', properties: { k: 'l', st }, geometry: { type: 'LineString', coordinates: l.pts.map((/** @type {number[]} */ q) => [q[1], q[0]]) } });
    }
    for (const gi of d.medals) {
      const m = data.medals[gi];
      if (sectorId && m.sector !== sectorId) continue;
      const done = mT.has(m.id);
      if (overview && !done) continue;
      // Une médaille non atteinte n'a NI nom NI catégorie dans la couche : repère « ? » seulement.
      features.push({ type: 'Feature', properties: done ? { k: 'm', st: 'done', icon: 'dm-' + (m.cat === 'peak' ? 'peak' : 'viewpoint'), label: m.name } : { k: 'm', st: 'todo', icon: 'dm-hint' }, geometry: { type: 'Point', coordinates: [m.pt[1], m.pt[0]] } });
    }
  }
  return { type: 'FeatureCollection', features };
}

/**
 * @param {DomainsLayerCtx} ctx
 * @returns {{show:(f:{domainId:string|null, sectorId:string|null})=>void, hide:()=>void, refresh:()=>void, stats:()=>{n:number, buildMs:number, setMs:number, shown:boolean}}}
 */
export function setupDomainsLayer(ctx) {
  const map = ctx.map;
  let ready = false, failed = false, shown = false;
  /** @type {{domainId:string|null, sectorId:string|null}} */
  let focus = { domainId: null, sectorId: null };
  let seq = 0;
  const st = { n: 0, buildMs: 0, setMs: 0 };
  const warned = new Set();
  /** @param {string} what @param {unknown} e */
  function warnOnce(what, e) { if (!warned.has(what)) { warned.add(what); console.error('domains-layer | %s', what, e); } }

  /** Icônes des médailles (dessinées localement, comme celles des lieux). */
  function addImages() {
    for (const [name, cat] of /** @type {[string,string][]} */ ([['dm-peak', 'peak'], ['dm-viewpoint', 'viewpoint'], ['dm-hint', HINT_CAT]])) {
      if (map.hasImage(name)) continue;
      const c = makePoiCanvas(cat, 64), g = c ? c.getContext('2d') : null;
      if (!c || !g) throw new Error('icône de médaille indisponible : ' + cat);
      map.addImage(name, g.getImageData(0, 0, 64, 64), { pixelRatio: 2 });
    }
  }

  /** Crée source et couches (une fois, à la première demande). Une panne est logguée et désactive la couche (le reste de la carte n'est pas touché). */
  function ensure() {
    if (ready) return true;
    if (failed) return false;
    try {
      if (!map.getSource(SRC)) map.addSource(SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      addImages();
      const isP = ['==', ['get', 'k'], 'p'], isL = ['==', ['get', 'k'], 'l'];
      const stIs = (/** @type {string} */ s) => ['==', ['get', 'st'], s];
      const round = { 'line-cap': 'round', 'line-join': 'round' };
      /** @type {any[]} */
      const layers = [
        // Liseré (blanc sous toutes les pistes avec l'habillage ; sinon crème sous les seules pistes faites) : les tracés restent lisibles sur le voile parchemin et sur les surfaces de la carte.
        { id: 'domains-piste-casing', type: 'line', source: SRC, filter: SKINNED ? isP : ['all', isP, stIs('done')], layout: round, paint: { 'line-color': PALETTE.halo, 'line-opacity': SKINNED ? 1 : 0.9, 'line-width': lw([8, 2.6, 13, 5, 16, 8]) } },
        // Restantes : tirets fins pâles (la couleur de difficulté reste lisible, mais le trait est mince, interrompu et clair).
        { id: 'domains-piste-todo', type: 'line', source: SRC, filter: ['all', isP, stIs('todo')], layout: { 'line-join': 'round' }, paint: { 'line-color': GROUP_COLOR, 'line-opacity': SKINNED ? 1 : 0.45, 'line-width': lw([8, 0.7, 13, 1.3, 16, 2]), 'line-dasharray': [4, 3] } },
        // Commencées : tirets serrés, plus marqués.
        { id: 'domains-piste-part', type: 'line', source: SRC, filter: ['all', isP, stIs('part')], layout: { 'line-join': 'round' }, paint: { 'line-color': GROUP_COLOR, 'line-opacity': 0.85, 'line-width': lw([8, 1.1, 13, 2, 16, 3]), 'line-dasharray': [2, 1.4] } },
        // Faites : trait plein.
        { id: 'domains-piste-done', type: 'line', source: SRC, filter: ['all', isP, stIs('done')], layout: round, paint: { 'line-color': GROUP_COLOR, 'line-opacity': 1, 'line-width': lw([8, 1.5, 13, 3, 16, 5]) } },
        // Remontées à prendre : pointillé gris ; prises : trait plein encre.
        { id: 'domains-lift-todo', type: 'line', source: SRC, filter: ['all', isL, stIs('todo')], layout: round, paint: { 'line-color': PALETTE.pisteOther, 'line-opacity': 0.85, 'line-width': lw([8, 1, 13, 1.6, 16, 2.4]), 'line-dasharray': [0.1, 2.2] } },
        { id: 'domains-lift-done', type: 'line', source: SRC, filter: ['all', isL, stIs('done')], layout: round, paint: { 'line-color': PALETTE.ink, 'line-opacity': 1, 'line-width': lw([8, 1.4, 13, 2.4, 16, 3.4]) } },
        // Médailles : icône de catégorie + nom une fois atteinte ; sinon repère « ? » (sans nom).
        { id: 'domains-medal', type: 'symbol', source: SRC, minzoom: 9.5, filter: ['==', ['get', 'k'], 'm'],
          layout: { 'icon-image': ['get', 'icon'], 'icon-size': lw([9, 0.55, 14, 0.8]), 'icon-allow-overlap': true, 'text-field': ['coalesce', ['get', 'label'], ''], 'text-font': FONT, 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-max-width': 9, 'text-optional': true },
          paint: { 'text-color': PALETTE.ink, 'text-halo-color': PALETTE.halo, 'text-halo-width': 1.6 } },
      ];
      for (const l of layers) if (!map.getLayer(l.id)) map.addLayer({ ...l, layout: { ...(l.layout || {}), visibility: 'none' } });
      ready = true;
      return true;
    } catch (e) { failed = true; console.error('domains-layer | couches de domaines indisponibles', e); return false; }
  }

  /** Affiche / masque toutes les couches. @param {boolean} on */
  function setVisible(on) {
    for (const id of DOMAIN_LAYER_IDS) { try { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); } catch (e) { warnOnce('visibilité ' + id, e); } }
  }

  /** Remplace le contenu de la source. @param {any} fc */
  function setData(fc) {
    const t0 = performance.now();
    const s = map.getSource(SRC);
    if (s) s.setData(fc);
    st.setMs = performance.now() - t0;
  }

  /** Reconstruit la source d'après le focus courant, l'état et les données ; ne fait rien si la couche est masquée. */
  async function paint() {
    const my = ++seq;
    try {
      if (!shown) return;
      const snap = ctx.getSnapshot();
      if (!snap || !snap.result || !snap.result.enabled) { if (ensure()) setData({ type: 'FeatureCollection', features: [] }); return; }
      const r = await ctx.getData();
      if (my !== seq || !shown) return; // une demande plus récente a pris le relais
      if (!r.ok) { warnOnce('données indisponibles | ' + r.error, null); return; }
      if (!ensure()) return;
      const t0 = performance.now();
      const fc = buildDomainFeatures(r.data, snap.result, focus.domainId, focus.sectorId);
      st.buildMs = performance.now() - t0; st.n = fc.features.length;
      setData(fc);
      setVisible(true);
    } catch (e) { console.error('domains-layer | tracé des domaines impossible', e); }
  }

  return {
    /** Affiche la couche : domaine ouvert (ou vue d'ensemble si `domainId` est null). @param {{domainId:string|null, sectorId:string|null}} f */
    show(f) { shown = true; focus = { domainId: f.domainId, sectorId: f.sectorId }; setSkiLook(map, true); void paint(); },
    /** Retire les tracés (la carte retrouve son aspect d'origine). */
    hide() {
      shown = false; seq++;
      setSkiLook(map, false); // le sol et les bois reprennent exactement leurs couleurs
      try { if (ready) { setVisible(false); setData({ type: 'FeatureCollection', features: [] }); st.n = 0; } } catch (e) { warnOnce('masquage', e); }
    },
    /** Nouvel état des domaines : redessine si la couche est affichée. */
    refresh() { if (shown) void paint(); },
    stats: () => ({ ...st, shown }),
  };
}
