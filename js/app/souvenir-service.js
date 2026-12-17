// @ts-check
/**
 * souvenir-service.js — couche SERVICE des souvenirs (docs/SPEC_SOUVENIRS.md ; étapes S9, S13, S14 côté service) : orchestre le
 * cœur (core/souvenirs*.js, photo-extract.js), les Workers et le Store, SANS aucune interface. Les écrans (Phase 2) n'appellent
 * jamais le Store ni les Workers directement : ils passent par ces fonctions.
 *
 * Chaîne d'un import de photos (rien n'est enregistré avant la confirmation du joueur) :
 *   startPhotoRead(files)  -> lecture par lots dans un Worker (annulable, avec progression) ; AUCUNE écriture
 *   prepareImport(store, …) -> revue : comptes, doublons, zones d'exclusion mémorisées, groupes denses PROPOSÉS, hors carte
 *   commitImport(store, review, choices) -> après choix explicite : écriture par tranches de 5 000 points + zones à mémoriser
 *   ensureSouvenirPlane(store, …) -> plan « souvenir » dérivé (cache `meta.souvenirPlane` s'il est à jour, sinon Worker)
 * Déclaration manuelle : declareSouvenir. Mode libre : getFreeMode / setFreeMode (réglage local, désactivé par défaut).
 *
 * ISOLATION : ce module n'importe ni progress.js, ni poi.js, ni mastery.js, ni discover.js (hors rastérisation du plan) ; aucune de
 * ses fonctions ne lit ni n'écrit les sorties, les blocs de découverte, `progress` ou les réglages de véhicule : une ÉPINGLE déclarée
 * n'apporte ni XP, ni lieu, ni maîtrise.
 * Lot 3 : une PHOTO compte désormais comme une trace (sorties photo dérivées, core/photo-trace.js, branchées par photo-service.js : ce n'est pas
 * ici). Quand le réglage `photosAsTraces` est actif, le plan « souvenir » (lavis sépia), les % souvenirs et les communes « en souvenir »
 * ne portent plus que les ÉPINGLES (`ensureSouvenirPlane({pinsOnly:true})`) ; réglage coupé : tout comme avant.
 *
 * Contrat : toutes les fonctions asynchrones ne lèvent jamais et renvoient {ok, error, data}.
 */
import { extractPhotoPoints } from '../core/photo-extract.js';
import { pointsFromPhotos, buildImportReview, applyReviewChoices, makeBatchId } from '../core/souvenir-import.js';
import { souvenirFromDeclaration, dedupeSouvenirs } from '../core/souvenirs.js';
import { rasterizeSouvenirs, souvenirPlaneSignature, countOutsideMap, makeLocator } from '../core/souvenir-plane.js';
import { souvenirStats, summarizeSouvenirs, isFreeMode, FREE_MODE_SETTING, displayStats, aggregateSouvenirs } from '../core/souvenir-stats.js';
import { aggregateByDept } from '../core/zones.js';
import { aggregate } from '../core/areas.js';
import { buildTimeline } from '../core/souvenir-timeline.js';
import { configGridKey } from '../core/config.js';
import { contentHash } from '../core/dedup.js';
import { fromChunks, createSparse, chunks as sparseChunks } from '../core/sparse-plane.js';

/** Points écrits par transaction lors d'un import (SPEC §8). */
export const WRITE_CHUNK = 5000;
/** Au-delà, le plan n'est pas mis en cache (il se recalcule en ~0,5 s) : évite un enregistrement de plusieurs dizaines de Mo. */
export const MAX_CACHED_BLOCKS = 20000;

/** @typedef {import('../core/souvenirs.js').Souvenir} Souvenir */
/** @typedef {{ok:true,error:null,data:any}|{ok:false,error:string,data:null}} Result */
/** @typedef {{postMessage:(m:any, t?:any[])=>void, terminate:()=>void, onmessage:any, onerror:any, onmessageerror?:any}} WorkerLike */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }
/** @returns {string} aléa de 8 caractères [a-z0-9] pour un identifiant de lot (pas de secret : unicité seulement) */
function nonce() { return Math.random().toString(36).slice(2, 10).padEnd(8, '0'); }

/**
 * Crée un Worker du module (null si les Workers ne sont pas disponibles).
 * @param {'photo'|'plane'} kind
 * @returns {WorkerLike|null}
 */
