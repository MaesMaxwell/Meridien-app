// @ts-check
/**
 * routes-state.js — contrôleur des itinéraires (docs/CONCEPTION_ITINERAIRES_GPX.md §6, étape T9), sur le modèle de domains-state.js :
 * il décide QUAND télécharger et calculer (le comment est dans routes-service.js) et garde le dernier état pour la vue et la carte.
 *  - index vide, `routes.enabled=false`, démo ou sans base : statut `off` (aucun bouton, aucune requête, aucun calcul) ;
 *  - le fichier de données n'est demandé QUE par `download()`, appelé par un bouton ;
 *  - SEUL le calcul de progression attend la fin d'un import, d'un direct ou d'un recalcul (et s'interrompt entre deux lots s'il en démarre un) ;
 *    l'index et la copie locale sont lus sans attendre : bascule, liste, fiche et tracés restent disponibles ;
 *  - une erreur est journalisée et mémorisée, jamais fatale.
 * Aucun DOM ici. Aucune exception ne sort.
 */

/**
 * @typedef {'off'|'absent'|'loading'|'ready'|'error'} RoutesStatus
 * @typedef {Object} RoutesSnapshot
 * @property {RoutesStatus} status  `absent` : à télécharger
 * @property {any|null} result      résultat de `cumulerRoutes` (null tant qu'il n'est pas calculé)
 * @property {string} error         dernière erreur de calcul (vide si aucune)
 * @property {number} bytes         poids annoncé du fichier publié
 * @property {boolean} updateAvailable  une version différente de la copie locale est publiée
 * @property {{loaded:number,total:number}|null} download  téléchargement en cours
 * @property {string} downloadError dernier échec de téléchargement (vide si aucun)
 * @property {{done:number,total:number}|null} progress  avancement du calcul (sorties)
 * @property {string} sha256        version de la copie locale utilisée
 * @property {string} deferred      raison pour laquelle le calcul est reporté (vide s'il ne l'est pas)
 */

/** Délai de reprise quand un import, un direct ou un recalcul est en cours. */
const BUSY_RETRY_MS = 4000;

/**
 * @param {{service:any, cfg:any, busyReason:()=>string|null, off?:()=>boolean, onChange?:(s:RoutesSnapshot)=>void}} ctx
 */
