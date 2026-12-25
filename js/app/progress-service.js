// @ts-check
/**
 * progress-service.js — couche « service » de la progression (niveaux, XP, maîtrises) : seule à parler à la base et au Worker.
 * L'interface (progress-ui.js) ne touche jamais directement la base.
 *
 * Principe (spec §5, option C) : l'XP est une donnée DÉRIVÉE des sorties. Le résultat du rejeu est mis en cache dans la
 * clé `progress` du magasin `meta` ; la clé de cache (SHA-256) couvre tout ce qui peut changer le résultat :
 * réglages XP, `zones.masteryMinPoi` et `poiRadiusM`, clé de grille, section `discovery`, contenu de poi.json, et la liste
 * triée `id:modeOverride` des sorties. Clé identique => aucun rejeu ; sinon rejeu dans `progress-worker.js` puis écriture.
 * `xp.revealMinSorties` (réglage d'affichage) est EXCLU de la clé.
 * Lot 2 : la clé couvre aussi les sections `titles` et `streak` de la config et la SEMAINE ISO courante (les titres et la série
 * changent d'une semaine à l'autre : sans elle, un résultat resterait figé au-delà de dimanche). `explorerView` (halo, affichage
 * seul) n'y figure PAS : le halo a sa propre clé (halo-service.js). Les champs `titles` / `streak` / `week` sont FACULTATIFS :
 * absents, la clé est identique à celle d'avant le Lot 2.
 *
 * Récompenses d'itinéraire : leur bonus (`ctx.getBonus`) est AJOUTÉ au total et au niveau des résultats rendus, jamais mis en cache
 * ni mêlé à l'XP des sorties (`bySource`, `perSortie`, records inchangés). Sans bonus, les résultats sont ceux du rejeu.
 *
 * Lot 3 (photos comptées comme des traces) : si le réglage est actif, les « sorties photo » dérivées (core/photo-trace.js, jamais stockées) sont
 * rejouées avec les sorties ; la clé de cache couvre alors la signature des photos (rayon + empreintes ; champ `ph` absent quand le réglage est
 * coupé : clé identique à celle d'avant). `estimatePhotoGain` fait un REJEU À BLANC (aucune écriture) pour l'écran de migration et la revue d'import.
 *
 * Écart à la spec §8 : `progressCacheKey` vit ici (couche app) et non dans core/progress.js (cœur gelé pendant les tests).
 *
 * Cache allégé : `parts` (détail par source de chaque sortie) et les identifiants de lieux ne sont pas conservés ;
 * seul `poiCount` l'est. Contrat : jamais d'exception, {ok, error, data}.
 */
import { contentHash } from '../core/dedup.js';
import { configGridKey } from '../core/config.js';
import { replayProgress, weekKey, levelFromXp } from '../core/progress.js';
import { photoSorties } from '../core/photo-trace.js';
import { loadPhotoInput } from './photo-service.js';

/** Version du FORMAT du cache : à incrémenter si la forme du résultat allégé change. */
const CACHE_FORMAT = 1;

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Clé de cache de la progression.
 * @param {{xp:any, zones:{masteryMinPoi:number, poiRadiusM:number}, gridKey:string, discovery:any, poiSig:string, zonesSig?:string, sorties:[string, string|null][], titles?:any, streak?:any, week?:string|null, ski?:any, photos?:string}} parts
 * @returns {Promise<{ok:true,error:null,data:string}|{ok:false,error:string,data:null}>}
 */
export async function progressCacheKey(parts) {
  try {
    const { revealMinSorties, ...xp } = parts.xp; // réglage d'affichage : ne change pas le calcul
    void revealMinSorties;
    const sorties = parts.sorties.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const text = JSON.stringify({ f: CACHE_FORMAT, xp, zones: parts.zones, g: parts.gridKey, d: parts.discovery, p: parts.poiSig, z: parts.zonesSig || undefined, s: sorties, t: parts.titles, k: parts.streak, w: parts.week, sk: parts.ski, ph: parts.photos || undefined });
    return await contentHash(new TextEncoder().encode(text));
  } catch (e) { return bad('progressCacheKey: ' + msg(e)); }
}