export function defaultCreateWorker(kind) {
  if (typeof Worker === 'undefined') return null;
  const url = kind === 'photo' ? new URL('./souvenir-import-worker.js', import.meta.url) : new URL('./souvenir-plane-worker.js', import.meta.url);
  return /** @type {any} */ (new Worker(url, { type: 'module' }));
}

/**
 * Lance la LECTURE des photos choisies (aucune écriture nulle part). Dans un Worker ; si les Workers sont indisponibles ou ne
 * démarrent pas, la même lecture est faite dans le fil courant (par lots, donc l'interface respire entre deux lots).
 * @param {ArrayLike<any>} files fichiers choisis (références)
 * @param {{cfg:{souvenirs:{readBytes:number,batchFiles:number}}, onProgress?:(p:import('../core/photo-extract.js').ExtractProgress)=>void, createWorker?:(kind:'photo'|'plane')=>WorkerLike|null}} o
 * @returns {{cancel:()=>void, result:Promise<{ok:true,error:null,data:{cancelled:boolean, photos:import('../core/photo-extract.js').ExtractedPhotos|null, counts:import('../core/photo-extract.js').ExtractProgress, stats:any}}|{ok:false,error:string,data:null}>}}
 *   `cancel()` arrête entre deux fichiers (le résultat est alors `cancelled:true`, sans aucun point)
 */
export function startPhotoRead(files, o) {
  let cancelled = false;
  /** @type {WorkerLike|null} */
  let worker = null;
  const params = { readBytes: o.cfg.souvenirs.readBytes, batchFiles: o.cfg.souvenirs.batchFiles };
  const progress = (/** @type {any} */ p) => { try { if (o.onProgress) o.onProgress(p); } catch (e) { console.error('souvenir-service | onProgress en échec', e); } };
  const stop = () => { try { if (worker) worker.terminate(); } catch (e) { console.error('souvenir-service | arrêt du Worker photos impossible (déjà arrêté ?) | worker=photo', e); } worker = null; };

  const fallback = () => extractPhotoPoints(files, { ...params, onProgress: progress, isCancelled: () => cancelled });

  const result = (async () => {
    try {
      try { worker = (o.createWorker ?? defaultCreateWorker)('photo'); } catch (e) { console.error('souvenir-service | Worker photos indisponible, lecture dans le fil courant', e); worker = null; }
      if (!worker) return await fallback();
      const w = worker;
      return await new Promise((resolve) => {
        w.onmessage = (ev) => {
          const m = ev.data;
          if (!m) return;
          if (m.type === 'progress') progress({ processed: m.processed, total: m.total, withLocation: m.withLocation, withoutLocation: m.withoutLocation, errors: m.errors });
          else if (m.type === 'done') { stop(); resolve({ ok: true, error: null, data: { cancelled: false, photos: m.photos, counts: m.counts, stats: m.stats } }); }
          else if (m.type === 'cancelled') { stop(); resolve({ ok: true, error: null, data: { cancelled: true, photos: null, counts: m.counts, stats: null } }); }
          else if (m.type === 'fatal') { stop(); resolve(bad('lecture des photos impossible : ' + m.error)); }
        };
        w.onerror = (ev) => { console.error('souvenir-service | erreur du Worker photos', ev && ev.message); stop(); resolve(bad('lecture des photos interrompue par une erreur du Worker')); };
        w.postMessage({ type: 'start', files, ...params });
      });
    } catch (e) {
      console.error('souvenir-service | lecture des photos', e);
      stop();
      return bad('lecture des photos impossible : ' + msg(e));
    }
  })();

  return {
    cancel() {
      cancelled = true;
      try { if (worker) worker.postMessage({ type: 'cancel' }); } catch (e) { console.error('souvenir-service | annulation', e); }
    },
    result,
  };
}

/**
 * Prépare la revue d'un import (AUCUNE écriture) à partir du résultat de `startPhotoRead` : points, doublons déjà enregistrés,
 * zones d'exclusion mémorisées, groupes denses proposés, hors carte.
 * @param {any} store Store ouvert
 * @param {{photos:import('../core/photo-extract.js').ExtractedPhotos, counts:import('../core/photo-extract.js').ExtractProgress}} read data d'un `startPhotoRead` non annulé
 * @param {{cfg:{souvenirs:{clusterRadiusM:number,clusterMinCount:number}}, nowS:number, locate?:(latMicro:number,lonMicro:number)=>boolean}} o
 * @returns {Promise<Result>} data : ImportReview (core/souvenir-import.js)
 */
