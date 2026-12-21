// @ts-check
/**
 * recompute-flow.js — enchaîne un recalcul complet (recompute.js) avec l'écran d'attente (busy.js).
 * Utilisé par la correction du mode d'une sortie, le recalcul après changement de configuration et le réimport d'une
 * sauvegarde. Ne lève jamais ; en cas d'échec : message clair avec « Réessayer » et « Fermer », base et mémoire inchangées.
 */
import { recomputeAll } from './recompute.js';

/**
 * `onSuccess` est appelé à la fin d'un recalcul réussi, y compris après un « Réessayer » (c'est lui qui met à jour l'interface).
 * @typedef {import('./recompute.js').RecomputeOpts & {busy:import('./busy.js').BusyApi, title:string, text?:string, retryable?:boolean, onSuccess?:(r:any)=>void|Promise<void>}} FlowOpts
 */

/**
 * @param {FlowOpts} o
 * @returns {Promise<Awaited<ReturnType<typeof recomputeAll>>>}
 */
export async function runRecomputeFlow(o) {
  const { busy, title, text, retryable = true, onSuccess, ...rest } = o;
  const cancelRef = { cancel: /** @type {(()=>void)|null} */ (null) };
  busy.show({ title, text: text ?? 'Reconstruction du brouillard à partir des traces conservées…', onCancel: () => { if (cancelRef.cancel) cancelRef.cancel(); } });
  const r = await recomputeAll({
    ...rest, cancelRef,
    onProgress: (done, total) => busy.progress(done, total, `${done} sortie${done > 1 ? 's' : ''} sur ${total}`),
  });
  if (r.ok) {
    busy.hide();
    try { if (onSuccess) await onSuccess(r); } catch (e) { console.error('recompute-flow | mise à jour après recalcul', e); }
    return r;
  }
  busy.error({
    title: 'Recalcul impossible',
    text: r.error + '\nRien n\'a été modifié : vos sorties et votre découverte sont intactes.',
    action: retryable ? { label: 'Réessayer', run: () => { void runRecomputeFlow(o); } } : null,
  });
  return r;
}
