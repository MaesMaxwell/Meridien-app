// @ts-check
/**
 * pack-store.js — stockage et téléchargement des « morceaux » de région (docs/SPEC_REGIONS_A_LA_DEMANDE.md §3.3-3.4, lot R1c).
 *
 * C'est le SEUL module de la page qui touche à l'API de cache du navigateur (règle figée par test statique) et il ne contient
 * AUCUN appel réseau direct : tout téléchargement passe par `streamLocal` d'origin-files.js (point de sortie unique, derrière
 * resolveLocal). Le Service Worker lit ce cache mais n'y écrit jamais (sauf la migration des Alpes, lot R1e, pas ici).
 *
 * Cache dédié « mregion-v1 » : son nom ne commence JAMAIS par « meridien- », sinon sw.js le supprimerait à chaque mise à jour.
 * `installed.json` (dans ce même cache) est la source de vérité : par morceau, version, empreintes vérifiées, octets, date,
 * état (complet / incomplet / allégé) et champ `migration` (réservé à R1e, conservé tel quel ici).
 *
 * Règles : aucun téléchargement sans geste explicite de l'utilisateur (`fromUserGesture:true` exigé) ; un seul téléchargement
 * à la fois ; chaque fichier est vérifié (taille puis SHA-256) AVANT d'être rangé ; installed.json n'est réécrit qu'après
 * vérification. Contrat : fonctions publiques async, ne lèvent jamais, renvoient {ok, error, data}.
 *
 * Lot B6 : à version égale, seuls les fichiers dont l'empreinte a changé sont retéléchargés. Ils sont d'abord mis en ATTENTE dans un
 * cache à part (STAGE_CACHE) et ne remplacent les anciens qu'une fois tous vérifiés : la région reste utilisable hors ligne tant que
 * la mise à jour n'est pas complète. Champs additifs d'installed.json : `revision` (nombre de mises à jour) et `maj` (recopie en cours).
 *
 * Lot R1e : `installed.json` porte aussi un champ `migration` de HAUT NIVEAU (« faite », « rien », « partielle », « abandonnée »),
 * écrit par sw.js (migration des Alpes depuis l'ancien précache) ; il est conservé tel quel par toutes les écritures ci-dessous.
 * `abandonMigration` (sortie de secours, sur choix de l'utilisateur) est la seule écriture de ce champ côté page.
 */
import { resolveLocal as defaultResolve, streamLocal as defaultStream } from './origin-files.js';
import { pendingFiles } from '../core/catalog.js';

/** Nom du cache des morceaux (ne doit pas commencer par « meridien- », cf. sw.js). */
export const PACK_CACHE = 'mregion-v1';
/** Cache d'attente des mises à jour (lot B6) : jamais lu par le Service Worker, ni préfixé « meridien- ». */
export const STAGE_CACHE = 'mregion-maj-v1';
/** Clé (relative à la page) du registre des morceaux installés, rangé dans le cache lui-même. */
export const INSTALLED_PATH = 'mregion/installed.json';
const INSTALLED_FORMAT = 1;

/** @typedef {{ok:true,error:null,data:any}|{ok:false,error:string,data:null}} Result */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @template T @param {T} data */
function good(data) { return /** @type {{ok:true,error:null,data:T}} */ ({ ok: true, error: null, data }); }
/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));

/** SHA-256 hexadécimal d'un Blob (Web Crypto, hors réseau). @param {Blob} blob */
async function defaultSha256(blob) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  let h = '';
  for (let i = 0; i < d.length; i++) h += d[i].toString(16).padStart(2, '0');
  return h;
}

/** Type MIME servi pour un fichier rangé (le Service Worker le renvoie tel quel). @param {string} name */
function mimeOf(name) {
  if (name.endsWith('.json')) return 'application/json';
  if (name.endsWith('.gz')) return 'application/gzip';
  return 'application/octet-stream';
}

/**
 * Un nom de fichier de morceau ne contient ni dossier, ni remontée, ni schéma (le chemin vient d'un catalogue déjà validé,
 * mais on ne le suppose pas : défense là où l'URL est construite, §2.1).
 * @param {unknown} n
 */
const safeName = (n) => typeof n === 'string' && n !== '' && !/[\\/:]/.test(n) && !n.includes('..');