export async function prepareImport(store, read, o) {
  try {
    if (!store || !read || !read.photos) return bad('prepareImport: lecture des photos absente');
    const b = makeBatchId(o.nowS, nonce());
    if (!b.ok) return b;
    const pts = pointsFromPhotos(read.photos, { batch: b.data, addedAt: o.nowS });
    if (!pts.ok) return pts;
    const ids = await store.listSouvenirIds();
    if (!ids.ok) return bad('lecture des souvenirs existants impossible : ' + ids.error);
    const zones = await store.getSouvenirExclusions();
    if (!zones.ok) return bad('lecture des zones d\'exclusion impossible : ' + zones.error);
    return buildImportReview(pts.data.points, {
      batch: b.data, addedAt: o.nowS,
      counts: { files: read.counts.total, withPosition: read.counts.withLocation, withoutPosition: read.counts.withoutLocation, errors: read.counts.errors, invalidPoints: pts.data.invalid },
      existingIds: ids.data, exclusions: zones.data, cluster: o.cfg.souvenirs, locate: o.locate,
    });
  } catch (e) {
    console.error('souvenir-service | préparation de la revue', e);
    return bad('préparation de la revue impossible : ' + msg(e));
  }
}

/**
 * ENREGISTRE les points d'une revue après les choix explicites du joueur : points par tranches de 5 000 (chacune atomique ;
 * l'écriture est idempotente, relancer après un échec ne crée aucun doublon), puis zones d'exclusion à mémoriser (locales).
 * @param {any} store
 * @param {import('../core/souvenir-import.js').ImportReview} review
 * @param {{exclude?:string[], remember?:string[]}} choices groupes à exclure / dont la zone est mémorisée (aucun par défaut : tout est gardé)
 * @param {{nowS:number, onProgress?:(p:{written:number,total:number})=>void, chunkSize?:number}} o
 * @returns {Promise<Result>} data : {written, excluded, zonesSaved, warnings:string[]}
 */
export async function commitImport(store, review, choices, o) {
  try {
    if (!store) return bad('commitImport: base indisponible');
    const a = applyReviewChoices(review, { exclude: choices?.exclude, remember: choices?.remember, createdAt: o.nowS });
    if (!a.ok) return a;
    const { points, excluded, zonesToRemember } = a.data;
    const size = Number.isInteger(o.chunkSize) && /** @type {number} */ (o.chunkSize) > 0 ? /** @type {number} */ (o.chunkSize) : WRITE_CHUNK;
    let written = 0;
    for (let i = 0; i < points.length; i += size) {
      const r = await store.addSouvenirs(points.slice(i, i + size));
      if (!r.ok) return bad(`écriture des souvenirs interrompue après ${written} point(s) : ${r.error} (relancer l'import ne créera aucun doublon)`);
      written += r.data.written;
      try { if (o.onProgress) o.onProgress({ written, total: points.length }); } catch (e) { console.error('souvenir-service | onProgress en échec', e); }
    }
    /** @type {string[]} */
    const warnings = [];
    let zonesSaved = true;
    if (zonesToRemember.length > 0) {
      zonesSaved = false;
      const cur = await store.getSouvenirExclusions();
      if (!cur.ok) warnings.push('zones d\'exclusion non mémorisées : ' + cur.error);
      else {
        const merged = new Map(cur.data.map((/** @type {any} */ z) => [z.id, z]));
        for (const z of zonesToRemember) merged.set(z.id, z);
        const w = await store.setSouvenirExclusions([...merged.values()]);
        if (w.ok) zonesSaved = true; else warnings.push('zones d\'exclusion non mémorisées : ' + w.error);
      }
    }
    return { ok: true, error: null, data: { written, excluded, zonesSaved, warnings } };
  } catch (e) {
    console.error('souvenir-service | écriture de l\'import', e);
    return bad('écriture des souvenirs impossible : ' + msg(e));
  }
}

