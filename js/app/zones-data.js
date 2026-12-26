// @ts-check
/**
 * zones-data.js — données des zones (communes / arrondissements) et statistiques de découverte (étape 22).
 *
 * Charge les fichiers embarqués (zones.json, zones.bin, accessible.bin.gz) via origin-files.js, puis fournit un
 * `ZonesModel` qui calcule — à la demande et avec mise en cache — les pourcentages par zone à partir des plans de
 * découverte vivants (les mêmes objets que ceux du brouillard, modifiés en place).
 *
 * Contrat : `loadZonesData` ne lève jamais ({ok,error,data}) ; les méthodes du modèle non plus.
 * Le calcul (computeStats du cœur) parcourt les cellules explorées : coût proportionnel à la surface découverte ; il est donc
 * mis en cache et n'est refait qu'après `invalidate()`.
 */
import { loadJson, loadFile } from './origin-files.js';
import { catalogueDesFonds } from '../core/catalog.js';
import { loadZoneRaster, mergeZoneRasters, zoneOf, computeStats, aggregateByDept, rankNear, sortStats } from '../core/zones.js';
import { discoveredPois, countByZone, hintPois } from '../core/poi.js';
import { fromRowMajor } from '../core/bitplane.js';
import { decodeBlocks } from '../core/sparse-plane.js';
import { planeFromChunks, cellAt, newPlane, isSparse } from '../core/world.js';
import { set as sparseSet, get as sparseGet, forEachSet } from '../core/sparse-plane.js';
import { set as denseSet } from '../core/bitplane.js';
import { isBandGrid } from '../core/grid-bands.js';
import { gunzip } from '../core/parse/container.js';
import { plagesDeContour } from '../core/contour.js';
import { loadAreas, aggregate } from '../core/areas.js';

/**
 * @typedef {import('../core/zones.js').Zone} Zone
 * @typedef {import('../core/zones.js').ZoneStat} ZoneStat
 * @typedef {import('../core/zones.js').ZoneRaster} ZoneRaster
 * @typedef {import('../core/poi.js').Poi} Poi
 * @typedef {import('../core/areas.js').AreaTree} AreaTree
 * @typedef {import('../core/areas.js').AreaAgg} AreaAgg
 * @typedef {{discovered:Set<string>, counts:{zone:number,total:number,found:number}[], rev:number}} PoiState
 * @typedef {import('../core/world.js').AnyPlane} Plane
 * @typedef {{explored:Plane, glimpse:Plane}} Planes
 *   Commune offerte par une récompense d'itinéraire : stat {explored = accessible, pct 1, offert:true, parcouru = cellules réellement
 *   explorées} ; les autres stats gardent leur forme habituelle.
 * @typedef {{stats:ZoneStat[], byDept:{dept:string, explored:number, accessible:number, pct:number}[], total:{explored:number, accessible:number, pct:number}}} StatsBundle
 */

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Paquets régionaux embarqués (public/packs/<id>/, fabriqués par tools/build-pack.mjs). Leur chargement est NON BLOQUANT : un
 * paquet absent ou invalide est logué et ignoré, l'Île-de-France reste utilisable. Les zones du paquet sont numérotées à la suite
 * de celles de l'IDF (manifest.zoneBase = nombre de zones IDF) ; son raster MZR2 est fusionné avec celui de l'IDF (mergeZoneRasters).
 */
export const PACKS = Object.freeze([{ id: 'alpes', dir: 'packs/alpes' }]);

/**
 * Dossier installé d'un morceau, lu dans installed.json (`base`). N'accepte que « [./]packs/<id>/v<N>/ » (N entier >= 1) pour CE morceau (et « [./]packs/alpes/ » = v1, pour `alpes` seulement) :
 * tout autre forme (autre morceau, « .. », schéma, sans vN) est refusée (null). Pure ; ne lève jamais.
 * @param {string} id @param {any} entry entrée installed.json du morceau
 * @returns {{dir:string,version:number}|null} dir sans « ./ » initial ni « / » final
 */
function installedBase(id, entry) {
  try {
    const b = entry && typeof entry.base === 'string' ? entry.base : null;
    if (!b || !/^[a-z0-9-]+$/i.test(id)) return null;
    // Alpes v2 : le premier morceau régional a été installé « à l'ancienne » (base « ./packs/alpes/ », sans numéro de version) = v1.
    // Exception NOMMÉE (jamais une règle générale « dossier sans version = v1 ») : aucun autre morceau n'est concerné.
    if (id === 'alpes' && /^(?:\.\/)?packs\/alpes\/$/.test(b)) return { dir: 'packs/alpes', version: 1 };
    const m = /^(?:\.\/)?packs\/([a-z0-9-]+)\/v([1-9][0-9]*)\/$/i.exec(b);
    if (!m || m[1] !== id) return null;
    return { dir: `packs/${id}/v${m[2]}`, version: Number(m[2]) };
  } catch (e) { console.error('zones-data | dossier installé illisible', e); return null; }
}

/**
 * Liste des paquets à charger, déduite du catalogue et de la liste des morceaux installés (R1b : liste fournie en dur par main.js ;
 * R1c la lira dans installed.json). Fonction pure, sans réseau. Un identifiant inconnu, non construit, de base (IDF) ou hébergé
 * ailleurs que sur l'hôte `app` est écarté et signalé dans `errors` (jamais fatal). Résultat trié par `zoneBase` croissant :
 * `loadZonesData` numérote les zones à la suite et refuse un ordre différent.
 * @param {any} cat catalogue VALIDÉ (core/catalog.js)
 * @param {Iterable<string>|null|undefined} installed identifiants de morceaux installés
 * @param {Record<string, any>|null} [installedPieces] `pieces` d'installed.json (facultatif). Lot L3b : le dossier ET la version à charger sont
 *   ceux du morceau INSTALLÉ (`base`), pas ceux du catalogue : un appareil resté en v1 alors que le catalogue annonce la v2 continue de lire
 *   ses fichiers v1 (le Service Worker ne sert que ce qui est dans le cache). Sans ce paramètre : chemin du catalogue (comportement historique).
 * @returns {{ok:true,error:null,data:{packs:{id:string,dir:string,zoneBase:number,version?:number}[], errors:{id:string,error:string}[]}}|{ok:false,error:string,data:null}}
 */