/**
 * Empreinte des ZONES chargées (lot 4b) : SHA-256 du nombre de zones et du raster fusionné (dimensions, origine, plages, zones). Entre dans la clé de
 * cache de la progression : un changement de zones (nouvelle région, raster corrigé) invalide le cache même si la liste des lieux est identique.
 * Retourne '' (champ omis de la clé) si le modèle n'a pas de raster exploitable. Ne lève jamais.
 * @param {any} model ZonesModel (ou équivalent : zones, raster)
 * @returns {Promise<{ok:true,error:null,data:string}|{ok:false,error:string,data:null}>}
 */
export async function zonesSignature(model) {
  try {
    const r = model && model.raster;
    if (!r || !r.rowOffset || !r.xEnd || !r.zone) return { ok: true, error: null, data: '' };
    const head = new TextEncoder().encode(JSON.stringify({ n: model.zones ? model.zones.length : 0, nx: r.nx, ny: r.ny, cx0: r.cx0 ?? 0, cy0: r.cy0 ?? 0 }));
    const views = [head, ...[r.rowOffset, r.xEnd, r.zone].map((/** @type {ArrayBufferView} */ a) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength))];
    const all = new Uint8Array(views.reduce((t, v) => t + v.length, 0));
    let o = 0; for (const v of views) { all.set(v, o); o += v.length; }
    return await contentHash(all);
  } catch (e) { return bad('zonesSignature: ' + msg(e)); }
}

/**
 * Empreintes des lieux et des zones SANS relire les données : dérivées des SHA-256 déjà publiés des fichiers réellement chargés
 * (catalogue pour l'IDF de base, installed.json pour chaque paquet chargé). Évite de sérialiser ~23 Mo de lieux et de recopier
 * ~60 Mo de raster à chaque lancement. Un seul fichier sans empreinte => échec (le service recalcule alors sur les données).
 * @param {any} catalog catalogue validé
 * @param {Record<string, any>} installedPieces `pieces` d'installed.json
 * @param {string[]} ids paquets réellement chargés, dans l'ordre
 * @returns {Promise<{ok:true,error:null,data:{poiSig:string, zonesSig:string}}|{ok:false,error:string,data:null}>}
 */
export async function dataSignatures(catalog, installedPieces, ids) {
  try {
    const base = catalog && Array.isArray(catalog.pieces) ? catalog.pieces.find((/** @type {any} */ p) => p.base === true) : null;
    if (!base || !Array.isArray(ids)) {
      console.error('progress-service | empreintes publiées refusées, calcul sur les données | catalogue ou liste des paquets absent');
      return bad('dataSignatures : catalogue ou liste des paquets absent');
    }
    /** @param {any} files @param {string[]} names */
    const shas = (files, names) => names.map((n) => {
      const h = files && files[n] && files[n].sha256;
      if (typeof h !== 'string') throw new Error('empreinte absente : ' + n);
      return h;
    });
    const poi = [shas(base.files, ['poi.json'])], zon = [shas(base.files, ['zones.bin', 'zones.json', 'accessible.bin.gz'])];
    for (const id of ids) {
      const f = installedPieces?.[id]?.files;
      poi.push([id, ...shas(f, ['poi.json'])]);
      zon.push([id, ...shas(f, ['zones.bin', 'zones.json', 'accessible.bin.gz'])]);
    }
    const hash = (/** @type {any} */ v) => contentHash(new TextEncoder().encode(JSON.stringify(v)));
    const p = await hash(['poi', poi]), z = await hash(['zones', zon]);
    if (!p.ok || !z.ok) {
      const error = String(p.ok ? z.error : p.error);
      console.error('progress-service | empreintes publiées refusées, calcul sur les données | %s', error);
      return bad(error);
    }
    return { ok: true, error: null, data: { poiSig: p.data, zonesSig: z.data } };
  } catch (e) { console.error('progress-service | empreintes publiées inutilisables, calcul sur les données | %s', msg(e)); return bad('dataSignatures: ' + msg(e)); }
}

/**
 * Résultat allégé du rejeu, destiné au cache et à l'interface.
 * @param {any} r data de replayProgress
 * @returns {any}
 */