/**
 * Déclaration manuelle (épingle) : lieu (degrés), rayon (50..1000 m, sinon rayon de config), date ou période. Aucun texte libre.
 * @param {any} store
 * @param {{latDeg:number, lonDeg:number, radiusM?:number|null, t?:number|null, tEnd?:number|null}} d
 * @param {{nowS:number}} o
 * @returns {Promise<Result>} data : {point, added} (added=false : ce point existait déjà)
 */
export async function declareSouvenir(store, d, o) {
  try {
    if (!store) return bad('declareSouvenir: base indisponible');
    const b = makeBatchId(o.nowS, nonce());
    if (!b.ok) return b;
    const p = souvenirFromDeclaration(d, { batch: b.data, addedAt: o.nowS });
    if (!p.ok) return p;
    const before = await store.countSouvenirs();
    if (!before.ok) return bad(before.error);
    const w = await store.addSouvenirs([p.data]);
    if (!w.ok) return w;
    const after = await store.countSouvenirs();
    return { ok: true, error: null, data: { point: p.data, added: after.ok ? after.data > before.data : true } };
  } catch (e) {
    console.error('souvenir-service | déclaration', e);
    return bad('déclaration impossible : ' + msg(e));
  }
}

/**
 * Restaure les souvenirs d'une sauvegarde (réimport) : seuls les points ABSENTS sont écrits (empreinte = clé), par tranches de
 * 5 000, chacune atomique ; un point déjà présent n'est jamais remplacé. Les zones d'exclusion ne font pas partie des sauvegardes.
 * @param {any} store
 * @param {Souvenir[]} points points déjà validés par decodeBackup
 * @param {{chunkSize?:number}} [o]
 * @returns {Promise<Result>} data : {added, alreadyThere}
 */
export async function restoreSouvenirs(store, points, o = {}) {
  try {
    if (!store) return bad('restoreSouvenirs: base indisponible');
    if (!Array.isArray(points) || points.length === 0) return { ok: true, error: null, data: { added: 0, alreadyThere: 0 } };
    const ids = await store.listSouvenirIds();
    if (!ids.ok) return bad('lecture des souvenirs existants impossible : ' + ids.error);
    const d = dedupeSouvenirs(points, ids.data);
    if (!d.ok) return d;
    const size = Number.isInteger(o.chunkSize) && /** @type {number} */ (o.chunkSize) > 0 ? /** @type {number} */ (o.chunkSize) : WRITE_CHUNK;
    let added = 0;
    for (let i = 0; i < d.data.kept.length; i += size) {
      const w = await store.addSouvenirs(d.data.kept.slice(i, i + size));
      if (!w.ok) return bad(`restauration des souvenirs interrompue après ${added} point(s) : ${w.error} (relancer le réimport ne créera aucun doublon)`);
      added += w.data.written;
    }
    return { ok: true, error: null, data: { added, alreadyThere: d.data.alreadyStored + d.data.inBatch } };
  } catch (e) {
    console.error('souvenir-service | restauration', e);
    return bad('restauration des souvenirs impossible : ' + msg(e));
  }
}

/**
 * Plan « souvenir » à jour : relu du cache `meta.souvenirPlane` si sa clé (SHA-256 de la grille, du rayon et de l'ensemble des
 * points) est la bonne, sinon rastérisé dans un Worker (repli : fil courant) puis mis en cache (sauf s'il dépasse MAX_CACHED_BLOCKS).
 * C'est une donnée DÉRIVÉE : tout est recalculable depuis les points.
 * @param {any} store
 * @param {{grid:import('../core/grid-bands.js').BandGrid, cfg:any, createWorker?:(kind:'photo'|'plane')=>WorkerLike|null, pinsOnly?:boolean}} o
 *   pinsOnly (Lot 3, photos comptées comme des traces) : le plan ne porte que les épingles déclarées ; `points` (retour) reste la liste COMPLÈTE
 * @returns {Promise<Result>} data : {plane, points:Souvenir[], key, fromCache, cells, ms}
 */