export function packsFromCatalog(cat, installed, installedPieces) {
  try {
    if (!cat || !Array.isArray(cat.pieces) || !cat.hosts) return bad('packsFromCatalog : catalogue invalide');
    /** @type {{id:string,dir:string,zoneBase:number,version?:number}[]} */ const packs = [];
    /** @type {{id:string,error:string}[]} */ const errors = [];
    for (const id of new Set(installed ? [...installed] : [])) {
      const p = cat.pieces.find((/** @type {any} */ x) => x.id === id);
      if (!p) { errors.push({ id, error: `morceau « ${id} » absent du catalogue` }); continue; }
      if (p.base === true) continue; // l'Île-de-France est préchargée : ce n'est pas un paquet
      if (p.status !== 'built') { errors.push({ id, error: `morceau « ${id} » non construit` }); continue; }
      if (p.host !== 'app') { errors.push({ id, error: `morceau « ${id} » : hôte « ${p.host} » non géré avant R1c` }); continue; }
      /** @type {{id:string,dir:string,zoneBase:number,version?:number}} */
      const pk = { id, dir: String(p.path).replace(/\/+$/, ''), zoneBase: p.zoneBase };
      // Repli (sans registre ou base invalide) : on attend la version du catalogue, sinon loadPack refuserait un manifeste v2.
      // (v1 = valeur par défaut de loadPack : on ne l'ajoute pas, pour garder la forme historique {id, dir, zoneBase}.)
      if (Number.isInteger(p.version) && p.version > 1) pk.version = p.version;
      if (installedPieces && typeof installedPieces === 'object') {
        const ib = installedBase(id, installedPieces[id]);
        if (ib) { pk.dir = ib.dir; pk.version = ib.version; }
        else if (installedPieces[id] && typeof installedPieces[id].base === 'string' && installedPieces[id].base.replace(/^\.\//, '').replace(/\/+$/, '') !== pk.dir) console.error('zones-data | dossier installé ignoré (chemin du catalogue) | id=%s base=%s', id, String(installedPieces[id].base));
      }
      packs.push(pk);
    }
    packs.sort((a, b) => a.zoneBase - b.zoneBase);
    return { ok: true, error: null, data: { packs, errors } };
  } catch (e) {
    console.error('zones-data | liste des paquets illisible', e);
    return bad('packsFromCatalog : ' + msg(e));
  }
}

/**
 * Fonds de carte à enregistrer pour les morceaux installés (R4c). Un morceau n'a un fond QUE si son catalogue déclare exactement un
 * fichier `.pmtiles` dans le palier `map` ET que ce fichier figure dans le registre des morceaux installés (un morceau « allégé » a perdu
 * ce fichier : aucune carte, donc aucune requête). Le contenu est lu par `store.readFile` (pack-store : parties recollées, jamais de réseau).
 * Pure : ne lit rien elle-même (`read` est une fonction paresseuse). Ne lève jamais ; un morceau écarté est logué.
 * @param {any} cat catalogue validé
 * @param {{id:string}[]} packList morceaux chargés (déjà filtrés : installés, construits, hébergés sur l'appli)
 * @param {Record<string, any>} installedPieces `pieces` d'installed.json
 * @param {{readFile:(id:string, name:string)=>Promise<any>}|null} store magasin de morceaux
 * @returns {{key:string, path:string, label:string, read:()=>Promise<any>}[]}
 */
export function pieceMapEntries(cat, packList, installedPieces, store) {
  /** @type {{key:string, path:string, label:string, read:()=>Promise<any>}[]} */
  const out = [];
  try {
    if (!cat || !Array.isArray(cat.pieces) || !Array.isArray(packList) || !store || typeof store.readFile !== 'function') return out;
    for (const pk of packList) {
      try {
        const piece = cat.pieces.find((/** @type {any} */ x) => x.id === pk.id);
        const mapFiles = piece && piece.tiers && Array.isArray(piece.tiers.map) ? piece.tiers.map.filter((/** @type {unknown} */ n) => typeof n === 'string' && n.endsWith('.pmtiles')) : [];
        if (mapFiles.length === 0) continue; // pas de palier carte : rien à demander
        if (mapFiles.length !== 1) { console.error('zones-data | fond de carte ignoré | id=%s reason=%d fichiers .pmtiles (un seul attendu)', pk.id, mapFiles.length); continue; }
        const name = mapFiles[0];
        const ent = installedPieces && installedPieces[pk.id];
        if (!ent || !ent.files || !ent.files[name]) continue; // « allégé » (ou fichier purgé) : on ne demande PAS la carte
        out.push({ key: pk.id, path: `${String(piece.path)}${name}`, label: String(piece.name || pk.id), read: () => store.readFile(pk.id, name) });
      } catch (e) { console.error('zones-data | fond de carte ignoré | id=%s', pk && pk.id, e); }
    }
  } catch (e) { console.error('zones-data | fonds de cartes illisibles', e); }
  return out;
}

/**
 * Sépare les fonds frontaliers des morceaux installés et prépare leurs cartes. Un fond n'a ni zones ni lieux : il ne doit jamais
 * entrer dans la liste des paquets. Catalogue sans `fonds` (ou illisible) : `others` = la liste reçue, aucune carte. Ne lève jamais.
 * @param {any} cat catalogue validé
 * @param {string[]} installed identifiants installés utilisables
 * @param {Record<string, any>} installedPieces `pieces` d'installed.json
 * @param {{readFile:(id:string, name:string)=>Promise<any>}|null} store magasin de morceaux
 * @returns {{others:string[], maps:{key:string, path:string, label:string, read:()=>Promise<any>}[], errors:{id:string,error:string}[]}}
 */
export function fondsInstalles(cat, installed, installedPieces, store) {
  // Entrée validée : `others` est toujours un tableau, même si la liste reçue est invalide.
  if (!Array.isArray(installed)) {
    console.error('zones-data | liste des morceaux installés invalide | type=%s', installed === null ? 'null' : typeof installed);
    installed = [];
  }
  try {
    const view = catalogueDesFonds(cat);
    if (!view.ok) return { others: installed, maps: [], errors: [{ id: '?', error: view.error }] };
    const known = new Set(view.data.catalog.pieces.map((p) => p.id));
    const mine = installed.filter((id) => known.has(id)).map((id) => ({ id }));
    return { others: installed.filter((id) => !known.has(id)), maps: pieceMapEntries(view.data.catalog, mine, installedPieces, store), errors: view.data.errors };
  } catch (e) {
    console.error('zones-data | fonds frontaliers illisibles', e);
    return { others: installed, maps: [], errors: [{ id: '?', error: msg(e) }] };
  }
}

/**
 * Zones fantômes occupant les numéros [from, to) : morceaux non installés ou réserve inutilisée d'une plage. Pure, ne lève jamais
 * (bornes invalides => tableau vide).
 * @param {number} from premier numéro à combler
 * @param {number} to premier numéro NON comblé (début de la plage suivante)
 * @returns {Zone[]}
 */
export function ghostZones(from, to) {
  /** @type {any[]} */ const out = [];
  if (!Number.isInteger(from) || !Number.isInteger(to) || to <= from) return out;
  for (let i = from; i < to; i++) out.push({ i, absent: true, accessible: 0 });
  return /** @type {Zone[]} */ (out);
}

/**
 * Assemble les hiérarchies : celle de l'IDF puis celle de chaque morceau (dans l'ordre des plages). Les nœuds de niveau 0 (racines R)
 * portant le même identifiant (R84 : `alpes` et `rhone`) sont FUSIONNÉS en une racine unique : enfants concaténés, `leafCount` /
 * `accessible` / `poiTotal` / `masterable` additionnés, `bbox` en union, `centroid` pondéré par les feuilles. Le premier nœud rencontré
 * donne les autres champs (nom, code) et sa position. Avec un seul morceau, le résultat est identique au concaténé d'avant (même ordre,
 * mêmes valeurs). Les tableaux reçus ne sont pas modifiés. Pure ; ne lève jamais.
 * @param {any[]} base areas.json de l'IDF
 * @param {any[][]} packs areas.json des morceaux chargés, triés par plage
 * @returns {{ok:true,error:null,data:any[]}|{ok:false,error:string,data:null}}
 */
export function assembleAreas(base, packs) {
  try {
    if (!Array.isArray(base) || !Array.isArray(packs) || packs.some((a) => !Array.isArray(a))) return bad('assembleAreas : tableaux attendus');
    /** @type {any[]} */ const out = [];
    /** @type {Map<string,any>} racines déjà présentes (copiées avant toute fusion) */
    const roots = new Map();
    const isRoot = (/** @type {any} */ a) => a && a.level === 0 && a.parent === null && typeof a.id === 'string' && Array.isArray(a.children);
    /** @param {any} a */
    const add = (a) => {
      if (!isRoot(a)) { out.push(a); return; }
      const cur = roots.get(a.id);
      if (!cur) { const c = { ...a, children: [...a.children] }; roots.set(a.id, c); out.push(c); return; }
      const wa = Number(cur.leafCount) || 0, wb = Number(a.leafCount) || 0;
      if (Array.isArray(cur.centroid) && Array.isArray(a.centroid) && wa + wb > 0) cur.centroid = [(cur.centroid[0] * wa + a.centroid[0] * wb) / (wa + wb), (cur.centroid[1] * wa + a.centroid[1] * wb) / (wa + wb)];
      if (Array.isArray(cur.bbox) && Array.isArray(a.bbox)) cur.bbox = [Math.min(cur.bbox[0], a.bbox[0]), Math.min(cur.bbox[1], a.bbox[1]), Math.max(cur.bbox[2], a.bbox[2]), Math.max(cur.bbox[3], a.bbox[3])];
      for (const k of ['leafCount', 'accessible', 'poiTotal', 'masterable']) if (typeof cur[k] === 'number' && typeof a[k] === 'number') cur[k] += a[k];
      for (const c of a.children) if (!cur.children.includes(c)) cur.children.push(c);
    };
    for (const a of base) add(a);
    for (const list of packs) for (const a of list) add(a);
    return { ok: true, error: null, data: out };
  } catch (e) {
    console.error('zones-data | assemblage des hiérarchies impossible', e);
    return bad('assembleAreas : ' + msg(e));
  }
}

/**
 * Charge un paquet régional et le valide contre les données déjà chargées. Ne lève jamais.
 * @param {{id:string, dir:string, zoneBase?:number, version?:number}} pack `zoneBase` (facultatif) vient du catalogue : il doit être égal à celui du manifeste ;
 *   `version` (facultatif, version INSTALLÉE) : le manifeste doit la porter exactement ; sans elle, version 1 attendue (Alpes, appel historique)
 * @param {{zoneBase:number, grid:import('../core/world.js').AnyGrid}} ctx zoneBase = nombre de zones déjà présentes
 * @returns {Promise<{ok:true,error:null,data:{id:string, zones:Zone[], areas:any[], raster:ZoneRaster, chunks:{key:number,bits:Uint8Array}[], pois:Poi[], manifest:any}}|{ok:false,error:string,data:null}>}
 */
export async function loadPack(pack, ctx) {
  try {
    if (!isBandGrid(ctx.grid)) return bad(`paquet ${pack.id} : grille par bandes requise`);
    const mj = await loadJson(`${pack.dir}/manifest.json`);
    if (!mj.ok) return bad(mj.error);
    const man = mj.data;
    // Version du manifeste : entier >= 1, égale à la version installée si connue (une v2 dans un dossier v1, ou l'inverse, est refusée).
    const wantV = pack.version === undefined ? 1 : pack.version;
    if (!man || !Number.isInteger(man.version) || man.version < 1 || man.version !== wantV || man.id !== pack.id) return bad(`paquet ${pack.id} : manifeste invalide`);
    if (pack.zoneBase !== undefined && man.zoneBase !== pack.zoneBase) return bad(`paquet ${pack.id} : zoneBase du catalogue (${pack.zoneBase}) différent du manifeste (${man.zoneBase})`);
    if (man.zoneBase !== ctx.zoneBase) return bad(`paquet ${pack.id} : numérotation (zoneBase ${man.zoneBase}) incompatible avec les ${ctx.zoneBase} zones chargées`);
    const [zj, aj, zb, ac, pj] = await Promise.all([
      loadJson(`${pack.dir}/zones.json`), loadJson(`${pack.dir}/areas.json`), loadFile(`${pack.dir}/zones.bin`), loadFile(`${pack.dir}/accessible.bin.gz`), loadJson(`${pack.dir}/poi.json`),
    ]);
    for (const r of [zj, aj, zb, ac, pj]) if (!r.ok) return bad(r.error);
    const zones = zj.ok ? zj.data : null;
    if (!Array.isArray(zones) || zones.length === 0) return bad(`paquet ${pack.id} : zones.json invalide`);
    for (let k = 0; k < zones.length; k++) {
      if (!zones[k] || zones[k].i !== ctx.zoneBase + k) return bad(`paquet ${pack.id} : la zone n°${k} n'a pas l'indice global attendu`);
    }
    if (!Array.isArray(aj.data) || !Array.isArray(pj.data)) return bad(`paquet ${pack.id} : areas.json / poi.json : tableau attendu`);
    const zbb = /** @type {Uint8Array} */ (zb.data);
    if (zbb.length < 4 || String.fromCharCode(zbb[0], zbb[1], zbb[2], zbb[3]) !== 'MZR2') return bad(`paquet ${pack.id} : zones.bin au format MZR2 attendu`);
    const rr = loadZoneRaster(zbb);
    if (!rr.ok) return bad(`paquet ${pack.id} : ${rr.error}`);
    const un = await inflate(/** @type {Uint8Array} */ (ac.data));
    if (!un.ok) return bad(`paquet ${pack.id} : accessible.bin.gz : ${un.error}`);
    const bl = decodeBlocks(un.data);
    if (!bl.ok) return bad(`paquet ${pack.id} : accessible.bin.gz : ${bl.error}`);
    const max = ctx.zoneBase + zones.length;
    for (const p of pj.data) if (!p || !(p.zone >= ctx.zoneBase && p.zone < max)) return bad(`paquet ${pack.id} : lieu ${p && p.id} hors des zones du paquet`);
    return { ok: true, error: null, data: { id: pack.id, zones, areas: aj.data, raster: rr.data, chunks: bl.data, pois: pj.data, manifest: man } };
  } catch (e) {
    console.error('zones-data | paquet illisible | id=%s', pack && pack.id, e);
    return bad(`paquet ${pack && pack.id} : ${msg(e)}`);
  }
}

/** Nombre de paquets lus en même temps (au-delà, la mémoire d'un iPhone souffre sans gain). */
const PACK_PARALLEL = 4;

/**
 * Décompresse un flux gzip avec le décompresseur natif du navigateur (bien plus rapide que le décompresseur JavaScript du cœur sur les
 * ~50 Mo de cellules accessibles). Absent ou en échec (données abîmées) : repli sur `gunzip` du cœur, qui donne le message précis.
 * @param {Uint8Array} bytes
 * @returns {Promise<ReturnType<typeof gunzip>>}
 */
async function inflate(bytes) {
  try {
    if (typeof DecompressionStream === 'function') {
      const stream = new Blob([/** @type {any} */ (bytes)]).stream().pipeThrough(new DecompressionStream('gzip'));
      return { ok: true, error: null, data: new Uint8Array(await new Response(stream).arrayBuffer()) };
    }
  } catch (e) { console.error('zones-data | décompression native en échec, repli | %s', msg(e)); }
  return gunzip(bytes);
}

/**
 * Lit les paquets dont la plage de numéros est connue d'avance (`zoneBase` du catalogue), plusieurs à la fois. Chaque résultat est
 * celui de `loadPack` (jamais d'exception : un paquet défaillant n'affecte pas les autres). `onDone` est appelé après chaque paquet.
 * @param {{id:string,dir:string,zoneBase?:number,version?:number}[]} list
 * @param {import('../core/world.js').AnyGrid} grid
 * @param {()=>void} onDone
 * @returns {Promise<Map<any, Awaited<ReturnType<typeof loadPack>>>>}
 */
async function prefetchPacks(list, grid, onDone) {
  /** @type {Map<any, Awaited<ReturnType<typeof loadPack>>>} */
  const out = new Map();
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const pk = list[next++];
      if (!Number.isInteger(pk.zoneBase)) continue; // plage inconnue : lu plus tard, à la suite des précédents
      out.set(pk, await loadPack(pk, { zoneBase: /** @type {number} */ (pk.zoneBase), grid }));
      onDone();
    }
  };
  await Promise.all(Array.from({ length: Math.min(PACK_PARALLEL, list.length) }, worker));
  return out;
}

