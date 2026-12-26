// @ts-check
/**
 * mastery-view.js — « ville maîtrisée » côté carte et célébrations (étapes 11 et 12 de docs/SPEC_NIVEAUX_MAITRISE.md).
 *
 * Une zone est maîtrisée quand tous ses lieux sont découverts (règle du cœur : core/mastery.js). Cet état est calculé
 * IMMÉDIATEMENT à partir du plan exploré vivant (comptes de lieux par zone), sans attendre le rejeu d'XP.
 *  - Liseré doré : feature-state `mastered` sur les couches `zones-gold-*` (map-style.js), distinct du remplissage par pourcentage.
 *  - Médaille : source GeoJSON ne contenant QUE les zones maîtrisées, au point intérieur de la zone, dessinée sur un canvas
 *    (disque doré + étoile tracée) : la police embarquée n'a pas le glyphe « ★ », aucun caractère étoile n'est utilisé.
 *  - Célébration : à la fin d'un import ou d'une sortie en direct, comparaison avant / après des zones maîtrisées ;
 *    bandeau discret (regroupé si plusieurs) et pulsation dorée du contour pendant 2 s. Aucun son.
 * Aucune exception ne sort : erreurs loguées.
 */
import { masteryState, masterySummary, masteryByDept } from '../core/mastery.js';
import { goldLayerIds, setCommuneState } from './map-style.js';
import { showToast } from './toast.js';
import { fmtInt } from './format.js';

const SRC = 'zone-medals';

/** Dessine la médaille (disque doré cerclé de brun + étoile à 5 branches tracée) et renvoie ses pixels. */
function drawMedal() {
  const S = 64;
  const c = document.createElement('canvas'); c.width = S; c.height = S;
  const g = c.getContext('2d');
  if (!g) return null;
  // Or de la direction artistique A : couronne crème (se détache du brouillard comme de la terre), disque or, étoile crème.
  g.beginPath(); g.arc(S / 2, S / 2, 30, 0, Math.PI * 2); g.fillStyle = '#fbf5e4'; g.fill();
  g.beginPath(); g.arc(S / 2, S / 2, 26, 0, Math.PI * 2); g.fillStyle = '#b8860b'; g.fill();
  g.lineWidth = 2; g.strokeStyle = '#8a6508'; g.stroke();
  g.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? 17 : 7, a = -Math.PI / 2 + (i * Math.PI) / 5;
    const x = S / 2 + r * Math.cos(a), y = S / 2 + r * Math.sin(a);
    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.closePath(); g.fillStyle = '#fbf5e4'; g.fill();
  return g.getImageData(0, 0, S, S);
}

/**
 * @typedef {Object} MasteryCtx
 * @property {any} map
 * @property {any} cfg
 * @property {()=>import('./zones-data.js').ZonesModel|null} getModel
 * @property {()=>({redraw:()=>void, setMastered?:(raster:any, flags:Uint8Array|null)=>void}|null)} [getFog]  brouillard : redessiné quand la liste des médailles change ;
 *           reçoit aussi le raster de zones et les zones maîtrisées (voile atténué dans une commune maîtrisée)
 */