export function slimResult(r) {
  return {
    totalXp: r.totalXp, level: r.level, bySource: r.bySource, records: r.records, events: r.events, titles: r.titles ?? null, bonus: r.bonus ?? null,
    finalExploredCount: r.finalExploredCount, discoveredPoiCount: r.discoveredPoiCount, masteredZones: r.masteredZones,
    errors: r.errors,
    ...(r.retiresAcquis?.length ? { retiresAcquis: r.retiresAcquis } : {}),
    perSortie: r.perSortie.map((/** @type {any} */ p) => ({
      id: p.id, startTime: p.startTime, date: p.date, xp: p.xp, newCells: p.newCells, humanKm: p.humanKm, poiCount: p.pois.length,
      zonesFirst: p.zonesFirst, masteries: p.masteries, levelBefore: p.levelBefore, levelAfter: p.levelAfter, totalAfter: p.totalAfter,
      topZone: p.topZone, topSource: p.topSource, streakPct: p.streakPct ?? 0, streakXp: p.streakXp ?? 0,
    })),
  };
}

/** Un résultat lu du cache a-t-il la forme attendue ? (une base corrompue ne doit jamais casser l'interface) */
function validSlim(/** @type {any} */ r) {
  return !!r && Number.isFinite(r.totalXp) && !!r.level && Number.isInteger(r.level.level) && !!r.bySource && !!r.records
    && Array.isArray(r.events) && Array.isArray(r.perSortie) && Array.isArray(r.masteredZones);
}

/**
 * @typedef {Object} ServiceCtx
 * @property {()=>any} getStore  Store ouvert ou null
 * @property {any} cfg
 * @property {()=>any} getModel  ZonesModel ou null (poi.json, raster) : requis pour calculer
 * @property {()=>({xp:number, portions:number, parcs:number}|null)} [getBonus]  bonus des récompenses actives (absent / null : aucun)
 * @property {()=>number} [nowS]  horloge INJECTÉE (secondes Unix) : date du jour des titres et semaine de la clé de cache (défaut : Date.now)
 */

/**
 * @param {ServiceCtx} ctx
 */