/**
 * Charge et valide les données de zones. Un fichier manquant ou incohérent => échec franc (message précis).
 * Les paquets régionaux (PACKS) sont ajoutés ensuite ; leur échec n'est jamais fatal (`model.packErrors`).
 * @param {{grid:import('../core/world.js').AnyGrid, cfg:import('../core/config.js').Config, planes:Planes, packs?:{id:string,dir:string,zoneBase?:number,version?:number}[], onProgress?:(done:number,total:number)=>void}} o
 *   `onProgress` : appelé après chaque paquet lu (IDF comprise : total = paquets + 1) ; ses erreurs sont contenues.
 * @returns {Promise<{ok:true,error:null,data:ZonesModel}|{ok:false,error:string,data:null}>}
 */
export async function loadZonesData(o) {
  try {
    const { grid, cfg, planes } = o;
    const T = { base: 0, paquets: 0, fusion: 0, cellules: 0 };
    let t0 = performance.now();
    const list = o.packs ?? PACKS;
    let done = 0;
    const tick = () => { try { done++; if (o.onProgress) o.onProgress(Math.min(done, list.length + 1), list.length + 1); } catch (e) { console.error('zones-data | progression non signalée', e); } };
    const [zj, zb, ac, pj, aj] = await Promise.all([loadJson('data/zones.json'), loadFile('data/zones.bin'), loadFile('data/accessible.bin.gz'), loadJson('data/poi.json'), loadJson('data/areas.json')]);
    if (!zj.ok) return bad(zj.error);
    if (!pj.ok) return bad(pj.error);
    if (!Array.isArray(pj.data)) return bad('data/poi.json : tableau attendu');
    if (!zb.ok) return bad(zb.error);
    if (!ac.ok) return bad(ac.error);
    const zones = /** @type {Zone[]} */ (zj.data);
    if (!Array.isArray(zones) || zones.length === 0) return bad('data/zones.json : tableau de zones attendu');
    for (let i = 0; i < zones.length; i++) {
      if (!zones[i] || zones[i].i !== i) return bad(`data/zones.json : la zone n°${i} n'a pas l'indice attendu`);
    }
    const rr = loadZoneRaster(/** @type {Uint8Array} */ (zb.data));
    if (!rr.ok) return bad(rr.error);
    let raster = rr.data;
    const un = await inflate(/** @type {Uint8Array} */ (ac.data));
    if (!un.ok) return bad('data/accessible.bin.gz : ' + un.error);
    /** @type {{ok:true,error:null,data:Plane}|{ok:false,error:string,data:null}} */
    let pl;
    /** @type {{ids:string[], errors:{id:string,error:string}[], depts:string[]}} */
    let packInfo = { ids: [], errors: [], depts: [] };
    /** @type {Record<string,string[]>} départements par morceau chargé (hors `packs` : sa forme est figée par les tests) */
    let pieceDepts = {};
    if (isBandGrid(grid)) {
      // Grille par bandes : zones.bin au format MZR2 (coordonnées globales, origine cx0/cy0) et plan accessible au format MBL1 (blocs creux).
      // Signature « MZR2 » lue dans les octets (loadZoneRaster renvoie cx0 = cy0 = 0 pour un MZR1 : indiscernable sinon).
      const zbb = /** @type {Uint8Array} */ (zb.data);
      if (String.fromCharCode(zbb[0], zbb[1], zbb[2], zbb[3]) !== 'MZR2') return bad('data/zones.bin : format MZR2 (grille par bandes) attendu');
      const bl = decodeBlocks(un.data);
      if (!bl.ok) return bad('data/accessible.bin.gz : ' + bl.error);
      /** @type {{key:number,bits:Uint8Array}[]} */
      let chunks = bl.data;
      // Paquets régionaux : zones, hiérarchie, lieux, raster et cellules accessibles ajoutés à ceux de l'IDF (échec non fatal).
      tick();
      T.base = performance.now() - t0; t0 = performance.now();
      const read = await prefetchPacks(list, grid, tick);
      T.paquets = performance.now() - t0;
      const baseRaster = raster, baseChunks = chunks;
      /**
       * Assemble les paquets lus, dans l'ordre des plages. Par défaut les rasters sont fusionnés EN UNE FOIS à la fin (rapide) ; si
       * cette fusion échoue (rasters qui se chevauchent), on recommence en fusionnant paquet par paquet pour écarter le seul fautif.
       * @param {boolean} oneByOne
       */
      const assemble = async (oneByOne) => {
        /** @type {{id:string,error:string}[]} */
        const packErrors = [];
        /** @type {string[]} */
        const packIds = [];
        /** @type {string[]} départements portés par les paquets chargés (manifest.depts) : la carte en déduit la source de tuiles des communes */
        const packDepts = [];
        /** @type {Record<string,string[]>} départements de chaque morceau chargé (R4c : la carte attache les communes à la source de SON morceau) */
        const deptsByPiece = {};
        /** @type {ZoneRaster[]} */ const rasters = [baseRaster];
        let merged = baseRaster;
        let allChunks = baseChunks;
        let allAreas = Array.isArray(aj.data) ? aj.data : null;
        let allPois = pj.data;
        let allZones = zones;
        /** @type {any[][]} areas.json de chaque morceau chargé, dans l'ordre des plages (racines R fusionnées après la boucle) */
        const packAreas = [];
        for (const pk of list) {
          // Plage du registre : `zoneBase` du catalogue = début de plage du morceau. Les numéros entre la fin des zones déjà chargées et ce début
          // appartiennent à des morceaux non installés (ou à la réserve inutilisée) : zones fantômes `{i, absent:true, accessible:0}` (R4a), hors
          // hiérarchie. Elles ne sont ajoutées qu'APRÈS validation du morceau (un morceau refusé ne laisse aucun fantôme de queue : IDF seule = 1286).
          // Sans `zoneBase` (appel historique) ou plage déjà dépassée : pas de fantôme, loadPack tranche (numérotation incompatible).
          const start = Number.isInteger(pk.zoneBase) && /** @type {number} */ (pk.zoneBase) > allZones.length ? /** @type {number} */ (pk.zoneBase) : allZones.length;
          const early = start === pk.zoneBase ? read.get(pk) : undefined;
          const pr = early ?? await loadPack(pk, { zoneBase: start, grid });
          if (!early && !read.has(pk)) tick();
          if (!pr.ok) { console.error('zones-data | paquet ignoré | id=%s error=%s', pk.id, pr.error); packErrors.push({ id: pk.id, error: pr.error }); continue; }
          if (oneByOne) {
            const m = mergeZoneRasters([merged, pr.data.raster]);
            if (!m.ok) { console.error('zones-data | paquet ignoré (fusion des rasters) | id=%s error=%s', pk.id, m.error); packErrors.push({ id: pk.id, error: m.error }); continue; }
            merged = m.data;
          } else rasters.push(pr.data.raster);
          const ghosts = ghostZones(allZones.length, start);
          allZones = allZones.concat(ghosts, pr.data.zones);
          allPois = allPois.concat(pr.data.pois);
          allChunks = allChunks.concat(pr.data.chunks);
          packAreas.push(pr.data.areas);
          packIds.push(pk.id);
          if (Array.isArray(pr.data.manifest.depts)) deptsByPiece[pk.id] = pr.data.manifest.depts.filter((/** @type {unknown} */ d) => typeof d === 'string');
          if (Array.isArray(pr.data.manifest.depts)) for (const d of pr.data.manifest.depts) if (typeof d === 'string' && !packDepts.includes(d)) packDepts.push(d);
        }
        if (!oneByOne) {
          const t = performance.now();
          const m = mergeZoneRasters(rasters);
          T.fusion = performance.now() - t;
          if (!m.ok) { console.error('zones-data | fusion d\'ensemble refusée, reprise paquet par paquet | %s', m.error); return null; }
          merged = m.data;
        }
        return { packErrors, packIds, packDepts, deptsByPiece, merged, allChunks, allAreas, allPois, allZones, packAreas };
      };
      const res = (await assemble(false)) ?? /** @type {NonNullable<Awaited<ReturnType<typeof assemble>>>} */ (await assemble(true));
      const { packErrors, packIds, packDepts, deptsByPiece, allZones, packAreas } = res;
      let { allAreas } = res;
      const allPois = res.allPois;
      raster = res.merged;
      chunks = res.allChunks;
      if (allAreas && packAreas.length > 0) {
        // Racine R unique par région (R84 portée par plusieurs morceaux) reconstruite à partir des seuls morceaux présents.
        const ar = assembleAreas(allAreas, packAreas);
        if (ar.ok) allAreas = ar.data; else { console.error('zones-data | hiérarchie des morceaux non assemblée (liste plate) | %s', ar.error); allAreas = null; }
      }
      if (allZones !== zones) { const merged = allZones; zones.length = 0; for (const z of merged) zones.push(z); } // `zones` désigne désormais IDF + fantômes + paquets (même tableau)
      pj.data = allPois;
      if (allAreas) aj.data = allAreas;
      packInfo = { ids: packIds, errors: packErrors, depts: packDepts };
      pieceDepts = deptsByPiece;
      t0 = performance.now();
      pl = planeFromChunks(grid, chunks);
      T.cellules = performance.now() - t0;
    } else {
      // Grille locale (config.grid.kind = 'local') : raster MZR1 aux dimensions de la grille, plan accessible dense en ligne-majeur.
      const lg = /** @type {import('../core/grid.js').Grid} */ (grid);
      if (rr.data.nx !== lg.nx || rr.data.ny !== lg.ny) return bad(`data/zones.bin (${rr.data.nx}x${rr.data.ny}) ne correspond pas à la grille (${lg.nx}x${lg.ny})`);
      pl = fromRowMajor(lg.nx, lg.ny, lg.chunk, un.data);
    }
    if (!pl.ok) return bad('data/accessible.bin.gz : ' + pl.error);
    // Hiérarchie (région > départements > groupes > communes) : NON bloquante. Si areas.json manque ou est incohérent, l'erreur est
    // loguée et la vue « Zones » retombe sur la liste plate des communes (comportement d'avant le Lot 1).
    /** @type {AreaTree|null} */
    let tree = null;
    if (!aj.ok) console.error('zones-data | hiérarchie indisponible (liste plate) | %s', aj.error);
    else {
      const lt = loadAreas(aj.data, zones);
      if (lt.ok) tree = lt.data; else console.error('zones-data | hiérarchie invalide (liste plate) | %s', lt.error);
    }
    console.info('perf | zones | paquets=%s %s', String(list.length), Object.entries(T).map(([k, v]) => `${k}=${Math.round(v)}ms`).join(' '));
    return { ok: true, error: null, data: new ZonesModel({ grid, cfg, planes, zones, raster, accessible: pl.data, pois: pj.data, tree, packs: packInfo, pieceDepts }) };
  } catch (e) {
    console.error('zones-data | chargement impossible', e);
    return bad('chargement des zones impossible : ' + msg(e));
  }
}

