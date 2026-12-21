// @ts-check
/**
 * territory-ui.js — « bouton de territoire » de la carte (lot R10b, docs/SPEC_REGIONS_A_LA_DEMANDE.md §5).
 *
 * Visible SEULEMENT si au moins un territoire d'outre-mer est installé (sinon le bouton reste caché : l'écran de qui n'en a pas ne change pas).
 * Un toucher ouvre des puces « Métropole · [DOM installés] » ; toucher une puce fait voler la carte (flyTo ~800 ms) :
 *  - un DOM : l'emprise du territoire entre dans l'écran (zoom adapté à sa taille : Guyane large, Mayotte serrée) ;
 *  - la métropole : la dernière vue qu'on y avait (Paris au premier lancement), mémorisée à chaque fin de déplacement.
 * Mobile d'abord : cibles >= 48 px, pose en bas à droite juste au-dessus du bouton « Me recentrer » (variable CSS --recenter-bottom,
 * publiée par recenter-ui.js), masqué par `body.panel-open`. Aucun réseau, aucune télémétrie, aucun stockage : la vue vit en mémoire.
 * Aucune exception ne sort (erreurs loguées) ; le recentrage doux lui-même est dans main.js (il marche même si ce module échoue).
 */
import { territoryAt } from '../core/territories.js';
import { reducedMotion } from './toast.js';

const FLY_MS = 800;
/** Marges de recadrage d'un DOM : bandeau du haut (badge, bouton direct) et barre du bas / feuilles. */
const FIT_PADDING = { top: 96, bottom: 150, left: 28, right: 28 };
/** Zoom maximal d'un vol vers un DOM (une île minuscule ne doit pas s'afficher en gros plan). */
const FIT_MAX_ZOOM = 12;

/**
 * @typedef {Object} TerritoryCtx
 * @property {any} map  carte MapLibre
 * @property {()=>import('../core/territories.js').Territory[]} getTerritories  territoires utilisables (métropole en tête)
 * @property {[number, number]} startCenter  vue de la métropole avant tout déplacement
 * @property {number} startZoom
 */

/**
 * @param {TerritoryCtx} ctx
 * @returns {{ok:true,error:null,data:{flyTo:(id:string)=>{ok:boolean,error:string|null,data:null}, flyToBBox:(bbox:number[])=>{ok:boolean,error:string|null,data:null}, current:()=>string, refresh:()=>void}}|{ok:false,error:string,data:null}}
 */
export function setupTerritories(ctx) {
  try {
    const root = document.getElementById('territory'), btn = document.getElementById('territory-btn'), listEl = document.getElementById('territory-list');
    if (!root || !btn || !listEl || !ctx || !ctx.map) return { ok: false, error: 'bouton de territoire ou carte absents', data: null };
    const map = ctx.map;
    let cur = 'metropole';
    /** Dernière vue dans la boîte de la métropole (retour par la puce « Métropole »). */
    let lastMetro = { center: /** @type {[number, number]} */ ([ctx.startCenter[0], ctx.startCenter[1]]), zoom: ctx.startZoom };

    const dur = () => (reducedMotion() ? 0 : FLY_MS);

    /** @param {string} id @returns {import('../core/territories.js').Territory|undefined} */
    const find = (id) => ctx.getTerritories().find((t) => t.id === id);

    /** Ferme la liste de puces. */
    function close() { listEl.hidden = true; btn.setAttribute('aria-expanded', 'false'); }

    /** Libellé et nom accessible du bouton (territoire courant). */
    function paintButton() {
      const t = find(cur);
      const name = t ? t.name : 'Métropole';
      const lab = /** @type {HTMLElement} */ (btn.querySelector('.tr-label'));
      if (lab) lab.textContent = name;
      btn.setAttribute('aria-label', `Changer de territoire sur la carte, actuellement ${name}`);
    }

    /** Reconstruit les puces d'après les territoires utilisables et affiche / cache le bouton. */
    function refresh() {
      try {
        const list = ctx.getTerritories();
        root.hidden = list.length < 2; // aucun DOM installé : le bouton n'existe pas à l'écran
        listEl.replaceChildren();
        for (const t of list) {
          const li = document.createElement('li');
          const b = document.createElement('button');
          b.type = 'button'; b.className = 'tr-chip' + (t.id === cur ? ' on' : ''); b.textContent = t.name; b.dataset.territory = t.id;
          if (t.id === cur) b.setAttribute('aria-current', 'true');
          b.setAttribute('aria-label', `Aller en ${t.group === 'metropole' ? 'métropole' : t.name}`);
          b.addEventListener('click', () => { flyTo(t.id); close(); });
          li.appendChild(b); listEl.appendChild(li);
        }
        paintButton();
      } catch (e) { console.error('territory-ui | puces impossibles', e); }
    }

    /**
     * Vole vers une emprise [ouest, sud, est, nord] (zoom adapté à sa taille).
     * @param {number[]} bbox
     * @returns {{ok:boolean,error:string|null,data:null}}
     */
    function flyToBBox(bbox) {
      try {
        if (!Array.isArray(bbox) || bbox.length !== 4 || bbox.some((n) => !Number.isFinite(n))) return { ok: false, error: 'emprise invalide', data: null };
        map.fitBounds([[bbox[0], bbox[1]], [bbox[2], bbox[3]]], { padding: FIT_PADDING, maxZoom: FIT_MAX_ZOOM, duration: dur() });
        return { ok: true, error: null, data: null };
      } catch (e) {
        console.error('territory-ui | vol vers l\'emprise impossible', e);
        return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
      }
    }

    /**
     * Vole vers un territoire utilisable.
     * @param {string} id 'metropole' ou id de région d'outre-mer
     * @returns {{ok:boolean,error:string|null,data:null}}
     */
    function flyTo(id) {
      try {
        const t = find(id);
        if (!t) return { ok: false, error: `territoire « ${id} » indisponible`, data: null };
        if (t.bbox) return flyToBBox(t.bbox);
        map.flyTo({ center: lastMetro.center, zoom: lastMetro.zoom, duration: dur() });
        return { ok: true, error: null, data: null };
      } catch (e) {
        console.error('territory-ui | vol impossible | id=%s', id, e);
        return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
      }
    }

    // Fin de déplacement : territoire courant (libellé, puce active) et mémoire de la vue métropole.
    map.on('moveend', () => {
      try {
        const c = map.getCenter();
        const id = territoryAt(c, ctx.getTerritories());
        if (!id) return; // en transit vers un recentrage doux : on garde l'état précédent
        if (id === 'metropole') lastMetro = { center: [c.lng, c.lat], zoom: map.getZoom() };
        if (id !== cur) { cur = id; refresh(); }
      } catch (e) { console.error('territory-ui | territoire courant illisible', e); }
    });
    // Toucher la carte ou la déplacer referme les puces (la carte reste maîtresse de l'écran).
    map.on('dragstart', close);
    map.on('click', close);
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !listEl.hidden) { close(); btn.focus(); } });
    btn.addEventListener('click', () => { const open = listEl.hidden; listEl.hidden = !open; btn.setAttribute('aria-expanded', open ? 'true' : 'false'); });

    refresh();
    return { ok: true, error: null, data: { flyTo, flyToBBox, current: () => cur, refresh } };
  } catch (e) {
    console.error('territory-ui | initialisation impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
