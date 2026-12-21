// @ts-check
/**
 * recompute.js — recalcul complet de la découverte (étape 25), côté interface.
 *
 * Quand : correction du mode d'une sortie (forcer humain / véhicule / auto), changement de la clé de grille (config modifiée :
 * `needsRecompute`), réimport d'une sauvegarde (étape 26). Les plans sont reconstruits de zéro à partir de TOUTES les
 * géométries conservées (recompute-worker.js), puis enregistrés avec les éventuelles sorties modifiées/ajoutées en UNE
 * transaction (`Store.replaceAll`) ; les plans en mémoire ne sont modifiés qu'après cet enregistrement réussi.
 *
 * Lot 3 : si le réglage `photosAsTraces` est actif, les « sorties photo » dérivées (core/photo-trace.js, jamais stockées) sont rastérisées avec les
 * sorties ; l'état photo des plans {on, sig} est enregistré dans la MÊME transaction (`replaceAll`). Réglage coupé : comportement d'avant.
 *
 * Contrat : ne lève jamais ; {ok, error, data}. En cas d'échec, base ET mémoire sont inchangées.
 */
import { planeCount as count, replaceChunks } from '../core/world.js';
import { loadPhotoInput } from './photo-service.js';

/** @typedef {{explored:import('../core/world.js').AnyPlane, glimpse:import('../core/world.js').AnyPlane}} Planes */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }

/**
 * @typedef {Object} RecomputeOpts
 * @property {any} store                    Store ouvert
 * @property {Planes} planes                plans vivants (modifiés en place en cas de succès)
 * @property {any} cfg                      Config validée
 * @property {any[]} [changed]              sorties COMPLÈTES modifiées à enregistrer (ex. nouveau modeOverride)
 * @property {any[]} [added]                sorties COMPLÈTES nouvelles (réimport)
 * @property {{id:string,fp:any}[]} [fingerprints]  empreintes des sorties ajoutées
 * @property {boolean} [setGridKey]         enregistrer la clé de grille courante (recalcul dû à un changement de configuration)
 * @property {(done:number,total:number)=>void} [onProgress]
 * @property {{cancel:(()=>void)|null}} [cancelRef] rempli avec une fonction qui interrompt le recalcul
 */

/**
 * Recalcule toute la découverte.
 * @param {RecomputeOpts} o
 * @returns {Promise<{ok:true,error:null,data:{total:number, ms:number, errors:{id:string,error:string}[], before:{explored:number,glimpse:number}, after:{explored:number,glimpse:number}}}|{ok:false,error:string,data:null}>}
 */