/** @param {MasteryCtx} ctx */
export function setupMasteryView(ctx) {
  const map = ctx.map;
  let ready = false;
  /** @type {Set<number>} zones maîtrisées au dernier calcul */
  let prev = new Set();
  /** Zones déjà vues maîtrisées (annoncées, ou déjà maîtrisées au chargement) : jamais vidé, même si une zone perd sa maîtrise
   *  (correction de mode aller-retour) : elle ne doit pas être célébrée une 2e fois quand elle la retrouve. */
  const announced = new Set();
  let initialized = false;
  // Liseré et médailles sont visibles en permanence (carte d'accueil comprise) : ils signalent les villes maîtrisées.
  let userVisible = true, pulsing = 0;
  /** Points [lon, lat] des médailles (zones maîtrisées) : le brouillard est TROUÉ autour d'elles (voir punch). */
  let medalPts = /** @type {number[][]} */ ([]);
  /** @type {any} dernier état (statePoi) pour éviter de recalculer */
  let lastKey = null, lastStates = /** @type {any[]} */ ([]);

  try {
    const img = drawMedal();
    if (img) map.addImage('zone-medal', img, { pixelRatio: 2 });
    map.addSource(SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'zone-medals', type: 'symbol', source: SRC, layout: {
        visibility: 'none', 'icon-image': 'zone-medal', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.4, 12, 0.6, 16, 0.9],
      },
    });
    ready = !!img;
    applyVisibility();
  } catch (e) { console.error('mastery-view | création de la médaille impossible', e); }

  /** Ligne par zone : état de maîtrise courant (null si les données ne sont pas prêtes). */
  function states() {
    try {
      const model = ctx.getModel();
      if (!model) return null;
      const p = model.getPoi();
      if (!p.ok) return null;
      if (lastKey === p.data) return lastStates;
      const r = masteryState(p.data.counts, model.zones, ctx.cfg, model.offertes);
      if (!r.ok) { console.error('mastery-view | %s', r.error); return null; }
      lastKey = p.data; lastStates = r.data;
      return lastStates;
    } catch (e) { console.error('mastery-view | état de maîtrise impossible', e); return null; }
  }

  function applyVisibility() {
    try {
      const v = userVisible || pulsing > 0 ? 'visible' : 'none';
      for (const id of goldLayerIds()) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', v);
      if (map.getLayer('zone-medals')) map.setLayoutProperty('zone-medals', 'visibility', userVisible ? 'visible' : 'none');
    } catch (e) { console.error('mastery-view | visibilité impossible', e); }
  }

  /** @param {number} z @param {Record<string, boolean>} st */
  function setState(z, st) {
    const model = ctx.getModel();
    if (!model || !model.zones[z]) return;
    setCommuneState(map, model.zones[z], st);
  }

  /** Aligne la carte (liseré, médailles) sur l'état de maîtrise courant. Renvoie les zones nouvellement maîtrisées. */
  function sync() {
    /** @type {number[]} */
    const fresh = [];
    try {
      const model = ctx.getModel(), st = states();
      if (!model || !st) return fresh;
      const now = new Set(st.filter((s) => s.state === 'mastered').map((s) => s.zone));
      for (const z of now) if (!prev.has(z)) setState(z, { mastered: true });
      // Seule une maîtrise gagnée par les lieux se célèbre ici (avec son XP) : une commune offerte est fêtée par sa récompense, et
      // le redevient si tous ses lieux sont ensuite trouvés.
      for (const s of st) {
        if (s.state !== 'mastered' || (s.offert && !s.gagnee)) continue;
        if (initialized && !announced.has(s.zone)) fresh.push(s.zone);
        announced.add(s.zone);
      }
      for (const z of prev) if (!now.has(z)) setState(z, { mastered: false });
      const changed = now.size !== prev.size || fresh.length > 0 || [...prev].some((z) => !now.has(z));
      prev = now; initialized = true;
      if (changed && ready) {
        const features = [...now].map((z) => ({ type: 'Feature', properties: { zone: z }, geometry: { type: 'Point', coordinates: [model.zones[z].centroid[1], model.zones[z].centroid[0]] } }));
        const src = map.getSource(SRC);
        if (src) src.setData({ type: 'FeatureCollection', features });
        medalPts = features.map((f) => f.geometry.coordinates);
        try {
          const fog = ctx.getFog ? ctx.getFog() : null;
          if (fog) {
            // Voile atténué dans les communes maîtrisées : indicateur 0/1 par indice de zone (le brouillard lit le raster de zones).
            if (typeof fog.setMastered === 'function') {
              const flags = new Uint8Array(model.zones.length);
              for (const z of now) flags[z] = 1;
              fog.setMastered(model.raster, flags); // redessine (médailles trouées comprises)
            } else fog.redraw();
          }
        } catch (e) { console.error('mastery-view | brouillard non redessiné', e); }
      }
    } catch (e) { console.error('mastery-view | synchronisation impossible', e); }
    return fresh;
  }

  /**
   * Célébration discrète : bandeau (regroupé) + pulsation dorée du contour 2 s.
   * @param {number[]} zones
   */
  function celebrate(zones) {
    try {
      const model = ctx.getModel(), st = states();
      if (!model || !st || zones.length === 0) return;
      let xp = 0;
      for (const z of zones) xp += ctx.cfg.xp.masteryBase + ctx.cfg.xp.masteryPerPoi * st[z].total;
      const text = zones.length === 1 ? `${model.zones[zones[0]].name} maîtrisée ! +${fmtInt(xp)} XP` : `${zones.length} communes maîtrisées ! +${fmtInt(xp)} XP`;
      showToast(text, { kind: 'mastery', ms: 6000 });
      pulsing++; applyVisibility();
      for (const z of zones) setState(z, { pulse: true });
      setTimeout(() => {
        try { for (const z of zones) setState(z, { pulse: false }); pulsing = Math.max(0, pulsing - 1); applyVisibility(); } catch (e) { console.error('mastery-view | fin de pulsation', e); }
      }, 2000);
    } catch (e) { console.error('mastery-view | célébration impossible', e); }
  }

  /**
   * Peintre du brouillard : troue le voile autour de chaque médaille pour qu'elle reste visible même au milieu d'une zone
   * encore voilée (la couche médaille de la carte est SOUS le canvas du brouillard). Contour adouci en trois cercles.
   * @param {CanvasRenderingContext2D} g @param {number} w @param {number} h
   */
  function punch(g, w, h) {
    if (!userVisible || medalPts.length === 0) return;
    const z = map.getZoom();
    // même courbe que `icon-size` de la couche (64 px à pixelRatio 2 -> 32 px à l'échelle 1)
    const k = z <= 12 ? 0.4 + (0.2 * (z - 8)) / 4 : 0.6 + (0.3 * (Math.min(z, 16) - 12)) / 4;
    const r = 16 * Math.max(0.4, k) + 4;
    g.globalCompositeOperation = 'destination-out';
    for (const p of medalPts) {
      const o = map.project(p);
      if (o.x < -r * 2 || o.y < -r * 2 || o.x > w + r * 2 || o.y > h + r * 2) continue;
      for (const [add, a] of [[10, 0.3], [5, 0.6], [0, 1]]) { g.globalAlpha = a; g.beginPath(); g.arc(o.x, o.y, r + add, 0, Math.PI * 2); g.fill(); }
    }
    g.globalAlpha = 1;
  }

  return {
    punch,
    states,
    /** Compteur global « maîtrisées X / Y ». */
    summary() { const s = states(); if (!s) return null; const r = masterySummary(s); return r.ok ? r.data : null; },
    /** Compteurs par département. */
    byDept() { const s = states(), m = ctx.getModel(); if (!s || !m) return []; const r = masteryByDept(s, m.zones); return r.ok ? r.data : []; },
    sync,
    /** Appelé après toute modification des plans (le modèle est déjà invalidé) : met à jour la carte et célèbre. */
    onPlanesChanged() { const fresh = sync(); if (fresh.length) celebrate(fresh); },
    /** Affiche / masque liseré et médailles (vue Zones ouverte). */
    setVisible(/** @type {boolean} */ v) { userVisible = v; applyVisibility(); },
    celebrate,
  };
}
