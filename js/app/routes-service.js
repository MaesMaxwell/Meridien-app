// @ts-check
/**
 * routes-service.js — couche « service » des itinéraires (docs/CONCEPTION_ITINERAIRES_GPX.md §6.1 et §6.2, étape T8) : seule à parler à la
 * base, aux fichiers d'itinéraires et au Worker. Sans interface : routes-state.js décide quand l'appeler.
 *
 *  - `readIndex` : index préchargé `itineraires.json` (vide = aucun itinéraire publié) ;
 *  - `download` : SEUL endroit qui demande le fichier de données, sur geste de l'utilisateur ; taille et SHA-256 vérifiés, puis copie dans
 *    `meta.routesData` ; en cas d'échec l'ancienne copie reste ;
 *  - `compute` : chaque sortie est comparée UNE fois (résultat gardé dans `meta.routes`), par lots de 50, cache écrit après chaque lot ;
 *    clé = SHA-256 (format, SHA des données, section `routes`, `titles.runMaxKmh`, `titles.movingMinKmh`), clé d'une sortie
 *    `id:modeOverride:activityTypeRaw`.
 *
 * Ne lit ni souvenirs, ni plans, ni progression ; n'écrit que ses deux clés (jamais exportées). Contrat : jamais d'exception, {ok, error, data}.
 */
import { contentHash } from '../core/dedup.js';
import { provenanceOf } from '../core/souvenirs.js';
import { loadRoutes } from '../core/routes-data.js';
import { matchRoutes, cumulerRoutes } from '../core/routes.js';
import { loadJson, loadFile } from './origin-files.js';

/** Index préchargé des itinéraires (même origine). */
export const ROUTES_INDEX_FILE = 'itineraires.json';
/** Version du FORMAT du cache : à incrémenter si la forme du résultat de `matchRoutes` change. */
const CACHE_FORMAT = 1;
/** Sorties lues (avec leur trace) en une fois : borne la mémoire. */
export const BATCH_SIZE = 50;

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @template T @param {T} data */
const good = (data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }
/** @param {any} v */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * @typedef {{file:string|null, bytes:number, sha256:string|null, routes:number, km:number}} RoutesIndex
 */

/**
 * Contrôle l'index publié. Pure ; ne lève jamais.
 * @param {any} j
 * @returns {{ok:true,error:null,data:RoutesIndex}|{ok:false,error:string,data:null}}
 */
export function validateRoutesIndex(j) {
  try {
    if (!isObj(j) || j.format !== 1) return bad('index des itinéraires : format non pris en charge');
    const { file, bytes, sha256, routes, km } = j;
    if (!Number.isInteger(routes) || routes < 0 || !Number.isFinite(km) || km < 0) return bad('index des itinéraires : compteurs invalides');
    if (routes === 0) {
      if (file !== null || bytes !== 0 || sha256 !== null) return bad('index des itinéraires : index vide incohérent');
      return good({ file: null, bytes: 0, sha256: null, routes: 0, km: 0 });
    }
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(bytes) || bytes <= 0) return bad('index des itinéraires : taille ou empreinte invalide');
    // Le nom du fichier est imposé par l'empreinte : aucun autre chemin ne peut être demandé.
    if (file !== `itineraires/itineraires-${sha256.slice(0, 12)}.json`) return bad('index des itinéraires : nom de fichier inattendu');
    return good({ file, bytes, sha256, routes, km });
  } catch (e) { console.error('routes-service | index illisible | %s', msg(e)); return bad('index des itinéraires illisible : ' + msg(e)); }
}

/** Clé d'une sortie dans le cache. @param {{id:string, modeOverride?:string|null, activityTypeRaw?:string|null}} s */
export function sortieKey(s) { return `${s.id}:${s.modeOverride ?? ''}:${s.activityTypeRaw ?? ''}`; }

/**
 * @typedef {{postMessage:(m:any)=>void, terminate:()=>void, onmessage:any, onerror:any}} WorkerLike
 * @typedef {Object} RoutesServiceCtx
 * @property {()=>any} getStore  Store ouvert ou null
 * @property {any} cfg           config validée (sections `routes`, `titles`, `ski`, `vehicle`)
 * @property {()=>Promise<any>} [loadIndexFile]  lecture de l'index (défaut : origin-files.js)
 * @property {(path:string, onProgress:(loaded:number)=>void)=>Promise<any>} [loadDataFile] lecture du fichier de données (défaut : origin-files.js)
 * @property {()=>WorkerLike|null} [createWorker] fabrique du Worker (défaut : routes-worker.js ; null => fil courant)
 */