export async function recomputeAll(o) {
  /** @type {Worker|null} */
  let worker = null;
  try {
    const { store, planes, cfg } = o;
    if (!store) return bad('stockage local indisponible');
    const l = await store.listSorties({ withTrack: true });
    if (!l.ok) return bad('lecture des sorties impossible : ' + l.error);
    /** @type {Map<string, any>} */
    const byId = new Map();
    for (const s of l.data) byId.set(s.id, s);
    for (const s of o.changed ?? []) byId.set(s.id, s);
    for (const s of o.added ?? []) byId.set(s.id, s);
    const all = [...byId.values()];
    const input = all.map((s) => ({ id: s.id, track: s.track, modeOverride: s.modeOverride ?? null, activityTypeRaw: s.activityTypeRaw ?? null }));
    // Photos comptées comme des traces (si le réglage est actif) : pseudo-sorties dérivées, rastérisées par le Worker comme les sorties.
    const ph = await loadPhotoInput(store, cfg);
    if (!ph.ok) return bad('lecture des photos impossible : ' + ph.error); // ne jamais enregistrer des plans « avec photos » sans les avoir comptées
    for (const s of ph.data.sorties) input.push({ id: s.id, track: s.track, modeOverride: null, activityTypeRaw: null, pseudoPhoto: true, radiusM: s.radiusM });

    const before = { explored: count(planes.explored), glimpse: count(planes.glimpse) };
    const res = await new Promise((resolve) => {
      try {
        worker = new Worker(new URL('./recompute-worker.js', import.meta.url), { type: 'module' });
      } catch (e) { resolve({ fatal: 'module de recalcul indisponible : ' + (e instanceof Error ? e.message : String(e)) }); return; }
      const w = worker;
      if (o.cancelRef) o.cancelRef.cancel = () => resolve({ fatal: 'Recalcul interrompu.' });
      w.onerror = (ev) => { console.error('recompute | erreur du worker', ev.message || ev); resolve({ fatal: 'le module de recalcul s\'est arrêté : ' + (ev.message || 'erreur inconnue') }); };
      w.onmessageerror = () => resolve({ fatal: 'message illisible reçu du module de recalcul' });
      w.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'progress') { try { if (o.onProgress) o.onProgress(m.done, m.total); } catch (e) { console.error('recompute | rappel de progression', e); } }
        else if (m.type === 'done') resolve(m);
        else if (m.type === 'fatal') resolve({ fatal: m.error });
      };
      try { w.postMessage({ type: 'start', cfg, sorties: input }); } catch (e) { resolve({ fatal: 'envoi au module de recalcul impossible : ' + (e instanceof Error ? e.message : String(e)) }); }
    });
    try { /** @type {any} */ (worker)?.terminate(); } catch (e) { console.debug('recompute | arrêt du worker (déjà arrêté) | ' + (e instanceof Error ? e.message : String(e))); }
    worker = null;
    if (o.cancelRef) o.cancelRef.cancel = null;
    if (res.fatal) return bad(res.fatal);

    // Fusion exploré / aperçu par numéro de bloc.
    const bpc = planes.explored.bytesPerChunk;
    /** @type {Map<number,{key:number,explored:Uint8Array,glimpse:Uint8Array}>} */
    const m = new Map();
    for (const c of res.explored) m.set(c.key, { key: c.key, explored: c.bits, glimpse: new Uint8Array(bpc) });
    for (const c of res.glimpse) { const e = m.get(c.key); if (e) e.glimpse = c.bits; else m.set(c.key, { key: c.key, explored: new Uint8Array(bpc), glimpse: c.bits }); }
    const chunks = [...m.values()];

    const fps = o.fingerprints ?? [];
    const put = [...(o.changed ?? []), ...(o.added ?? [])];
    const sv = await store.replaceAll({ putSorties: put, putFingerprints: fps, chunks, setGridKey: !!o.setGridKey, // Sans aucune photo, « réglage actif » et « réglage coupé » donnent les mêmes plans : état normalisé (off, '') pour éviter un recalcul inutile.
      photoPlanes: ph.data.on && ph.data.nPhotos > 0 ? { on: true, sig: ph.data.signature } : { on: false, sig: '' } });
    if (!sv.ok) return bad('enregistrement du recalcul impossible : ' + sv.error);

    // Base à jour : on applique en place aux plans vivants (le brouillard lit ces mêmes tableaux).
    // Plans denses ou creux : remplacés en place (le brouillard garde la même référence).
    replaceChunks(planes.explored, chunks.map((c) => ({ key: c.key, bits: c.explored })));
    replaceChunks(planes.glimpse, chunks.map((c) => ({ key: c.key, bits: c.glimpse })));
    const after = { explored: count(planes.explored), glimpse: count(planes.glimpse) };
    return { ok: true, error: null, data: { total: res.total, ms: res.ms, errors: res.errors ?? [], before, after } };
  } catch (e) {
    console.error('recompute | recalcul impossible', e);
    try { if (worker) /** @type {Worker} */ (worker).terminate(); } catch (e2) { console.debug('recompute | arrêt du worker (déjà arrêté) | ' + (e2 instanceof Error ? e2.message : String(e2))); }
    return bad('recalcul impossible : ' + (e instanceof Error ? e.message : String(e)));
  }
}
