// @ts-check
/**
 * halo-service.js — couche « service » de la vue d'explorateur (halo, AFFICHAGE SEUL ; docs/SPEC_EVOLUTIONS_POC2.md §C.2 B2).
 * Seule à parler à la base et au Worker pour le halo ; l'interface ne touche jamais directement la base.
 *
 * Le plan halo est une donnée DÉRIVÉE des sorties : delta « rayon affiché moins rayon de base » (core/halo.js). Il est mis en cache
 * dans la clé `halo` du magasin `meta` (aucun changement de SCHEMA_VERSION) ; la clé de cache est le SHA-256 de : format du cache,
 * clé de grille (qui contient déjà le rayon de découverte, l'aperçu et les règles de trou), rayon AFFICHÉ, et la liste triée
 * `id:modeOverride` des sorties. Clé identique => aucun calcul ; sinon calcul dans `halo-worker.js` (repli : fil courant), puis
 * écriture du cache (sauf s'il dépasse MAX_CACHED_BLOCKS : alors recalculé à chaque démarrage, sans gravité).
 *
 * Déclencheurs d'un nouvel appel (par l'interface) : passage de palier, import, correction de mode, sortie en direct terminée.
 * Jamais d'exception : {ok, error, data}. Un échec du halo ne doit JAMAIS empêcher d'afficher la carte : l'appelant l'ignore
 * (rendu de base) et le journalise.
 */
import { contentHash } from '../core/dedup.js';
import { configGridKey } from '../core/config.js';
import { gridForConfig } from '../core/grid-bands.js';
import { planeFromChunks, planeCount } from '../core/world.js';
import { haloTier, displayRadiusM, computeHalo } from '../core/halo.js';
import { loadPhotoInput } from './photo-service.js';

/** Version du FORMAT du cache halo : à incrémenter si la forme de `meta.halo` change. */
const HALO_FORMAT = 1;
/** Au-delà de ce nombre de blocs (512 octets chacun, ~10 Mo), le halo n'est pas mis en cache. */
export const MAX_CACHED_BLOCKS = 20000;

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Clé de cache du halo.
 * @param {{gridKey:string, radiusM:number, sorties:[string, string|null][], ski?:any, photos?:string}} parts
 * @returns {Promise<{ok:true,error:null,data:string}|{ok:false,error:string,data:null}>}
 */
export async function haloCacheKey(parts) {
  try {
    const sorties = parts.sorties.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const text = JSON.stringify({ f: HALO_FORMAT, g: parts.gridKey, r: parts.radiusM, s: sorties, sk: parts.ski, ph: parts.photos || undefined });
    return await contentHash(new TextEncoder().encode(text));
  } catch (e) { return bad('haloCacheKey: ' + msg(e)); }
}

/**
 * @typedef {{postMessage:(m:any, t?:any[])=>void, terminate:()=>void, onmessage:any, onerror:any}} WorkerLike
 */

/** @returns {WorkerLike|null} Worker du halo, ou null si les Workers sont indisponibles */
export function defaultCreateWorker() {
  if (typeof Worker === 'undefined') return null;
  return /** @type {any} */ (new Worker(new URL('./halo-worker.js', import.meta.url), { type: 'module' }));
}

/**
 * Calcule les blocs du halo : Worker d'abord, fil courant en repli.
 * @param {any} grid @param {any[]} sorties @param {any} cfg @param {number} radiusM @param {(()=>WorkerLike|null)=} createWorker
 * @returns {Promise<{ok:true,error:null,data:{chunks:{key:number,bits:Uint8Array}[], cells:number, baseCells:number, errors:any[]}}|{ok:false,error:string,data:null}>}
 */