/** Modèle des zones : données embarquées + statistiques calculées sur les plans vivants. */
export class ZonesModel {
  /**
   * @param {{grid:import('../core/world.js').AnyGrid, cfg:import('../core/config.js').Config, planes:Planes, zones:Zone[], raster:ZoneRaster, accessible:Plane, pois:Poi[], tree?:AreaTree|null, packs?:{ids:string[], errors:{id:string,error:string}[], depts?:string[]}, pieceDepts?:Record<string,string[]>}} p
   */
  constructor(p) {
    this.grid = p.grid;
    this.cfg = p.cfg;
    this.planes = p.planes;
    this.zones = p.zones;
    this.raster = p.raster;
    this.accessible = p.accessible;
    /** Tous les lieux publiés, lieux nuls retirés compris (`retire`). Sert au rejeu. @type {Poi[]} */
    this.poisTous = p.pois;
    /** Lieux du jeu : sans les lieux nuls, sauf ceux déjà acquis (setRetiresAcquis). Sans lieu nul : la même liste. @type {Poi[]} */
    this.pois = p.pois.some((/** @type {any} */ x) => x.retire) ? p.pois.filter((/** @type {any} */ x) => !x.retire) : p.pois;
    /** @type {string} */ this._acquisCle = '';
    /** Paquets régionaux chargés (ids) et échecs de chargement (non fatals). */
    this.packs = p.packs ?? { ids: [], errors: [], depts: [] };
    /** Départements de chaque morceau chargé (manifeste) : la carte attache les communes à la source de SON morceau (R4c). */
    this.pieceDepts = p.pieceDepts ?? {};
    /** Hiérarchie des zones (null si areas.json est indisponible). */
    this.tree = p.tree ?? null;
    /** Communes (indices) offertes par les récompenses d'itinéraire (`setOffertes`). Le plan exploré n'en sait rien. @type {Set<number>} */
    this.offertes = new Set();
    /** Cellules offertes (communes et zones dessinées), pour que les suggestions les ignorent ; null s'il n'y en a pas. @type {Plane|null} */
    this.planOffert = null;
    /** Plages de cases des zones dessinées ouvertes (lues par le voile). @type {ZoneRaster[]} */
    this.contourRasters = [];
    /** Cases accessibles des zones dessinées hors des communes offertes, et leur nombre par commune ; null sans zone. @type {{plan:any, n:Float64Array}|null} */
    this._offertEnPlus = null;
    this._contoursCle = '[]';
    /** @type {Map<string, ZoneRaster|null>} contour (texte) -> plages, pour ne pas les recalculer */
    this._plages = new Map();
    /** @type {{bundle:StatsBundle, states:any, agg:Map<string,AreaAgg>}|null} dernier agrégat par nœud (cache) */
    this._agg = null;
    /** @type {StatsBundle|null} */
    this._bundle = null;
    /** @type {PoiState|null} */
    this._poi = null;
    this._poiRev = 0;
    /** @type {Set<string>|null} ensemble découvert au dernier calcul (détecte un changement) */
    this._poiPrevIds = null;
    /** @type {{hints:{lat:number,lon:number,distM:number}[], version:number, radiusM:number}|null} repères « ? » (cache jusqu'au prochain invalidate) */
    this._hints = null;
    /** Portée (m) des repères « ? » imposée par le niveau du joueur (bonus de repérage) ; null = base `cfg.ui.poiHintRadiusM`. AFFICHAGE seulement. @type {number|null} */
    this._hintRadiusM = null;
    /** @type {Map<number, Poi[]>|null} POI regroupés par zone (construit une fois) */
    this._poiByZone = null;
    /** Numéro de version : augmente à chaque invalidation (permet aux vues de savoir si leur affichage est périmé). */
    this.version = 0;
  }