/**
 * Dossier relatif (terminé par « / ») d'un morceau : préfixe d'hôte du catalogue + chemin du morceau. Refuse tout hôte
 * absent de `catalog.hosts` et tout préfixe qui ne reste pas sur l'origine (schéma, « // », « .. », antislash).
 * @param {any} catalog catalogue validé
 * @param {any} piece morceau construit du catalogue
 * @returns {Result} data = dossier relatif
 */
export function pieceBase(catalog, piece) {
  try {
    if (!catalog || typeof catalog.hosts !== 'object' || !piece) return bad('pieceBase : catalogue ou morceau invalide');
    if (!Object.prototype.hasOwnProperty.call(catalog.hosts, piece.host)) return bad(`hôte « ${piece.host} » absent de catalog.hosts`);
    const prefix = catalog.hosts[piece.host];
    const rel = String(prefix) + String(piece.path);
    const weird = (/** @type {string} */ s) => /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) || s.startsWith('//') || s.includes('..') || s.includes('\\');
    if (typeof prefix !== 'string' || weird(prefix) || weird(rel)) return bad(`préfixe d'hôte refusé : ${rel}`);
    // Le chemin construit doit commencer par un préfixe listé dans catalog.hosts (jamais autre chose).
    if (!Object.values(catalog.hosts).some((h) => typeof h === 'string' && rel.startsWith(h))) return bad(`chemin hors catalog.hosts : ${rel}`);
    if (!rel.endsWith('/')) return bad(`dossier de morceau sans « / » final : ${rel}`);
    return good(rel);
  } catch (e) {
    console.error('pack-store | pieceBase | reason=%s', msg(e), e);
    return bad('pieceBase : ' + msg(e));
  }
}

/**
 * Fabrique le magasin de morceaux. Toutes les dépendances sont injectables (tests : faux cache, faux flux, faux Wake Lock).
 * @param {{
 *   caches?: any, stream?: typeof defaultStream, resolve?: typeof defaultResolve, sha256?: (b:Blob)=>Promise<string>,
 *   storage?: any, wakeLock?: any, now?: ()=>string, cacheName?: string
 * }} [deps]
 */
