// @ts-check
/**
 * migration-flow.js — première ouverture après le passage à la grille mondiale par bandes (docs/SPEC_ZONE_SKI.md K5) :
 * écran « Mise à jour de la carte : recalcul de ton historique ».
 *
 * Déroulé :
 *  1. relève le nombre de sorties et la liste des empreintes `contentHash` (ÉTAT AVANT) ;
 *  2. s'il y a des sorties, propose « Sauvegarder d'abord » (export JSON existant : Store.exportAll + backup.js) puis « Lancer la
 *     mise à jour » ; l'utilisateur n'est jamais forcé de sauvegarder, mais le conseil est affiché ;
 *  3. recalcule la découverte depuis les traces conservées (runRecomputeFlow : barre de progression, écriture atomique
 *     `Store.replaceAll` = les anciens blocs ne sont supprimés qu'en cas de SUCCÈS, la clé de grille n'est mise à jour que dans la
 *     même transaction) ; en cas d'échec : message explicite, ancien état conservé, bouton « Réessayer » ;
 *  4. relit les sorties et vérifie : même nombre, mêmes empreintes. Aucune sortie n'est jamais réécrite par cette migration.
 *
 * Contrat : ne lève jamais ; {ok, error, data}. Toute erreur est loguée (console.error) et affichée dans l'écran d'attente.
 */
import { runRecomputeFlow } from './recompute-flow.js';
import { downloadJson, backupFileName } from './backup.js';

/** Titre de l'écran (texte validé par le propriétaire). */
export const MIGRATION_TITLE = 'Mise à jour de la carte : recalcul de ton historique';

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/** Drapeau anti-bruit : un seul log par session. */
let bandsLogged = false;

/**
 * La base enregistrée correspond-elle à une grille d'AVANT la mise à jour (clé `g1|…`) alors que la config demande la grille par
 * bandes (`g2|bands|…`) ? C'est le cas qui déclenche l'écran de migration (les autres changements de config gardent l'écran générique).
 * @param {{storedGridKey?:string, gridKey?:string, needsRecompute?:boolean}} meta
 * @returns {boolean}
 */
export function isBandsMigration(meta) {
  try {
    return !!meta && meta.needsRecompute === true && typeof meta.storedGridKey === 'string' && meta.storedGridKey.startsWith('g1|')
      && typeof meta.gridKey === 'string' && meta.gridKey.startsWith('g2|bands|');
  } catch (e) {
    if (!bandsLogged) { bandsLogged = true; console.error('migration-flow | lecture des méta de migration en échec | ' + (e instanceof Error ? e.message : String(e))); }
    return false;
  }
}

/**
 * Liste triée des empreintes d'un ensemble de sorties (comparaison avant / après indépendante de l'ordre).
 * @param {any[]} sorties
 * @returns {string[]}
 */
function hashesOf(sorties) {
  return sorties.map((s) => String((s && (s.contentHash ?? s.id)) ?? '')).sort();
}

/**
 * Compare deux listes d'empreintes triées.
 * @param {string[]} a @param {string[]} b
 * @returns {boolean}
 */