export function createProgressService(ctx) {
  /** @type {string|null} */
  let poiSigCache = null;
  /** @type {string|null} */
  let zonesSigCache = null;
  /** @type {Promise<any>} */
  let chain = Promise.resolve();

  /** Date du jour (secondes Unix) : horloge injectée ou système. */
  function nowSec() { try { return ctx.nowS ? ctx.nowS() : Math.floor(Date.now() / 1000); } catch (e) { console.error('progress-service | horloge injectée en échec', e); return Math.floor(Date.now() / 1000); } }

  /**
   * Résultat augmenté du bonus des récompenses (copie ; `recompenses` = détail). Sans bonus, ou s'il est illisible, résultat rendu tel quel.
   * @param {any} result @returns {any}
   */
  function avecBonus(result) {
    try {
      const b = ctx.getBonus ? ctx.getBonus() : null;
      if (!b || !(Number.isFinite(b.xp) && b.xp > 0)) return result;
      const totalXp = result.totalXp + b.xp;
      return { ...result, totalXp, level: levelFromXp(totalXp, ctx.cfg), recompenses: { xp: b.xp, portions: b.portions, parcs: b.parcs } };
    } catch (e) { console.error('progress-service | bonus des récompenses non ajouté', e); return result; }
  }

  /**
   * Moment (secondes Unix) où l'appareil a reçu chaque lieu nul, noté en base au premier calcul qui le voit. Base indisponible :
   * objet vide, donc aucune découverte bloquée (rien ne se perd). Ne lève jamais.
   * Le moment noté n'est jamais antérieur à une sortie déjà présente (horloge de l'appareil en retard).
   * @param {any} st @param {any} model @param {any[]} sorties sorties et photos déjà présentes @returns {Promise<Record<string, number>>}
   */
  async function recusDesNuls(st, model, sorties) {
    try {
      /** @type {string[]} */ const ids = [];
      /** @type {string[]} */ const revenus = [];
      for (const p of model.poisTous ?? model.pois ?? []) (p.retire ? ids : revenus).push(p.id);
      let moment = nowSec();
      for (const s of sorties) if (Number.isFinite(s?.startTime) && s.startTime > moment) moment = s.startTime;
      const r = await st.noterNulsRecus(ids, moment, revenus);
      if (r.ok) return r.data;
      console.error('progress-service | réception des lieux nuls non notée, aucun blocage | %s', r.error);
    } catch (e) { console.error('progress-service | réception des lieux nuls illisible, aucun blocage', e); }
    return {};
  }

  /** Message du Worker de rejeu (sorties avec type d'activité et durée, département de chaque zone, date du jour). */
  function replayPayload(/** @type {any} */ model, /** @type {any[]} */ sorties, /** @type {number} */ nowS, /** @type {any[]} */ photoSort = []) {
    return {
      cfg: ctx.cfg,
      raster: { nx: model.raster.nx, ny: model.raster.ny, cx0: model.raster.cx0 ?? 0, cy0: model.raster.cy0 ?? 0, rowOffset: model.raster.rowOffset, xEnd: model.raster.xEnd, zone: model.raster.zone },
      nZones: model.zones.length, pois: model.poisTous ?? model.pois, // lieux nuls compris : le rejeu dit lesquels sont acquis
      zoneDepts: model.zones.map((/** @type {any} */ z) => (z && typeof z.dept === 'string' ? z.dept : null)),
      todayS: nowS,
      sorties: sorties.map((s) => ({ id: s.id, startTime: s.startTime ?? null, track: s.track, modeOverride: s.modeOverride ?? null, activityTypeRaw: s.activityTypeRaw ?? null, durationS: s.durationS ?? null }))
        .concat(photoSort.map((s) => ({ id: s.id, startTime: s.startTime, track: s.track, modeOverride: null, activityTypeRaw: null, durationS: 0, pseudoPhoto: true, radiusM: s.radiusM }))),
    };
  }

  /** Lit le cache sans rien calculer (bonus des récompenses compris). @returns {Promise<{ok:true,error:null,data:{key:string,result:any}|null}|{ok:false,error:string,data:null}>} */
  async function readCache() {
    const c = await readRawCache();
    return c.ok && c.data ? { ok: true, error: null, data: { key: c.data.key, result: avecBonus(c.data.result) } } : c;
  }

  /** Cache tel qu'enregistré (rejeu seul). @returns {Promise<{ok:true,error:null,data:{key:string,result:any}|null}|{ok:false,error:string,data:null}>} */
  async function readRawCache() {
    try {
      const st = ctx.getStore();
      if (!st) return { ok: true, error: null, data: null };
      const r = await st.getProgress();
      if (!r.ok) return bad(r.error);
      const v = r.data;
      if (!v || typeof v.key !== 'string' || !validSlim(v.result)) return { ok: true, error: null, data: null };
      return { ok: true, error: null, data: { key: v.key, result: v.result } };
    } catch (e) { console.error('progress-service | lecture du cache impossible', e); return bad('lecture du cache impossible : ' + msg(e)); }
  }

  /** Exécute le rejeu dans un Worker (repli : fil principal si les Workers sont indisponibles). */
  async function runReplay(/** @type {any} */ payload) {
    /** @type {Worker|null} */
    let worker = null;
    try {
      /** @type {any} */
      const res = await new Promise((resolve) => {
        try { worker = new Worker(new URL('./progress-worker.js', import.meta.url), { type: 'module' }); } catch (e) { resolve({ noWorker: true, why: msg(e) }); return; }
        worker.onerror = (ev) => { console.error('progress-service | erreur du worker', ev.message || ev); resolve({ fatal: 'le module de calcul s\'est arrêté : ' + (ev.message || 'erreur inconnue') }); };
        worker.onmessageerror = () => resolve({ fatal: 'message illisible reçu du module de calcul' });
        worker.onmessage = (ev) => { const m = ev.data; if (m.type === 'done') resolve(m); else if (m.type === 'fatal') resolve({ fatal: m.error }); };
        try { worker.postMessage({ type: 'start', ...payload }); } catch (e) { resolve({ fatal: 'envoi au module de calcul impossible : ' + msg(e) }); }
      });
      try { worker?.terminate(); } catch (e) { console.error('progress-service | arrêt du Worker de rejeu impossible (déjà arrêté ?) | worker=progress', e); }
      if (res.noWorker) {
        console.error('progress-service | Worker indisponible, calcul sur le fil principal | %s', res.why);
        const { gridForConfig } = await import('../core/grid-bands.js');
        const g = gridForConfig(payload.cfg);
        if (!g.ok) return bad('grille invalide : ' + g.error);
        const r = replayProgress({ sorties: payload.sorties, grid: g.data, raster: payload.raster, zones: new Array(payload.nZones).fill(null), pois: payload.pois, zoneDepts: payload.zoneDepts, todayS: payload.todayS, nulsRecus: payload.nulsRecus }, payload.cfg);
        return r.ok ? { ok: true, error: null, data: r.data } : bad(r.error);
      }
      if (res.fatal) return bad(res.fatal);
      return { ok: true, error: null, data: res.result };
    } catch (e) {
      try { worker?.terminate(); } catch (e2) { console.error('progress-service | arrêt du Worker de rejeu impossible après échec | worker=progress', e2); }
      console.error('progress-service | rejeu impossible', e);
      return bad('rejeu impossible : ' + msg(e));
    }
  }

  /**
   * Calcule (ou relit du cache) la progression. Les appels sont sérialisés (un seul rejeu à la fois).
   * @param {{force?:boolean}} [opts]
   * @returns {Promise<{ok:true,error:null,data:{result:any, fromCache:boolean, key:string, nSorties:number, ms:number}}|{ok:false,error:string,data:null}>}
   */
  function compute(opts = {}) {
    const p = chain.then(() => doCompute(opts), () => doCompute(opts));
    chain = p.catch(() => null);
    return p;
  }

  /** @param {{force?:boolean}} opts */
  async function doCompute(opts) {
    try {
      const st = ctx.getStore();
      if (!st) return bad('stockage local indisponible');
      const model = ctx.getModel();
      if (!model) return bad('données de zones pas encore chargées');
      const t0 = performance.now();
      const nowS = nowSec();
      const l = await st.listSorties({ withTrack: true });
      if (!l.ok) return bad('lecture des sorties impossible : ' + l.error);
      const sorties = /** @type {any[]} */ (l.data);
      // Empreintes dérivées des fichiers publiés (posées par main.js) ; sans elles, calcul sur les données chargées.
      if (model.signatures) { poiSigCache = model.signatures.poiSig; zonesSigCache = model.signatures.zonesSig; }
      if (poiSigCache === null) {
        const h = await contentHash(new TextEncoder().encode(JSON.stringify(model.poisTous ?? model.pois)));
        if (!h.ok) return bad(h.error);
        poiSigCache = h.data;
      }
      if (zonesSigCache === null) {
        const zs = await zonesSignature(model);
        if (!zs.ok) return bad(zs.error);
        zonesSigCache = zs.data;
      }
      const ph = await loadPhotoInput(st, ctx.cfg); // photos comptées comme des traces (vide si le réglage est coupé)
      if (!ph.ok) return bad('lecture des photos impossible : ' + ph.error);
      const k = await progressCacheKey({
        xp: ctx.cfg.xp, zones: { masteryMinPoi: ctx.cfg.zones.masteryMinPoi, poiRadiusM: ctx.cfg.zones.poiRadiusM },
        gridKey: configGridKey(ctx.cfg), discovery: ctx.cfg.discovery, poiSig: poiSigCache, zonesSig: zonesSigCache,
        sorties: sorties.map((s) => [s.id, s.modeOverride ?? null]),
        titles: ctx.cfg.titles, streak: ctx.cfg.streak, week: weekKey(nowS), ski: ctx.cfg.ski, photos: ph.data.on && ph.data.nPhotos > 0 ? ph.data.signature : undefined,
      });
      if (!k.ok) return bad(k.error);
      const nulsRecus = await recusDesNuls(st, model, sorties.concat(ph.data.sorties ?? []));
      if (!opts.force) {
        const c = await readRawCache();
        if (c.ok && c.data && c.data.key === k.data) {
          return { ok: true, error: null, data: { result: avecBonus(c.data.result), fromCache: true, key: k.data, nSorties: sorties.length, ms: performance.now() - t0 } };
        }
      }
      const rr = await runReplay({ ...replayPayload(model, sorties, nowS, ph.data.sorties), nulsRecus });
      if (!rr.ok) return bad(rr.error);
      const slim = slimResult(rr.data);
      // L'écriture du cache est utile mais pas indispensable : un échec est loggé, le résultat reste utilisable.
      const w = await st.setProgress({ key: k.data, savedAt: new Date().toISOString(), result: slim });
      if (!w.ok) console.error('progress-service | écriture du cache impossible | %s', w.error);
      return { ok: true, error: null, data: { result: avecBonus(slim), fromCache: false, key: k.data, nSorties: sorties.length, ms: performance.now() - t0 } };
    } catch (e) {
      console.error('progress-service | calcul impossible', e);
      return bad('calcul de la progression impossible : ' + msg(e));
    }
  }

  /**
   * Mémo de « première découverte de chaque lieu » (feuille d'un lieu : « découvert le … par la sortie de … »).
   * @type {{key:string, map:Map<string,{date:string|null,startTime:number|null,km:number|null,sortieId:string}>}|null}
   */
  let discMemo = null;

  /**
   * Date de première découverte de chaque lieu, d'après un rejeu COMPLET (Worker) : le cache allégé ne conserve pas les lieux par
   * sortie, et rien de nouveau n'est stocké. Résultat mémoïsé tant que la clé (sorties, modes, grille, poi.json…) ne change pas ;
   * le premier appel après un changement coûte un rejeu (hors fil principal), les suivants sont immédiats. Sérialisé avec
   * `compute` (un seul rejeu à la fois). Contrat : jamais d'exception, {ok, error, data}.
   * @returns {Promise<{ok:true,error:null,data:Map<string,{date:string|null,startTime:number|null,km:number|null,sortieId:string}>}|{ok:false,error:string,data:null}>}
   */
  function poiDiscoveries() {
    const p = chain.then(doDiscoveries, doDiscoveries);
    chain = p.catch(() => null);
    return p;
  }

  async function doDiscoveries() {
    try {
      const st = ctx.getStore();
      if (!st) return bad('stockage local indisponible');
      const model = ctx.getModel();
      if (!model) return bad('données de zones pas encore chargées');
      const l = await st.listSorties({ withTrack: true });
      if (!l.ok) return bad('lecture des sorties impossible : ' + l.error);
      const sorties = /** @type {any[]} */ (l.data);
      // Empreintes dérivées des fichiers publiés (posées par main.js) ; sans elles, calcul sur les données chargées.
      if (model.signatures) { poiSigCache = model.signatures.poiSig; zonesSigCache = model.signatures.zonesSig; }
      if (poiSigCache === null) {
        const h = await contentHash(new TextEncoder().encode(JSON.stringify(model.poisTous ?? model.pois)));
        if (!h.ok) return bad(h.error);
        poiSigCache = h.data;
      }
      if (zonesSigCache === null) {
        const zs = await zonesSignature(model);
        if (!zs.ok) return bad(zs.error);
        zonesSigCache = zs.data;
      }
      const ph = await loadPhotoInput(st, ctx.cfg);
      if (!ph.ok) return bad('lecture des photos impossible : ' + ph.error);
      const k = await progressCacheKey({
        xp: ctx.cfg.xp, zones: { masteryMinPoi: ctx.cfg.zones.masteryMinPoi, poiRadiusM: ctx.cfg.zones.poiRadiusM },
        gridKey: configGridKey(ctx.cfg), discovery: ctx.cfg.discovery, poiSig: poiSigCache, zonesSig: zonesSigCache,
        sorties: sorties.map((s) => [s.id, s.modeOverride ?? null]), ski: ctx.cfg.ski, photos: ph.data.on && ph.data.nPhotos > 0 ? ph.data.signature : undefined,
      });
      if (!k.ok) return bad(k.error);
      const nulsRecus = await recusDesNuls(st, model, sorties.concat(ph.data.sorties ?? []));
      if (discMemo && discMemo.key === k.data) return { ok: true, error: null, data: discMemo.map };
      const rr = await runReplay({ ...replayPayload(model, sorties, nowSec(), ph.data.sorties), nulsRecus });
      if (!rr.ok) return bad(rr.error);
      /** @type {Map<string,{date:string|null,startTime:number|null,km:number|null,sortieId:string}>} */
      const map = new Map();
      for (const ps of rr.data.perSortie) {
        for (const id of ps.pois) {
          if (!map.has(id)) map.set(id, { date: ps.date ?? null, startTime: ps.startTime ?? null, km: Number.isFinite(ps.humanKm) ? ps.humanKm : null, sortieId: ps.id });
        }
      }
      discMemo = { key: k.data, map };
      return { ok: true, error: null, data: map };
    } catch (e) {
      console.error('progress-service | dates de découverte impossibles', e);
      return bad('dates de découverte impossibles : ' + msg(e));
    }
  }

  /**
   * REJEU À BLANC du gain des photos (écran de migration, revue d'import) : deux rejeux dans le Worker, aucune écriture.
   *   avant = sorties + photos de `basePhotos` ; après = sorties + photos de `basePhotos` ∪ `addPhotos`.
   * Migration : basePhotos = [], addPhotos = toutes les photos. Revue d'import : basePhotos = photos déjà comptées, addPhotos = nouveaux points.
   * Seuls les points `prov:'photo'` comptent (filtre de core/photo-trace.js). Sérialisé avec `compute` (un seul rejeu à la fois).
   * @param {{basePhotos:any[], addPhotos:any[]}} o
   * @returns {Promise<{ok:true,error:null,data:{before:any, after:any, gain:{newCells:number, xp:number, pois:number, zonesEntered:number, zonesTouched:number, masteries:number, levelFrom:number, levelTo:number, progressFrom:number, progressTo:number}, ms:number}}|{ok:false,error:string,data:null}>}
   */
  function estimatePhotoGain(o) {
    const p = chain.then(() => doEstimate(o), () => doEstimate(o));
    chain = p.catch(() => null);
    return p;
  }

  /** @param {{basePhotos:any[], addPhotos:any[]}} o */
  async function doEstimate(o) {
    try {
      const st = ctx.getStore();
      if (!st) return bad('stockage local indisponible');
      const model = ctx.getModel();
      if (!model) return bad('données de zones pas encore chargées');
      const t0 = performance.now();
      const nowS = nowSec();
      const l = await st.listSorties({ withTrack: true });
      if (!l.ok) return bad('lecture des sorties impossible : ' + l.error);
      const base = o.basePhotos ?? [], all = base.concat(o.addPhotos ?? []);
      const a = await runReplay(replayPayload(model, l.data, nowS, photoSorties(base, ctx.cfg)));
      if (!a.ok) return bad(a.error);
      const b = await runReplay(replayPayload(model, l.data, nowS, photoSorties(all, ctx.cfg)));
      if (!b.ok) return bad(b.error);
      /** @param {any} r */
      const sum = (r) => { const t = avecBonus(r); return {
        totalXp: t.totalXp, level: t.level, explored: r.finalExploredCount, pois: r.discoveredPoiCount, masteries: r.masteredZones.length,
        zonesEntered: r.perSortie.reduce((/** @type {number} */ n, /** @type {any} */ s) => n + s.zonesFirst.length, 0),
      }; };
      const A = sum(a.data), B = sum(b.data);
      // Communes touchées : zones qui reçoivent au moins une cellule explorée de plus avec ces photos.
      let touched = 0;
      const za = a.data.zoneCells, zb = b.data.zoneCells;
      if (za && zb) for (let z = 0; z < zb.length; z++) if (zb[z] > za[z]) touched++;
      return { ok: true, error: null, data: { before: A, after: B, ms: performance.now() - t0, gain: {
        newCells: B.explored - A.explored, xp: B.totalXp - A.totalXp, pois: B.pois - A.pois, zonesEntered: B.zonesEntered - A.zonesEntered, zonesTouched: touched, masteries: B.masteries - A.masteries,
        levelFrom: A.level.level, levelTo: B.level.level, progressFrom: A.level.progress, progressTo: B.level.progress,
      } } };
    } catch (e) {
      console.error('progress-service | estimation du gain des photos impossible', e);
      return bad('estimation du gain impossible : ' + msg(e));
    }
  }

  return { readCache, compute, poiDiscoveries, estimatePhotoGain };
}
