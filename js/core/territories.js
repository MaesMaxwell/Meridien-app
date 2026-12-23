// @ts-check
/**
 * territories.js — territoires de la carte et recentrage doux par territoire (lot R10b, docs/SPEC_REGIONS_A_LA_DEMANDE.md §5).
 *
 * Un « territoire » est un espace de la carte où l'on peut se trouver : la métropole (toujours) et chaque région d'outre-mer
 * INSTALLÉE (Guadeloupe, Martinique, Guyane, La Réunion, Mayotte). Chacun a une boîte de recentrage : le centre de la carte peut
 * dériver librement dedans ; s'il sort de TOUTES les boîtes, il est ramené vers la boîte la plus proche (jamais toujours vers la
 * métropole). Les boîtes des DOM viennent de l'emprise `bbox` de la région dans le catalogue validé (core/catalog.js), élargie d'une marge
 * qui couvre les îles proches et la mer (Marie-Galante, Les Saintes, Petite-Terre…).
 *
 * Module PUR : ni DOM, ni réseau, ni état. Contrat : {ok, error, data} ; aucune exception ne sort (erreurs loguées).
 */

/** Boîte « métropole + marges » [ouest, sud, est, nord] : identique à l'ancien recentrage unique (main.js, avant R10b). */
export const METRO_BOX = /** @type {[number, number, number, number]} */ (Object.freeze([-6, 40.5, 10.5, 52]));
/** Retrait (degrés, ~1 km) du point de recentrage vers l'intérieur de la boîte : sans lui, un arrondi de la carte pourrait replacer le centre à 1e-14° du bord, donc « dehors », et relancer le recentrage sans fin. */
const INSET_DEG = 0.01;
/** Marge (degrés) ajoutée autour de l'emprise d'un DOM : mer proche et îles dépendantes (~65 km). */
export const DOM_MARGIN_DEG = 0.6;

/**
 * @typedef {Object} Territory
 * @property {string} id            'metropole' ou id de région du catalogue (R01...)
 * @property {string} name          nom affiché (« Métropole », « Guadeloupe »)
 * @property {'metropole'|'outre-mer'} group
 * @property {[number, number, number, number]|null} bbox  emprise de la région (null pour la métropole)
 * @property {[number, number, number, number]} box        boîte de recentrage doux (emprise + marge)
 */

/** @param {any} b @returns {boolean} boîte [ouest, sud, est, nord] valide */
function validBox(b) {
  return Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === 'number' && Number.isFinite(n))
    && b[0] < b[2] && b[1] < b[3] && b[1] >= -90 && b[3] <= 90 && b[0] >= -180 && b[2] <= 180;
}

/**
 * Territoires utilisables : la métropole, puis chaque région d'outre-mer dont au moins un morceau construit est installé et dont le
 * catalogue porte une emprise valide. Une région sans emprise valide est écartée (et listée dans `skipped`), jamais fatale.
 * @param {any} cat catalogue VALIDÉ (ou null : métropole seule)
 * @param {Iterable<string>|null|undefined} installedPieces identifiants des morceaux utilisables (complet ou allégé)
 * @returns {{ok:true,error:null,data:{list:Territory[], skipped:{id:string,error:string}[]}}|{ok:false,error:string,data:null}}
 */