async function computeChunks(grid, sorties, cfg, radiusM, createWorker) {
  /** @type {WorkerLike|null} */
  let w = null;
  try { w = (createWorker ?? defaultCreateWorker)(); } catch (e) { console.error('halo-service | Worker indisponible, calcul dans le fil courant', e); w = null; }
  if (w) {
    const worker = w;
    /** @type {any} */
    const via = await new Promise((resolve) => {
      worker.onmessage = (ev) => {
        const m = ev.data;
        if (!m) return;
        if (m.type === 'done') resolve({ ok: true, error: null, data: { chunks: m.chunks, cells: m.cells, baseCells: m.baseCells, errors: m.errors ?? [] } });
        else if (m.type === 'fatal') resolve(bad(m.error));
      };
      worker.onerror = (ev) => { console.error('halo-service | erreur du Worker du halo | %s', ev && ev.message); resolve(bad('erreur du Worker du halo')); };
      try { worker.postMessage({ type: 'start', cfg, radiusM, sorties }); } catch (e) { resolve(bad('envoi au Worker du halo impossible : ' + msg(e))); }
    });
    try { worker.terminate(); } catch (e) { console.error('halo-service | arrêt du Worker du halo impossible (déjà arrêté ?)', e); }
    if (via.ok) return via;
    console.error('halo-service | Worker du halo en échec, calcul dans le fil courant | %s', via.error);
  }
  const r = computeHalo(grid, sorties, cfg, radiusM);
  if (!r.ok) return r;
  return { ok: true, error: null, data: { chunks: r.data.chunks, cells: r.data.cells, baseCells: r.data.baseCells, errors: r.data.errors } };
}

/**
 * Plan halo à jour pour le niveau ACTUEL.
 * Sans palier atteint (élargissement 0 %) : `plane:null`, rien n'est calculé ni écrit. Le halo n'entre dans AUCUN calcul de %,
 * d'XP, de lieux ou de maîtrise : l'appelant ne l'utilise que pour le rendu du brouillard.
 * @param {any} store Store ouvert (ou null : erreur)
 * @param {{cfg:any, level:number, createWorker?:(()=>WorkerLike|null)}} o
 * @returns {Promise<{ok:true,error:null,data:{plane:import('../core/world.js').AnyPlane|null, pct:number, tierLevel:number|null, next:{level:number,pct:number}|null, radiusM:number, key:string, fromCache:boolean, cells:number, ms:number}}|{ok:false,error:string,data:null}>}
 */
