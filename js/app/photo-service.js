// @ts-check
/**
 * photo-service.js — couche SERVICE des photos comptées comme des traces (Lot 3, partie A ; docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md §A.7).
 *
 * Seul module de la couche application qui transforme les photos (magasin `souvenirs`) en « sorties photo » dérivées (core/photo-trace.js) pour
 * le recalcul des plans, le rejeu d'XP et le halo. Rien n'est jamais stocké : les pseudo-sorties sont recalculées à la demande.
 *
 * Réglages locaux (magasin `settings`, voyagent dans la sauvegarde v2) :
 *   `photosAsTraces`       true = les photos comptent comme des traces ; false = comportement d'avant (sépia, sans effet) ; absent = pas encore décidé
 *   `photosPromptDeferred` true = le joueur a répondu « Plus tard » à l'écran d'information (le rappel revient à l'ouverture de l'écran Souvenirs)
 * État des plans (clé `photoPlanes` de `meta`) : {on, sig} = les blocs enregistrés ont-ils été calculés avec les photos, et lesquelles. À chaque
 * lancement `syncPhotoPlanes` compare cet état à l'état voulu et, s'ils diffèrent, relance le recalcul complet existant (runRecomputeFlow) : un
 * import, une suppression, un réimport ou un basculement du réglage sont tous traités par ce seul mécanisme (jamais un plan « soustrait »).
 *
 * Contrat : aucune fonction ne lève ; {ok, error, data}.
 */
import { photoPoints, photoSorties, photoSignature } from '../core/photo-trace.js';
import { runRecomputeFlow } from './recompute-flow.js';

/** Réglage : les photos comptent comme des traces. */
export const PHOTOS_SETTING = 'photosAsTraces';
/** Réglage : l'écran d'information a été reporté (« Plus tard »). */
export const PHOTOS_DEFERRED_SETTING = 'photosPromptDeferred';

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Lit le réglage.
 * @param {any} store
 * @returns {Promise<{ok:true,error:null,data:{on:boolean|null, deferred:boolean}}|{ok:false,error:string,data:null}>} on = null : pas encore décidé
 */
export async function getPhotoMode(store) {
  try {
    if (!store || typeof store.getSettings !== 'function') return { ok: true, error: null, data: { on: false, deferred: false } };
    const s = await store.getSettings();
    if (!s.ok) return bad(s.error);
    const v = s.data ? s.data[PHOTOS_SETTING] : undefined;
    return { ok: true, error: null, data: { on: typeof v === 'boolean' ? v : null, deferred: !!(s.data && s.data[PHOTOS_DEFERRED_SETTING] === true) } };
  } catch (e) {
    console.error('photo-service | lecture du réglage', e);
    return bad('lecture du réglage impossible : ' + msg(e));
  }
}

/**
 * Écrit le réglage (les autres réglages sont conservés). N'agit PAS sur les plans : l'appelant lance `syncPhotoPlanes` ensuite.
 * @param {any} store @param {boolean} on @param {{deferred?:boolean}} [o] deferred : « Plus tard » (on doit alors être false)
 * @returns {Promise<{ok:true,error:null,data:boolean}|{ok:false,error:string,data:null}>}
 */
export async function setPhotoMode(store, on, o = {}) {
  try {
    if (!store) return bad('setPhotoMode: base indisponible');
    const cur = await store.getSettings();
    if (!cur.ok) return bad(cur.error);
    const next = { ...cur.data, [PHOTOS_SETTING]: on === true };
    if (o.deferred === true) next[PHOTOS_DEFERRED_SETTING] = true; else delete next[PHOTOS_DEFERRED_SETTING];
    const w = await store.setSettings(next);
    if (!w.ok) return bad(w.error);
    return { ok: true, error: null, data: on === true };
  } catch (e) {
    console.error('photo-service | écriture du réglage', e);
    return bad('enregistrement du réglage impossible : ' + msg(e));
  }
}

/**
 * Entrée « photos » d'un calcul (recalcul des plans, rejeu, halo) : réglage coupé => rien (comportement d'avant, octet pour octet).
 * @param {any} store @param {any} cfg
 * @returns {Promise<{ok:true,error:null,data:{on:boolean, sorties:any[], points:any[], nPhotos:number, signature:string}}|{ok:false,error:string,data:null}>}
 *   `signature` : SHA-256 de core/photo-trace.js (vide si le réglage est coupé)
 */
