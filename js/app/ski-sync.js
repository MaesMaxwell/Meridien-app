// @ts-check
/**
 * ski-sync.js — remet les plans du brouillard en phase avec la RÈGLE SKI (docs/SPEC_ZONE_SKI.md §3, étape K7b).
 *
 * Contexte : la règle ski (core/ski.js, `effectiveClasses`) est appliquée à la volée à chaque calcul, mais les plans du brouillard
 * enregistrés en base ont été construits AVANT la règle pour les sorties de ski déjà importées (descentes rapides classées
 * « véhicule », remontées classées « humain »). La config `ski` n'entrant pas dans la clé de grille (voulu : ni migration de grille,
 * ni rejeu systématique), on garde une empreinte de la section `ski` dans les réglages locaux (`skiRuleKey`) :
 *   - empreinte identique : rien à faire ;
 *   - empreinte absente ou différente ET au moins une sortie de ski en base : un recalcul complet (recompute-flow, écran d'attente,
 *     écriture atomique, « Réessayer » en cas d'échec) puis l'empreinte est enregistrée ;
 *   - empreinte absente ou différente et AUCUNE sortie de ski : l'empreinte est simplement enregistrée (aucun calcul).
 * Si le recalcul échoue, l'empreinte n'est PAS enregistrée : il sera retenté au prochain lancement. Ne lève jamais.
 */
import { isSkiType } from '../core/parse/activity-types.js';
import { runRecomputeFlow } from './recompute-flow.js';

/** Clé du réglage local (magasin `settings`). */
export const SKI_RULE_SETTING = 'skiRuleKey';

/**
 * @param {{store:any, cfg:any, planes:any, busy:any, onSuccess?:()=>void|Promise<void>}} o
 * @returns {Promise<{ok:true,error:null,data:{action:'none'|'saved'|'recomputed'}}|{ok:false,error:string,data:null}>}
 */
export async function syncSkiRule(o) {
  try {
    const { store, cfg } = o;
    if (!store || !cfg || !cfg.ski) return { ok: true, error: null, data: { action: 'none' } };
    const key = JSON.stringify(cfg.ski);
    const st = await store.getSettings();
    if (!st.ok) { console.error('ski-sync | lecture des réglages impossible | %s', st.error); return { ok: false, error: st.error, data: null }; }
    const settings = st.data ?? {};
    if (settings[SKI_RULE_SETTING] === key) return { ok: true, error: null, data: { action: 'none' } };
    const l = await store.listSorties({ withTrack: false });
    if (!l.ok) { console.error('ski-sync | lecture des sorties impossible | %s', l.error); return { ok: false, error: l.error, data: null }; }
    const hasSki = l.data.some((/** @type {any} */ s) => isSkiType(s.activityTypeRaw ?? null));
    /** @type {'saved'|'recomputed'} */
    let action = 'saved';
    if (hasSki) {
      const r = await runRecomputeFlow({
        busy: o.busy, store, planes: o.planes, cfg,
        title: 'Règle ski : mise à jour du brouillard',
        text: 'Les sorties de ski sont reclassées (descentes explorées, remontées en aperçu). Reconstruction du brouillard à partir des traces conservées…',
        onSuccess: o.onSuccess,
      });
      if (!r.ok) return { ok: false, error: r.error, data: null }; // empreinte non enregistrée : nouvel essai au prochain lancement
      action = 'recomputed';
    }
    const w = await store.setSettings({ ...settings, [SKI_RULE_SETTING]: key });
    if (!w.ok) { console.error('ski-sync | empreinte de la règle ski non enregistrée | %s', w.error); return { ok: false, error: w.error, data: null }; }
    return { ok: true, error: null, data: { action } };
  } catch (e) {
    console.error('ski-sync | synchronisation impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
