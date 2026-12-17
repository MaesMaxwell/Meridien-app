// @ts-check
/**
 * domains-state.js — contrôleur des domaines skiables côté application (docs/SPEC_DOMAINE_SKI.md §5-§6, étape D6).
 *
 * Il décide QUAND calculer (jamais comment : le calcul, le cache et le fichier sont dans domains-service.js) et garde le dernier résultat
 * pour les vues (feuille Zones, carte). Règles :
 *  - AUCUN chargement et AUCUN calcul tant qu'il n'y a aucune sortie de ski enregistrée (comptage léger, sans traces, sans domaines.json) ;
 *  - hors du chemin critique du démarrage : `schedule(délai)` est appelé après l'affichage de la carte ; le calcul attend la fin d'un
 *    import, d'une sortie en direct ou d'un recalcul (`busyReason`), puis se relance seul ;
 *  - plusieurs demandes rapprochées (import, correction de mode...) sont regroupées en un seul calcul ; clé de cache identique => aucun rejeu ;
 *  - une erreur est journalisée et mémorisée (`status:'error'`), jamais fatale : le reste de l'appli n'en dépend pas ;
 *  - mode démo, base absente ou `domains.enabled=false` : statut `off`, rien ne se charge.
 *
 * Ne touche ni plans, ni sorties, ni pourcentages de communes, ni XP. Aucun DOM ici.
 * Contrat : aucune exception ne sort ; les méthodes asynchrones renvoient {ok, error, data}.
 */

/**
 * @typedef {'off'|'none'|'unavailable'|'loading'|'ready'|'error'} DomainsStatus
 * @typedef {Object} DomainsSnapshot
 * @property {DomainsStatus} status
 * @property {any|null} result      résultat de `replayDomains` (null tant qu'il n'est pas calculé)
 * @property {string} error         dernière erreur (vide si aucune)
 * @property {number} nSki          nombre de sorties de ski connues au dernier passage
 * @property {boolean} fromCache    le dernier résultat vient du cache
 * @property {number} ms            durée du dernier passage (ms)
 * @typedef {Object} DomainsStateCtx
 * @property {{compute:(o?:any)=>Promise<any>, countSki:()=>Promise<any>, loadData:()=>Promise<any>}} service
 * @property {any} cfg
 * @property {()=>string|null} busyReason  raison de différer (import, direct, recalcul), sinon null
 * @property {()=>boolean} [off]            vrai en mode démo ou sans base : rien ne se charge
 * @property {()=>string|null} [unavailableReason]  texte si les données de domaines ne sont pas installées (paquet Alpes absent), sinon null : statut `unavailable`, aucun calcul ni chargement
 * @property {(s:DomainsSnapshot)=>void} [onChange]  appelé à chaque changement d'état (vues)
 */

/** Délai de reprise quand un import, un direct ou un recalcul est en cours. */
const BUSY_RETRY_MS = 4000;

/**
 * @param {DomainsStateCtx} ctx
 */
