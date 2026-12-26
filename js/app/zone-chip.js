// @ts-check
/**
 * zone-chip.js — puce de zone du mode Carte (lot P2-1, docs/PLAN_IMPLEMENTATION_PLANCHES_2_3.md).
 *
 * Une petite pastille sous les boutons du haut dit OÙ l'on regarde : « Saint-Malo · 34,0 % · 2 lieux à trouver ».
 * Elle SUIT LE ZOOM, comme l'onglet Zones (décision de Yanis) :
 *   - vue large (zoom < areas.zoomCommuneMin) : le GROUPE de communes (ou le département pour une commune isolée) et
 *     ses villes à maîtriser ;
 *   - vue rapprochée : la COMMUNE et ses lieux à trouver.
 *
 * Le point de référence est le centre de l'écran, relu à l'arrêt de la carte (`moveend`, après un court délai d'apaisement) ;
 * pendant une sortie (P2-2) c'est la POSITION de l'utilisateur (`getFollow`), relue à chaque point GPS.
 * Un toucher ouvre l'onglet Zones sur la zone (callback `openZone`).
 *
 * Règles :
 *  - AUCUN nom de lieu ni de POI : seulement le nom d'une zone (commune / groupe) et des nombres ;
 *  - mêmes pourcentages que l'onglet Zones (Σ explorées / Σ accessibles, `getAreaAgg`, mode libre des souvenirs compris) ;
 *  - masquée : sans zone sous le centre (mer, étranger, morceau non installé), modèle indisponible, zoom trop faible,
 *    panneau ouvert (dont Zones), sortie en direct SANS position, ou en roulant (> fastKmh) / en véhicule (P2-2) ;
 *  - aucun réseau, aucun stockage, aucune télémétrie ; le texte passe toujours par `textContent`.
 *
 * Contrat d'erreur : aucune exception ne sort de ce module ; erreurs loguées (`zone-chip | …`), la puce se masque et l'appli continue.
 * Les fonctions pures (`chipLevel`, `chipText`, `chipVisible`, `computeChipData`) ne touchent ni le DOM ni la carte.
 */
import { fmtPct } from './format.js';

/** Repli si `cfg.live.fastKmh` est absent (même valeur que config.json) : seuil « on roule, on ne lit pas ». */
const FAST_KMH_DEFAULT = 15;

/**
 * @typedef {Object} ChipData
 * @property {number} zone         indice de la commune sous le point (sert à ouvrir Zones)
 * @property {'group'|'commune'} level
 * @property {string} name         nom de la commune ou du groupe (jamais un lieu)
 * @property {number|null} pct     0..1, null si aucune cellule accessible
 * @property {number|null} toMaster villes restant à maîtriser (niveau groupe), null si aucune ville maîtrisable
 * @property {number|null} poiLeft  lieux restant à trouver (niveau commune), null si la commune n'a pas de lieu
 * @property {boolean} mastered    groupe entièrement maîtrisé / commune maîtrisée
 *
 * @typedef {Object} ChipCfg
 * @property {{zoomCommuneMin:number}} areas
 * @property {{minZoom:number, settleMs:number}} zoneChip
 * @property {{fastKmh:number}} [live]
 */

/**
 * Niveau affiché selon le zoom : même seuil que l'onglet Zones (`areas.zoomCommuneMin`).
 * @param {number} zoom
 * @param {{areas:{zoomCommuneMin:number}}} cfg
 * @returns {'group'|'commune'}
 */
export function chipLevel(zoom, cfg) {
  return Number.isFinite(zoom) && zoom >= cfg.areas.zoomCommuneMin ? 'commune' : 'group';
}

/**
 * Texte de la puce : « Nom · pourcentage · reste à faire ». Un nom vide donne une chaîne vide (puce masquée par l'appelant).
 * @param {{name:string, pct:number|null, toMaster:number|null, poiLeft:number|null, level:'group'|'commune', mastered?:boolean}} d
 * @returns {string}
 */
export function chipText(d) {
  const name = typeof d.name === 'string' ? d.name.trim() : '';
  if (!name) return '';
  const parts = [name, d.pct === null || d.pct === undefined ? '—' : fmtPct(d.pct)];
  if (d.level === 'group') {
    const n = d.toMaster;
    if (n !== null && n !== undefined) {
      if (n <= 0 || d.mastered) parts.push('toutes maîtrisées');
      else parts.push(`${n} commune${n > 1 ? 's' : ''} à maîtriser`);
    }
  } else {
    const n = d.poiLeft;
    if (d.mastered) parts.push('maîtrisée');
    else if (n !== null && n !== undefined) parts.push(`${n} lieu${n > 1 ? 'x' : ''} à trouver`);
  }
  return parts.join(' · ');
}

