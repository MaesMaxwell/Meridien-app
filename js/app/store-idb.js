// @ts-check
/**
 * store-idb.js — stockage local IndexedDB « meridien », schéma v2 (ARCHITECTURE §6 ; v2 = magasin `souvenirs`, SPEC_SOUVENIRS §3).
 *
 * Magasins :
 *   meta         clé `name`        {name, value}   : schemaVersion, gridKey, createdAt, persistGranted, settings (réglages)
 *   sorties      clé `id`          Sortie complète (métadonnées + géométrie simplifiée codée, assez pour recalculer les
 *                                  plans) ; index `contentHash` (unique) et `startTime`
 *   chunks       clé `key`         {key, explored:Uint8Array(512), glimpse:Uint8Array(512)} — SEULEMENT les blocs non vides
 *                                  (key = numéro de bloc de bitplane.js = cy64 * nxChunks + cx64)
 *   fingerprints clé `id`          {id, fp} : empreinte anti-doublon de chaque sortie (relue au démarrage pour reconstruire
 *                                  l'index de dédoublonnage sans charger les traces)  [ajout au plan §6, même schéma v1]
 *   live         clé externe 'current' : tampon de la sortie en cours (étape 24)
 *   souvenirs    clé `id` (= empreinte)  point souvenir {id, lat, lon, t, tEnd, tq, prov, r, batch, addedAt} (core/souvenirs.js) ;
 *                                  index `t` et `batch`. AJOUTÉ en v2 (migration purement additive : aucun magasin v1 n'est lu ni réécrit).
 *                                  Jamais d'image, de vignette, de nom de fichier. Le rejeu ne lit que les points `prov:'photo'`, et seulement via core/photo-trace.js (Lot 3, réglage `photosAsTraces`) ; les épingles `declaree` restent hors rejeu.
 *   Clés de `meta` ajoutées sans changement de schéma : `photoPlanes` {on, sig} (Lot 3 : les blocs de découverte ont-ils été calculés avec les photos, et lesquelles ;
 *   état écrit dans la même transaction que les blocs, jamais exporté), `souvenirPlane` {key, chunks, savedAt} (cache DÉRIVÉ du plan souvenir, perdable),
 *   `souvenirExclusions` (zones d'exclusion domicile / travail : locales à l'appareil, JAMAIS exportées),
 *   `halo` {key, chunks, savedAt, ...} (cache DÉRIVÉ de la « vue d'explorateur » : plan halo = delta au rayon affiché, perdable ;
 *   clé = SHA-256 de la grille, du rayon affiché et de la liste id:modeOverride ; jamais exporté ; SCHEMA_VERSION inchangée),
 *   `domains` {key, savedAt, result} (cache DÉRIVÉ de la maîtrise des domaines skiables, core/domains.js : perdable, jamais exporté, SCHEMA_VERSION
 *   inchangée ; clé = SHA-256 de domaines.json, des sections `domains` et `ski` de la config et de la liste triée id:modeOverride:activityTypeRaw des sorties de ski).
 *
 *   `routesData` {sha256, text} (copie locale du fichier des itinéraires, téléchargée sur demande ; jamais exportée) et `routes` {cle, parSortie}
 *   (cache DÉRIVÉ : repères d'itinéraires couverts par chaque sortie, perdable, jamais exporté ; SCHEMA_VERSION inchangée).
 *
 *   `recompenses` {format, ouvertes} (récompenses d'itinéraire OUVERTES, zones dessinées comprises, core/recompenses.js : donnée de l'utilisateur, exportée ;
 *   SCHEMA_VERSION inchangée).
 *
 * Toutes les méthodes sont asynchrones et NE LÈVENT JAMAIS : {ok, error, data}. Une écriture est TOUJOURS une seule
 * transaction (tout ou rien) : un lot d'import n'est jamais à moitié enregistré.
 * Si la `gridKey` enregistrée diffère de celle de la config, la base n'est pas modifiée : `info().needsRecompute` est vrai
 * (le recalcul des blocs depuis les traces est l'étape 25).
 */
import { planeFromChunks } from '../core/world.js';
import { addToIndex, createIndex } from '../core/dedup.js';
import { validateSouvenir, loadExclusions, provenanceOf } from '../core/souvenirs.js';
import { lireEtat, fusionnerEtats } from '../core/recompenses.js';

export const DB_NAME = 'meridien';
export const SCHEMA_VERSION = 2;

/** Provenance d'une sortie (absent => 'mesuree') : ré-export de core/souvenirs.js pour la couche app. */
export { provenanceOf };

/** @typedef {{ok:true,error:null,data:any}|{ok:false,error:string,data:null}} Result */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) {
  if (e && typeof e === 'object' && 'name' in e && /** @type {any} */ (e).name === 'QuotaExceededError') return 'espace de stockage insuffisant sur cet appareil (QuotaExceededError)';
  return e instanceof Error ? e.message : String(e);
}

/**
 * Exécute un travail dans une transaction ; résout à la fin de la transaction (commit réel), jamais ne rejette.
 * @param {IDBDatabase} db
 * @param {string[]} stores
 * @param {'readonly'|'readwrite'} mode
 * @param {(tx:IDBTransaction, setResult:(v:any)=>void)=>void} work
 * @returns {Promise<Result>}
 */