export async function ensureSouvenirPlane(store, o) {
  try {
    const t0 = performance.now();
    if (!store) return bad('ensureSouvenirPlane: base indisponible');
    const ls = await store.listSouvenirs();
    if (!ls.ok) return bad('lecture des souvenirs impossible : ' + ls.error);
    /** @type {Souvenir[]} */
    const points = ls.data;
    const empty = createSparse(o.grid);
    if (!empty.ok) return empty;
    if (points.length === 0) return { ok: true, error: null, data: { plane: empty.data, points, key: '', fromCache: false, cells: 0, ms: performance.now() - t0 } };
    /** @type {Souvenir[]} points portés par le plan (épingles seules si les photos comptent comme des traces) */
    const planPoints = o.pinsOnly === true ? points.filter((p) => p.prov === 'declaree') : points;
    if (planPoints.length === 0) return { ok: true, error: null, data: { plane: empty.data, points, key: '', fromCache: false, cells: 0, ms: performance.now() - t0 } };
    const sig = souvenirPlaneSignature(configGridKey(o.cfg), o.cfg.souvenirs.radiusM, planPoints);
    if (!sig.ok) return sig;
    const h = await contentHash(new TextEncoder().encode(sig.data));
    if (!h.ok) return bad(h.error);
    const key = h.data;
    const cached = await store.getSouvenirPlane();
    if (cached.ok && cached.data && cached.data.key === key) {
      const p = fromChunks(o.grid, cached.data.chunks);
      if (p.ok) {
        let cells = 0;
        for (const c of cached.data.chunks) for (let i = 0; i < c.bits.length; i++) { let v = c.bits[i]; while (v) { cells += v & 1; v >>= 1; } }
        return { ok: true, error: null, data: { plane: p.data, points, key, fromCache: true, cells, ms: performance.now() - t0 } };
      }
      console.error('souvenir-service | cache du plan illisible, recalcul | %s', p.error);
    }
    const c = await computePlaneChunks(planPoints, o.cfg, o.grid, o.createWorker);
    if (!c.ok) return c;
    const p = fromChunks(o.grid, c.data.chunks);
    if (!p.ok) return bad('plan souvenir invalide : ' + p.error);
    if (c.data.chunks.length <= MAX_CACHED_BLOCKS) {
      const w = await store.setSouvenirPlane({ key, chunks: c.data.chunks });
      if (!w.ok) console.error('souvenir-service | cache du plan non enregistré (sans gravité : recalculable) | %s', w.error);
    }
    return { ok: true, error: null, data: { plane: p.data, points, key, fromCache: false, cells: c.data.cells, ms: performance.now() - t0 } };
  } catch (e) {
    console.error('souvenir-service | plan souvenir', e);
    return bad('plan souvenir impossible : ' + msg(e));
  }
}

/**
 * Rastérise les points dans un Worker (repli : fil courant).
 * @param {Souvenir[]} points @param {any} cfg @param {any} grid @param {((k:'photo'|'plane')=>WorkerLike|null)=} createWorker
 * @returns {Promise<{ok:true,error:null,data:{chunks:{key:number,bits:Uint8Array}[], cells:number}}|{ok:false,error:string,data:null}>}
 */
async function computePlaneChunks(points, cfg, grid, createWorker) {
  /** @type {WorkerLike|null} */
  let w = null;
  try { w = (createWorker ?? defaultCreateWorker)('plane'); } catch (e) { console.error('souvenir-service | Worker du plan indisponible, calcul dans le fil courant', e); w = null; }
  if (w) {
    const worker = w;
    const viaWorker = await new Promise((resolve) => {
      worker.onmessage = (ev) => {
        const m = ev.data;
        if (!m) return;
        if (m.type === 'done') resolve({ ok: true, error: null, data: { chunks: m.chunks, cells: m.cells } });
        else if (m.type === 'fatal') resolve(bad(m.error));
      };
      worker.onerror = (ev) => { console.error('souvenir-service | erreur du Worker du plan', ev && ev.message); resolve(bad('erreur du Worker du plan')); };
      const n = points.length;
      const lat = new Int32Array(n), lon = new Int32Array(n), r = new Uint16Array(n);
      for (let i = 0; i < n; i++) { lat[i] = points[i].lat; lon[i] = points[i].lon; r[i] = points[i].r ?? 0; }
      worker.postMessage({ type: 'start', cfg, lat, lon, r }, [lat.buffer, lon.buffer, r.buffer]);
    });
    try { worker.terminate(); } catch (e) { console.error('souvenir-service | arrêt du Worker du plan impossible (déjà arrêté ?) | worker=plane', e); }
    // Un Worker qui échoue ne doit pas coûter les souvenirs : repli sur le fil courant.
    if (/** @type {any} */ (viaWorker).ok) return /** @type {any} */ (viaWorker);
    console.error('souvenir-service | Worker du plan en échec, calcul dans le fil courant | %s', /** @type {any} */ (viaWorker).error);
  }
  const r = rasterizeSouvenirs(grid, points, cfg);
  if (!r.ok) return r;
  return { ok: true, error: null, data: { chunks: sparseChunks(r.data.plane), cells: r.data.cells } };
}

