// @ts-check
/**
 * domains-service.js — couche « service » de la maîtrise des domaines skiables (docs/SPEC_DOMAINE_SKI.md §5) : seule à parler à la
 * base, au fichier `domaines.json` et au Worker pour les domaines. SANS interface elle-même : le contrôleur domains-state.js (D6) décide quand l'appeler, les vues (D7-D8) passent par lui ; aucune interface ne touche
 * directement la base.
 *
 * Principe : le résultat de `replayDomains` est une donnée DÉRIVÉE des sorties de SKI ; il est mis en cache dans la clé `domains` du
 * magasin `meta` (store-idb.js `getDomains` / `setDomains`, SCHEMA_VERSION inchangée, jamais exporté). La clé de cache est le SHA-256 de :
 * format du cache, SHA-256 du contenu de `domaines.json`, sections `domains` et `ski` de la config, et la liste TRIÉE
 * `id:modeOverride:activityTypeRaw` des sorties de ski. Clé identique => aucun rejeu ; sinon rejeu dans `domains-worker.js` (repli :
 * fil courant), puis écriture du cache (un échec d'écriture est loggé, le résultat reste utilisable).
 *
 * Isolation : la clé et le rejeu ne lisent NI les souvenirs (épingles ou photos), NI les plans, NI la progression ; seules les sorties
 * de ski (`activityFamily` dans `cfg.domains.families`) sont listées sans leur trace, puis relues une à une avec leur trace. Un souvenir ajouté ne change donc
 * pas la clé. Le service n'écrit ni plans, ni sorties, ni % de communes, ni XP.
 *
 * `domains.enabled = false` : aucun fichier lu, aucun calcul, aucune écriture (résultat `{enabled:false}`).
 * Contrat : jamais d'exception, {ok, error, data}. Un échec des domaines ne doit JAMAIS empêcher d'utiliser le reste de l'appli.
 */
import { contentHash } from '../core/dedup.js';
import { activityFamily } from '../core/parse/activity-types.js';
import { loadFile } from './origin-files.js';

/** Version du FORMAT du cache : à incrémenter si la forme du résultat de `replayDomains` change. */
const CACHE_FORMAT = 1;
/** Fichier des domaines (paquet Alpes, même origine). */
export const DOMAINS_FILE = 'packs/alpes/domaines.json';

/**
 * Alpes v2 : chemin de domaines.json DANS le dossier installé des Alpes (suit la version installée : « packs/alpes » = v1 historique,
 * « packs/alpes/v<N> » ensuite). Tout autre dossier (autre morceau, « .. », vide, non texte) => chemin historique DOMAINS_FILE. Pure ; ne lève jamais.
 * @param {unknown} dir dossier installé (sans « ./ » ni « / » final), tel que fourni par le registre
 * @returns {string}
 */
export function domainsFileOf(dir) {
  try {
    if (typeof dir !== 'string' || !/^packs\/alpes(?:\/v[1-9][0-9]*)?$/.test(dir)) return DOMAINS_FILE;
    return dir + '/domaines.json';
  } catch (e) { console.error('domains-service | dossier des domaines illisible | reason=%s', msg(e)); return DOMAINS_FILE; }
}

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Clé de cache des domaines.
 * @param {{domainsSha:string, domains:any, ski:any, sorties:[string, string|null, string|null][]}} parts
 *        sorties = [id, modeOverride, activityTypeRaw] des SEULES sorties de ski
 * @returns {Promise<{ok:true,error:null,data:string}|{ok:false,error:string,data:null}>}
 */