export function createDomainsState(ctx) {
  /** @type {DomainsSnapshot} */
  const st = { status: 'off', result: null, error: '', nSki: 0, fromCache: false, ms: 0 };
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  let running = false, again = false, forceNext = false;
  /** @type {Promise<any>|null} */
  let dataPromise = null;

  /** Notifie les vues ; une vue en échec ne doit jamais casser le contrôleur. */
  function notify() {
    try { if (ctx.onChange) ctx.onChange({ ...st }); } catch (e) { console.error('domains-state | une vue n\'a pas pu être mise à jour', e); }
  }

  /** @param {DomainsStatus} s */
  function setStatus(s) { st.status = s; }

  /**
   * Un passage : comptage des sorties de ski, puis calcul (ou relecture du cache) si besoin. Jamais d'exception.
   * @param {boolean} force ignorer le cache
   */
  async function pass(force) {
    try {
      const cd = ctx.cfg && ctx.cfg.domains;
      if (!cd || !cd.enabled || (ctx.off && ctx.off())) {
        if (st.status !== 'off' || st.result) { setStatus('off'); st.result = null; st.nSki = 0; st.error = ''; notify(); }
        return;
      }
      const c = await ctx.service.countSki();
      if (!c.ok) {
        console.error('domains-state | comptage des sorties de ski impossible | %s', c.error);
        st.error = c.error; setStatus('error'); notify();
        return;
      }
      st.nSki = c.data;
      if (c.data === 0) {
        // Aucune sortie de ski : rien n'est chargé ni calculé (ni domaines.json, ni Worker) ; un ancien résultat est oublié.
        const changed = st.status !== 'none' || st.result !== null;
        setStatus('none'); st.result = null; st.error = ''; st.fromCache = false;
        if (changed) notify();
        return;
      }
      const why = ctx.unavailableReason ? ctx.unavailableReason() : null;
      if (why) {
        // Sorties de ski présentes mais paquet des domaines non installé : message d'invitation, ni calcul, ni chargement, ni erreur.
        setStatus('unavailable'); st.result = null; st.error = why; st.fromCache = false;
        notify();
        return;
      }
      setStatus('loading'); st.error = '';
      notify();
      const r = await ctx.service.compute({ force });
      if (!r.ok) {
        console.error('domains-state | calcul des domaines impossible | %s', r.error);
        st.error = r.error; setStatus('error'); notify();
        return;
      }
      st.result = r.data.result; st.fromCache = !!r.data.fromCache; st.ms = r.data.ms; st.nSki = r.data.nSorties;
      setStatus(r.data.result && r.data.result.enabled ? 'ready' : 'off');
      console.info('domains-state | domaines %s | %d sorties de ski | %s ms', st.fromCache ? 'relus du cache' : 'calculés', st.nSki, Math.round(st.ms));
      notify();
    } catch (e) {
      console.error('domains-state | passage impossible', e);
      st.error = e instanceof Error ? e.message : String(e); setStatus('error'); notify();
    }
  }

  /** Lance un passage (un seul à la fois ; une demande arrivée pendant un passage en déclenche un second juste après). */
  async function run() {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const why = ctx.busyReason();
        if (why) { schedule(BUSY_RETRY_MS); break; } // import / direct / recalcul en cours : on attend sans bloquer
        const f = forceNext; forceNext = false;
        await pass(f);
      } while (again);
    } catch (e) { console.error('domains-state | exécution impossible', e); } finally { running = false; }
  }

  /**
   * Demande un passage après `delayMs` (les demandes rapprochées sont regroupées). Ne lève jamais.
   * @param {number} [delayMs] @param {{force?:boolean}} [opts] force : ignorer le cache (jamais utile en usage normal)
   */
  function schedule(delayMs = 1500, opts = {}) {
    try {
      if (opts.force) forceNext = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; void run(); }, Math.max(0, delayMs));
    } catch (e) { console.error('domains-state | planification impossible', e); }
  }

  /**
   * Données parsées de domaines.json pour la fiche et la carte (noms, difficultés, géométries). Chargées SEULEMENT à la demande (ouverture
   * de la bascule Domaines) et seulement s'il y a des sorties de ski.
   * @returns {Promise<{ok:true,error:null,data:any}|{ok:false,error:string,data:null}>}
   */
  function getData() {
    if (st.nSki === 0) return Promise.resolve({ ok: false, error: 'aucune sortie de ski : domaines non chargés', data: null });
    if (!dataPromise) {
      dataPromise = ctx.service.loadData().then((r) => { if (!r.ok) dataPromise = null; return r; }, (e) => { dataPromise = null; console.error('domains-state | chargement des données impossible', e); return { ok: false, error: 'chargement impossible', data: null }; });
    }
    return dataPromise;
  }

  return {
    schedule,
    /** Dernier état connu (copie). @returns {DomainsSnapshot} */
    get: () => ({ ...st }),
    /** Y a-t-il au moins une sortie de ski ? (la bascule « Domaines skiables » n'existe que dans ce cas) */
    hasSki: () => st.nSki > 0 && st.status !== 'off' && st.status !== 'none',
    getData,
  };
}