/**
 * Vue d'ensemble des souvenirs pour le Profil et les listes (pure, synchrone) : % par zone, communes en souvenir, hors carte.
 * @param {{points:Souvenir[], plane:import('../core/sparse-plane.js').SparsePlane, grid:import('../core/grid-bands.js').BandGrid, raster:import('../core/zones.js').ZoneRaster,
 *   zones:import('../core/zones.js').Zone[], accessible:import('../core/sparse-plane.js').SparsePlane|null, explored:import('../core/sparse-plane.js').SparsePlane,
 *   baseStats?:import('../core/zones.js').ZoneStat[], cfg:{xp:{zoneEnterMinCells:number}}}} d
 * @returns {Result} data : {sstats, summary, outside}
 */
export function souvenirOverview(d) {
  try {
    const s = souvenirStats(d.plane, d.explored, d.raster, d.accessible, d.zones, d.baseStats);
    if (!s.ok) return s;
    const o = countOutsideMap(d.grid, d.raster, d.points);
    if (!o.ok) return o;
    const sum = summarizeSouvenirs({ points: d.points, sstats: s.data, outside: o.data.outside, cfg: d.cfg });
    if (!sum.ok) return sum;
    return { ok: true, error: null, data: { sstats: s.data, summary: sum.data, outside: o.data } };
  } catch (e) {
    console.error('souvenir-service | vue d\'ensemble', e);
    return bad('vue d\'ensemble des souvenirs impossible : ' + msg(e));
  }
}

/**
 * Mode libre (réglage local, DÉSACTIVÉ par défaut) : lecture.
 * @param {any} store @returns {Promise<Result>} data : boolean
 */
export async function getFreeMode(store) {
  try {
    if (!store) return { ok: true, error: null, data: false };
    const s = await store.getSettings();
    if (!s.ok) return bad(s.error);
    return { ok: true, error: null, data: isFreeMode(s.data) };
  } catch (e) {
    return bad('lecture du mode libre impossible : ' + msg(e));
  }
}

/**
 * Mode libre : écriture. Les autres réglages sont conservés ; désactiver retire la clé (retour à la valeur par défaut).
 * N'a aucun effet sur l'XP, le niveau, les lieux, la maîtrise, les titres ni la série (aucun de ces calculs ne lit ce réglage).
 * @param {any} store @param {boolean} on @returns {Promise<Result>} data : boolean (valeur enregistrée)
 */