export async function ensureHalo(store, o) {
  try {
    const t0 = performance.now();
    if (!store) return bad('ensureHalo: base indisponible');
    const tier = haloTier(o.level, o.cfg);
    const radiusM = displayRadiusM(o.level, o.cfg);
    const none = { plane: null, pct: tier.pct, tierLevel: tier.level, next: tier.next, radiusM, key: '', fromCache: false, cells: 0, ms: 0 };
    if (!(tier.pct > 0)) return { ok: true, error: null, data: { ...none, ms: performance.now() - t0 } };
    const g = gridForConfig(o.cfg);
    if (!g.ok) return bad('grille invalide : ' + g.error);
    const l = await store.listSorties({ withTrack: true });
    if (!l.ok) return bad('lecture des sorties impossible : ' + l.error);
    /** @type {any[]} */
    const sorties = l.data;
    const ph = await loadPhotoInput(store, o.cfg); // Lot 3 : photos comptées comme des traces => élargies comme des traces (vide si le réglage est coupé)
    if (!ph.ok) return bad('lecture des photos impossible : ' + ph.error);
    const k = await haloCacheKey({ gridKey: configGridKey(o.cfg), radiusM, sorties: sorties.map((s) => [s.id, s.modeOverride ?? null]), ski: o.cfg.ski, photos: ph.data.on && ph.data.nPhotos > 0 ? ph.data.signature : undefined });
    if (!k.ok) return bad(k.error);
    const cached = await store.getHalo();
    if (cached.ok && cached.data && cached.data.key === k.data) {
      const p = planeFromChunks(g.data, cached.data.chunks);
      if (p.ok) return { ok: true, error: null, data: { ...none, plane: p.data, key: k.data, fromCache: true, cells: planeCount(p.data), ms: performance.now() - t0 } };
      console.error('halo-service | cache du halo illisible, recalcul | %s', p.error);
    } else if (!cached.ok) {
      console.error('halo-service | lecture du cache du halo impossible, recalcul | %s', cached.error);
    }
    const input = sorties.map((s) => ({ id: s.id, track: s.track, modeOverride: s.modeOverride ?? null, activityTypeRaw: s.activityTypeRaw ?? null }));
    for (const s of ph.data.sorties) input.push({ id: s.id, track: s.track, modeOverride: null, activityTypeRaw: null, pseudoPhoto: true, radiusM: s.radiusM });
    const c = await computeChunks(g.data, input, o.cfg, radiusM, o.createWorker);
    if (!c.ok) return bad('calcul du halo impossible : ' + c.error);
    const p = planeFromChunks(g.data, c.data.chunks);
    if (!p.ok) return bad('plan halo invalide : ' + p.error);
    if (c.data.chunks.length <= MAX_CACHED_BLOCKS) {
      const w = await store.setHalo({ key: k.data, chunks: c.data.chunks, radiusM, cells: c.data.cells });
      if (!w.ok) console.error('halo-service | cache du halo non enregistré (sans gravité : recalculable) | %s', w.error);
    }
    return { ok: true, error: null, data: { ...none, plane: p.data, key: k.data, fromCache: false, cells: c.data.cells, ms: performance.now() - t0 } };
  } catch (e) {
    console.error('halo-service | halo impossible', e);
    return bad('halo impossible : ' + msg(e));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Réglages locaux de la vue d'explorateur (clés du magasin `settings`, comme `souvenirsShowOnMap`).
// ---------------------------------------------------------------------------------------------------------------------

/** Interrupteur « Vue d'explorateur » : seule la valeur booléenne `false` l'éteint (absent = allumé). */
export const SETTING_ON = 'explorerViewOn';
/** Dernier palier (en % d'élargissement) déjà annoncé par un toast : évite d'annoncer le même palier à chaque lancement. */
export const SETTING_TIER_SEEN = 'explorerViewTierSeen';

/**
 * Lit les réglages de la vue d'explorateur.
 * @param {any} store @returns {Promise<{ok:true,error:null,data:{on:boolean, tierSeen:number|null}}|{ok:false,error:string,data:null}>}
 */
export async function getExplorerPrefs(store) {
  try {
    if (!store) return { ok: true, error: null, data: { on: true, tierSeen: null } };
    const s = await store.getSettings();
    if (!s.ok) return bad(s.error);
    const t = s.data[SETTING_TIER_SEEN];
    return { ok: true, error: null, data: { on: s.data[SETTING_ON] !== false, tierSeen: typeof t === 'number' && Number.isFinite(t) ? t : null } };
  } catch (e) {
    console.error('halo-service | lecture des réglages impossible', e);
    return bad('lecture des réglages impossible : ' + msg(e));
  }
}

/**
 * Écrit UN réglage (les autres réglages, dont les seuils de véhicule, sont conservés).
 * @param {any} store @param {string} key @param {any} value undefined = supprimer la clé
 * @returns {Promise<{ok:true,error:null,data:null}|{ok:false,error:string,data:null}>}
 */
async function writeSetting(store, key, value) {
  try {
    if (!store) return bad('base indisponible');
    const cur = await store.getSettings();
    if (!cur.ok) return bad(cur.error);
    const next = { ...cur.data };
    if (value === undefined) delete next[key]; else next[key] = value;
    const w = await store.setSettings(next);
    return w.ok ? { ok: true, error: null, data: null } : bad(w.error);
  } catch (e) {
    console.error('halo-service | écriture du réglage impossible | key=%s', key, e);
    return bad('enregistrement du réglage impossible : ' + msg(e));
  }
}

/** Allume / éteint la vue d'explorateur (éteinte : rendu exact d'avant le Lot 2). @param {any} store @param {boolean} on */
export function setExplorerViewOn(store, on) { return writeSetting(store, SETTING_ON, on === false ? false : undefined); }

/** Mémorise le palier déjà annoncé. @param {any} store @param {number} pct */
export function setTierSeen(store, pct) { return writeSetting(store, SETTING_TIER_SEEN, pct); }

/** Dernière portée (m) des « ? » déjà annoncée par un toast (bonus de repérage) : pas de 2e annonce du même palier. */
export const SETTING_HINT_SEEN = 'explorerHintSeenM';

/**
 * Lit la dernière portée des « ? » annoncée. @param {any} store
 * @returns {Promise<{ok:true,error:null,data:number|null}|{ok:false,error:string,data:null}>} null : jamais enregistrée
 */
export async function getHintSeen(store) {
  try {
    if (!store) return { ok: true, error: null, data: null };
    const s = await store.getSettings();
    if (!s.ok) return bad(s.error);
    const t = s.data[SETTING_HINT_SEEN];
    return { ok: true, error: null, data: typeof t === 'number' && Number.isFinite(t) ? t : null };
  } catch (e) {
    console.error('halo-service | lecture de la portée annoncée impossible', e);
    return bad('lecture de la portée annoncée impossible : ' + msg(e));
  }
}

/** Mémorise la portée des « ? » annoncée. @param {any} store @param {number} m */
export function setHintSeen(store, m) { return writeSetting(store, SETTING_HINT_SEEN, m); }