/**
 * La puce doit-elle être affichée ? (toutes les conditions doivent être réunies)
 * P2-2 : en sortie, `liveActive` ne vaut true que SANS position exploitable ; avec position, l'appelant passe `kmh` / `vehicle` :
 * la puce (du texte) disparaît au-dessus de `cfg.live.fastKmh` (15 km/h, strictement) et en véhicule — on ne lit pas l'écran en roulant.
 * @param {{hasZone:boolean, zonesOpen?:boolean, panelOpen?:boolean, liveActive?:boolean, kmh?:number|null, vehicle?:boolean, zoom:number, cfg:{zoneChip:{minZoom:number}, live?:{fastKmh:number}}}} p
 * @returns {boolean}
 */
export function chipVisible(p) {
  if (!p.hasZone || p.zonesOpen || p.panelOpen || p.liveActive || p.vehicle) return false;
  const fast = p.cfg.live && Number.isFinite(p.cfg.live.fastKmh) ? p.cfg.live.fastKmh : FAST_KMH_DEFAULT;
  if (typeof p.kmh === 'number' && Number.isFinite(p.kmh) && p.kmh > fast) return false;
  return Number.isFinite(p.zoom) && p.zoom >= p.cfg.zoneChip.minZoom;
}

/**
 * Données de la puce pour un point, lues dans le modèle de zones (mêmes calculs que l'onglet Zones). Ne lève jamais.
 * `data` vaut null quand il n'y a rien à afficher : pas de modèle, pas de zone sous le point, zone « fantôme » d'un morceau non
 * installé, hiérarchie indisponible. `pending` vaut true quand seuls les pourcentages manquent (pas encore calculés).
 * @param {{model:any, mastery?:any, souvenirs?:any, lat:number, lon:number, level:'group'|'commune'}} p
 * @returns {{ok:true,error:null,data:ChipData|null,pending?:boolean}|{ok:false,error:string,data:null}}
 */