export async function setFreeMode(store, on) {
  try {
    if (!store) return bad('setFreeMode: base indisponible');
    const cur = await store.getSettings();
    if (!cur.ok) return bad(cur.error);
    const next = { ...cur.data };
    if (on === true) next[FREE_MODE_SETTING] = true; else delete next[FREE_MODE_SETTING];
    const w = await store.setSettings(next);
    if (!w.ok) return w;
    return { ok: true, error: null, data: on === true };
  } catch (e) {
    console.error('souvenir-service | mode libre', e);
    return bad('enregistrement du mode libre impossible : ' + msg(e));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Phase 2 (interface) : accès que les écrans utilisent à la place du Store. Tout reste sans DOM, sans exception.
// ---------------------------------------------------------------------------------------------------------------------

/** Clé du réglage « Afficher les souvenirs sur la carte » : seule la valeur `false` l'éteint (absent = allumé). */
export const SHOW_ON_MAP_SETTING = 'souvenirsShowOnMap';

/**
 * Tous les points souvenir (triés par date, sans date en dernier).
 * @param {any} store @returns {Promise<Result>} data : Souvenir[]
 */
export async function listSouvenirPoints(store) {
  try {
    if (!store) return { ok: true, error: null, data: [] };
    const r = await store.listSouvenirs();
    if (!r.ok) return bad('lecture des souvenirs impossible : ' + r.error);
    return { ok: true, error: null, data: r.data };
  } catch (e) {
    console.error('souvenir-service | liste des souvenirs', e);
    return bad('lecture des souvenirs impossible : ' + msg(e));
  }
}

/**
 * Supprime des souvenirs (Carnet) : un point ou un jour (`{ids}`), un lot d'import (`{batch}`), tout (`{all:true}`).
 * Une seule transaction ; le plan dérivé est jeté dans la même transaction (il se recalcule depuis les points restants).
 * @param {any} store @param {{all?:true, ids?:string[], batch?:string}} filter @returns {Promise<Result>} data : {deleted}
 */
export async function deleteSouvenirs(store, filter) {
  try {
    if (!store) return bad('deleteSouvenirs: base indisponible');
    // Un seul critère à la fois (comme le Store) : un filtre multi-critères est AMBIGU, et appliquer le plus large (ex. tout le lot
    // quand on visait un point du lot) serait destructif. Les clés absentes ou `undefined` ne comptent pas.
    const nKeys = filter ? ['all', 'ids', 'batch'].filter((k) => /** @type {any} */ (filter)[k] !== undefined).length : 0;
    if (nKeys > 1) return bad('deleteSouvenirs: un seul critère de suppression à la fois (all, ids ou batch)');
    const ok = filter && ((filter.all === true) || (typeof filter.batch === 'string' && filter.batch) || (Array.isArray(filter.ids) && filter.ids.length > 0));
    if (!ok) return bad('deleteSouvenirs: critère de suppression invalide');
    const r = await store.deleteSouvenirs(filter.all === true ? { all: true } : filter.batch ? { batch: filter.batch } : { ids: filter.ids });
    if (!r.ok) return bad('suppression impossible : ' + r.error);
    return { ok: true, error: null, data: { deleted: r.data.deleted } };
  } catch (e) {
    console.error('souvenir-service | suppression', e);
    return bad('suppression impossible : ' + msg(e));
  }
}

/**
 * Réglages d'affichage des souvenirs : afficher sur la carte (défaut oui), mode libre (défaut non, ne concerne plus que les ÉPINGLES quand les
 * photos comptent comme des traces).
 * @param {any} store @returns {Promise<Result>} data : {showOnMap, freeMode}
 */
export async function getSouvenirPrefs(store) {
  try {
    if (!store) return { ok: true, error: null, data: { showOnMap: true, freeMode: false } };
    const s = await store.getSettings();
    if (!s.ok) return bad(s.error);
    return { ok: true, error: null, data: { showOnMap: s.data[SHOW_ON_MAP_SETTING] !== false, freeMode: isFreeMode(s.data) } };
  } catch (e) {
    return bad('lecture des réglages des souvenirs impossible : ' + msg(e));
  }
}

/**
 * Lot 3 : les photos comptent-elles comme des traces ? (réglage `photosAsTraces`, LECTURE seule : il est écrit par photo-service.js).
 * Sert uniquement à n'afficher en sépia et à ne compter dans les % souvenirs que les épingles. Faux si le réglage est absent ou illisible.
 * @param {any} store @returns {Promise<Result>} data : boolean
 */
export async function getPhotosAsTraces(store) {
  try {
    if (!store) return { ok: true, error: null, data: false };
    const s = await store.getSettings();
    if (!s.ok) return bad(s.error);
    return { ok: true, error: null, data: s.data.photosAsTraces === true };
  } catch (e) {
    console.error('souvenir-service | lecture du réglage des photos', e);
    return bad('lecture du réglage des photos impossible : ' + msg(e));
  }
}

/**
 * Interrupteur « Afficher les souvenirs » : n'agit que sur le rendu de la carte, rien d'autre.
 * @param {any} store @param {boolean} on @returns {Promise<Result>} data : boolean (valeur enregistrée)
 */
export async function setShowSouvenirs(store, on) {
  try {
    if (!store) return bad('setShowSouvenirs: base indisponible');
    const cur = await store.getSettings();
    if (!cur.ok) return bad(cur.error);
    const next = { ...cur.data };
    if (on === false) next[SHOW_ON_MAP_SETTING] = false; else delete next[SHOW_ON_MAP_SETTING];
    const w = await store.setSettings(next);
    if (!w.ok) return w;
    return { ok: true, error: null, data: on !== false };
  } catch (e) {
    console.error('souvenir-service | affichage des souvenirs', e);
    return bad('enregistrement du réglage impossible : ' + msg(e));
  }
}

/**
 * Zones d'exclusion mémorisées (locales, jamais exportées).
 * @param {any} store @returns {Promise<Result>} data : Exclusion[]
 */
export async function listExclusionZones(store) {
  try {
    if (!store) return { ok: true, error: null, data: [] };
    const r = await store.getSouvenirExclusions();
    if (!r.ok) return bad(r.error);
    return { ok: true, error: null, data: r.data };
  } catch (e) {
    return bad('lecture des zones d\'exclusion impossible : ' + msg(e));
  }
}

/**
 * Oublie une zone d'exclusion mémorisée (les points déjà importés ne sont pas touchés).
 * @param {any} store @param {string} id @returns {Promise<Result>} data : {remaining}
 */
export async function removeExclusionZone(store, id) {
  try {
    if (!store) return bad('removeExclusionZone: base indisponible');
    const cur = await store.getSouvenirExclusions();
    if (!cur.ok) return bad(cur.error);
    const next = cur.data.filter((/** @type {any} */ z) => z.id !== id);
    const w = await store.setSouvenirExclusions(next);
    if (!w.ok) return w;
    return { ok: true, error: null, data: { remaining: next.length } };
  } catch (e) {
    console.error('souvenir-service | zone d\'exclusion', e);
    return bad('suppression de la zone impossible : ' + msg(e));
  }
}

/**
 * Localisateur « le point est-il dans une zone installée ? » pour la revue d'import et le Carnet.
 * @param {import('../core/grid-bands.js').BandGrid} grid @param {import('../core/zones.js').ZoneRaster} raster
 * @returns {(latMicro:number, lonMicro:number)=>boolean}
 */
export function locatorFor(grid, raster) { return makeLocator(grid, raster); }

/**
 * Frise du Carnet (année > mois > jour, lots d'import).
 * @param {Souvenir[]} points @param {(latMicro:number, lonMicro:number)=>boolean} [locate] @returns {Result}
 */
export function timelineOf(points, locate) { return buildTimeline(points, { locate }); }

/**
 * Statistiques À AFFICHER (liste, fiche, choroplèthe) selon le mode libre. Mode normal : le bundle de base rendu tel quel (même
 * référence). Mode libre : union exploré + souvenir, départements et total recalculés. N'alimente que l'affichage.
 * @param {import('./zones-data.js').StatsBundle} bundle @param {import('../core/souvenir-stats.js').SouvZoneStat[]|null} sstats
 * @param {import('../core/zones.js').Zone[]} zones @param {boolean} freeMode
 * @returns {Result} data : {bundle, withSouvenirs}
 */
export function displayBundle(bundle, sstats, zones, freeMode) {
  try {
    const d = displayStats(bundle.stats, sstats, freeMode);
    if (!d.ok) return d;
    if (!d.data.withSouvenirs) return { ok: true, error: null, data: { bundle, withSouvenirs: false } };
    const stats = d.data.stats;
    let e = 0, a = 0;
    for (const s of stats) { e += s.explored; a += s.accessible; }
    return { ok: true, error: null, data: { bundle: { stats, byDept: aggregateByDept(stats, zones), total: { explored: e, accessible: a, pct: a > 0 ? e / a : 0 } }, withSouvenirs: true } };
  } catch (e) {
    return bad('statistiques affichées impossibles : ' + msg(e));
  }
}

/**
 * Agrégats par nœud de la hiérarchie à partir de stats d'affichage (mode libre) : mêmes règles que le modèle de zones.
 * @param {import('../core/areas.js').AreaTree} tree @param {import('../core/zones.js').ZoneStat[]} stats @param {any} states états de maîtrise (ou null)
 * @returns {Result} data : Map<string, AreaAgg>
 */
export function displayAggregate(tree, stats, states) {
  try { return aggregate(tree, stats, states); } catch (e) { return bad('agrégats affichés impossibles : ' + msg(e)); }
}

/**
 * Agrégats souvenir par nœud (Σ numérateurs / Σ dénominateurs).
 * @param {import('../core/areas.js').AreaTree} tree @param {import('../core/souvenir-stats.js').SouvZoneStat[]} sstats @returns {Result}
 */
export function souvenirAggregate(tree, sstats) { return aggregateSouvenirs(tree, sstats); }