export function createRoutesState(ctx) {
  /** @type {RoutesSnapshot} */
  const st = { status: 'off', result: null, error: '', bytes: 0, updateAvailable: false, download: null, downloadError: '', progress: null, sha256: '', deferred: '' };
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  let running = false, again = false;

  /** Notifie les vues ; une vue en échec ne doit jamais casser le contrôleur. */
  function notify() {
    try { if (ctx.onChange) ctx.onChange({ ...st }); } catch (e) { console.error('routes-state | une vue n\'a pas pu être mise à jour', e); }
  }

  /** Retour à l'état « rien à montrer » (index vide, fonction arrêtée). */
  function turnOff() {
    if (st.status === 'off' && !st.result) return;
    Object.assign(st, { status: 'off', result: null, error: '', bytes: 0, updateAvailable: false, progress: null, sha256: '', downloadError: '', deferred: '' });
    notify();
  }

  /** @param {string} error */
  function fail(error) {
    console.error('routes-state | itinéraires indisponibles | %s', error);
    st.error = error; st.status = 'error'; st.progress = null; st.deferred = '';
    notify();
  }

  /**
   * Calcul reporté : la copie locale reste affichée, avec l'ancien résultat s'il y en a un. Les vues ne sont notifiées que si
   * quelque chose a changé (pas de redessin à chaque reprise pendant un direct). @param {string} why @param {string} before
   */
  function defer(why, before) {
    Object.assign(st, { status: st.result ? 'ready' : 'loading', error: '', progress: null, deferred: why });
    if (JSON.stringify(st) !== before) notify();
    schedule(BUSY_RETRY_MS);
  }

  /** Un passage : index, copie locale, puis calcul. Jamais d'exception. */
  async function pass() {
    try {
      const before = JSON.stringify(st);
      const c = ctx.cfg && ctx.cfg.routes;
      if (!c || !c.enabled || (ctx.off && ctx.off())) { turnOff(); return; }
      const ix = await ctx.service.readIndex();
      if (ix.ok && ix.data.routes === 0) { turnOff(); return; } // retrait de tous les itinéraires : la copie locale est ignorée
      const local = await ctx.service.localData();
      if (!local.ok) { if (ix.ok) { st.bytes = ix.data.bytes; fail(local.error); } else { console.error('routes-state | %s', local.error); turnOff(); } return; }
      if (!ix.ok) {
        console.error('routes-state | index illisible | %s', ix.error);
        if (!local.data) { turnOff(); return; }
      } else st.bytes = ix.data.bytes;
      if (!local.data) {
        Object.assign(st, { status: 'absent', result: null, error: '', updateAvailable: false, progress: null, sha256: '', deferred: '' });
        notify();
        return;
      }
      // Index illisible : la copie locale continue de servir.
      st.updateAvailable = ix.ok && ix.data.sha256 !== local.data.sha256;
      if (st.sha256 !== local.data.sha256) st.result = null; // autre version : l'ancien résultat ne correspond plus aux portions
      st.sha256 = local.data.sha256;
      const why = ctx.busyReason();
      if (why) { defer(why, before); return; } // import / direct / recalcul : seul le calcul attend
      st.status = 'loading'; st.error = ''; st.progress = null; st.deferred = '';
      notify();
      const r = await ctx.service.compute({
        onProgress: (/** @type {number} */ done, /** @type {number} */ total) => { st.progress = { done, total }; notify(); },
        stop: () => !!ctx.busyReason(),
      });
      if (!r.ok) { fail(r.error); return; }
      if (r.data.interrupted) { defer(ctx.busyReason() || 'calcul interrompu', JSON.stringify(st)); return; }
      st.result = r.data.result; st.progress = null;
      st.status = r.data.result && r.data.result.enabled ? 'ready' : 'off';
      console.info('routes-state | itinéraires calculés | %d sorties, %d comparées | %d ms', r.data.nSorties, r.data.nCompared, Math.round(r.data.ms));
      notify();
    } catch (e) {
      console.error('routes-state | passage impossible', e);
      fail(e instanceof Error ? e.message : String(e));
    }
  }

  /** Lance un passage (un seul à la fois ; une demande arrivée pendant un passage en déclenche un second). */
  async function run() {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        await pass();
      } while (again);
    } catch (e) { console.error('routes-state | exécution impossible', e); } finally { running = false; }
  }

  /** Demande un passage après `delayMs` (demandes rapprochées regroupées). Ne lève jamais. @param {number} [delayMs] */
  function schedule(delayMs = 1500) {
    try {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; void run(); }, Math.max(0, delayMs));
    } catch (e) { console.error('routes-state | planification impossible', e); }
  }

  /** Télécharge ou met à jour les itinéraires (geste de l'utilisateur). L'ancienne version sert jusqu'au succès. Ne lève jamais. */
  async function download() {
    if (st.download) return;
    try {
      st.download = { loaded: 0, total: st.bytes }; st.downloadError = '';
      notify();
      const r = await ctx.service.download({ onProgress: (/** @type {number} */ loaded, /** @type {number} */ total) => { st.download = { loaded, total }; notify(); } });
      st.download = null;
      if (!r.ok) { console.error('routes-state | téléchargement refusé | %s', r.error); st.downloadError = r.error; notify(); return; }
      st.updateAvailable = false;
      // Le calcul peut attendre (direct, import) : on ne repropose pas « Télécharger » entre-temps.
      if (st.status === 'absent') st.status = 'loading';
      notify();
      schedule(0);
    } catch (e) {
      console.error('routes-state | téléchargement impossible', e);
      st.download = null; st.downloadError = e instanceof Error ? e.message : String(e);
      notify();
    }
  }

  return {
    schedule, download,
    /** Dernier état connu (copie). @returns {RoutesSnapshot} */
    get: () => ({ ...st }),
    /** La bascule « Itinéraires » doit-elle être montrée ? */
    visible: () => st.status !== 'off',
    /** Noms et géométries de la copie locale (aucun réseau). */
    getData: () => ctx.service.loadData(),
  };
}