  /** Les plans ont changé : le prochain `getStats` recalcule. */
  invalidate() { this._bundle = null; this._poi = null; this._hints = null; this._agg = null; this.version++; }

  /**
   * Lieux nuls déjà trouvés (rendus par le rejeu) : ils restent dans le jeu, avec leur commune et leur XP. Ne lève pas.
   * @param {string[]} ids @returns {{ok:true,error:null,data:boolean}|{ok:false,error:string,data:null}} data : la liste a changé
   */
  setRetiresAcquis(ids) {
    try {
      const set = new Set(ids);
      const acquis = this.poisTous.filter((/** @type {any} */ x) => x.retire && set.has(x.id)).map((x) => x.id);
      const cle = acquis.join();
      if (cle === this._acquisCle) return { ok: true, error: null, data: false };
      this._acquisCle = cle;
      const garder = new Set(acquis);
      this.pois = this.poisTous.filter((/** @type {any} */ x) => !x.retire || garder.has(x.id));
      this._poiByZone = null;
      this.invalidate();
      return { ok: true, error: null, data: true };
    } catch (e) {
      console.error('zones-data | lieux nuls acquis illisibles', e);
      return bad('lieux nuls acquis illisibles : ' + msg(e));
    }
  }

  /**
   * Plages de cases de contours dessinés. Un contour refusé est journalisé et ignoré.
   * @param {number[][][]} contours @returns {ZoneRaster[]}
   */
  plagesDe(contours) {
    /** @type {ZoneRaster[]} */ const out = [];
    for (const c of contours ?? []) {
      try {
        const cle = JSON.stringify(c);
        if (!this._plages.has(cle)) {
          const r = plagesDeContour(/** @type {any} */ (this.grid), c);
          if (!r.ok) console.error('zones-data | zone dessinée ignorée | %s', r.error);
          this._plages.set(cle, r.ok ? r.data : null);
        }
        const p = this._plages.get(cle);
        if (p) out.push(p);
      } catch (e) { console.error('zones-data | zone dessinée illisible', e); }
    }
    return out;
  }