function run(db, stores, mode, work) {
  return new Promise((resolve) => {
    let result = null;
    let tx;
    try { tx = db.transaction(stores, mode); } catch (e) { resolve(bad('transaction impossible : ' + msg(e))); return; }
    tx.oncomplete = () => resolve({ ok: true, error: null, data: result });
    tx.onabort = () => resolve(bad('transaction annulée : ' + msg(tx.error)));
    tx.onerror = () => { /* le détail est donné par onabort (qui suit toujours) */ };
    try { work(tx, (v) => { result = v; }); } catch (e) {
      console.error('store-idb | travail de transaction en échec', e);
      try { tx.abort(); } catch (e2) { console.debug('store-idb | abandon de transaction (déjà terminée) | ' + (e2 instanceof Error ? e2.message : String(e2))); }
      resolve(bad('erreur de stockage : ' + msg(e)));
    }
  });
}

/** @param {Uint8Array} u8 @returns {string} */
function toBase64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, /** @type {any} */ (u8.subarray(i, i + 0x8000)));
  return btoa(s);
}

/**
 * Ouvre (et crée au besoin) la base.
 * @param {{gridKey:string}} opts gridKey = configGridKey(cfg)
 * @returns {Promise<{ok:true,error:null,data:Store}|{ok:false,error:string,data:null}>}
 */
export async function openStore(opts) {
  try {
    if (typeof indexedDB === 'undefined') return bad('IndexedDB indisponible (navigation privée ou navigateur trop ancien)');
    if (!opts || typeof opts.gridKey !== 'string' || !opts.gridKey) return bad('openStore: gridKey manquante');
    const db = await new Promise((resolve, reject) => {
      const rq = indexedDB.open(DB_NAME, SCHEMA_VERSION);
      rq.onupgradeneeded = (ev) => migrate(rq.result, ev.oldVersion);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
      rq.onblocked = () => reject(new Error('ouverture bloquée par un autre onglet de l\'appli : le fermer puis recharger'));
    });
    const store = new Store(db, opts.gridKey);
    const init = await store._init();
    if (!init.ok) { db.close(); return init; }
    return { ok: true, error: null, data: store };
  } catch (e) {
    console.error('store-idb | ouverture impossible', e);
    return bad('ouverture de la base impossible : ' + msg(e));
  }
}

/**
 * Migrations de schéma, versionnées (une branche par version ; v1 = création, v2 = magasin `souvenirs`).
 * Chaque branche est ADDITIVE : elle ne touche jamais un magasin existant (sorties, blocs, empreintes, meta : octet pour octet).
 * @param {IDBDatabase} db
 * @param {number} oldVersion
 */
function migrate(db, oldVersion) {
  if (oldVersion < 1) {
    db.createObjectStore('meta', { keyPath: 'name' });
    const s = db.createObjectStore('sorties', { keyPath: 'id' });
    s.createIndex('contentHash', 'contentHash', { unique: true });
    s.createIndex('startTime', 'startTime', { unique: false });
    db.createObjectStore('chunks', { keyPath: 'key' });
    db.createObjectStore('fingerprints', { keyPath: 'id' });
    db.createObjectStore('live'); // clé externe : 'current'
  }
  if (oldVersion < 2) {
    // v2 : souvenirs. Un magasin ne peut être créé que dans onupgradeneeded (d'où la montée de version).
    const so = db.createObjectStore('souvenirs', { keyPath: 'id' });
    so.createIndex('t', 't', { unique: false });
    so.createIndex('batch', 'batch', { unique: false });
  }
  // if (oldVersion < 3) { ... }  <- futures migrations ici
}

/** Accès à la base ouverte. */
export class Store {
  /** @param {IDBDatabase} db @param {string} gridKey */
  constructor(db, gridKey) {
    this.db = db;
    this.gridKey = gridKey;
    this.closed = false;
    /** @type {{schemaVersion:number, gridKey:string, createdAt:string, persistGranted:boolean|null, needsRecompute:boolean, storedGridKey:string}} */
    this.meta = { schemaVersion: SCHEMA_VERSION, gridKey, createdAt: '', persistGranted: null, needsRecompute: false, storedGridKey: gridKey };
    // Une autre version de l'appli veut migrer : on libère la base proprement.
    db.onversionchange = () => { this.close(); };
  }

  /** Lit/initialise la méta. @returns {Promise<Result>} */
  async _init() {
    const r = await run(this.db, ['meta'], 'readwrite', (tx, set) => {
      const m = tx.objectStore('meta');
      const rq = m.getAll();
      rq.onsuccess = () => {
        /** @type {Record<string, any>} */
        const kv = {};
        for (const row of rq.result) kv[row.name] = row.value;
        if (kv.gridKey === undefined) {
          const now = new Date().toISOString();
          m.put({ name: 'schemaVersion', value: SCHEMA_VERSION });
          m.put({ name: 'gridKey', value: this.gridKey });
          m.put({ name: 'createdAt', value: now });
          kv.schemaVersion = SCHEMA_VERSION; kv.gridKey = this.gridKey; kv.createdAt = now;
        } else if (!(kv.schemaVersion >= SCHEMA_VERSION)) {
          // Base d'une version antérieure migrée par onupgradeneeded : on note la version atteinte (seule écriture de meta).
          m.put({ name: 'schemaVersion', value: SCHEMA_VERSION });
          kv.schemaVersion = SCHEMA_VERSION;
        }
        set(kv);
      };
    });
    if (!r.ok) return r;
    const kv = r.data || {};
    this.meta = {
      schemaVersion: kv.schemaVersion ?? SCHEMA_VERSION,
      gridKey: this.gridKey,
      storedGridKey: kv.gridKey,
      createdAt: kv.createdAt ?? '',
      persistGranted: kv.persistGranted ?? null,
      needsRecompute: kv.gridKey !== this.gridKey,
    };
    return { ok: true, error: null, data: this.meta };
  }

  /** @returns {Result} état de la base (méta) */
  info() { return { ok: true, error: null, data: { ...this.meta, closed: this.closed } }; }