export async function loadPhotoInput(store, cfg) {
  try {
    const off = { ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data: { on: false, sorties: /** @type {any[]} */ ([]), points: /** @type {any[]} */ ([]), nPhotos: 0, signature: '' } };
    if (!store || typeof store.getSettings !== 'function' || typeof store.listSouvenirs !== 'function') return off;
    const m = await getPhotoMode(store);
    if (!m.ok) return bad(m.error);
    if (m.data.on !== true) return off;
    const ls = await store.listSouvenirs();
    if (!ls.ok) return bad('lecture des photos impossible : ' + ls.error);
    const sig = await photoSignature(ls.data, cfg);
    if (!sig.ok) return bad(sig.error);
    const photos = photoPoints(ls.data);
    return { ok: true, error: null, data: { on: true, sorties: photoSorties(ls.data, cfg), points: photos, nPhotos: photos.length, signature: sig.data } };
  } catch (e) {
    console.error('photo-service | entrée photos', e);
    return bad('entrée des photos impossible : ' + msg(e));
  }
}

/**
 * Compte les photos enregistrées (sans rien calculer).
 * @param {any} store
 * @returns {Promise<{ok:true,error:null,data:number}|{ok:false,error:string,data:null}>}
 */
export async function countPhotos(store) {
  try {
    if (!store || typeof store.listSouvenirs !== 'function') return { ok: true, error: null, data: 0 };
    const ls = await store.listSouvenirs();
    if (!ls.ok) return bad(ls.error);
    return { ok: true, error: null, data: photoPoints(ls.data).length };
  } catch (e) {
    console.error('photo-service | comptage des photos', e);
    return bad('comptage des photos impossible : ' + msg(e));
  }
}

/**
 * Remet les plans de découverte en phase avec le réglage et les photos présentes (voir l'en-tête). Appelée au lancement, après un import
 * de photos, une suppression, un réimport et un changement du réglage.
 *  - réglage non décidé et aucune photo : posé à `true` en silence ;
 *  - réglage non décidé et des photos : `{action:'ask'}` (l'appelant montre l'écran d'information AVANT tout effet) ;
 *  - état des plans identique à l'état voulu : rien ; différent : recalcul complet (écran d'attente, écriture atomique, « Réessayer »).
 * @param {{store:any, cfg:any, planes:any, busy:any, onSuccess?:()=>void|Promise<void>, title?:string, text?:string}} o
 * @returns {Promise<{ok:true,error:null,data:{action:'none'|'saved'|'recomputed'|'ask', nPhotos:number}}|{ok:false,error:string,data:null}>}
 */
export async function syncPhotoPlanes(o) {
  try {
    const { store, cfg } = o;
    if (!store || typeof store.getPhotoPlanes !== 'function') return { ok: true, error: null, data: { action: 'none', nPhotos: 0 } };
    const m = await getPhotoMode(store);
    if (!m.ok) return bad(m.error);
    let on = m.data.on;
    if (on === null) {
      const c = await countPhotos(store);
      if (!c.ok) return bad(c.error);
      if (c.data > 0) return { ok: true, error: null, data: { action: 'ask', nPhotos: c.data } };
      const w = await setPhotoMode(store, true);
      if (!w.ok) return bad(w.error);
      on = true;
    }
    const want = await loadPhotoInput(store, cfg);
    if (!want.ok) return bad(want.error);
    // Sans photo, actif ou coupé donnent les mêmes plans : état normalisé (off, '') — même règle que recompute.js.
    const desired = want.data.on && want.data.nPhotos > 0 ? { on: true, sig: want.data.signature } : { on: false, sig: '' };
    const cur = await store.getPhotoPlanes();
    if (!cur.ok) return bad(cur.error);
    const stored = cur.data && typeof cur.data.on === 'boolean' ? cur.data : { on: false, sig: '' };
    if (stored.on === desired.on && stored.sig === desired.sig) return { ok: true, error: null, data: { action: 'none', nPhotos: want.data.nPhotos } };
    // Aucune photo ne change les plans (ni avant ni après) : on note seulement l'état, sans recalcul.
    if (want.data.nPhotos === 0 && !stored.on || (!desired.on && !stored.on)) {
      const w = await store.setPhotoPlanes(desired);
      if (!w.ok) return bad(w.error);
      return { ok: true, error: null, data: { action: 'saved', nPhotos: want.data.nPhotos } };
    }
    const r = await runRecomputeFlow({
      busy: o.busy, store, planes: o.planes, cfg,
      title: o.title ?? (desired.on ? 'Photos : mise à jour du brouillard' : 'Photos : retour au brouillard des traces'),
      text: o.text ?? (desired.on
        ? 'Tes photos sont comptées comme des traces : reconstruction du brouillard à partir des traces et des photos…'
        : 'Les photos ne comptent plus comme des traces : reconstruction du brouillard à partir des traces conservées…'),
      onSuccess: o.onSuccess,
    });
    if (!r.ok) return bad(r.error); // l'état des plans n'a pas changé : nouvel essai au prochain lancement
    return { ok: true, error: null, data: { action: 'recomputed', nPhotos: want.data.nPhotos } };
  } catch (e) {
    console.error('photo-service | synchronisation des plans', e);
    return bad('synchronisation des photos impossible : ' + msg(e));
  }
}