export function sameHashes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * @typedef {Object} MigrationOpts
 * @property {import('./busy.js').BusyApi} busy
 * @property {any} store          Store ouvert (listSorties, exportAll, replaceAll)
 * @property {{explored:any, glimpse:any}} planes  plans vivants (modifiés en place en cas de succès)
 * @property {any} cfg
 * @property {(r:any)=>void|Promise<void>} [onSuccess]  appelé après un recalcul réussi ET vérifié (met l'interface à jour)
 * @property {(obj:unknown, fileName:string)=>{ok:boolean,error:string|null,data:any}} [download]  remplaçable (tests) ; défaut : downloadJson
 */

/**
 * Lance la migration. Résout quand le recalcul est terminé (ou quand l'utilisateur a lancé le recalcul puis qu'il a fini / échoué).
 * @param {MigrationOpts} o
 * @returns {Promise<{ok:true,error:null,data:{sorties:number, verified:boolean}}|{ok:false,error:string,data:null}>}
 */
export function runBandsMigration(o) {
  return new Promise((resolve) => {
    /** @param {any} r */
    const done = (r) => { try { resolve(r); } catch (e) { console.error('migration | résolution', e); } };
    (async () => {
      try {
        const { busy, store } = o;
        if (!busy || !store) { done(bad('migration : écran d\'attente ou stockage indisponible')); return; }
        // 1. État AVANT.
        const l0 = await store.listSorties({ withTrack: false });
        if (!l0.ok) {
          console.error('migration | lecture des sorties impossible | %s', l0.error);
          busy.error({ title: 'Mise à jour impossible', text: 'Lecture de tes sorties impossible : ' + l0.error + '\nRien n\'a été modifié : tes sorties et ta découverte sont intactes.', action: { label: 'Réessayer', run: () => { void runBandsMigration(o); } } });
          done(bad(l0.error)); return;
        }
        const n0 = l0.data.length, h0 = hashesOf(l0.data);

        /** Lance le recalcul (écran de progression) puis la vérification. */
        const launch = async () => {
          try {
            let verifyNote = '';
            const r = await runRecomputeFlow({
              busy, store, planes: o.planes, cfg: o.cfg, setGridKey: true,
              title: MIGRATION_TITLE,
              text: 'Tes sorties ne bougent pas : seul le brouillard est reconstruit à partir de leurs traces, avec la nouvelle grille de la carte…',
              onSuccess: async (res) => {
                // 4. Vérification : mêmes sorties qu'avant (nombre et empreintes).
                const l1 = await store.listSorties({ withTrack: false });
                const ok = l1.ok && l1.data.length === n0 && sameHashes(h0, hashesOf(l1.data));
                if (!ok) {
                  console.error('migration | vérification échouée | avant=%d après=%s | %s', n0, l1.ok ? l1.data.length : '?', l1.ok ? 'empreintes différentes' : l1.error);
                  verifyNote = 'VERIF_KO';
                  busy.error({ title: 'Vérification impossible', text: `Le nombre de sorties ou leurs empreintes ne correspondent plus (avant : ${n0}). Ne rien supprimer et utiliser « Sauvegarder » dans Profil.`, action: null });
                }
                if (o.onSuccess) await o.onSuccess(res);
              },
            });
            if (!r.ok) { done(bad(r.error)); return; }
            done({ ok: true, error: null, data: { sorties: n0, verified: verifyNote !== 'VERIF_KO' } });
          } catch (e) {
            console.error('migration | lancement impossible', e);
            busy.error({ title: 'Mise à jour impossible', text: msg(e) + '\nRien n\'a été modifié : tes sorties et ta découverte sont intactes.', action: { label: 'Réessayer', run: () => { void runBandsMigration(o); } } });
            done(bad(msg(e)));
          }
        };

        // 2. Rien à protéger (aucune sortie) : on recalcule directement.
        if (n0 === 0) { await launch(); return; }

        // Proposition de sauvegarde.
        const dl = o.download ?? downloadJson;
        const explain = `La carte passe à une nouvelle grille (elle couvrira bientôt d'autres régions). Tes ${n0} sortie${n0 > 1 ? 's sont conservées' : ' est conservée'} telle${n0 > 1 ? 's' : ''} quelle${n0 > 1 ? 's' : ''} : seul le brouillard est recalculé à partir d'elles, ce qui prend quelques secondes.\nConseil : fais une sauvegarde d'abord.`;
        busy.choice({
          title: MIGRATION_TITLE, text: explain,
          primary: { label: 'Lancer la mise à jour', run: () => { void launch(); } },
          secondary: {
            label: 'Sauvegarder d\'abord',
            run: async () => {
              try {
                busy.progress(0, 0, 'Préparation de la sauvegarde…');
                const ex = await store.exportAll();
                if (!ex.ok) { console.error('migration | export impossible | %s', ex.error); busy.progress(0, 0, 'Sauvegarde impossible : ' + ex.error + '\nTu peux quand même lancer la mise à jour : tes sorties ne sont pas modifiées.'); return; }
                const d = dl(ex.data, backupFileName());
                if (!d.ok) { console.error('migration | téléchargement impossible | %s', d.error); busy.progress(0, 0, 'Sauvegarde impossible : ' + d.error + '\nTu peux quand même lancer la mise à jour : tes sorties ne sont pas modifiées.'); return; }
                busy.progress(0, 0, `Sauvegarde téléchargée (${ex.data.sorties.length} sortie${ex.data.sorties.length > 1 ? 's' : ''}). Garde ce fichier hors de l'appareil. Tu peux lancer la mise à jour.`);
              } catch (e) { console.error('migration | sauvegarde', e); busy.progress(0, 0, 'Sauvegarde impossible : ' + msg(e)); }
            },
          },
        });
      } catch (e) {
        console.error('migration | erreur inattendue', e);
        done(bad('migration : ' + msg(e)));
      }
    })();
  });
}