export function buildTerritories(cat, installedPieces) {
  try {
    /** @type {Territory[]} */
    const list = [{ id: 'metropole', name: 'Métropole', group: 'metropole', bbox: null, box: [METRO_BOX[0], METRO_BOX[1], METRO_BOX[2], METRO_BOX[3]] }];
    /** @type {{id:string,error:string}[]} */ const skipped = [];
    if (cat && Array.isArray(cat.regions) && Array.isArray(cat.pieces)) {
      const inst = new Set(installedPieces ? [...installedPieces] : []);
      for (const r of cat.regions) {
        if (!r || r.group !== 'outre-mer' || !Array.isArray(r.pieces)) continue;
        const usable = r.pieces.some((/** @type {string} */ id) => {
          const p = cat.pieces.find((/** @type {any} */ x) => x.id === id);
          return !!p && p.status === 'built' && p.base !== true && inst.has(id);
        });
        if (!usable) continue;
        if (!validBox(r.bbox)) { skipped.push({ id: String(r.id), error: 'emprise (bbox) absente ou invalide dans le catalogue' }); continue; }
        const [w, s, e, n] = r.bbox;
        list.push({
          id: r.id, name: r.name, group: 'outre-mer', bbox: [w, s, e, n],
          box: [w - DOM_MARGIN_DEG, Math.max(-90, s - DOM_MARGIN_DEG), e + DOM_MARGIN_DEG, Math.min(90, n + DOM_MARGIN_DEG)],
        });
      }
    }
    return { ok: true, error: null, data: { list, skipped } };
  } catch (e) {
    console.error('territories | buildTerritories impossible', e);
    return { ok: false, error: 'buildTerritories : ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

/**
 * Territoire dont la boîte contient le centre (le premier si plusieurs ; aucun territoire en cas de centre invalide).
 * @param {{lng:number, lat:number}} c centre de la carte
 * @param {Territory[]} list
 * @returns {string|null} id du territoire, ou null si le centre est hors de toutes les boîtes
 */
export function territoryAt(c, list) {
  try {
    if (!c || !Number.isFinite(c.lng) || !Number.isFinite(c.lat) || !Array.isArray(list)) return null;
    for (const t of list) if (c.lng >= t.box[0] && c.lng <= t.box[2] && c.lat >= t.box[1] && c.lat <= t.box[3]) return t.id;
    return null;
  } catch (e) {
    console.error('territories | territoryAt', e);
    return null;
  }
}

/**
 * Recentrage doux : si le centre est dans la boîte d'un territoire, rien à faire ; sinon le point le plus proche parmi les boîtes
 * (distance à plat corrigée par cos(latitude), suffisante pour choisir entre territoires éloignés de centaines de km).
 * @param {{lng:number, lat:number}} c centre courant
 * @param {Territory[]} list territoires utilisables (la métropole en fait toujours partie)
 * @returns {{ok:true,error:null,data:{moved:boolean, lng:number, lat:number, territory:string|null}}|{ok:false,error:string,data:null}}
 *   `territory` : territoire où le centre se trouve (moved faux) ou vers lequel il est ramené (moved vrai)
 */
export function driftTarget(c, list) {
  try {
    if (!c || !Number.isFinite(c.lng) || !Number.isFinite(c.lat)) return { ok: false, error: 'driftTarget : centre invalide', data: null };
    if (!Array.isArray(list) || list.length === 0) return { ok: false, error: 'driftTarget : aucun territoire', data: null };
    const inside = territoryAt(c, list);
    if (inside) return { ok: true, error: null, data: { moved: false, lng: c.lng, lat: c.lat, territory: inside } };
    const k = Math.cos((c.lat * Math.PI) / 180);
    let best = null, bestD = Infinity;
    for (const t of list) {
      const lng = Math.min(t.box[2] - INSET_DEG, Math.max(t.box[0] + INSET_DEG, c.lng)), lat = Math.min(t.box[3] - INSET_DEG, Math.max(t.box[1] + INSET_DEG, c.lat));
      const d = ((lng - c.lng) * k) ** 2 + (lat - c.lat) ** 2;
      if (d < bestD) { bestD = d; best = { lng, lat, territory: t.id }; }
    }
    if (!best) return { ok: false, error: 'driftTarget : aucun point retenu', data: null };
    return { ok: true, error: null, data: { moved: true, lng: best.lng, lat: best.lat, territory: best.territory } };
  } catch (e) {
    console.error('territories | driftTarget impossible', e);
    return { ok: false, error: 'driftTarget : ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

/**
 * Boîtes de recentrage temporaires autour des itinéraires AFFICHÉS : la carte peut alors aller sur un tracé hors de tout territoire
 * installé. Marge : au moins celle d'un DOM, et la demi-étendue du tracé (le centre de la carte est décalé sous la feuille du bas).
 * @param {number[][]} exts emprises [ouest, sud, est, nord] ; une emprise invalide est ignorée
 * @returns {Territory[]}
 */
export function routeBoxes(exts) {
  try {
    return (Array.isArray(exts) ? exts : []).filter((x) => {
      const ok = validBox(x);
      if (!ok) console.error('territories | emprise d\'itinéraire invalide ignorée | ext=%s', JSON.stringify(x));
      return ok;
    }).map(([w, s, e, n]) => {
      const m = Math.max(DOM_MARGIN_DEG, Math.max(e - w, n - s) / 2);
      return { id: 'itineraire', name: 'Itinéraire', group: /** @type {'outre-mer'} */ ('outre-mer'), bbox: null,
        box: /** @type {[number, number, number, number]} */ ([w - m, Math.max(-90, s - m), e + m, Math.min(90, n + m)]) };
    });
  } catch (e) { console.error('territories | routeBoxes impossible', e); return []; }
}

/**
 * Région d'outre-mer NON installée où tombe le milieu d'une emprise (donc sans fond de carte), sinon null.
 * @param {any} cat catalogue validé (ou null) @param {Territory[]|null|undefined} installed territoires utilisables
 * @param {number[]} ext emprise [ouest, sud, est, nord]
 * @returns {string|null} nom de la région
 */
export function missingRegionName(cat, installed, ext) {
  try {
    if (!cat || !Array.isArray(cat.regions)) return null;
    if (!validBox(ext)) { console.error('territories | emprise d\'itinéraire invalide, région non cherchée | ext=%s', JSON.stringify(ext)); return null; }
    const lng = (ext[0] + ext[2]) / 2, lat = (ext[1] + ext[3]) / 2, m = DOM_MARGIN_DEG;
    const r = cat.regions.find((/** @type {any} */ x) => x && x.group === 'outre-mer' && validBox(x.bbox)
      && lng >= x.bbox[0] - m && lng <= x.bbox[2] + m && lat >= x.bbox[1] - m && lat <= x.bbox[3] + m);
    return r && !(installed || []).some((t) => t.id === r.id) ? String(r.name) : null;
  } catch (e) { console.error('territories | missingRegionName impossible', e); return null; }
}