  /** @returns {Result|null} erreur si la base est fermée */
  _guard() { return this.closed ? bad('base fermée') : null; }

  /** Ferme la connexion. */
  close() { try { this.closed = true; this.db.close(); } catch (e) { console.error('store-idb | fermeture', e); } }

  /**
   * Relit les blocs non vides et reconstruit les deux plans : denses (grille locale) ou creux (grille par bandes), selon `grid`.
   * Les clés de bloc sont des entiers dans les deux cas (SCHEMA_VERSION inchangé) ; une clé qui n'appartient pas à la grille
   * (ancienne grille, base d'avant la mise à jour) fait échouer la reconstruction : l'appelant déclenche alors le recalcul.
   * @param {import('../core/world.js').AnyGrid} grid
   * @returns {Promise<{ok:true,error:null,data:{explored:import('../core/world.js').AnyPlane, glimpse:import('../core/world.js').AnyPlane, chunks:number, skipped:number}}|{ok:false,error:string,data:null}>}
   */
  async loadPlanes(grid) {
    const g = this._guard(); if (g) return g;
    /** @type {{key:number,bits:Uint8Array}[]} */
    const ex = [], gl = [];
    let skipped = 0, n = 0;
    const bpc = (grid.chunk * grid.chunk) >> 3;
    const r = await run(this.db, ['chunks'], 'readonly', (tx) => {
      const c = tx.objectStore('chunks').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return;
        const v = cur.value;
        n++;
        // Un bloc corrompu ou de mauvaise taille est ignoré (loggé), il ne casse pas le chargement.
        if (v && Number.isInteger(v.key) && v.explored instanceof Uint8Array && v.glimpse instanceof Uint8Array && v.explored.length === bpc && v.glimpse.length === bpc) {
          ex.push({ key: v.key, bits: v.explored }); gl.push({ key: v.key, bits: v.glimpse });
        } else { skipped++; console.error('store-idb | bloc ignoré (format invalide) | key=%s', v && v.key); }
        cur.continue();
      };
    });
    if (!r.ok) return r;
    const pe = planeFromChunks(grid, ex);
    if (!pe.ok) return bad('blocs explorés invalides : ' + pe.error);
    const pg = planeFromChunks(grid, gl);
    if (!pg.ok) return bad('blocs aperçu invalides : ' + pg.error);
    return { ok: true, error: null, data: { explored: pe.data, glimpse: pg.data, chunks: n - skipped, skipped } };
  }

  /**
   * Reconstruit l'index de dédoublonnage depuis les empreintes stockées.
   * @returns {Promise<Result>} data : DedupIndex
   */
  async loadDedupIndex() {
    const g = this._guard(); if (g) return g;
    const index = createIndex();
    let n = 0, bad1 = 0;
    const r = await run(this.db, ['fingerprints'], 'readonly', (tx) => {
      const c = tx.objectStore('fingerprints').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return;
        const v = cur.value;
        if (v && typeof v.id === 'string' && v.fp && addToIndex(index, v.id, v.fp)) n++; else { bad1++; console.error('store-idb | empreinte ignorée | id=%s', v && v.id); }
        cur.continue();
      };
    });
    if (!r.ok) return r;
    if (bad1 > 0) console.error('store-idb | empreintes ignorées | n=%d sur %d', bad1, n + bad1);
    return { ok: true, error: null, data: index };
  }

  /**
   * Enregistre un lot en UNE transaction : sorties + empreintes + blocs (écrasés par leur valeur complète).
   * Un bloc entièrement nul est supprimé (on ne stocke que le non vide).
   * `clearLive: true` supprime aussi le tampon de sortie en direct DANS LA MÊME transaction (étape 24 : la sortie
   * n'est jamais enregistrée sans que son tampon soit retiré, ni retiré sans être enregistrée).
   * @param {{sorties:any[], fingerprints:{id:string,fp:any}[], chunks:{key:number, explored:Uint8Array, glimpse:Uint8Array}[], clearLive?:boolean}} batch
   * @returns {Promise<Result>} data : {sorties, chunks}
   */
  async saveBatch(batch) {
    const g = this._guard(); if (g) return g;
    if (!batch || !Array.isArray(batch.sorties) || !Array.isArray(batch.fingerprints) || !Array.isArray(batch.chunks)) return bad('saveBatch: lot invalide');
    return run(this.db, batch.clearLive ? ['sorties', 'fingerprints', 'chunks', 'live'] : ['sorties', 'fingerprints', 'chunks'], 'readwrite', (tx, set) => {
      const so = tx.objectStore('sorties'), fp = tx.objectStore('fingerprints'), ch = tx.objectStore('chunks');
      if (batch.clearLive) tx.objectStore('live').delete('current');
      for (const s of batch.sorties) so.put(s);
      for (const f of batch.fingerprints) fp.put(f);
      for (const c of batch.chunks) {
        const empty = !c.explored.some((x) => x) && !c.glimpse.some((x) => x);
        if (empty) ch.delete(c.key); else ch.put({ key: c.key, explored: c.explored, glimpse: c.glimpse });
      }
      set({ sorties: batch.sorties.length, chunks: batch.chunks.length });
    });
  }

  /**
   * Remplace TOUS les blocs de découverte par `chunks` (recalcul complet) et enregistre au passage des sorties modifiées ou
   * nouvelles, en UNE transaction (tout ou rien) : jamais des blocs recalculés avec des sorties pas à jour, ni l'inverse.
   * `setGridKey: true` enregistre la clé de grille courante (fin d'un recalcul dû à un changement de configuration).
   * `photoPlanes` (Lot 3) : état photo des plans recalculés {on:boolean, sig:string} (les photos comptent-elles dans ces blocs, et lesquelles :
   * signature de core/photo-trace.js), enregistré dans la MÊME transaction (clé `photoPlanes` de `meta`) pour que blocs et état ne divergent jamais.
   * @param {{putSorties?:any[], putFingerprints?:{id:string,fp:any}[], chunks:{key:number, explored:Uint8Array, glimpse:Uint8Array}[], setGridKey?:boolean, photoPlanes?:{on:boolean,sig:string}}} b
   * @returns {Promise<Result>} data : {sorties, chunks}
   */
  async replaceAll(b) {
    const g = this._guard(); if (g) return g;
    if (!b || !Array.isArray(b.chunks)) return bad('replaceAll: lot invalide');
    const ps = b.putSorties ?? [], pf = b.putFingerprints ?? [];
    const r = await run(this.db, ['sorties', 'fingerprints', 'chunks', 'meta'], 'readwrite', (tx, set) => {
      const ch = tx.objectStore('chunks');
      ch.clear();
      for (const c of b.chunks) {
        if (c.explored.some((x) => x) || c.glimpse.some((x) => x)) ch.put({ key: c.key, explored: c.explored, glimpse: c.glimpse });
      }
      const so = tx.objectStore('sorties'), fp = tx.objectStore('fingerprints');
      for (const s of ps) so.put(s);
      for (const f of pf) fp.put(f);
      if (b.setGridKey) tx.objectStore('meta').put({ name: 'gridKey', value: this.gridKey });
      if (b.photoPlanes && typeof b.photoPlanes.on === 'boolean' && typeof b.photoPlanes.sig === 'string') tx.objectStore('meta').put({ name: 'photoPlanes', value: { on: b.photoPlanes.on, sig: b.photoPlanes.sig } });
      set({ sorties: ps.length, chunks: b.chunks.length });
    });
    if (r.ok && b.setGridKey) { this.meta.needsRecompute = false; this.meta.storedGridKey = this.gridKey; }
    return r;
  }

  /** @returns {Promise<Result>} data : nombre de sorties */
  async countSorties() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['sorties'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('sorties').count();
      rq.onsuccess = () => set(rq.result);
    });
  }

  /**
   * Liste des sorties (sans la géométrie par défaut, pour rester léger).
   * @param {{withTrack?:boolean}} [opts]
   * @returns {Promise<Result>} data : Sortie[] triées par startTime croissant (sans horodatage en dernier)
   */
  async listSorties(opts = {}) {
    const g = this._guard(); if (g) return g;
    /** @type {any[]} */
    const out = [];
    const r = await run(this.db, ['sorties'], 'readonly', (tx) => {
      const c = tx.objectStore('sorties').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return;
        const { track, ...meta } = cur.value;
        out.push(opts.withTrack ? cur.value : { ...meta, points: track && track.lat ? track.lat.length : 0 });
        cur.continue();
      };
    });
    if (!r.ok) return r;
    out.sort((a, b) => (a.startTime ?? Infinity) - (b.startTime ?? Infinity));
    return { ok: true, error: null, data: out };
  }

  /** @param {string} id @returns {Promise<Result>} data : Sortie ou null si absente */
  async getSortie(id) {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['sorties'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('sorties').get(id);
      rq.onsuccess = () => set(rq.result ?? null);
    });
  }

  /** @returns {Promise<Result>} data : réglages (objet, {} si aucun) */
  async getSettings() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('settings');
      rq.onsuccess = () => set(rq.result ? rq.result.value : {});
    });
  }

  /**
   * Cache du résultat de progression (clé `progress` du magasin `meta`, sans changement de schéma). C'est une donnée DÉRIVÉE :
   * la supprimer ou la perdre ne coûte qu'un rejeu.
   * @returns {Promise<Result>} data : {key, savedAt, result} ou null si absent
   */
  async getProgress() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('progress');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
  }

  /** @param {{key:string, savedAt:string, result:any}} value @returns {Promise<Result>} */
  async setProgress(value) {
    const g = this._guard(); if (g) return g;
    if (!value || typeof value.key !== 'string' || !value.result) return bad('setProgress: valeur invalide');
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'progress', value }); });
  }

  /**
   * Écrit les communes et contours ajoutés à des ouvertures EXISTANTES (liste publiée agrandie), pour qu'ils ne se referment pas.
   * Appelée après une lecture : une base illisible, même en partie, reste intacte (l'ajout passera à la prochaine ouverture).
   * @param {unknown} etat ouvertures agrandies @returns {Promise<Result>} data : écrit (booléen)
   */
  async agrandirRecompenses(etat) {
    const g = this._guard(); if (g) return g;
    const ajout = lireEtat(etat);
    if (!ajout.ok) return bad(ajout.error);
    let erreur = '';
    const r = await run(this.db, ['meta'], 'readwrite', (tx, set) => {
      const m = tx.objectStore('meta');
      const rq = m.get('recompenses');
      rq.onsuccess = () => {
        const cur = lireEtat(rq.result ? rq.result.value : null);
        if (!cur.ok || cur.data.ignorees > 0) { set(false); return; }
        const connus = Object.entries(ajout.data.etat.ouvertes).filter(([cle]) => cur.data.etat.ouvertes[cle]);
        const f = fusionnerEtats(cur.data.etat, { format: 1, ouvertes: Object.fromEntries(connus) });
        if (!f.ok) { erreur = f.error; return; }
        if (connus.length > 0) m.put({ name: 'recompenses', value: f.data });
        set(connus.length > 0);
      };
    });
    if (erreur) return bad(erreur);
    return r;
  }

  /**
   * Note, pour chaque lieu nul encore inconnu de l'appareil, le moment de sa réception (clé `lieuxNuls` de `meta`). Un moment déjà
   * noté n'est jamais remplacé tant que le lieu reste nul ; celui d'un lieu redevenu normal est effacé, sinon un nouveau retrait
   * reprendrait l'ancien et ferait perdre ce qui a été trouvé entre les deux. Lecture et écriture dans la même transaction.
   * @param {string[]} ids @param {number} nowS secondes Unix @param {string[]} [revenus] lieux présents qui ne sont pas (ou plus) nuls @returns {Promise<Result>} data : {id: moment} de tous les lieux notés
   */
  async noterNulsRecus(ids, nowS, revenus = []) {
    const g = this._guard(); if (g) return g;
    if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string') || !Number.isFinite(nowS) || !Array.isArray(revenus)) return bad('noterNulsRecus: valeur invalide');
    return run(this.db, ['meta'], 'readwrite', (tx, set) => {
      const m = tx.objectStore('meta');
      const rq = m.get('lieuxNuls');
      rq.onsuccess = () => {
        const recus = { ...(rq.result?.value ?? {}) };
        const neufs = ids.filter((id) => !Number.isFinite(recus[id]));
        for (const id of neufs) recus[id] = nowS;
        // Seuls les lieux présents et non nuls sont oubliés : une région non chargée garde ses moments.
        const normaux = new Set(revenus);
        const oublies = Object.keys(recus).filter((id) => normaux.has(id));
        for (const id of oublies) delete recus[id];
        if (neufs.length > 0 || oublies.length > 0) m.put({ name: 'lieuxNuls', value: recus });
        set(recus);
      };
    });
  }

  /**
   * État photo des plans de découverte (clé `photoPlanes` de `meta`, Lot 3) : les blocs enregistrés ont été calculés AVEC ou SANS les photos
   * (`on`), pour la signature `sig` (rayon + empreintes des photos). Absent = plans d'avant le Lot 3 (sans photos).
   * Ne lit PAS le magasin `souvenirs`.
   * @returns {Promise<Result>} data : {on:boolean, sig:string} ou null
   */
  async getPhotoPlanes() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('photoPlanes');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
  }

  /** Enregistre l'état photo des plans SANS recalcul (aucune photo ne change les blocs). @param {{on:boolean, sig:string}} v @returns {Promise<Result>} */
  async setPhotoPlanes(v) {
    const g = this._guard(); if (g) return g;
    if (!v || typeof v.on !== 'boolean' || typeof v.sig !== 'string') return bad('setPhotoPlanes: valeur invalide');
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'photoPlanes', value: { on: v.on, sig: v.sig } }); });
  }

  /**
   * Récompenses d'itinéraire ouvertes (clé `recompenses` de `meta`). Une entrée abîmée est ignorée (journalisée), les autres restent.
   * @returns {Promise<Result>} data : état {format, ouvertes} (vide si rien n'est enregistré)
   */
  async getRecompenses() {
    const g = this._guard(); if (g) return g;
    const r = await run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('recompenses');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
    if (!r.ok) return r;
    const e = lireEtat(r.data);
    return e.ok ? { ok: true, error: null, data: e.data.etat } : bad(e.error);
  }

  /**
   * Valeur `recompenses` telle qu'enregistrée (null si absente), sans la relire : pour ne jamais perdre ce qu'on ne sait pas lire.
   * @returns {Promise<Result>}
   */
  async _recompensesBrutes() {
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('recompenses');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
  }

  /**
   * Ajoute des ouvertures (ouverture d'une récompense, réimport) : union avec l'existant, lecture et écriture dans la MÊME
   * transaction. Rien n'est jamais retiré : une valeur en base illisible (format inconnu) n'est pas écrasée, l'ajout est refusé ;
   * les entrées illisibles sont gardées telles quelles à côté des nouvelles.
   * @param {unknown} etat @returns {Promise<Result>} data : état enregistré
   */
  async mergeRecompenses(etat) {
    const g = this._guard(); if (g) return g;
    const ajout = lireEtat(etat);
    if (!ajout.ok) return bad(ajout.error);
    let erreur = '';
    const r = await run(this.db, ['meta'], 'readwrite', (tx, set) => {
      const m = tx.objectStore('meta');
      const rq = m.get('recompenses');
      rq.onsuccess = () => {
        const brut = rq.result ? rq.result.value : null;
        const cur = lireEtat(brut);
        if (!cur.ok) { erreur = 'récompenses enregistrées illisibles, laissées telles quelles'; return; }
        const f = fusionnerEtats(cur.data.etat, ajout.data.etat);
        if (!f.ok) { erreur = f.error; return; }
        // Entrées illisibles (ignorées à la lecture) : réécrites telles quelles, sauf si la même clé vient d'être ajoutée.
        m.put({ name: 'recompenses', value: cur.data.ignorees > 0 ? { ...f.data, ouvertes: { .../** @type {any} */ (brut).ouvertes, ...f.data.ouvertes } } : f.data });
        set(f.data);
      };
    });
    if (erreur) return bad(erreur);
    return r;
  }

  /** @param {Record<string, any>} settings @returns {Promise<Result>} */
  async setSettings(settings) {
    const g = this._guard(); if (g) return g;
    if (!settings || typeof settings !== 'object') return bad('setSettings: objet attendu');
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'settings', value: settings }); });
  }

  /**
   * Tampon de la sortie en direct (étape 24).
   * @param {any} value @returns {Promise<Result>}
   */
  async putLive(value) {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['live'], 'readwrite', (tx) => { tx.objectStore('live').put(value, 'current'); });
  }
  /** @returns {Promise<Result>} data : tampon ou null */
  async getLive() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['live'], 'readonly', (tx, set) => { const rq = tx.objectStore('live').get('current'); rq.onsuccess = () => set(rq.result ?? null); });
  }
  /** @returns {Promise<Result>} */
  async clearLive() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['live'], 'readwrite', (tx) => { tx.objectStore('live').delete('current'); });
  }


  // -------------------------------------------------------------------------------------------------------------------
  // Souvenirs (schéma v2). Isolation structurelle : AUCUNE autre méthode de ce fichier ne lit ni n'écrit le magasin `souvenirs`
  // (sauf exportAll, qui le recopie dans la sauvegarde) ; le rejeu, l'XP, les lieux et la maîtrise ne passent jamais par ici.

  /**
   * Ajoute (ou remplace, clé = empreinte : idempotent) des points souvenir en UNE transaction (tout ou rien). Chaque point est
   * validé strictement (core/souvenirs.js) AVANT toute écriture : un seul point invalide => rien n'est écrit. Seuls les champs
   * du modèle sont enregistrés (jamais de nom de fichier, d'image ni de modèle d'appareil, même s'ils étaient présents).
   * Le dédoublonnage (réimport = 0 nouveau) est fait par l'appelant avec `listSouvenirIds` + `dedupeSouvenirs`.
   * @param {any[]} points
   * @returns {Promise<Result>} data : {written}
   */
  async addSouvenirs(points) {
    const g = this._guard(); if (g) return g;
    if (!Array.isArray(points)) return bad('addSouvenirs: tableau attendu');
    /** @type {any[]} */
    const clean = [];
    for (let i = 0; i < points.length; i++) {
      const v = validateSouvenir(points[i]);
      if (!v.ok) return bad(`addSouvenirs: point #${i} invalide : ${v.error}`);
      clean.push(v.data);
    }
    return run(this.db, ['souvenirs'], 'readwrite', (tx, set) => {
      const st = tx.objectStore('souvenirs');
      for (const p of clean) st.put(p);
      set({ written: clean.length });
    });
  }

  /**
   * Liste des points souvenir, triés par date croissante (sans date en dernier) puis par id. Un enregistrement illisible est
   * ignoré et loggé (il ne casse pas la lecture).
   * @returns {Promise<Result>} data : Souvenir[]
   */
  async listSouvenirs() {
    const g = this._guard(); if (g) return g;
    /** @type {any[]} */
    const out = [];
    let ignored = 0;
    const r = await run(this.db, ['souvenirs'], 'readonly', (tx) => {
      const c = tx.objectStore('souvenirs').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return;
        const v = validateSouvenir(cur.value);
        if (v.ok) out.push(v.data); else { ignored++; console.error('store-idb | souvenir ignoré (format invalide) | id=%s | %s', cur.key, v.error); }
        cur.continue();
      };
    });
    if (!r.ok) return r;
    if (ignored > 0) console.error('store-idb | souvenirs ignorés | n=%d', ignored);
    out.sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { ok: true, error: null, data: out };
  }

  /** @returns {Promise<Result>} data : Set des identifiants (empreintes) déjà enregistrés, pour le dédoublonnage d'un import */
  async listSouvenirIds() {
    const g = this._guard(); if (g) return g;
    const ids = new Set();
    const r = await run(this.db, ['souvenirs'], 'readonly', (tx) => {
      const c = tx.objectStore('souvenirs').openCursor();
      c.onsuccess = () => { const cur = c.result; if (!cur) return; ids.add(cur.key); cur.continue(); };
    });
    if (!r.ok) return r;
    return { ok: true, error: null, data: ids };
  }

  /** @returns {Promise<Result>} data : nombre de points souvenir */
  async countSouvenirs() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['souvenirs'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('souvenirs').count();
      rq.onsuccess = () => set(rq.result);
    });
  }

  /**
   * Supprime des points souvenir en UNE transaction (tout ou rien) et jette le cache du plan souvenir dans la même transaction.
   * Filtre (un seul critère) : `{all:true}` tout ; `{ids:[…]}` des points ; `{batch:'…'}` un lot d'import ;
   * `{tFrom, tTo}` les points dont la date de début t est dans [tFrom, tTo[ (un jour du Carnet) ; `{noDate:true}` les points sans date.
   * @param {{all?:true, ids?:string[], batch?:string, tFrom?:number, tTo?:number, noDate?:true}} filter
   * @returns {Promise<Result>} data : {deleted}
   */
  async deleteSouvenirs(filter) {
    const g = this._guard(); if (g) return g;
    if (!filter || typeof filter !== 'object') return bad('deleteSouvenirs: filtre attendu');
    const kinds = ['all', 'ids', 'batch', 'tFrom', 'noDate'].filter((k) => /** @type {any} */ (filter)[k] !== undefined);
    if (kinds.length !== 1) return bad('deleteSouvenirs: un seul critère attendu (all, ids, batch, tFrom+tTo ou noDate)');
    /** @type {(p:any)=>boolean} */
    let match;
    if (filter.all === true) match = () => true;
    else if (Array.isArray(filter.ids)) { const ids = new Set(filter.ids); match = (p) => ids.has(p.id); }
    else if (typeof filter.batch === 'string') { const b = filter.batch; match = (p) => p.batch === b; }
    else if (filter.noDate === true) match = (p) => p.t === null;
    else if (Number.isFinite(filter.tFrom) && Number.isFinite(filter.tTo)) { const a = /** @type {number} */ (filter.tFrom), b = /** @type {number} */ (filter.tTo); match = (p) => p.t !== null && p.t >= a && p.t < b; }
    else return bad('deleteSouvenirs: critère invalide');
    return run(this.db, ['souvenirs', 'meta'], 'readwrite', (tx, set) => {
      const st = tx.objectStore('souvenirs');
      /** @type {any[]} */
      const keys = [];
      const c = st.openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (cur) { if (match(cur.value)) keys.push(cur.key); cur.continue(); return; }
        // Fin du parcours : suppressions dans la MÊME transaction (tout ou rien), avec le cache dérivé devenu faux.
        for (const k of keys) st.delete(k);
        tx.objectStore('meta').delete('souvenirPlane');
        set({ deleted: keys.length });
      };
    });
  }

  /**
   * Cache du plan souvenir (clé `souvenirPlane` de `meta`) : donnée DÉRIVÉE, la perdre ne coûte qu'un recalcul.
   * @returns {Promise<Result>} data : {key, chunks:{key,bits}[], savedAt} ou null
   */
  async getSouvenirPlane() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('souvenirPlane');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
  }

  /** @param {{key:string, chunks:{key:number,bits:Uint8Array}[], savedAt?:string}} value @returns {Promise<Result>} */
  async setSouvenirPlane(value) {
    const g = this._guard(); if (g) return g;
    if (!value || typeof value.key !== 'string' || !value.key || !Array.isArray(value.chunks)) return bad('setSouvenirPlane: valeur invalide');
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'souvenirPlane', value: { key: value.key, chunks: value.chunks, savedAt: value.savedAt ?? new Date().toISOString() } }); });
  }

  /**
   * Cache du plan « halo » (vue d'explorateur, clé `halo` de `meta`) : donnée DÉRIVÉE, la perdre ne coûte qu'un recalcul.
   * @returns {Promise<Result>} data : {key, chunks:{key,bits}[], savedAt, radiusM?, cells?} ou null
   */
  async getHalo() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('halo');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
  }

  /** @param {{key:string, chunks:{key:number,bits:Uint8Array}[], savedAt?:string, radiusM?:number, cells?:number}} value @returns {Promise<Result>} */
  async setHalo(value) {
    const g = this._guard(); if (g) return g;
    if (!value || typeof value.key !== 'string' || !value.key || !Array.isArray(value.chunks)) return bad('setHalo: valeur invalide');
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'halo', value: { key: value.key, chunks: value.chunks, savedAt: value.savedAt ?? new Date().toISOString(), radiusM: value.radiusM ?? null, cells: value.cells ?? null } }); });
  }

  /**
   * Cache du résultat de la maîtrise des domaines skiables (clé `domains` de `meta`, sans changement de schéma) : donnée DÉRIVÉE,
   * la perdre ne coûte qu'un rejeu. Jamais exportée, jamais lue avec les souvenirs.
   * @returns {Promise<Result>} data : {key, savedAt, result} ou null si absent
   */
  async getDomains() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('domains');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
  }

  /** @param {{key:string, savedAt?:string, result:any}} value @returns {Promise<Result>} */
  async setDomains(value) {
    const g = this._guard(); if (g) return g;
    if (!value || typeof value.key !== 'string' || !value.key || !value.result || typeof value.result !== 'object') return bad('setDomains: valeur invalide');
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'domains', value: { key: value.key, savedAt: value.savedAt ?? new Date().toISOString(), result: value.result } }); });
  }

  /**
   * Copie locale du fichier des itinéraires (clé `routesData` de `meta`), téléchargée sur demande. Jamais exportée.
   * @returns {Promise<Result>} data : {sha256, text} ou null si absente
   */
  async getRoutesData() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('routesData');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
  }

  /** Remplace la copie locale en une seule transaction (l'ancienne reste si l'écriture échoue). @param {{sha256:string, text:string}} value @returns {Promise<Result>} */
  async setRoutesData(value) {
    const g = this._guard(); if (g) return g;
    if (!value || typeof value.sha256 !== 'string' || !value.sha256 || typeof value.text !== 'string' || !value.text) return bad('setRoutesData: valeur invalide');
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'routesData', value: { sha256: value.sha256, text: value.text } }); });
  }

  /**
   * Cache des comparaisons sorties / itinéraires (clé `routes` de `meta`) : donnée DÉRIVÉE, la perdre ne coûte qu'un recalcul.
   * @returns {Promise<Result>} data : {cle, parSortie} ou null si absent
   */
  async getRoutes() {
    const g = this._guard(); if (g) return g;
    return run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('routes');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
  }

  /** @param {{cle:string, parSortie:Record<string,any>}} value @returns {Promise<Result>} */
  async setRoutes(value) {
    const g = this._guard(); if (g) return g;
    if (!value || typeof value.cle !== 'string' || !value.cle || !value.parSortie || typeof value.parSortie !== 'object') return bad('setRoutes: valeur invalide');
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'routes', value: { cle: value.cle, parSortie: value.parSortie } }); });
  }

  /**
   * Zones d'exclusion mémorisées (domicile, travail) : clé `souvenirExclusions` de `meta`. LOCALES à l'appareil : exportAll ne les
   * recopie pas ; seule « Supprimer toutes mes données » (ou `setSouvenirExclusions([])`) les efface.
   * @returns {Promise<Result>} data : Exclusion[] ([] si aucune)
   */
  async getSouvenirExclusions() {
    const g = this._guard(); if (g) return g;
    const r = await run(this.db, ['meta'], 'readonly', (tx, set) => {
      const rq = tx.objectStore('meta').get('souvenirExclusions');
      rq.onsuccess = () => set(rq.result ? rq.result.value : null);
    });
    if (!r.ok) return r;
    const l = loadExclusions(r.data);
    if (!l.ok) return bad('zones d\'exclusion illisibles : ' + l.error);
    if (l.data.invalid > 0) console.error('store-idb | zones d\'exclusion ignorées (format invalide) | n=%d', l.data.invalid);
    return { ok: true, error: null, data: l.data.zones };
  }

  /** @param {any[]} zones liste COMPLÈTE des zones (remplace l'existante) @returns {Promise<Result>} */
  async setSouvenirExclusions(zones) {
    const g = this._guard(); if (g) return g;
    const l = loadExclusions(zones);
    if (!l.ok) return bad('setSouvenirExclusions: ' + l.error);
    if (l.data.invalid > 0) return bad(`setSouvenirExclusions: ${l.data.invalid} zone(s) invalide(s) ou en double`);
    return run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'souvenirExclusions', value: l.data.zones }); });
  }

  /**
   * Demande un stockage persistant (à appeler au premier import) et mémorise la réponse.
   * @returns {Promise<Result>} data : {supported, persisted} (persisted peut rester false : Safari ne garantit rien)
   */
  async requestPersist() {
    try {
      const st = typeof navigator !== 'undefined' ? navigator.storage : undefined;
      if (!st || typeof st.persist !== 'function') return { ok: true, error: null, data: { supported: false, persisted: false } };
      let persisted = typeof st.persisted === 'function' ? await st.persisted() : false;
      if (!persisted) persisted = await st.persist();
      this.meta.persistGranted = !!persisted;
      await run(this.db, ['meta'], 'readwrite', (tx) => { tx.objectStore('meta').put({ name: 'persistGranted', value: !!persisted }); });
      return { ok: true, error: null, data: { supported: true, persisted: !!persisted } };
    } catch (e) {
      console.error('store-idb | persist() en échec', e);
      return bad('demande de stockage persistant impossible : ' + msg(e));
    }
  }

  /** @returns {Promise<Result>} data : {usage, quota} en octets, ou null si non supporté */
  async estimate() {
    try {
      const st = typeof navigator !== 'undefined' ? navigator.storage : undefined;
      if (!st || typeof st.estimate !== 'function') return { ok: true, error: null, data: null };
      const e = await st.estimate();
      return { ok: true, error: null, data: { usage: e.usage ?? 0, quota: e.quota ?? 0 } };
    } catch (e) {
      console.error('store-idb | estimate() en échec', e);
      return bad('estimation du stockage impossible : ' + msg(e));
    }
  }

  /**
   * Export complet en objet JSON-compatible (traces en base64), VERSION 2 : v1 + `souvenirs` (points validés, triés par id) ;
   * `provenance` des sorties conservée telle quelle (absente = mesurée). Les zones d'exclusion ne sont PAS exportées.
   * Si les souvenirs ne peuvent pas être lus, l'export échoue : jamais une sauvegarde qui perdrait les souvenirs en silence.
   * `recompenses` (récompenses d'itinéraire ouvertes) : champ FACULTATIF de la version 2, présent seulement s'il y en a. Elles ne
   * font JAMAIS échouer l'export des sorties : une valeur illisible est copiée telle quelle (le réimport la comptera comme
   * illisible), une lecture impossible est journalisée et le champ omis. Une ancienne appli ignore ce champ.
   * @returns {Promise<Result>}
   */
  async exportAll() {
    const g = this._guard(); if (g) return g;
    const l = await this.listSorties({ withTrack: true });
    if (!l.ok) return l;
    const st = await this.getSettings();
    const sv = await this.listSouvenirs();
    if (!sv.ok) return bad('export impossible : lecture des souvenirs en échec (' + sv.error + ')');
    const rc = await this._recompensesBrutes();
    if (!rc.ok) console.error('store-idb | récompenses absentes de la sauvegarde : lecture impossible | %s', rc.error);
    try {
      const sorties = l.data.map((/** @type {any} */ s) => ({
        ...s,
        track: {
          lat: toBase64(new Uint8Array(s.track.lat.buffer, s.track.lat.byteOffset, s.track.lat.byteLength)),
          lon: toBase64(new Uint8Array(s.track.lon.buffer, s.track.lon.byteOffset, s.track.lon.byteLength)),
          t: s.track.t ? toBase64(new Uint8Array(s.track.t.buffer, s.track.t.byteOffset, s.track.t.byteLength)) : null,
          cls: toBase64(s.track.cls),
        },
      }));
      // Valeur entièrement lisible : sa forme normalisée ; sinon la valeur brute, pour ne rien perdre.
      const lu = rc.ok && rc.data !== null ? lireEtat(rc.data) : null;
      const recompenses = lu === null ? null : lu.ok && lu.data.ignorees === 0 ? (Object.keys(lu.data.etat.ouvertes).length > 0 ? lu.data.etat : null) : rc.data;
      return { ok: true, error: null, data: { format: 'meridien-export', version: 2, exportedAt: new Date().toISOString(), gridKey: this.gridKey, settings: st.ok ? st.data : {}, sorties, souvenirs: sv.data.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), ...(recompenses !== null ? { recompenses } : {}) } };
    } catch (e) {
      console.error('store-idb | export en échec', e);
      return bad('export impossible : ' + msg(e));
    }
  }

  /**
   * Suppression totale : ferme la connexion et supprime la base. L'objet Store n'est plus utilisable ensuite.
   * (Le cache de l'appli n'est pas touché.) La confirmation utilisateur est du ressort de l'UI.
   * @returns {Promise<Result>}
   */
  async deleteAll() {
    try {
      this.close();
      await new Promise((resolve, reject) => {
        const rq = indexedDB.deleteDatabase(DB_NAME);
        rq.onsuccess = () => resolve(undefined);
        rq.onerror = () => reject(rq.error);
        rq.onblocked = () => reject(new Error('suppression bloquée : fermer les autres onglets de l\'appli'));
      });
      return { ok: true, error: null, data: null };
    } catch (e) {
      console.error('store-idb | suppression en échec', e);
      return bad('suppression impossible : ' + msg(e));
    }
  }
}