/** @returns {WorkerLike|null} */
export function defaultCreateWorker() {
  if (typeof Worker === 'undefined') return null;
  return /** @type {any} */ (new Worker(new URL('./routes-worker.js', import.meta.url), { type: 'module' }));
}

/** @param {RoutesServiceCtx} ctx */
export function createRoutesService(ctx) {
  /** @type {RoutesIndex|null} mémoïsé après une lecture réussie */
  let indexMemo = null;
  /** @type {{sha256:string, text:string}|null} copie locale déjà vérifiée */
  let localMemo = null;
  /** @type {{sha256:string, data:any}|null} données parsées pour l'affichage */
  let parsed = null;
  /** @type {Promise<any>} un seul calcul à la fois */
  let chain = Promise.resolve();

  /** Lit l'index publié. @returns {Promise<{ok:true,error:null,data:RoutesIndex}|{ok:false,error:string,data:null}>} */
  async function readIndex() {
    try {
      if (indexMemo) return good(indexMemo);
      const r = await (ctx.loadIndexFile ? ctx.loadIndexFile() : loadJson(ROUTES_INDEX_FILE));
      if (!r.ok) return bad('lecture de l\'index des itinéraires impossible : ' + r.error);
      const v = validateRoutesIndex(r.data);
      if (v.ok) indexMemo = v.data;
      return v;
    } catch (e) { console.error('routes-service | lecture de l\'index impossible', e); return bad('lecture de l\'index impossible : ' + msg(e)); }
  }

  /**
   * Copie locale vérifiée (empreinte recalculée une fois). Absente OU abîmée : data null (l'abîmée est journalisée, à retélécharger).
   * @returns {Promise<{ok:true,error:null,data:{sha256:string,text:string}|null}|{ok:false,error:string,data:null}>}
   */
  async function localData() {
    try {
      if (localMemo) return good(localMemo);
      const st = ctx.getStore();
      if (!st) return bad('stockage local indisponible');
      const r = await st.getRoutesData();
      if (!r.ok) return bad('lecture des itinéraires enregistrés impossible : ' + r.error);
      const v = r.data;
      if (!v) return good(null);
      if (typeof v.text !== 'string' || typeof v.sha256 !== 'string') { console.error('routes-service | copie locale illisible ignorée'); return good(null); }
      const h = await contentHash(new TextEncoder().encode(v.text));
      if (!h.ok) return bad(h.error);
      if (h.data !== v.sha256) { console.error('routes-service | copie locale abîmée ignorée | attendu=%s lu=%s', v.sha256, h.data); return good(null); }
      localMemo = { sha256: v.sha256, text: v.text };
      return good(localMemo);
    } catch (e) { console.error('routes-service | copie locale illisible', e); return bad('copie locale illisible : ' + msg(e)); }
  }

  /**
   * Télécharge (ou met à jour) les itinéraires, sur geste de l'utilisateur seulement. Rien n'est remplacé avant que la taille, l'empreinte
   * et le contenu aient été vérifiés.
   * @param {{onProgress?:(loaded:number, total:number)=>void}} [opts]
   * @returns {Promise<{ok:true,error:null,data:{sha256:string}}|{ok:false,error:string,data:null}>}
   */
  async function download(opts = {}) {
    try {
      const st = ctx.getStore();
      if (!st) return bad('stockage local indisponible');
      const ix = await readIndex();
      if (!ix.ok) return bad(ix.error);
      const { file, bytes, sha256 } = ix.data;
      if (!file || !sha256) return bad('aucun itinéraire publié');
      const onProgress = (/** @type {number} */ l) => { try { if (opts.onProgress) opts.onProgress(Math.min(l, bytes), bytes); } catch (e) { console.error('routes-service | progression non signalée | %s', msg(e)); } };
      const r = await (ctx.loadDataFile ? ctx.loadDataFile(file, onProgress) : loadFile(file, { onProgress }));
      if (!r.ok) return bad(r.error);
      const buf = /** @type {Uint8Array} */ (r.data);
      if (buf.byteLength !== bytes) return bad(`fichier incomplet ou inattendu (${buf.byteLength} octets au lieu de ${bytes})`);
      const h = await contentHash(buf);
      if (!h.ok) return bad(h.error);
      if (h.data !== sha256) return bad('fichier refusé : empreinte différente de celle annoncée');
      const text = new TextDecoder().decode(buf);
      const d = loadRoutes(JSON.parse(text));
      if (!d.ok) return bad(d.error);
      const w = await st.setRoutesData({ sha256, text });
      if (!w.ok) return bad('enregistrement impossible : ' + w.error);
      localMemo = { sha256, text };
      parsed = { sha256, data: d.data };
      return good({ sha256 });
    } catch (e) { console.error('routes-service | téléchargement impossible', e); return bad('téléchargement impossible : ' + msg(e)); }
  }

  /**
   * Données parsées de la copie locale (noms, géométries) pour la liste, la fiche et la carte. Aucun réseau.
   * @returns {Promise<{ok:true,error:null,data:any}|{ok:false,error:string,data:null}>}
   */
  async function loadData() {
    try {
      const l = await localData();
      if (!l.ok) return bad(l.error);
      if (!l.data) return bad('itinéraires non téléchargés');
      if (parsed && parsed.sha256 === l.data.sha256) return good(parsed.data);
      const d = loadRoutes(JSON.parse(l.data.text));
      if (!d.ok) return bad(d.error);
      parsed = { sha256: l.data.sha256, data: d.data };
      return good(d.data);
    } catch (e) { console.error('routes-service | données d\'itinéraires illisibles', e); return bad('données d\'itinéraires illisibles : ' + msg(e)); }
  }

  /**
   * Exécutant d'un calcul : Worker d'abord ; au premier échec, fil courant jusqu'à la fin du calcul.
   * @param {string} text contenu du fichier de données
   */
  function createRunner(text) {
    /** @type {WorkerLike|null} */ let worker = null;
    let started = false;
    /** @type {any} */ let inline = null;

    /** Envoie un message et attend la réponse. @param {any} m */
    const ask = (m) => new Promise((resolve) => {
      const w = /** @type {WorkerLike} */ (worker);
      w.onmessage = (/** @type {any} */ ev) => resolve(ev.data && ev.data.type !== 'fatal' ? good(ev.data) : bad((ev.data && ev.data.error) || 'réponse vide du Worker'));
      w.onerror = (/** @type {any} */ ev) => resolve(bad('erreur du Worker des itinéraires : ' + (ev && ev.message)));
      try { w.postMessage(m); } catch (e) { resolve(bad('envoi au Worker impossible : ' + msg(e))); }
    });

    const close = () => {
      if (!worker) return;
      try { worker.terminate(); } catch (e) { console.error('routes-service | arrêt du Worker impossible', e); }
      worker = null;
    };

    /** Passe par le Worker ; null si indisponible ou en échec. @param {any} m */
    async function viaWorker(m) {
      if (!started) {
        started = true;
        try { worker = (ctx.createWorker ?? defaultCreateWorker)(); } catch (e) { console.error('routes-service | Worker indisponible, calcul dans le fil courant', e); worker = null; }
        if (worker) {
          const l = await ask({ type: 'load', text });
          if (!l.ok) { console.error('routes-service | Worker en échec, calcul dans le fil courant | %s', l.error); close(); }
        }
      }
      if (!worker) return null;
      const r = await ask(m);
      if (r.ok) return /** @type {any} */ (r.data);
      console.error('routes-service | Worker en échec, calcul dans le fil courant | %s', r.error);
      close();
      return null;
    }

    /** Données pour le repli sur le fil courant (lève si illisibles : attrapé par l'appelant). */
    const local = () => {
      if (inline) return inline;
      const d = loadRoutes(JSON.parse(text));
      if (!d.ok) throw new Error(d.error);
      inline = d.data;
      return inline;
    };

    return {
      /** @param {any} cfg @param {any[]} sorties @returns {Promise<any[]>} un {ok,error,data} par sortie */
      async match(cfg, sorties) {
        const r = await viaWorker({ type: 'match', cfg, sorties });
        if (r) return r.results;
        const d = local();
        return sorties.map((s) => matchRoutes(s, d, cfg));
      },
      /** @param {any} cfg @param {any[]} resultats */
      async cumul(cfg, resultats) {
        const r = await viaWorker({ type: 'cumul', cfg, resultats });
        return r ? r.result : cumulerRoutes(resultats, local(), cfg);
      },
      close,
    };
  }

  /**
   * Compare les sorties aux itinéraires téléchargés (les appels sont sérialisés).
   * @param {{onProgress?:(done:number,total:number)=>void, stop?:()=>boolean}} [opts] stop : interrompre entre deux lots (import, direct)
   * @returns {Promise<{ok:true,error:null,data:{result:any, sha256:string, nSorties:number, nCompared:number, interrupted:boolean, ms:number}}|{ok:false,error:string,data:null}>}
   */
  function compute(opts = {}) {
    const p = chain.then(() => doCompute(opts), () => doCompute(opts));
    chain = p.catch(() => null);
    return p;
  }

  /** @param {{onProgress?:(done:number,total:number)=>void, stop?:()=>boolean}} opts */
  async function doCompute(opts) {
    /** @type {ReturnType<typeof createRunner>|null} */ let runner = null;
    try {
      const t0 = performance.now();
      const c = ctx.cfg && ctx.cfg.routes, titles = ctx.cfg && ctx.cfg.titles;
      if (!c || !titles) return bad('config.routes ou config.titles absente');
      const out = (/** @type {any} */ result, /** @type {string} */ sha256, /** @type {number} */ n, /** @type {number} */ compared, interrupted = false) =>
        good({ result, sha256, nSorties: n, nCompared: compared, interrupted, ms: performance.now() - t0 });
      if (!c.enabled) return out({ enabled: false, routes: [] }, '', 0, 0);
      const st = ctx.getStore();
      if (!st) return bad('stockage local indisponible');
      const local = await localData();
      if (!local.ok) return bad(local.error);
      if (!local.data) return bad('itinéraires non téléchargés');
      const sha256 = local.data.sha256;
      const k = await contentHash(new TextEncoder().encode(JSON.stringify({ f: CACHE_FORMAT, h: sha256, r: c, run: titles.runMaxKmh, mv: titles.movingMinKmh })));
      if (!k.ok) return bad(k.error);
      const l = await st.listSorties({});
      if (!l.ok) return bad('lecture des sorties impossible : ' + l.error);
      const list = /** @type {any[]} */ (l.data);

      const cached = await st.getRoutes();
      if (!cached.ok) console.error('routes-service | cache illisible, tout est recomparé | %s', cached.error);
      const old = cached.ok && cached.data && cached.data.cle === k.data && isObj(cached.data.parSortie) ? cached.data.parSortie : {};
      // Seules les sorties encore présentes sont reprises : une sortie supprimée ou modifiée quitte le cache.
      /** @type {Map<string, any>} */ const kept = new Map();
      /** @type {any[]} */ const todo = [];
      for (const s of list) {
        const key = sortieKey(s), m = Object.prototype.hasOwnProperty.call(old, key) ? old[key] : null;
        if (isObj(m) && Array.isArray(m.hits)) kept.set(key, m); else todo.push(s);
      }
      const save = async () => {
        const w = await st.setRoutes({ cle: k.data, parSortie: Object.fromEntries(kept) });
        if (!w.ok) console.error('routes-service | écriture du cache impossible (sans gravité : recalculable) | %s', w.error);
      };
      const progress = (/** @type {number} */ done) => { try { if (opts.onProgress) opts.onProgress(done, list.length); } catch (e) { console.error('routes-service | progression non signalée | %s', msg(e)); } };
      const cfg = { routes: c, titles, ski: ctx.cfg.ski, vehicle: ctx.cfg.vehicle };
      runner = createRunner(local.data.text);
      if (todo.length === 0 && kept.size !== Object.keys(old).length) await save();
      let done = kept.size;
      for (let i = 0; i < todo.length; i += BATCH_SIZE) {
        if (opts.stop && opts.stop()) return out(null, sha256, list.length, done - (list.length - todo.length), true);
        progress(done);
        /** @type {any[]} */ const sorties = [];
        /** @type {string[]} */ const keys = [];
        for (const s of todo.slice(i, i + BATCH_SIZE)) {
          const g = await st.getSortie(s.id);
          if (!g.ok) return bad(`lecture de la sortie ${s.id} impossible : ${g.error}`);
          if (!g.data || !g.data.track) { console.error('routes-service | sortie sans trace ignorée | id=%s', s.id); continue; }
          keys.push(sortieKey(s));
          sorties.push({ id: g.data.id, startTime: g.data.startTime ?? null, track: g.data.track, modeOverride: g.data.modeOverride ?? null, activityTypeRaw: g.data.activityTypeRaw ?? null, pseudoPhoto: provenanceOf(g.data) === 'photo' });
        }
        if (sorties.length) {
          const results = await runner.match(cfg, sorties);
          // Une sortie refusée par le cœur (déjà journalisée) n'est pas mise en cache : elle sera retentée au prochain passage.
          results.forEach((r, n) => { if (r && r.ok) kept.set(keys[n], r.data); });
          await save();
        }
        done += Math.min(BATCH_SIZE, todo.length - i);
        progress(done);
      }
      const res = await runner.cumul(cfg, [...kept.values()]);
      if (!res.ok) return bad(res.error);
      return out(res.data, sha256, list.length, todo.length);
    } catch (e) {
      console.error('routes-service | calcul impossible', e);
      return bad('calcul des itinéraires impossible : ' + msg(e));
    } finally { if (runner) runner.close(); }
  }

  return { readIndex, localData, download, loadData, compute };
}
