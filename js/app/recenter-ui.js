// @ts-check
/**
 * recenter-ui.js — bouton « Me recentrer sur ma position », visible en permanence sur la carte (y compris en direct).
 *
 * Source de position, dans l'ordre :
 *  1. la position que la sortie en direct suit déjà (ctx.getLivePos, fraîche de moins de 5 min) ;
 *  2. une position ponctuelle de l'appareil, SEULEMENT si l'autorisation de localisation est déjà accordée (jamais de fenêtre d'autorisation) ;
 *  3. à défaut : message « Position inconnue pour l'instant ».
 * Aucun réseau, aucune télémétrie : la position ne sort pas de l'appareil. Aucune exception ne sort (erreurs loguées).
 * Le recentrage est un easeTo : il ne déclenche pas « dragstart », donc le mode suivi du direct reste actif.
 */
import { recenterTarget } from '../core/recenter.js';
import { showToast, reducedMotion } from './toast.js';

const LIVE_MAX_AGE_MS = 5 * 60 * 1000;
const DURATION_MS = 600;
/** Éléments du bas d'écran qui peuvent se poser sur la carte : le bouton se place au-dessus du plus haut. */
const BOTTOM_IDS = ['compass-card', 'welcome', 'regions-invite', 'maj-rappel', 'live-reward', 'pin-bar', 'update-bar'];

/**
 * @param {{map:any, getLivePos?:()=>({lat:number, lon:number, at:number}|null), overviewZoom?:number}} ctx
 *   overviewZoom : zoom de vue d'ensemble facultatif, relu à chaque appui (absent : règle 14 / 15)
 * @returns {{ok:boolean, error:string|null, data:{recenter:()=>Promise<void>}|null}}
 */
export function setupRecenter(ctx) {
  try {
    const btn = document.getElementById('recenter-btn');
    if (!btn || !ctx || !ctx.map) return { ok: false, error: 'bouton ou carte absents', data: null };
    const map = ctx.map;
    /** Dernière position ponctuelle de l'appareil (repli hors direct). */
    let lastDevice = /** @type {{lat:number, lon:number, at:number}|null} */ (null);
    let busy = false; // verrou : un second appui pendant l'animation / la recherche est ignoré
    /** @type {any} */ let timer = null;

    /** Libère le verrou (fin d'animation ou garde-fou). */
    function release() { busy = false; if (timer) { clearTimeout(timer); timer = null; } }

    /** Position ponctuelle de l'appareil, uniquement si l'autorisation est déjà accordée. @returns {Promise<{lat:number, lon:number, at:number}|null>} */
    async function deviceFix() {
      try {
        if (!navigator.geolocation || !window.isSecureContext) return lastDevice;
        const perm = /** @type {any} */ (navigator).permissions;
        if (!perm || !perm.query) return lastDevice;
        const st = await perm.query({ name: 'geolocation' });
        if (st.state !== 'granted') return lastDevice;
        return await new Promise((resolve) => {
          navigator.geolocation.getCurrentPosition((p) => {
            try { lastDevice = { lat: p.coords.latitude, lon: p.coords.longitude, at: Date.now() }; resolve(lastDevice); } catch (e) { console.error('recenter-ui | position lue illisible', e); resolve(lastDevice); }
          }, (err) => { console.debug('recenter-ui | position indisponible | code=%s', err && err.code); resolve(lastDevice); },
          { enableHighAccuracy: false, maximumAge: 60000, timeout: 6000 });
        });
      } catch (e) { console.error('recenter-ui | localisation', e); return lastDevice; }
    }

    /** Recentre la carte (ou signale que la position est inconnue). */
    async function recenter() {
      if (busy) return;
      busy = true;
      try {
        let pos = null;
        const live = ctx.getLivePos ? ctx.getLivePos() : null;
        if (live && Date.now() - live.at <= LIVE_MAX_AGE_MS) pos = live;
        if (!pos) pos = await deviceFix();
        const t = recenterTarget(pos, map.getZoom(), ctx.overviewZoom);
        if (!t.ok || !t.data) { showToast('Position inconnue pour l\'instant', { ms: 3000 }); release(); return; }
        const d = reducedMotion() ? 0 : DURATION_MS;
        timer = setTimeout(release, d + 300); // garde-fou si « moveend » ne vient pas
        map.once('moveend', release);
        map.easeTo({ center: t.data.center, zoom: t.data.zoom, duration: d });
        if (d === 0) release();
      } catch (e) { console.error('recenter-ui | recentrage impossible', e); release(); }
    }

    btn.addEventListener('click', () => { void recenter(); });

    /** Place le bouton au-dessus du plus haut élément visible du bas d'écran (jamais dessus). */
    function place() {
      try {
        const H = window.innerHeight;
        let top = H;
        for (const id of BOTTOM_IDS) {
          const el = document.getElementById(id);
          if (!el || el.hidden) continue;
          const r = el.getBoundingClientRect();
          if (r.height > 0 && r.top > 0 && r.top < top) top = r.top;
        }
        const dock = document.getElementById('dock');
        if (dock) { const r = dock.getBoundingClientRect(); if (r.height > 0 && r.top > 0 && r.top < top) top = r.top; }
        const bottom = Math.max(0, Math.round(H - top)) + 8 + 'px';
        btn && btn.style.setProperty('--recenter-bottom', bottom);
        // Publiée aussi sur la racine : le bouton de territoire (territory-ui.js) se pose juste au-dessus de celui-ci.
        const rootEl = document.documentElement;
        if (rootEl && rootEl.style) rootEl.style.setProperty('--recenter-bottom', bottom);
      } catch (e) { console.error('recenter-ui | placement', e); }
    }
    try {
      const mo = new MutationObserver(place);
      for (const id of [...BOTTOM_IDS, 'dock', 'zone-sheet', 'poi-sheet']) { const el = document.getElementById(id); if (el) mo.observe(el, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] }); }
      if (typeof ResizeObserver === 'function') { const ro = new ResizeObserver(place); for (const id of [...BOTTOM_IDS, 'dock']) { const el = document.getElementById(id); if (el) ro.observe(el); } }
      window.addEventListener('resize', place);
    } catch (e) { console.error('recenter-ui | suivi du bas d\'écran', e); }
    place();
    btn.hidden = false;
    return { ok: true, error: null, data: { recenter } };
  } catch (e) {
    console.error('recenter-ui | initialisation impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