export async function domainsCacheKey(parts) {
  try {
    const sorties = parts.sorties.map((s) => `${s[0]}:${s[1] ?? ''}:${s[2] ?? ''}`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const text = JSON.stringify({ f: CACHE_FORMAT, h: parts.domainsSha, d: parts.domains, sk: parts.ski, s: sorties });
    return await contentHash(new TextEncoder().encode(text));
  } catch (e) { return bad('domainsCacheKey: ' + msg(e)); }
}

/** Un résultat lu du cache a-t-il la forme attendue ? (une base corrompue ne doit jamais casser l'appelant) */
function validResult(/** @type {any} */ r) {
  return !!r && typeof r.enabled === 'boolean' && Array.isArray(r.domains) && Array.isArray(r.events) && !!r.stats;
}

/**
 * @typedef {{postMessage:(m:any, t?:any[])=>void, terminate:()=>void, onmessage:any, onerror:any}} WorkerLike
 * @typedef {Object} ServiceCtx
 * @property {()=>any} getStore  Store ouvert ou null
 * @property {any} cfg           config validée (sections `domains`, `ski`, `vehicle`)
 * @property {()=>Promise<{ok:true,error:null,data:Uint8Array}|{ok:false,error:string,data:null}>} [loadDomainsFile] lecture de domaines.json (défaut : origin-files.js)
 * @property {()=>string|null} [domainsDir] dossier installé du paquet Alpes (ex. « packs/alpes/v2 ») ; absent ou null : chemin historique DOMAINS_FILE
 * @property {()=>boolean} [isAvailable] domaines.json (paquet Alpes) est-il installé ? Faux : le fichier n'est JAMAIS demandé (aucune requête). Absent : disponible.
 * @property {()=>WorkerLike|null} [createWorker] fabrique du Worker (défaut : domains-worker.js ; null => repli fil courant)
 */

/** @returns {WorkerLike|null} */
export function defaultCreateWorker() {
  if (typeof Worker === 'undefined') return null;
  return /** @type {any} */ (new Worker(new URL('./domains-worker.js', import.meta.url), { type: 'module' }));
}

/**
 * @param {ServiceCtx} ctx
 */
export function createDomainsService(ctx) {
  /** @type {Promise<any>} */
  let chain = Promise.resolve();
  /** @type {{sha:string, text:string}|null} */
  let fileMemo = null;

  /** Lit domaines.json (une seule fois) : texte et SHA-256. @returns {Promise<{ok:true,error:null,data:{sha:string,text:string}}|{ok:false,error:string,data:null}>} */
  async function readFile() {
    try {
      if (fileMemo) return { ok: true, error: null, data: fileMemo };
      // Paquet non installé : on ne demande pas le fichier (pas de requête, pas de repli réseau implicite).
      if (ctx.isAvailable && !ctx.isAvailable()) return bad('domaines indisponibles : région non installée');
      const r = await (ctx.loadDomainsFile ? ctx.loadDomainsFile() : loadFile(domainsFileOf(ctx.domainsDir ? ctx.domainsDir() : null)));
      if (!r.ok) return bad('lecture de domaines.json impossible : ' + r.error);
      const bytes = /** @type {Uint8Array} */ (r.data);
      const h = await contentHash(bytes);
      if (!h.ok) return bad(h.error);
      fileMemo = { sha: h.data, text: new TextDecoder().decode(bytes) };
      return { ok: true, error: null, data: fileMemo };
    } catch (e) { console.error('domains-service | lecture de domaines.json impossible', e); return bad('lecture de domaines.json impossible : ' + msg(e)); }
  }

  /** Lit le cache sans rien calculer. @returns {Promise<{ok:true,error:null,data:{key:string,result:any}|null}|{ok:false,error:string,data:null}>} */
  async function readCache() {
    try {
      const st = ctx.getStore();
      if (!st) return { ok: true, error: null, data: null };
      const r = await st.getDomains();
      if (!r.ok) return bad(r.error);
      const v = r.data;
      if (!v || typeof v.key !== 'string' || !validResult(v.result)) return { ok: true, error: null, data: null };
      return { ok: true, error: null, data: { key: v.key, result: v.result } };
    } catch (e) { console.error('domains-service | lecture du cache impossible', e); return bad('lecture du cache impossible : ' + msg(e)); }
  }

  /** Rejeu : Worker d'abord, fil courant en repli. */
  async function runReplay(/** @type {any} */ payload) {
    /** @type {WorkerLike|null} */
    let w = null;
    try { w = (ctx.createWorker ?? defaultCreateWorker)(); } catch (e) { console.error('domains-service | Worker indisponible, calcul dans le fil courant', e); w = null; }
    if (w) {
      const worker = w;
      /** @type {any} */
      const via = await new Promise((resolve) => {
        worker.onmessage = (ev) => {
          const m = ev.data;
          if (!m) return;
          if (m.type === 'done') resolve({ ok: true, error: null, data: m.result });
          else if (m.type === 'fatal') resolve(bad(m.error));
        };
        worker.onerror = (ev) => { console.error('domains-service | erreur du Worker des domaines | %s', ev && ev.message); resolve(bad('erreur du Worker des domaines')); };
        try { worker.postMessage({ type: 'start', ...payload }); } catch (e) { resolve(bad('envoi au Worker des domaines impossible : ' + msg(e))); }
      });
      try { worker.terminate(); } catch (e) { console.error('domains-service | arrêt du Worker des domaines impossible (déjà arrêté ?)', e); }
      if (via.ok) return via;
      console.error('domains-service | Worker des domaines en échec, calcul dans le fil courant | %s', via.error);
    }
    try {
      const [{ loadDomains }, { replayDomains }] = await Promise.all([import('../core/domains-data.js'), import('../core/domains.js')]);
      const d = loadDomains(JSON.parse(payload.domainsText));
      if (!d.ok) return bad(d.error);
      const r = replayDomains(payload.sorties, d.data, payload.cfg);
      return r.ok ? { ok: true, error: null, data: r.data } : bad(r.error);
    } catch (e) { console.error('domains-service | rejeu sur le fil courant impossible', e); return bad('rejeu impossible : ' + msg(e)); }
  }

  /**
   * Calcule (ou relit du cache) la maîtrise des domaines. Les appels sont sérialisés (un seul rejeu à la fois).
   * @param {{force?:boolean}} [opts]
   * @returns {Promise<{ok:true,error:null,data:{result:any, fromCache:boolean, key:string|null, nSorties:number, ms:number}}|{ok:false,error:string,data:null}>}
   */
  function compute(opts = {}) {
    const p = chain.then(() => doCompute(opts), () => doCompute(opts));
    chain = p.catch(() => null);
    return p;
  }

  /** @param {{force?:boolean}} opts */
  async function doCompute(opts) {
    try {
      const t0 = performance.now();
      const c = ctx.cfg && ctx.cfg.domains;
      if (!c) return bad('config.domains absente');
      if (!c.enabled) return { ok: true, error: null, data: { result: { enabled: false, domains: [], events: [], stats: { nSorties: 0, nCounted: 0, nSkipped: 0, errors: [] } }, fromCache: false, key: null, nSorties: 0, ms: performance.now() - t0 } };
      const st = ctx.getStore();
      if (!st) return bad('stockage local indisponible');
      const f = await readFile();
      if (!f.ok) return bad(f.error);
      // Liste SANS trace : on ne charge les traces que des sorties de ski, et seulement si le cache est périmé.
      const l = await st.listSorties({});
      if (!l.ok) return bad('lecture des sorties impossible : ' + l.error);
      const ski = /** @type {any[]} */ (l.data).filter((s) => c.families.includes(activityFamily(s.activityTypeRaw ?? null)));
      const k = await domainsCacheKey({ domainsSha: f.data.sha, domains: ctx.cfg.domains, ski: ctx.cfg.ski, sorties: ski.map((s) => [s.id, s.modeOverride ?? null, s.activityTypeRaw ?? null]) });
      if (!k.ok) return bad(k.error);
      if (!opts.force) {
        const cached = await readCache();
        if (cached.ok && cached.data && cached.data.key === k.data) {
          return { ok: true, error: null, data: { result: cached.data.result, fromCache: true, key: k.data, nSorties: ski.length, ms: performance.now() - t0 } };
        }
      }
      /** @type {any[]} */ const sorties = [];
      for (const s of ski) {
        const g = await st.getSortie(s.id);
        if (!g.ok) return bad(`lecture de la sortie ${s.id} impossible : ${g.error}`);
        if (!g.data || !g.data.track) { console.error('domains-service | sortie sans trace ignorée | id=%s', s.id); continue; }
        sorties.push({ id: g.data.id, startTime: g.data.startTime ?? null, track: g.data.track, modeOverride: g.data.modeOverride ?? null, activityTypeRaw: g.data.activityTypeRaw ?? null });
      }
      const cfg = { domains: ctx.cfg.domains, ski: ctx.cfg.ski, vehicle: ctx.cfg.vehicle };
      const rr = await runReplay({ cfg, domainsText: f.data.text, sorties });
      if (!rr.ok) return bad(rr.error);
      const w = await st.setDomains({ key: k.data, savedAt: new Date().toISOString(), result: rr.data });
      if (!w.ok) console.error('domains-service | écriture du cache impossible (sans gravité : recalculable) | %s', w.error);
      return { ok: true, error: null, data: { result: rr.data, fromCache: false, key: k.data, nSorties: ski.length, ms: performance.now() - t0 } };
    } catch (e) {
      console.error('domains-service | calcul impossible', e);
      return bad('calcul des domaines impossible : ' + msg(e));
    }
  }

  /**
   * Nombre de sorties de SKI enregistrées (liste sans traces : lecture légère). Sert à décider, AVANT tout chargement de domaines.json,
   * s'il y a quoi que ce soit à calculer ou à afficher (D6 : sans sortie de ski, rien n'est chargé ni calculé).
   * Contrat : jamais d'exception ; {ok, error, data:nombre}.
   * @returns {Promise<{ok:true,error:null,data:number}|{ok:false,error:string,data:null}>}
   */
  async function countSki() {
    try {
      const c = ctx.cfg && ctx.cfg.domains;
      if (!c || !c.enabled) return { ok: true, error: null, data: 0 };
      const st = ctx.getStore();
      if (!st) return bad('stockage local indisponible');
      const l = await st.listSorties({});
      if (!l.ok) return bad('lecture des sorties impossible : ' + l.error);
      return { ok: true, error: null, data: /** @type {any[]} */ (l.data).filter((s) => c.families.includes(activityFamily(s.activityTypeRaw ?? null))).length };
    } catch (e) { console.error('domains-service | comptage des sorties de ski impossible', e); return bad('comptage impossible : ' + msg(e)); }
  }

  /** @type {{sha:string, data:any}|null} données parsées (mémoïsées par SHA de domaines.json) */
  let dataMemo = null;
  /**
   * Données de domaines.json PARSÉES et validées (noms, difficultés, géométries) pour l'affichage (fiche, carte). Mémoïsé : un seul
   * chargement par session tant que le fichier ne change pas ; ne dépend ni de la base ni du cache. Jamais d'exception.
   * @returns {Promise<{ok:true,error:null,data:any}|{ok:false,error:string,data:null}>}
   */
  async function loadData() {
    try {
      const f = await readFile();
      if (!f.ok) return bad(f.error);
      if (dataMemo && dataMemo.sha === f.data.sha) return { ok: true, error: null, data: dataMemo.data };
      const { loadDomains } = await import('../core/domains-data.js');
      const d = loadDomains(JSON.parse(f.data.text));
      if (!d.ok) return bad(d.error);
      dataMemo = { sha: f.data.sha, data: d.data };
      return { ok: true, error: null, data: d.data };
    } catch (e) { console.error('domains-service | données de domaines illisibles', e); return bad('données de domaines illisibles : ' + msg(e)); }
  }

  return { readCache, compute, countSki, loadData };
}