export function createPackStore(deps = {}) {
  const cacheName = deps.cacheName ?? PACK_CACHE;
  const cachesApi = () => deps.caches ?? /** @type {any} */ (globalThis).caches;
  const stream = deps.stream ?? defaultStream;
  const resolve = deps.resolve ?? defaultResolve;
  const sha256 = deps.sha256 ?? defaultSha256;
  const nav = () => /** @type {any} */ (globalThis).navigator;
  const storageApi = () => deps.storage ?? nav()?.storage;
  const wakeApi = () => deps.wakeLock ?? nav()?.wakeLock;
  const now = deps.now ?? (() => new Date().toISOString());
  let busy = false;

  /** Ouvre le cache des morceaux (le nom est contrôlé : jamais « meridien-… »). @returns {Promise<any>} */
  async function openCache() {
    if (cacheName.startsWith('meridien-')) throw new Error(`nom de cache interdit (préfixe meridien-) : ${cacheName}`);
    const c = cachesApi();
    if (!c) throw new Error('API de cache indisponible');
    return c.open(cacheName);
  }

  /** URL absolue (clé de cache) d'un chemin relatif. @param {string} rel @returns {string} */
  function keyOf(rel) {
    const r = resolve(rel);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  }

  /** Registre vide. */
  const emptyRegistry = () => ({ format: INSTALLED_FORMAT, pieces: /** @type {Record<string, any>} */ ({}) });

  /** @param {any} cache @returns {Promise<{format:number,pieces:Record<string,any>}>} lève si le registre est illisible */
  async function readRegistry(cache) {
    const r = await cache.match(keyOf(INSTALLED_PATH));
    if (!r) return emptyRegistry();
    const j = await r.json();
    if (!j || j.format !== INSTALLED_FORMAT || typeof j.pieces !== 'object' || !j.pieces) throw new Error('installed.json : format inconnu');
    return j;
  }

  /** Écriture du registre en UNE seule opération (jamais d'état à moitié écrit). @param {any} cache @param {any} reg */
  async function writeRegistry(cache, reg) {
    const body = JSON.stringify(reg);
    await cache.put(keyOf(INSTALLED_PATH), new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));
  }

  /** Clés de cache (chemins relatifs) d'un fichier du registre : le fichier seul, ou ses parties. */
  function relKeys(/** @type {string} */ base, /** @type {string} */ name, /** @type {any} */ f) {
    return Array.isArray(f?.parts) ? f.parts.map((/** @type {any} */ p) => base + p.name) : [base + name];
  }

  /**
   * Registre des morceaux installés (lecture seule).
   * @returns {Promise<Result>} data = {format, pieces:{id:{id,version,state,bytes,date,files,...}}}
   */
  async function listInstalled() {
    try { return good(await readRegistry(await openCache())); }
    catch (e) { console.error('pack-store | listInstalled | reason=%s', msg(e), e); return bad('registre illisible : ' + msg(e)); }
  }

  /**
   * Contrôle de purge (§3.4) : tout fichier listé mais absent du cache fait passer le morceau « incomplet » (non chargé).
   * À appeler au démarrage. Ne télécharge rien.
   * @returns {Promise<Result>} data = {usable:string[], incomplete:string[]} (usable : complet ou allégé)
   */
  async function verifyInstalled() {
    try {
      const cache = await openCache();
      const reg = await readRegistry(cache);
      let changed = false;
      /** @type {string[]} */ const usable = [], incomplete = [];
      for (const [id, e] of Object.entries(reg.pieces)) {
        let missing = false;
        for (const [name, f] of Object.entries(e.files || {})) {
          for (const k of relKeys(e.base, name, f)) {
            if (!(await cache.match(keyOf(k)))) { missing = true; delete e.files[name]; break; }
          }
        }
        if (missing && e.state !== 'incomplet') { e.state = 'incomplet'; changed = true; }
        else if (missing) changed = true;
        (e.state === 'complet' || e.state === 'allégé' ? usable : incomplete).push(id);
      }
      if (changed) await writeRegistry(cache, reg);
      return good({ usable, incomplete });
    } catch (e) {
      console.error('pack-store | verifyInstalled | reason=%s', msg(e), e);
      return bad('vérification impossible : ' + msg(e));
    }
  }

  /**
   * Lit un fichier d'un morceau installé. Refuse si le morceau n'est pas « complet » ou « allégé », ou si le fichier est absent
   * (le chargeur ne lit jamais hors installed.json). Les parties sont recollées dans l'ordre.
   * @param {string} pieceId @param {string} name nom logique (ex. « zones.json »)
   * @returns {Promise<Result>} data = Blob
   */
  async function readFile(pieceId, name) {
    try {
      const cache = await openCache();
      const reg = await readRegistry(cache);
      const e = reg.pieces[pieceId];
      if (!e || (e.state !== 'complet' && e.state !== 'allégé')) return bad(`morceau « ${pieceId} » non installé`);
      const f = e.files?.[name];
      if (!f) return bad(`fichier « ${name} » absent du morceau « ${pieceId} »`);
      /** @type {Blob[]} */ const blobs = [];
      for (const k of relKeys(e.base, name, f)) {
        const r = await cache.match(keyOf(k));
        if (!r) return bad(`fichier « ${k} » absent du cache`);
        blobs.push(await r.blob());
      }
      return good(blobs.length === 1 ? blobs[0] : new Blob(blobs));
    } catch (e) {
      console.error('pack-store | readFile | piece=%s name=%s', pieceId, name, e);
      return bad('lecture impossible : ' + msg(e));
    }
  }

  /** Ordre de téléchargement : « jeu » d'abord, « carte » ensuite, puis le reste (§3.3). */
  function orderedNames(/** @type {any} */ piece) {
    const names = Object.keys(piece.files);
    const first = [...(piece.tiers?.game ?? []), ...(piece.tiers?.map ?? [])].filter((n) => names.includes(n));
    return [...new Set([...first, ...names])];
  }

  /**
   * Télécharge, vérifie et range UN fichier (ou chaque partie) ; ne touche pas au registre. Lève en cas d'échec.
   * @returns {Promise<void>}
   */
  async function fetchOne(/** @type {any} */ cache, /** @type {string} */ base, /** @type {string} */ name, /** @type {any} */ spec,
    /** @type {AbortSignal|undefined} */ signal, /** @type {(n:number)=>void} */ onBytes) {
    const units = Array.isArray(spec.parts) ? spec.parts : [{ name, bytes: spec.bytes, sha256: spec.sha256 }];
    for (const u of units) {
      if (!safeName(u.name)) throw new Error(`nom de fichier refusé : ${u.name}`);
      const rel = base + u.name;
      let counted = 0;
      const r = await stream(rel, {
        signal, packDownload: true,
        onChunk: (loaded) => { onBytes(loaded - counted); counted = loaded; },
      });
      if (!r.ok) throw new Error(r.error);
      const { blob, bytes } = r.data;
      onBytes(bytes - counted); // les octets reçus sans rappel sont comptés quand même
      if (bytes !== u.bytes) throw new Error(`${u.name} : taille ${bytes} reçue, ${u.bytes} attendue`);
      if ((await sha256(blob)) !== u.sha256) throw new Error(`${u.name} : empreinte SHA-256 différente du catalogue`);
      await cache.put(keyOf(rel), new Response(blob, { status: 200, headers: { 'content-type': mimeOf(u.name), 'content-length': String(bytes) } }));
    }
  }

  /**
   * Installe (ou reprend) un morceau. GESTE EXPLICITE OBLIGATOIRE : `opts.fromUserGesture === true`, sinon refus sans réseau.
   * Un seul téléchargement à la fois. Reprise : les fichiers déjà vérifiés (même SHA que le catalogue, présents dans le cache)
   * ne repartent pas. Annulation (signal) ou échec : les fichiers vérifiés restent, le morceau passe « incomplet ».
   * @param {any} catalog catalogue validé
   * @param {string} pieceId
   * @param {{fromUserGesture?:boolean, signal?:AbortSignal, onProgress?:(p:{pieceId:string,file:string,loaded:number,total:number,fileIndex:number,fileCount:number})=>void}} [opts]
   * @returns {Promise<Result>} data = {state:'complet', bytes, persisted:boolean|null}
   */
  async function installPiece(catalog, pieceId, opts = {}) {
    if (opts.fromUserGesture !== true) return bad('téléchargement refusé : il exige un geste explicite de l\'utilisateur');
    if (busy) return bad('un téléchargement est déjà en cours');
    busy = true;
    /** @type {any} */ let lock = null;
    try {
      const piece = catalog?.pieces?.find((/** @type {any} */ p) => p.id === pieceId);
      if (!piece) return bad(`morceau « ${pieceId} » inconnu du catalogue`);
      if (piece.status !== 'built') return bad(`morceau « ${pieceId} » pas encore disponible`);
      if (piece.base === true) return bad(`morceau « ${pieceId} » déjà fourni avec l'appli`);
      const b = pieceBase(catalog, piece);
      if (!b.ok) return b;
      const base = b.data;
      const cache = await openCache();
      const reg = await readRegistry(cache);
      const wasEmpty = Object.keys(reg.pieces).length === 0;
      const old = reg.pieces[pieceId];

      // Lot B6 : même version, même dossier, contenu différent sur un morceau utilisable => seuls les fichiers changés.
      const pending = pendingFiles(piece, old);
      if (pending.ok && pending.data.names.length && old.base === base) {
        try { lock = await wakeApi()?.request?.('screen'); } catch (e) { console.error('pack-store | wake lock indisponible (ignoré) | reason=%s', msg(e)); }
        return await updateFiles(cache, reg, catalog, piece, base, pending.data, opts);
      }

      // Fichiers déjà vérifiés (même empreinte que le catalogue ET présents) : conservés, non retéléchargés.
      /** @type {Record<string, any>} */ const kept = {};
      let doneBytes = 0;
      if (old && old.version === piece.version && old.files) {
        for (const [name, f] of Object.entries(old.files)) {
          const spec = piece.files[name];
          if (!spec || spec.sha256 !== /** @type {any} */ (f).sha256 || spec.bytes !== /** @type {any} */ (f).bytes) continue;
          let all = true;
          for (const k of relKeys(base, name, spec)) if (!(await cache.match(keyOf(k)))) { all = false; break; }
          if (all) { kept[name] = f; doneBytes += spec.bytes; }
        }
      }
      const entry = {
        id: pieceId, version: piece.version, registry: catalog.registry, base, date: now(), bytes: doneBytes, total: piece.totalBytes,
        state: 'incomplet', migration: old?.migration ?? null, files: kept,
      };
      // Lot L3c : mise à jour vers un AUTRE dossier (ex. v1 -> v2). On retient, dans l'entrée en cours, le dossier et les fichiers de l'ancienne
      // version pour les purger une fois la nouvelle complète et vérifiée. Champ additif (format d'installed.json inchangé), absent hors
      // mise à jour. Reprise après coupure : l'entrée en cours porte déjà `prev`, on le conserve (sinon les fichiers v1 resteraient orphelins).
      if (old && typeof old.base === 'string' && old.base !== base && old.files && Object.keys(old.files).length > 0) {
        /** @type {any} */ (entry).prev = { base: old.base, files: old.files };
      } else if (old?.prev && old.base === base) {
        /** @type {any} */ (entry).prev = old.prev;
      }
      reg.pieces[pieceId] = entry;
      await writeRegistry(cache, reg);

      try { lock = await wakeApi()?.request?.('screen'); } catch (e) { console.error('pack-store | wake lock indisponible (ignoré) | reason=%s', msg(e)); }

      const names = orderedNames(piece);
      let loaded = doneBytes;
      let idx = 0;
      for (const name of names) {
        idx++;
        if (kept[name]) continue;
        if (opts.signal?.aborted) return bad('annulé');
        const spec = piece.files[name];
        const before = loaded;
        try {
          await fetchOne(cache, base, name, spec, opts.signal, (n) => {
            loaded += n;
            if (opts.onProgress) {
              try { opts.onProgress({ pieceId, file: name, loaded, total: piece.totalBytes, fileIndex: idx, fileCount: names.length }); }
              catch (e) { console.error('pack-store | rappel de progression en échec (ignoré) | reason=%s', msg(e)); }
            }
          });
        } catch (e) {
          loaded = before;
          const m = msg(e);
          if (m !== 'annulé') console.error('pack-store | installPiece | piece=%s file=%s reason=%s', pieceId, name, m, e);
          return bad(m);
        }
        // Fichier vérifié et rangé : seulement maintenant il entre au registre.
        entry.files[name] = Array.isArray(spec.parts) ? { bytes: spec.bytes, sha256: spec.sha256, parts: spec.parts } : { bytes: spec.bytes, sha256: spec.sha256 };
        entry.bytes = loaded;
        entry.date = now();
        await writeRegistry(cache, reg);
      }
      entry.state = 'complet';
      entry.bytes = piece.totalBytes;
      entry.date = now();
      await writeRegistry(cache, reg);

      // Lot L3c : la nouvelle version est complète et chaque fichier a été vérifié (taille + SHA-256) : seulement MAINTENANT les fichiers de
      // l'ancienne version sont supprimés. Un échec de suppression est logué mais n'invalide pas l'installation (au pire des orphelins).
      await purgePrevious(cache, reg, entry);

      // Persistance demandée au premier morceau installé (résultat renvoyé pour affichage).
      /** @type {boolean|null} */ let persisted = null;
      if (wasEmpty) {
        try { const s = storageApi(); if (s?.persist) persisted = !!(await s.persist()); }
        catch (e) { console.error('pack-store | persist (ignoré) | reason=%s', msg(e)); }
      }
      return good({ state: 'complet', bytes: piece.totalBytes, persisted });
    } catch (e) {
      console.error('pack-store | installPiece | piece=%s reason=%s', pieceId, msg(e), e);
      return bad('installation impossible : ' + msg(e));
    } finally {
      busy = false;
      try { await lock?.release?.(); } catch (e) { console.error('pack-store | wake lock release (ignoré) | reason=%s', msg(e)); }
    }
  }

  /**
   * Lot B6 : mise à jour d'un morceau installé à version égale. 1) chaque fichier changé est téléchargé, vérifié et mis en attente
   * (une coupure laisse la région telle quelle ; ce qui est en attente n'est pas retéléchargé) ; 2) tous vérifiés, ils remplacent les
   * anciens. Pendant cette recopie locale l'entrée est « incomplet » avec `maj` : une coupure là se reprend par le même chemin, sans
   * réseau. Un morceau allégé reste allégé.
   * @param {any} cache @param {any} reg @param {any} catalog @param {any} piece @param {string} base
   * @param {{names:string[],bytes:number}} pending @param {{signal?:AbortSignal, onProgress?:(p:any)=>void}} opts
   * @returns {Promise<Result>} data = {state, bytes, persisted:null} ; peut lever (rattrapé par installPiece)
   */
  async function updateFiles(cache, reg, catalog, piece, base, pending, opts) {
    const entry = reg.pieces[piece.id];
    const stage = await cachesApi().open(STAGE_CACHE);
    const units = (/** @type {string} */ name) => {
      const spec = piece.files[name];
      return Array.isArray(spec.parts) ? spec.parts : [{ name, bytes: spec.bytes, sha256: spec.sha256 }];
    };
    // La progression part des octets déjà à jour sur l'appareil (même échelle qu'une installation).
    let loaded = piece.totalBytes - pending.bytes;
    let idx = 0;
    const progress = (/** @type {string} */ file, /** @type {number} */ n) => {
      loaded += n;
      if (!opts.onProgress) return;
      try { opts.onProgress({ pieceId: piece.id, file, loaded, total: piece.totalBytes, fileIndex: idx, fileCount: pending.names.length }); }
      catch (e) { console.error('pack-store | rappel de progression en échec (ignoré) | reason=%s', msg(e)); }
    };
    for (const name of pending.names) {
      idx++;
      for (const u of units(name)) {
        if (opts.signal?.aborted) return bad('annulé');
        if (!safeName(u.name)) return bad(`nom de fichier refusé : ${u.name}`);
        const waiting = await stage.match(keyOf(base + u.name));
        if (waiting && (await sha256(await waiting.blob())) === u.sha256) { progress(name, u.bytes); continue; }
        const before = loaded;
        try { await fetchOne(stage, base, u.name, { bytes: u.bytes, sha256: u.sha256 }, opts.signal, (n) => progress(name, n)); }
        catch (e) {
          loaded = before;
          const m = msg(e);
          if (m !== 'annulé') console.error('pack-store | updateFiles | piece=%s file=%s reason=%s', piece.id, u.name, m, e);
          return bad(m);
        }
      }
    }

    // Tout est vérifié : remplacement. L'état d'avant est retenu pour le rendre à la fin.
    const state = entry.maj?.state ?? entry.state;
    const sum = () => Object.values(entry.files).reduce((s, /** @type {any} */ f) => s + f.bytes, 0);
    for (const name of pending.names) delete entry.files[name];
    entry.maj = { state }; entry.state = 'incomplet'; entry.bytes = sum();
    await writeRegistry(cache, reg);
    /** @type {string[]} */ const rels = [];
    for (const name of pending.names) {
      for (const u of units(name)) {
        const r = await stage.match(keyOf(base + u.name));
        if (!r) return bad(`${u.name} : fichier en attente disparu, touche « Reprendre »`);
        await cache.put(keyOf(base + u.name), r);
        rels.push(base + u.name);
      }
      const spec = piece.files[name];
      entry.files[name] = Array.isArray(spec.parts) ? { bytes: spec.bytes, sha256: spec.sha256, parts: spec.parts } : { bytes: spec.bytes, sha256: spec.sha256 };
    }
    delete entry.maj;
    Object.assign(entry, { state, bytes: sum(), total: piece.totalBytes, registry: catalog.registry, date: now(), revision: (entry.revision ?? 0) + 1 });
    await writeRegistry(cache, reg);
    await deleteKeys(stage, rels); // échec logué : au pire des copies en attente inutiles
    return good({ state, bytes: entry.bytes, persisted: null });
  }

  /**
   * Octets d'une mise à jour déjà en attente et conformes au catalogue : ils ne seront pas retéléchargés. Cache local seulement.
   * @param {any} catalog catalogue validé @param {string} pieceId
   * @returns {Promise<Result>} data = {bytes:number}
   */
  async function stagedBytes(catalog, pieceId) {
    try {
      const piece = catalog?.pieces?.find((/** @type {any} */ p) => p.id === pieceId);
      const entry = (await readRegistry(await openCache())).pieces[pieceId];
      const pf = piece && entry ? pendingFiles(piece, entry) : null;
      if (!pf?.ok || !pf.data.names.length) return good({ bytes: 0 });
      const b = pieceBase(catalog, piece);
      // D-B6-4 : un dossier de morceau refusé doit laisser une trace (l'écran se contente de ne pas déduire l'attente).
      if (!b.ok) { console.error('pack-store | stagedBytes | piece=%s reason=%s', pieceId, b.error); return b; }
      const stage = await cachesApi().open(STAGE_CACHE);
      let bytes = 0;
      for (const name of pf.data.names) {
        const spec = piece.files[name];
        for (const u of Array.isArray(spec.parts) ? spec.parts : [{ name, bytes: spec.bytes, sha256: spec.sha256 }]) {
          const w = safeName(u.name) ? await stage.match(keyOf(b.data + u.name)) : null;
          if (w && (await sha256(await w.blob())) === u.sha256) bytes += u.bytes;
        }
      }
      return good({ bytes });
    } catch (e) {
      console.error('pack-store | stagedBytes | piece=%s reason=%s', pieceId, msg(e), e);
      return bad('attente illisible : ' + msg(e));
    }
  }

  /**
   * Purge de l'ancienne version d'un morceau fraîchement mis à jour (L3c). Ne touche QUE aux clés `entry.prev.base + fichier` de CE morceau
   * (jamais aux autres morceaux, jamais au dossier de la nouvelle version). Ne lève jamais ; si tout est parti, retire `prev` du registre.
   * @param {any} cache @param {any} reg @param {any} entry entrée du morceau, déjà « complet » dans le registre écrit
   * @returns {Promise<void>}
   */
  async function purgePrevious(cache, reg, entry) {
    try {
      const prev = entry.prev;
      if (!prev || typeof prev.base !== 'string' || prev.base === entry.base || !prev.files) { if (prev) { delete entry.prev; await writeRegistry(cache, reg); } return; }
      // D1 : prev.base doit être le dossier de CE morceau (packs/<id>/v<N>, N entier ≠ version courante, sans « .. ») ; sinon rien n'est supprimé.
      let pm = /^(?:\.\/)?packs\/([^/]+)\/v(\d+)\/?$/.exec(prev.base);
      const curM = /\/v(\d+)\/?$/.exec(String(entry.base));
      // Alpes v2 : seule ancienne forme tolérée = « [./]packs/alpes/ » (sans vN, = v1) et uniquement pour le morceau « alpes », lorsque la
      // base courante est un dossier versionné (curM). Même validation D1 : pas de « .. », jamais un autre morceau.
      if (!pm && entry.id === 'alpes' && curM && /^(?:\.\/)?packs\/alpes\/$/.test(prev.base)) pm = /** @type {any} */ (['', 'alpes', '1']);
      if (!pm || pm[1] !== entry.id || prev.base.includes('..') || (curM && curM[1] === pm[2])) {
        console.error('pack-store | purge refusée : ancienne base invalide (rien supprimé, installation conservée) | piece=%s base=%s', entry.id, String(prev.base));
        return;
      }
      /** @type {string[]} */ const rels = [];
      for (const [name, f] of Object.entries(prev.files)) {
        if (!safeName(name)) { console.error('pack-store | purge | nom refusé (ignoré) | piece=%s name=%s', entry.id, name); continue; }
        for (const k of relKeys(prev.base, name, f)) if (!k.startsWith(entry.base)) rels.push(k);
      }
      const clean = await deleteKeys(cache, rels);
      if (clean) { delete entry.prev; await writeRegistry(cache, reg); }
      else console.error('pack-store | purge incomplète de l\'ancienne version (installation conservée) | piece=%s base=%s', entry.id, prev.base);
    } catch (e) {
      console.error('pack-store | purge de l\'ancienne version impossible (installation conservée) | piece=%s reason=%s', entry && entry.id, msg(e), e);
    }
  }

  /** Supprime des entrées du cache sans jamais lever (chacune loguée si elle échoue). @returns {Promise<boolean>} true si tout est parti */
  async function deleteKeys(/** @type {any} */ cache, /** @type {string[]} */ rels) {
    let ok = true;
    for (const k of rels) {
      try { await cache.delete(keyOf(k)); } catch (e) { ok = false; console.error('pack-store | suppression de %s | reason=%s', k, msg(e), e); }
    }
    return ok;
  }

  /**
   * Supprime un morceau. Le registre est mis à jour AVANT le vidage : une coupure laisse au pire des fichiers orphelins,
   * jamais un registre qui prétend détenir des fichiers absents.
   * @param {string} pieceId
   * @returns {Promise<Result>} data = {freed:number}
   */
  async function removePiece(pieceId) {
    if (busy) return bad('un téléchargement est en cours');
    try {
      const cache = await openCache();
      const reg = await readRegistry(cache);
      const e = reg.pieces[pieceId];
      if (!e) return good({ freed: 0 });
      delete reg.pieces[pieceId];
      await writeRegistry(cache, reg);
      /** @type {string[]} */ const rels = [];
      let freed = 0;
      for (const [name, f] of Object.entries(e.files || {})) { rels.push(...relKeys(e.base, name, f)); freed += /** @type {any} */ (f).bytes; }
      const clean = await deleteKeys(cache, rels);
      await dropStaged(e.base);
      return clean ? good({ freed }) : bad('suppression partielle : certains fichiers n\'ont pas pu être retirés du cache');
    } catch (e) {
      console.error('pack-store | removePiece | piece=%s reason=%s', pieceId, msg(e), e);
      return bad('suppression impossible : ' + msg(e));
    }
  }

  /** Retire les fichiers en attente d'un morceau supprimé (lot B6). Ne lève jamais. @param {string} base dossier du morceau */
  async function dropStaged(base) {
    try {
      const stage = await cachesApi().open(STAGE_CACHE);
      const prefix = keyOf(base);
      for (const rq of (await stage.keys?.()) ?? []) if (String(rq.url ?? rq).startsWith(prefix)) await stage.delete(rq);
    } catch (e) { console.error('pack-store | dropStaged | base=%s reason=%s', base, msg(e), e); }
  }

  /**
   * « Alléger » : retire la carte de fond (palier `map` du catalogue), garde le jeu ; état « allégé ».
   * @param {any} catalog catalogue validé
   * @param {string} pieceId
   * @returns {Promise<Result>} data = {freed:number}
   */
  async function lightenPiece(catalog, pieceId) {
    if (busy) return bad('un téléchargement est en cours');
    try {
      const piece = catalog?.pieces?.find((/** @type {any} */ p) => p.id === pieceId);
      const mapFiles = piece?.tiers?.map;
      if (!Array.isArray(mapFiles) || !mapFiles.length) return bad(`morceau « ${pieceId} » : pas de carte de fond à retirer`);
      const cache = await openCache();
      const reg = await readRegistry(cache);
      const e = reg.pieces[pieceId];
      if (!e || e.state !== 'complet') return bad(`morceau « ${pieceId} » : à alléger seulement s'il est complet`);
      /** @type {string[]} */ const rels = [];
      let freed = 0;
      for (const name of mapFiles) {
        const f = e.files[name];
        if (!f) continue;
        rels.push(...relKeys(e.base, name, f)); freed += f.bytes; delete e.files[name];
      }
      e.state = 'allégé'; e.bytes = Math.max(0, e.bytes - freed); e.date = now();
      await writeRegistry(cache, reg);
      const clean = await deleteKeys(cache, rels);
      return clean ? good({ freed }) : bad('allègement partiel : certains fichiers n\'ont pas pu être retirés du cache');
    } catch (e) {
      console.error('pack-store | lightenPiece | piece=%s reason=%s', pieceId, msg(e), e);
      return bad('allègement impossible : ' + msg(e));
    }
  }

  /**
   * Espace disque : `persisted`, `usage`, `quota` (null si le navigateur ne répond pas).
   * @returns {Promise<Result>} data = {persisted:boolean|null, usage:number|null, quota:number|null}
   */
  async function storageInfo() {
    try {
      const s = storageApi();
      const persisted = s?.persisted ? !!(await s.persisted()) : null;
      const est = s?.estimate ? await s.estimate() : null;
      return good({ persisted, usage: est?.usage ?? null, quota: est?.quota ?? null });
    } catch (e) {
      console.error('pack-store | storageInfo | reason=%s', msg(e), e);
      return bad('estimation impossible : ' + msg(e));
    }
  }

  /**
   * Sortie de secours de la migration des Alpes (lot R1e) : marque `migration: "abandonnée"` dans installed.json, ce qui autorise
   * le Service Worker à supprimer l'ancien cache (les Alpes devront alors être retéléchargées). À n'appeler que sur CHOIX explicite.
   * Écrit côté page parce que la version active du Service Worker, à ce moment-là, est l'ancienne (sans cette fonction).
   * @returns {Promise<Result>} data = {migration:'abandonnée'}
   */
  async function abandonMigration() {
    if (busy) return bad('un téléchargement est en cours');
    try {
      const cache = await openCache();
      let reg;
      try { reg = await readRegistry(cache); }
      catch (e) { console.error('pack-store | abandonMigration | registre illisible, recréé | reason=%s', msg(e), e); reg = emptyRegistry(); }
      reg.migration = 'abandonnée';
      await writeRegistry(cache, reg);
      return good({ migration: 'abandonnée' });
    } catch (e) {
      console.error('pack-store | abandonMigration | reason=%s', msg(e), e);
      return bad('abandon impossible : ' + msg(e));
    }
  }

  return { listInstalled, verifyInstalled, readFile, installPiece, removePiece, lightenPiece, storageInfo, abandonMigration, stagedBytes };
}