  /**
   * Communes et zones dessinées offertes par les récompenses : les communes comptent à 100 %, les cases des zones comme explorées, et
   * les suggestions les ignorent. Remplace la liste précédente (listes vides : plus rien). Le plan exploré n'est JAMAIS modifié.
   * Les codes d'une région absente sont rendus dans `inconnues`. L'appelant rafraîchit ensuite les vues.
   * @param {Iterable<string>} codes codes INSEE
   * @param {number[][][]} [contours] contours des zones dessinées ouvertes
   * @returns {{ok:true,error:null,data:{connues:number, inconnues:string[], changed:boolean}}|{ok:false,error:string,data:null}}
   */
  setOffertes(codes, contours = []) {
    try {
      const voulus = new Set(codes);
      /** @type {Set<number>} */ const set = new Set();
      const trouves = new Set();
      for (const z of this.zones) if (z && z.absent !== true && typeof z.code === 'string' && voulus.has(z.code)) { set.add(z.i); trouves.add(z.code); }
      const inconnues = [...voulus].filter((c) => !trouves.has(c));
      const cle = JSON.stringify(contours);
      const changed = set.size !== this.offertes.size || [...set].some((z) => !this.offertes.has(z)) || cle !== this._contoursCle;
      if (changed) {
        this.offertes = set;
        this._contoursCle = cle;
        this.contourRasters = this.plagesDe(contours);
        this.planOffert = this._planDe(set);
        this._offertEnPlus = this._ajouterZones(this.contourRasters);
        this.invalidate();
      }
      return { ok: true, error: null, data: { connues: set.size, inconnues, changed } };
    } catch (e) {
      console.error('zones-data | communes offertes non appliquées', e);
      return bad('communes offertes non appliquées : ' + msg(e));
    }
  }