export function computeChipData(p) {
  try {
    const model = p.model;
    if (!model || !model.tree) return { ok: true, error: null, data: null };
    const z = model.zoneAt(p.lat, p.lon);
    if (!(z >= 0) || !model.zones || !model.zones[z]) return { ok: true, error: null, data: null };
    const tree = model.tree;
    if (!tree.leafIdOfZone || tree.leafIdOfZone[z] === null || tree.leafIdOfZone[z] === undefined) return { ok: true, error: null, data: null }; // zone fantôme
    if (!model.statsReady()) return { ok: true, error: null, data: null, pending: true };
    const sb = model.getStats();
    if (!sb.ok) return { ok: false, error: 'pourcentages indisponibles : ' + sb.error, data: null };
    // Mode libre des souvenirs : mêmes stats « affichées » que l'onglet Zones.
    let bundle = sb.data, withS = false;
    const sv = p.souvenirs;
    if (sv && sv.isFree()) { const d = sv.display(sb.data, model.zones); bundle = d.bundle; withS = !!d.withSouvenirs; }
    const mlist = p.mastery ? p.mastery.states() : null;
    const stat = bundle.stats[z];
    if (!stat) return { ok: true, error: null, data: null };

    const parentId = tree.parentOfZone ? tree.parentOfZone[z] : null;
    if (p.level === 'group' && parentId) {
      const node = tree.nodes.get(parentId);
      /** @type {any} */
      let agg = null;
      if (withS && sv) agg = sv.displayAgg(tree, bundle, mlist);
      else { const r = model.getAreaAgg(mlist); if (r.ok) agg = r.data; else return { ok: false, error: 'agrégats indisponibles : ' + r.error, data: null }; }
      const a = agg ? agg.get(parentId) : null;
      const name = node ? (node.shortName || node.name) : '';
      if (a && name) {
        return { ok: true, error: null, data: { zone: z, level: 'group', name, pct: a.pct, toMaster: a.masterable > 0 ? a.masterable - a.mastered : null, poiLeft: null, mastered: !!a.golden } };
      }
      // Nœud introuvable : repli sur la commune plutôt que de masquer.
    }
    const zone = model.zones[z];
    const ms = mlist ? mlist[z] : null;
    let poiLeft = null, mastered = false;
    if (ms) {
      if (ms.state === 'mastered') mastered = true;
      else if (ms.state === 'open') poiLeft = ms.total - ms.found;
    } else {
      const ps = model.getPoi();
      const c = ps.ok ? ps.data.counts[z] : null;
      if (c && c.total > 0) poiLeft = c.total - c.found;
    }
    return { ok: true, error: null, data: { zone: z, level: 'commune', name: zone.name || '', pct: stat.pct, toMaster: null, poiLeft, mastered } };
  } catch (e) {
    console.error('zone-chip | calcul des données de la puce impossible', e);
    return { ok: false, error: 'calcul impossible : ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

/**
 * Branche la puce `#zone-chip` (index.html) sur la carte. Ne lève jamais.
 * @param {{map:any, cfg:ChipCfg, getModel:()=>any, getMastery?:()=>any, getSouvenirs?:()=>any, isLive?:()=>boolean, getFollow?:()=>({lat:number,lon:number,kmh:number,vehicle:boolean}|null), getAnchor?:()=>({lat:number,lon:number}|null), openZone:(z:number)=>void}} ctx
 *   getAnchor : hors sortie, point à nommer à la place du centre de l'écran (null ou absent : centre de l'écran)
 * @returns {{ok:true,error:null,data:{refresh:()=>void, flush:()=>void, destroy:()=>void, stats:()=>{updates:number, lastMs:number, maxMs:number, shown:boolean}}}|{ok:false,error:string,data:null}}
 */
export function createZoneChip(ctx) {
  try {
    const el = /** @type {HTMLButtonElement|null} */ (document.getElementById('zone-chip'));
    if (!el) return { ok: false, error: '#zone-chip absent de la page', data: null };
    const textEl = el.querySelector('.zc-text') || el;
    const map = ctx.map;
    const cfg = ctx.cfg;
    /** @type {ChipData|null} */
    let current = null;
    let shown = false, updates = 0, lastMs = 0, maxMs = 0, lastText = '';
    /** @type {ReturnType<typeof setTimeout>|null} */ let timer = null;
    /** @type {ReturnType<typeof setTimeout>|null} */ let pendingTimer = null;
    /** Version du modèle pour laquelle le calcul différé des pourcentages a déjà été tenté (évite une boucle en cas d'échec). */
    let triedVersion = -1;
    /** @type {MutationObserver[]} */
    const observers = [];

    /** @param {boolean} on */
    function setShown(on) {
      if (on !== shown) { shown = on; el.hidden = !on; }
      if (!on) current = null;
    }

    /**
     * Position de sortie fournie par `ctx.getFollow` (lecture seule), validée ; null si absente ou invalide. Ne lève jamais.
     * @returns {{lat:number, lon:number, kmh:number, vehicle:boolean}|null}
     */
    function readFollow() {
      try {
        const f = ctx.getFollow ? ctx.getFollow() : null;
        if (!f || !Number.isFinite(f.lat) || !Number.isFinite(f.lon)) return null;
        return { lat: f.lat, lon: f.lon, kmh: Number.isFinite(f.kmh) ? f.kmh : 0, vehicle: !!f.vehicle };
      } catch (e) { console.error('zone-chip | position de sortie illisible', e); return null; }
    }

    /** Point fourni par `ctx.getAnchor`, validé ; null si absent ou invalide. Ne lève jamais. @returns {{lat:number, lng:number}|null} */
    function readAnchor() {
      try {
        const a = ctx.getAnchor ? ctx.getAnchor() : null;
        return a && Number.isFinite(a.lat) && Number.isFinite(a.lon) ? { lat: a.lat, lng: a.lon } : null;
      } catch (e) { console.error('zone-chip | point de référence illisible', e); return null; }
    }

    /** Recalcule et met à jour la puce (appelé après l'apaisement de la carte). Ne lève jamais. */
    function update() {
      timer = null;
      try {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const zoom = map.getZoom();
        const model = ctx.getModel();
        const panelOpen = document.body.classList.contains('panel-open');
        const live = ctx.isLive ? !!ctx.isLive() : false;
        // P2-2 : en sortie, le point de référence est la POSITION de l'utilisateur (pas le centre de la carte). Sans position valide
        // (pas encore de point GPS, signal perdu, getFollow absent) la puce reste masquée en sortie.
        const f = live ? readFollow() : null;
        const liveActive = live && !f;
        // Conditions simples d'abord : rien à calculer si la puce ne peut pas s'afficher (dont : on roule vite, ou en véhicule).
        if (!model || panelOpen || !chipVisible({ hasZone: true, liveActive, kmh: f ? f.kmh : null, vehicle: f ? f.vehicle : false, zoom, cfg })) { setShown(false); return; }
        const c = f ? { lat: f.lat, lng: f.lon } : readAnchor() ?? map.getCenter();
        const r = computeChipData({ model, mastery: ctx.getMastery ? ctx.getMastery() : null, souvenirs: ctx.getSouvenirs ? ctx.getSouvenirs() : null, lat: c.lat, lon: c.lng, level: chipLevel(zoom, cfg) });
        if (!r.ok) { console.error('zone-chip | %s', r.error); setShown(false); return; }
        if (r.pending) { setShown(false); planPending(model); return; }
        const d = r.data;
        const text = d ? chipText(d) : '';
        if (!d || !text) { setShown(false); return; }
        current = d;
        if (text !== lastText) {
          textEl.textContent = text;
          el.setAttribute('aria-label', `${text}. Ouvrir dans Zones.`);
          lastText = text;
        }
        el.dataset.zone = String(d.zone);
        el.dataset.level = d.level;
        setShown(true);
        updates++;
        lastMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        if (lastMs > maxMs) maxMs = lastMs;
      } catch (e) {
        console.error('zone-chip | mise à jour impossible', e);
        try { setShown(false); } catch (e2) { console.error('zone-chip | masquage impossible', e2); }
      }
    }

    /**
     * Les pourcentages ne sont pas calculés (modèle invalidé) : le calcul (~1 s sur téléphone, comme à l'ouverture de Zones) est DIFFÉRÉ,
     * hors du chemin de `moveend`, puis la puce est recalculée. Une seule tentative par version du modèle.
     * @param {any} model
     */
    function planPending(model) {
      try {
        if (pendingTimer || triedVersion === model.version) return;
        triedVersion = model.version;
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          try {
            const m = ctx.getModel();
            if (m) { const s = m.getStats(); if (s.ok) m.getPoi(); else console.error('zone-chip | pourcentages non calculés | %s', s.error); }
          } catch (e) { console.error('zone-chip | calcul différé impossible', e); }
          schedule();
        }, 400);
      } catch (e) { console.error('zone-chip | calcul différé non planifié', e); }
    }

    function schedule() {
      try {
        if (timer) clearTimeout(timer);
        timer = setTimeout(update, Math.max(0, cfg.zoneChip.settleMs));
      } catch (e) { console.error('zone-chip | mise à jour non planifiée', e); }
    }

    /** Toucher : ouvre l'onglet Zones sur la zone de la puce. */
    function onClick() {
      try {
        if (!current) return;
        ctx.openZone(current.zone);
      } catch (e) { console.error('zone-chip | ouverture de la zone impossible', e); }
    }
    el.addEventListener('click', onClick);
    map.on('moveend', schedule);

    // Réagit aux changements d'état de l'écran (panneau ouvert / fermé, bandeau de sortie) sans dépendre des autres modules.
    try {
      if (typeof MutationObserver === 'function') {
        const ob = new MutationObserver(() => schedule());
        ob.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        observers.push(ob);
        const bar = document.getElementById('live-bar');
        if (bar) { const ob2 = new MutationObserver(() => schedule()); ob2.observe(bar, { attributes: true, attributeFilter: ['hidden'] }); observers.push(ob2); }
      }
    } catch (e) { console.error('zone-chip | observation de l\'écran impossible', e); }

    schedule();
    return {
      ok: true, error: null,
      data: {
        refresh: schedule,
        // flush : mise à jour immédiate. On annule d'abord la minuterie d'apaisement en attente, car update() remet `timer` à null
        // sans l'annuler : sinon elle se déclencherait encore (même après destroy()).
        flush: () => { if (timer) { clearTimeout(timer); timer = null; } update(); },
        destroy: () => {
          try {
            if (timer) clearTimeout(timer);
            if (pendingTimer) clearTimeout(pendingTimer);
            timer = null; pendingTimer = null;
            map.off('moveend', schedule);
            el.removeEventListener('click', onClick);
            for (const o of observers) o.disconnect();
            setShown(false);
          } catch (e) { console.error('zone-chip | arrêt impossible', e); }
        },
        stats: () => ({ updates, lastMs, maxMs, shown }),
      },
    };
  } catch (e) {
    console.error('zone-chip | création impossible', e);
    return { ok: false, error: 'création impossible : ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}
