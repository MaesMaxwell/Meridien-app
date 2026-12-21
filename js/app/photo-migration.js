// @ts-check
/**
 * photo-migration.js — écran d'information « tes photos vont compter comme des traces » (Lot 3, partie A.7 ; docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md).
 *
 * Aucun effet avant la réponse du joueur : l'écran affiche d'abord l'effet ESTIMÉ (rejeu à blanc dans le Worker de progression, sans aucune écriture :
 * cases dévoilées, XP, niveau avant / après, lieux et communes de plus), puis propose
 *   « Appliquer »  : réglage `photosAsTraces` = true puis recalcul complet des plans par le flux existant (`syncPhotoPlanes` / `runRecomputeFlow`) ;
 *   « Plus tard »  : réglage = false, `photosPromptDeferred` = true, AUCUNE écriture de plans ; le rappel revient à l'ouverture de l'écran Souvenirs.
 * Le réglage reste réversible (Profil › Données). Texte par textContent (écran `busy`). Aucune exception ne sort.
 */
import { setPhotoMode, syncPhotoPlanes } from './photo-service.js';
import { fmtInt, gainText } from './format.js';

// gainText (phrase d'effet estimé) vit dans format.js : l'écran Souvenirs l'utilise sans importer ce module (isolation de l'interface).
export { gainText };

/**
 * @typedef {Object} MigrationCtx
 * @property {any} store
 * @property {any} cfg
 * @property {any} planes
 * @property {import('./busy.js').BusyApi} busy
 * @property {{estimatePhotoGain:(o:{basePhotos:any[], addPhotos:any[]})=>Promise<any>}|null} progressService
 * @property {any[]} photos        toutes les photos enregistrées (points `prov:'photo'`)
 * @property {()=>void|Promise<void>} onApplied  après un recalcul réussi (vues à rafraîchir)
 * @property {()=>void|Promise<void>} [onChanged] après « Plus tard » (état des réglages à relire)
 */

/**
 * Montre l'écran d'information et attend le choix du joueur.
 * @param {MigrationCtx} c
 * @returns {Promise<{ok:true,error:null,data:{choice:'apply'|'later'|'failed'}}|{ok:false,error:string,data:null}>}
 */
export async function offerPhotoMigration(c) {
  try {
    const { busy, store } = c;
    if (busy.isOpen()) return { ok: false, error: 'un autre écran d\'attente est ouvert', data: null };
    const n = c.photos.length;
    busy.show({ title: 'Photos géolocalisées', text: 'Calcul de l\'effet sur ta progression (rien n\'est modifié)…' });
    /** @type {string} */
    let text;
    const est = c.progressService ? await c.progressService.estimatePhotoGain({ basePhotos: [], addPhotos: c.photos }) : { ok: false, error: 'calcul indisponible (données de zones pas chargées)' };
    if (est.ok) text = `Tes ${fmtInt(n)} photo${n > 1 ? 's' : ''} vont maintenant compter comme des traces : ${gainText(est.data.gain)}.\nLes lieux ajoutés à la main restent en sépia et sans effet.\nTu peux revenir en arrière à tout moment (Profil › Données).`;
    else {
      console.error('photo-migration | estimation impossible | %s', est.error);
      text = `Tes ${fmtInt(n)} photo${n > 1 ? 's' : ''} peuvent compter comme des traces (cases dévoilées, XP, lieux). L'estimation n'a pas pu être calculée (${est.error}).\nTu peux revenir en arrière à tout moment (Profil › Données).`;
    }
    return await new Promise((resolve) => {
      busy.choice({
        title: 'Compter mes photos comme des traces ?', text,
        primary: {
          label: 'Appliquer',
          run: () => {
            void (async () => {
              try {
                const w = await setPhotoMode(store, true);
                if (!w.ok) { busy.error({ title: 'Réglage non enregistré', text: w.error, action: null }); resolve({ ok: true, error: null, data: { choice: 'failed' } }); return; }
                const r = await syncPhotoPlanes({ busy, store, cfg: c.cfg, planes: c.planes, onSuccess: c.onApplied });
                if (!r.ok) {
                  // Recalcul impossible : le réglage est remis (les plans n'ont pas changé), jamais d'état à moitié appliqué.
                  console.error('photo-migration | recalcul impossible | %s', r.error);
                  await setPhotoMode(store, false, { deferred: true });
                  resolve({ ok: true, error: null, data: { choice: 'failed' } });
                  return;
                }
                resolve({ ok: true, error: null, data: { choice: 'apply' } });
              } catch (e) { console.error('photo-migration | application', e); resolve({ ok: true, error: null, data: { choice: 'failed' } }); }
            })();
          },
        },
        secondary: {
          label: 'Plus tard',
          run: () => {
            void (async () => {
              try {
                busy.hide();
                const w = await setPhotoMode(store, false, { deferred: true }); // 0 écriture de plans ; le rappel revient dans l'écran Souvenirs
                if (!w.ok) console.error('photo-migration | report non enregistré | %s', w.error);
                if (c.onChanged) await c.onChanged();
              } catch (e) { console.error('photo-migration | report', e); }
              resolve({ ok: true, error: null, data: { choice: 'later' } });
            })();
          },
        },
      });
    });
  } catch (e) {
    console.error('photo-migration | écran impossible', e);
    try { c.busy.hide(); } catch (e2) { console.error('photo-migration | fermeture de l\'écran', e2); }
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