  /**
   * Plan des cellules de communes données, par balayage du raster ; null si la liste est vide ou le plan impossible (journalisé : les
   * suggestions retombent alors sur le seul exploré).
   * @param {Set<number>} zones @returns {Plane|null}
   */
  _planDe(zones) {
    if (zones.size === 0) return null;
    const p = newPlane(this.grid);
    if (!p.ok) { console.error('zones-data | plan des communes offertes impossible | %s', p.error); return null; }
    const plan = /** @type {any} */ (p.data), put = /** @type {any} */ (isSparse(plan) ? sparseSet : denseSet);
    const r = this.raster, cx0 = r.cx0 ?? 0, cy0 = r.cy0 ?? 0;
    for (let y = 0; y < r.ny; y++) {
      let x0 = cx0;
      for (let k = r.rowOffset[y]; k < r.rowOffset[y + 1]; k++) {
        const x1 = r.xEnd[k];
        if (zones.has(r.zone[k])) for (let x = x0; x < x1; x++) put(plan, x, cy0 + y);
        x0 = x1;
      }
    }
    return plan;
  }

  /**
   * Ajoute les cases des zones dessinées au plan offert (suggestions) et relève, hors des communes déjà offertes, les cases
   * accessibles qu'elles apportent aux pourcentages. Une case de deux zones n'est comptée qu'une fois.
   * @param {ZoneRaster[]} rasters @returns {{plan:any, n:Float64Array}|null}
   */
  _ajouterZones(rasters) {
    try {
      if (rasters.length === 0) return null;
      const a = newPlane(this.grid), p = this.planOffert ? { ok: true, data: this.planOffert } : newPlane(this.grid);
      if (!a.ok || !p.ok) { console.error('zones-data | plan des zones dessinées impossible'); return null; }
      const plan = /** @type {any} */ (a.data), offert = /** @type {any} */ (p.data), acc = /** @type {any} */ (this.accessible);
      const n = new Float64Array(this.zones.length), r = this.raster;
      for (const z of rasters) {
        for (let y = 0; y < z.ny; y++) {
          const cy = z.cy0 + y, ry = cy - (r.cy0 ?? 0);
          let x = z.cx0;
          for (let j = z.rowOffset[y]; j < z.rowOffset[y + 1]; j++) {
            const fin = z.xEnd[j];
            if (z.zone[j] === 0) {
              // Curseur sur les plages des communes de la même ligne : pas de recherche par case.
              let k = ry >= 0 && ry < r.ny ? r.rowOffset[ry] : -1;
              const kFin = k < 0 ? -1 : r.rowOffset[ry + 1];
              for (let cx = x; cx < fin; cx++) {
                sparseSet(offert, cx, cy);
                if (k < 0 || cx < (r.cx0 ?? 0)) continue;
                while (k < kFin && r.xEnd[k] <= cx) k++;
                const i = k < kFin ? r.zone[k] : 0xffff;
                if (i >= n.length || this.offertes.has(i) || !sparseGet(acc, cx, cy) || sparseGet(plan, cx, cy)) continue;
                sparseSet(plan, cx, cy);
                n[i]++;
              }
            }
            x = fin;
          }
        }
      }
      this.planOffert = offert;
      return { plan, n };
    } catch (e) {
      console.error('zones-data | cases des zones dessinées non comptées', e);
      return null;
    }
  }

  /**
   * Pourcentages avec les zones dessinées : explorées ∪ cases offertes (une case parcourue ET offerte compte une fois).
   * @param {ZoneStat[]} stats @returns {ZoneStat[]}
   */
  _avecZones(stats) {
    const plus = this._offertEnPlus;
    if (!plus) return stats;
    const deja = new Float64Array(plus.n.length);
    forEachSet(/** @type {any} */ (this.planes.explored), (cx, cy) => {
      if (!sparseGet(plus.plan, cx, cy)) return;
      const z = zoneOf(this.raster, cx, cy);
      if (z >= 0) deja[z]++;
    });
    return stats.map((s) => {
      if (!(plus.n[s.zone] > 0)) return s;
      const explored = Math.min(s.accessible, s.explored + plus.n[s.zone] - deja[s.zone]);
      return { ...s, explored, pct: s.accessible > 0 ? explored / s.accessible : 0, parcouru: s.explored };
    });
  }

  /**
   * Bonus de repérage : fixe la portée (m) des repères « ? » (niveau du joueur). Ne touche ni aux lieux découverts, ni aux %, ni à l'XP :
   * seul le cache des repères est vidé. Valeur invalide ou inférieure à la base : base conservée. Ne lève jamais.
   * @param {number|null} m portée en mètres (null : retour à la base)
   * @returns {boolean} true si la portée effective a changé
   */
  setHintRadiusM(m) {
    try {
      const base = this.cfg.ui ? this.cfg.ui.poiHintRadiusM : 0;
      const next = Number.isFinite(m) && /** @type {number} */ (m) > base ? /** @type {number} */ (m) : null;
      if (next === this._hintRadiusM) return false;
      this._hintRadiusM = next; this._hints = null;
      return true;
    } catch (e) {
      console.error('zones-data | portée des repères « ? » non appliquée', e);
      return false;
    }
  }

  /** @returns {number} portée effective (m) des repères « ? » : base, ou palier de niveau si plus grand */
  hintRadiusM() { return this._hintRadiusM ?? (this.cfg.ui ? this.cfg.ui.poiHintRadiusM : 0); }

  /** Les statistiques sont-elles déjà calculées (un `getStats` serait instantané) ? */
  statsReady() { return this._bundle !== null; }

  /**
   * Lieux découverts (règle du cœur : un point d'ancrage dans une cellule EXPLORÉE ou à <= poiRadiusM d'une cellule explorée ;
   * l'aperçu ne compte pas) et compteurs par zone. Mis en cache jusqu'au prochain `invalidate()`.
   * `rev` change quand l'ensemble découvert change (permet de ne pas redessiner la couche de lieux pour rien).
   * @returns {{ok:true,error:null,data:PoiState}|{ok:false,error:string,data:null}}
   */
  getPoi() {
    try {
      if (this._poi) return { ok: true, error: null, data: this._poi };
      const d = discoveredPois(this.pois, this.planes.explored, this.grid, this.cfg);
      if (!d.ok) return bad(d.error);
      const c = countByZone(this.pois, d.data, this.zones.length);
      if (!c.ok) return bad(c.error);
      const prev = this._poiPrevIds;
      let changed = !prev || prev.size !== d.data.size;
      if (!changed && prev) for (const id of d.data) if (!prev.has(id)) { changed = true; break; }
      if (changed) this._poiRev++;
      this._poiPrevIds = d.data;
      this._poi = { discovered: d.data, counts: c.data, rev: this._poiRev };
      return { ok: true, error: null, data: this._poi };
    } catch (e) {
      console.error('zones-data | calcul des lieux découverts impossible', e);
      return bad('calcul des lieux découverts impossible : ' + msg(e));
    }
  }

