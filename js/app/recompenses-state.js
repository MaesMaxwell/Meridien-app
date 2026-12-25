// @ts-check
/**
 * recompenses-state.js — contrôleur des récompenses d'itinéraire (docs/PLAN_RECOMPENSE_ITINERAIRE.md, lot R6), commun aux deux
 * interfaces. Il réunit la liste publiée, les ouvertures gardées en base et le dernier calcul des itinéraires (règles :
 * core/recompenses.js), puis applique le résultat aux communes offertes du modèle ; les vues sont rafraîchies par `onApplique`.
 * Une ouverture n'est jamais retirée de la base. Sans liste, sans base ou sans zones, rien ne change. Aucune exception ne sort.
 * Aucun DOM ici : la fête (ui2/recompense.js) passe par `suspendre`, `ouvrir` puis `reprendre`.
 */
import { loadRecompenses, evaluerRecompenses, ouvrirRecompense, bonusRecompenses, etatVide } from '../core/recompenses.js';

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));
/** @param {string} error */
const bad = (error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
/** @param {any} [data] */
const ok = (data = null) => /** @type {{ok:true,error:null,data:any}} */ ({ ok: true, error: null, data });

/**
 * @param {{cfg:any, getStore:()=>any, getModel:()=>any, getRoutes:()=>any, getNoms:()=>Promise<any>,
 *   loadTable:()=>Promise<any>, onApplique:()=>void, off?:()=>boolean, nowMs?:()=>number}} ctx
 *   getRoutes : dernier état du contrôleur des itinéraires ; getNoms : copie locale des itinéraires ({ok, data:{routes}}) ;
 *   loadTable : lecture de recompenses.json ({ok, data}) ; onApplique : les communes offertes ou le bonus ont changé.
 */
export function createRecompensesState(ctx) {
  /** @type {import('../core/recompenses.js').Table|null} */ let table = null;
  /** @type {import('../core/recompenses.js').Evaluation|null} */ let ev = null;
  /** @type {{xp:number, portions:number, parcs:number}|null} */ let bonus = null;
  /** @type {Map<string,string>} identifiant d'itinéraire -> nom publié */ const noms = new Map();
  /** @type {Set<()=>void>} */ const abonnes = new Set();
  /** Vrai pendant une fête : le calcul continue, rien n'est appliqué à l'écran. */ let suspendu = false;
  /** @type {Promise<any>} lectures et écritures l'une après l'autre : un calcul ancien n'écrase pas un plus récent */ let file = Promise.resolve();

  /** @template T @param {()=>Promise<T>} fn @returns {Promise<T>} */
  function enFile(fn) {
    const p = file.then(fn, fn);
    file = p.catch((e) => console.error('recompenses-state | tâche en échec', e));
    return p;
  }

  function prevenir() {
    for (const fn of abonnes) { try { fn(); } catch (e) { console.error('recompenses-state | abonné en échec', e); } }
  }

  /** Communes offertes au modèle, bonus, puis vues. Ne lève jamais. */
  function appliquer() {
    try {
      if (suspendu || !ev) return;
      const model = ctx.getModel();
      let change = false;
      if (model) {
        const r = model.setOffertes(ev.communes);
        if (r.ok) change = r.data.changed; else console.error('recompenses-state | communes non appliquées | %s', r.error);
      }
      const b = bonusRecompenses(ev.actives, ctx.cfg);
      if (b.ok && (b.data.xp !== (bonus?.xp ?? 0))) change = true;
      if (b.ok) bonus = b.data;
      if (change) ctx.onApplique();
    } catch (e) { console.error('recompenses-state | application impossible', e); }
  }

  /** Lit la liste publiée (une fois réussie, gardée). */
  async function lireTable() {
    if (table) return;
    const j = await ctx.loadTable();
    const t = j.ok ? loadRecompenses(j.data) : j;
    if (t.ok) table = t.data; else console.error('recompenses-state | liste publiée indisponible, ouvertures seules | %s', t.error);
  }

  /** Noms des itinéraires : facultatifs (fenêtre et fiches). */
  async function lireNoms() {
    try {
      const d = await ctx.getNoms();
      if (d.ok && d.data) for (const r of d.data.routes) noms.set(r.id, r.name);
      else if (!d.ok) console.error('recompenses-state | noms des itinéraires illisibles | %s', d.error);
    } catch (e) { console.error('recompenses-state | noms des itinéraires illisibles', e); }
  }

  /** Évalue à partir d'un état de base ; rend false si le calcul échoue (l'évaluation précédente est gardée). @param {unknown} etat */
  function evaluer(etat) {
    const model = ctx.getModel();
    const s = ctx.getRoutes();
    // Commune « connue » : sa région est installée. Sans zones, on ne sait pas : rien à fêter.
    const codes = new Set();
    for (const z of model?.zones ?? []) if (z && z.absent !== true && typeof z.code === 'string') codes.add(z.code);
    const r = evaluerRecompenses({ table, cumul: s?.result ?? null, etat, communeConnue: (c) => codes.has(c) });
    if (!r.ok) { console.error('recompenses-state | évaluation impossible | %s', r.error); return false; }
    ev = model ? r.data : { ...r.data, aFeter: [] };
    return true;
  }

  /** Relit la base et recalcule, puis applique (sauf pendant une fête). @returns {Promise<{ok:boolean, error:string|null, data:any}>} */
  function refresh() {
    return enFile(async () => {
      try {
        const st = ctx.getStore();
        if (!st || (ctx.off && ctx.off())) return ok();
        await lireTable();
        const e = await st.getRecompenses();
        if (!e.ok) { console.error('recompenses-state | ouvertures illisibles, rien ne change | %s', e.error); return bad(e.error); }
        await lireNoms();
        if (!evaluer(e.data)) return bad('évaluation des récompenses impossible');
        appliquer();
        prevenir();
        return ok();
      } catch (e) { console.error('recompenses-state | mise à jour impossible', e); return bad(msg(e)); }
    });
  }

  /**
   * Enregistre l'ouverture des récompenses demandées (celles dont la région manque sont laissées de côté). L'écran n'est mis à
   * jour qu'à l'appel suivant de `reprendre` si `suspendre` a été appelé.
   * @param {string[]} cles
   * @returns {Promise<{ok:true,error:null,data:{communes:string[], xp:number, ouvertes:number}}|{ok:false,error:string,data:null}>}
   *   communes : celles qu'aucune récompense active n'offrait encore
   */
  function ouvrir(cles) {
    return enFile(async () => {
      try {
        const st = ctx.getStore();
        if (!st || !ev) return bad('récompenses indisponibles');
        const items = ev.aFeter.filter((x) => cles.includes(x.cle) && !x.enAttente);
        if (items.length === 0) return bad('plus rien à dévoiler');
        const date = ctx.nowMs ? ctx.nowMs() : Date.now();
        let etat = etatVide();
        for (const x of items) {
          const o = ouvrirRecompense(etat, x, date);
          if (!o.ok) return bad(o.error);
          etat = o.data;
        }
        const w = await st.mergeRecompenses(etat);
        if (!w.ok) { console.error('recompenses-state | ouverture non enregistrée | %s', w.error); return bad(w.error); }
        const communes = [...new Set(items.flatMap((x) => x.nouvelles))];
        const xp = items.reduce((n, x) => n + (x.type === 'parc' ? ctx.cfg.recompenses.xpParc : ctx.cfg.recompenses.xpPortion), 0);
        if (!evaluer(w.data)) return bad('évaluation des récompenses impossible');
        appliquer();
        prevenir();
        return ok({ communes, xp, ouvertes: items.length });
      } catch (e) { console.error('recompenses-state | ouverture impossible', e); return bad(msg(e)); }
    });
  }

  return {
    refresh, ouvrir,
    /** Retient l'affichage (fête en cours). */
    suspendre() { suspendu = true; },
    /** Applique ce qui a été retenu. Sans effet de plus si rien ne l'était. */
    reprendre() { suspendu = false; appliquer(); },
    /** Dernière évaluation ; null tant qu'aucun calcul n'a abouti. */
    evaluation: () => ev,
    table: () => table,
    /** Bonus d'XP des récompenses actives, pour le service de progression. */
    bonus: () => bonus,
    /** Nom publié d'un itinéraire, sinon null. @param {string} id */
    nom: (id) => noms.get(id) ?? null,
    /** Noms des itinéraires qui offrent une commune (code INSEE). @param {string} code @returns {string[]} */
    offrePar(code) {
      try {
        const out = new Set();
        for (const cle of ev?.offertes.get(code) ?? []) {
          if (cle.startsWith('parc:')) {
            for (const id of table?.parcs.find((p) => p.id === cle.slice(5))?.exploits ?? []) out.add(noms.get(id) ?? 'un itinéraire');
          } else out.add(noms.get(cle.split('|')[0]) ?? 'un itinéraire');
        }
        return [...out];
      } catch (e) { console.error('recompenses-state | origine de la commune illisible | code=%s', code, e); return []; }
    },
    /** @param {()=>void} fn @returns {()=>void} désabonnement */
    abonner(fn) { abonnes.add(fn); return () => { abonnes.delete(fn); }; },
  };
}