  /**
   * Repères « ? » : lieux NON découverts situés à moins de `cfg.ui.poiHintRadiusM` d'une cellule explorée. Chaque repère ne porte
   * que sa position et sa distance indicative à la trace : jamais de nom, de catégorie ni d'identifiant (règle de confidentialité
   * du registre : la couche de rendu ne reçoit rien d'un lieu non découvert). Mis en cache jusqu'au prochain `invalidate()`.
   * @returns {{ok:true,error:null,data:{hints:{lat:number,lon:number,distM:number}[], version:number, radiusM:number}}|{ok:false,error:string,data:null}}
   */
  getHints() {
    try {
      if (this._hints) return { ok: true, error: null, data: this._hints };
      const p = this.getPoi();
      if (!p.ok) return bad(p.error);
      const radius = this.hintRadiusM();
      const h = hintPois(this.pois, p.data.discovered, this.planes.explored, this.grid, radius);
      if (!h.ok) return bad(h.error);
      this._hints = { hints: h.data, version: this.version, radiusM: radius };
      return { ok: true, error: null, data: this._hints };
    } catch (e) {
      console.error('zones-data | calcul des repères « ? » impossible', e);
      return bad('calcul des repères impossible : ' + msg(e));
    }
  }

  /**
   * Lieux d'une zone (tous, découverts ou non : l'appelant ne doit JAMAIS afficher le nom d'un lieu non découvert).
   * @param {number} zone
   * @returns {Poi[]}
   */
  poisOfZone(zone) {
    if (!this._poiByZone) {
      this._poiByZone = new Map();
      for (const p of this.pois) {
        const a = this._poiByZone.get(p.zone);
        if (a) a.push(p); else this._poiByZone.set(p.zone, [p]);
      }
    }
    return this._poiByZone.get(zone) ?? [];
  }

  /**
   * Statistiques par zone, par département et globales (mises en cache).
   * @returns {{ok:true,error:null,data:StatsBundle}|{ok:false,error:string,data:null}}
   */
  getStats() {
    try {
      if (this._bundle) return { ok: true, error: null, data: this._bundle };
      const r = computeStats(this.planes.explored, this.raster, this.accessible, this.zones);
      if (!r.ok) return bad(r.error);
      // Communes offertes : 100 %, la part réellement parcourue reste à côté (`parcouru`). Sans récompense, stats inchangées.
      const stats = this.offertes.size === 0 ? this._avecZones(r.data) : this._avecZones(r.data).map((s) => (this.offertes.has(s.zone)
        ? { zone: s.zone, explored: s.accessible, accessible: s.accessible, pct: s.accessible > 0 ? 1 : 0, offert: true, parcouru: s.parcouru ?? s.explored }
        : s));
      const byDept = aggregateByDept(stats, this.zones);
      let e = 0, a = 0;
      for (const s of stats) { e += s.explored; a += s.accessible; }
      this._bundle = { stats, byDept, total: { explored: e, accessible: a, pct: a > 0 ? e / a : 0 } };
      return { ok: true, error: null, data: this._bundle };
    } catch (e) {
      console.error('zones-data | calcul des statistiques impossible', e);
      return bad('calcul des statistiques impossible : ' + msg(e));
    }
  }

  /**
   * Agrégats de tous les nœuds de la hiérarchie et de toutes les communes (core/areas.js `aggregate` : Σ explorées / Σ accessibles,
   * jamais une moyenne de pourcentages). Mis en cache tant que les statistiques et les états de maîtrise sont les mêmes objets.
   * @param {import('../core/mastery.js').MasteryEntry[]|null} [states] états de maîtrise par zone (null : lieux et maîtrise à 0)
   * @returns {{ok:true,error:null,data:Map<string,AreaAgg>}|{ok:false,error:string,data:null}}
   */
  getAreaAgg(states = null) {
    try {
      if (!this.tree) return bad('hiérarchie des zones indisponible');
      const s = this.getStats();
      if (!s.ok) return s;
      if (this._agg && this._agg.bundle === s.data && this._agg.states === states) return { ok: true, error: null, data: this._agg.agg };
      const r = aggregate(this.tree, s.data.stats, states);
      if (!r.ok) return r;
      this._agg = { bundle: s.data, states, agg: r.data };
      return { ok: true, error: null, data: r.data };
    } catch (e) {
      console.error('zones-data | agrégats de la hiérarchie impossibles', e);
      return bad('agrégats de la hiérarchie impossibles : ' + msg(e));
    }
  }

  /**
   * Communes réellement traversées par les sorties : au moins une cellule accessible explorée (les cellules offertes par une
   * récompense ne comptent pas). Sert aux communes ouvertes au passage.
   * @returns {{ok:true,error:null,data:Set<string>}|{ok:false,error:string,data:null}} data : codes INSEE
   */
  communesTraversees() {
    try {
      const s = this.getStats();
      if (!s.ok) return bad(s.error);
      /** @type {Set<string>} */ const codes = new Set();
      for (const x of s.data.stats) {
        const z = this.zones[x.zone];
        // `parcouru` (présent dès qu'une récompense touche la commune) est la part réellement explorée.
        if (z && typeof z.code === 'string' && (/** @type {any} */ (x).parcouru ?? x.explored) > 0) codes.add(z.code);
      }
      return { ok: true, error: null, data: codes };
    } catch (e) {
      console.error('zones-data | communes traversées illisibles', e);
      return bad('communes traversées illisibles : ' + msg(e));
    }
  }

  /**
   * Zone contenant un point (par le raster précis, pas par la géométrie des tuiles).
   * @param {number} lat @param {number} lon
   * @returns {number} indice de zone ou -1
   */
  zoneAt(lat, lon) {
    const c = cellAt(this.grid, lat, lon);
    return c.ok ? zoneOf(this.raster, c.cx, c.cy) : -1;
  }

  /**
   * Classement « où il me reste le plus à découvrir près de ce point ».
   * @param {number} lat @param {number} lon
   */
  rankNear(lat, lon) {
    const s = this.getStats();
    if (!s.ok) return s;
    return rankNear(s.data.stats, this.zones, lat, lon, this.cfg);
  }

  /**
   * Liste triée (hors « près de moi »).
   * @param {'pctAsc'|'pctDesc'|'name'|'dept'|'remainingDesc'} by
   */
  sorted(by) {
    const s = this.getStats();
    if (!s.ok) return s;
    return { ok: true, error: null, data: sortStats(s.data.stats, this.zones, by) };
  }
}
