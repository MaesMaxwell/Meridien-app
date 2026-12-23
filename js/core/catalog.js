// @ts-check
/**
 * catalog.js — lecteur du catalogue des régions (docs/SPEC_REGIONS_A_LA_DEMANDE.md §2.3, lot R1a).
 *
 * Le catalogue (`data/catalog.json`, format 2) liste les régions (2016 / outre-mer), leurs « morceaux » (anciennes régions,
 * unité de construction et de téléchargement), les fichiers de chaque morceau (taille + SHA-256) et les hôtes.
 * Module PUR : aucun réseau, aucun accès disque, aucun DOM. Node-testable.
 *
 * Contrat : toutes les fonctions publiques renvoient {ok, error, data}, ne lèvent jamais.
 */

/** Segments de chemin interdits (liste noire de tools/deploy.ps1, insensible à la casse) — spec §2.3 « règle de nommage ». */
const FORBIDDEN_SEGMENTS = ['archive', 'docs', 'tests', 'tools', 'build-cache', 'node_modules', '.git'];
/** Chaînes interdites n'importe où dans un nom (insensible à la casse). */
const FORBIDDEN_SUBSTRINGS = ['journal', 'readme'];
/** Noms/extensions refusés aussi par deploy.ps1 : on les refuse dès le catalogue pour ne jamais bloquer une publication. */
const FORBIDDEN_NAMES_RE = /(^package(-lock)?\.json$|\.docx$|\.env$)/i;

const SHA_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const GROUPS = ['metropole', 'outre-mer'];
const STATUSES = ['built', 'planned'];

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @template T @param {T} data */
function good(data) { return /** @type {{ok:true,error:null,data:T}} */ ({ ok: true, error: null, data }); }
/** @param {any} v */
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** @param {any} v */
const isInt = (v) => Number.isInteger(v) && v >= 0;

/**
 * Vérifie un identifiant, un dossier ou un nom de fichier contre la règle de nommage (§2.3).
 * @param {string} name identifiant, chemin (séparateur « / ») ou nom de fichier
 * @returns {string|null} le motif de refus, ou null si le nom est accepté
 */
export function forbiddenNameReason(name) {
  if (typeof name !== 'string' || !name) return 'nom vide ou non texte';
  const low = name.toLowerCase();
  for (const s of FORBIDDEN_SUBSTRINGS) if (low.includes(s)) return `contient « ${s} »`;
  for (const seg of low.split('/')) {
    if (FORBIDDEN_SEGMENTS.includes(seg)) return `segment interdit « ${seg} »`;
    if (FORBIDDEN_NAMES_RE.test(seg)) return `nom interdit « ${seg} »`;
  }
  return null;
}

/**
 * Valide un chemin relatif d'hôte (dossier de morceau ou nom de fichier) : pas de schéma, pas de « .. », pas de « // ».
 * @param {string} p @param {boolean} dir true : doit finir par « / »
 * @returns {string|null}
 */
function pathProblem(p, dir) {
  if (typeof p !== 'string' || !p) return 'chemin vide';
  if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith('//') || p.includes('\\')) return 'schéma ou séparateur interdit';
  if (p.split('/').includes('..') || p.includes('//')) return 'segment « .. » ou « // » interdit';
  if (dir && !p.endsWith('/')) return 'doit finir par « / »';
  const r = forbiddenNameReason(dir ? p.slice(0, -1) || p : p);
  return r;
}

/**
 * Vérifie la table `files` d'un morceau ou d'un fond (noms, tailles, empreintes, parties). Interne.
 * @param {Record<string,any>} files @param {string} tag préfixe des messages @param {string[]} errs complété
 * @returns {number} somme des tailles des entrées lisibles
 */
function checkFiles(files, tag, errs) {
  let sum = 0;
  for (const [name, f] of Object.entries(files)) {
    const fp = pathProblem(name, false);
    if (fp) errs.push(`${tag} : fichier « ${name} » refusé (${fp})`);
    if (!isObj(f) || !isInt(f.bytes) || typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256)) { errs.push(`${tag} : fichier « ${name} » : bytes / sha256 invalides`); continue; }
    sum += f.bytes;
    if (f.parts !== undefined) {
      if (!Array.isArray(f.parts) || !f.parts.length) { errs.push(`${tag} : parts de « ${name} » invalides`); continue; }
      let ps = 0;
      for (const part of f.parts) {
        if (!isObj(part) || typeof part.name !== 'string' || forbiddenNameReason(part.name) || !isInt(part.bytes) || !SHA_RE.test(String(part.sha256))) errs.push(`${tag} : partie invalide dans « ${name} »`);
        else ps += part.bytes;
      }
      if (ps !== f.bytes) errs.push(`${tag} : somme des parties de « ${name} » != bytes`);
    }
  }
  return sum;
}

/**
 * Valide un catalogue complet (format 2). Collecte TOUS les problèmes (pas seulement le premier).
 * @param {any} raw objet JSON déjà parsé
 * @returns {{ok:true,error:null,data:any}|{ok:false,error:string,data:null}} data = le catalogue (même objet) si valide
 */
export function validateCatalog(raw) {
  try {
    /** @type {string[]} */
    const errs = [];
    if (!isObj(raw)) return bad('catalogue : objet attendu');
    if (raw.format !== 2) errs.push(`format ${JSON.stringify(raw.format)} non pris en charge (2 attendu)`);
    if (typeof raw.registry !== 'string' || !raw.registry) errs.push('registry : texte non vide attendu');
    if (!isObj(raw.hosts) || !Object.keys(raw.hosts).length) errs.push('hosts : objet non vide attendu');
    else for (const [k, v] of Object.entries(raw.hosts)) if (typeof v !== 'string' || !v) errs.push(`hosts.${k} : texte non vide attendu`);
    if (!Array.isArray(raw.regions) || !raw.regions.length) errs.push('regions : liste non vide attendue');
    if (!Array.isArray(raw.pieces) || !raw.pieces.length) errs.push('pieces : liste non vide attendue');
    if (errs.length) return bad('catalogue invalide : ' + errs.join(' ; '));

    const hosts = raw.hosts;
    /** @type {Map<string, any>} */
    const pieceById = new Map();
    /** @type {Map<string, any>} */
    const regionById = new Map();

    for (const p of raw.pieces) {
      const tag = `morceau ${isObj(p) ? JSON.stringify(p.id) : '?'}`;
      if (!isObj(p)) { errs.push('morceau : objet attendu'); continue; }
      if (typeof p.id !== 'string' || !ID_RE.test(p.id)) { errs.push(`${tag} : identifiant invalide`); continue; }
      const why = forbiddenNameReason(p.id);
      if (why) errs.push(`${tag} : nom refusé (${why})`);
      if (pieceById.has(p.id)) { errs.push(`${tag} : identifiant en double`); continue; }
      pieceById.set(p.id, p);
      if (typeof p.name !== 'string' || !p.name) errs.push(`${tag} : name manquant`);
      if (typeof p.region !== 'string' || !p.region) errs.push(`${tag} : region manquante`);
      if (!Array.isArray(p.depts) || !p.depts.length || p.depts.some((/** @type {any} */ d) => typeof d !== 'string' || !d)) errs.push(`${tag} : depts invalides`);
      if (!STATUSES.includes(p.status)) { errs.push(`${tag} : status « ${p.status} » inconnu`); continue; }
      if (p.status !== 'built') {
        // R2 : un morceau à venir PEUT porter sa plage réservée (registre, §1.5) ; si elle est là, elle doit être cohérente.
        if (p.zoneBase !== undefined || p.zoneReserve !== undefined) {
          if (!isInt(p.zoneBase) || !isInt(p.zoneReserve) || p.zoneReserve < 1) errs.push(`${tag} : plage réservée invalide (zoneBase / zoneReserve entiers, réserve >= 1)`);
        }
        continue;
      }
      // Morceau construit : tout ce qu'il faut pour le télécharger et le vérifier.
      if (!(p.host in hosts)) errs.push(`${tag} : host « ${p.host} » absent de hosts`);
      const pp = pathProblem(p.path, true);
      if (pp) errs.push(`${tag} : path invalide (${pp})`);
      if (!Number.isInteger(p.version) || p.version < 1) errs.push(`${tag} : version entière >= 1 attendue`);
      if (p.packFormat !== undefined && (!Number.isInteger(p.packFormat) || p.packFormat < 1)) errs.push(`${tag} : packFormat entier >= 1 attendu`);
      if (!isInt(p.zoneBase)) errs.push(`${tag} : zoneBase entier >= 0 attendu`);
      if (!isInt(p.zoneCount)) errs.push(`${tag} : zoneCount entier >= 0 attendu`);
      if (!isInt(p.zoneReserve) || (isInt(p.zoneCount) && p.zoneReserve < p.zoneCount)) errs.push(`${tag} : zoneReserve >= zoneCount attendu`);
      if (!isObj(p.files) || !Object.keys(p.files).length) { errs.push(`${tag} : files non vide attendu`); continue; }
      const sum = checkFiles(p.files, tag, errs);
      if (p.totalBytes !== sum) errs.push(`${tag} : totalBytes ${p.totalBytes} != somme des fichiers ${sum}`);
      if (p.tiers !== undefined) {
        if (!isObj(p.tiers)) errs.push(`${tag} : tiers invalide`);
        else for (const [t, list] of Object.entries(p.tiers)) {
          if (!Array.isArray(list) || list.some((/** @type {any} */ n) => !(n in p.files))) errs.push(`${tag} : tiers.${t} cite un fichier absent de files`);
        }
      }
    }

    for (const r of raw.regions) {
      const tag = `région ${isObj(r) ? JSON.stringify(r.id) : '?'}`;
      if (!isObj(r)) { errs.push('région : objet attendu'); continue; }
      if (typeof r.id !== 'string' || !r.id) { errs.push(`${tag} : id manquant`); continue; }
      if (regionById.has(r.id)) { errs.push(`${tag} : identifiant en double`); continue; }
      regionById.set(r.id, r);
      if (typeof r.name !== 'string' || !r.name) errs.push(`${tag} : name manquant`);
      if (!GROUPS.includes(r.group)) errs.push(`${tag} : group « ${r.group} » inconnu`);
      if (!Array.isArray(r.pieces) || !r.pieces.length) { errs.push(`${tag} : pieces vide`); continue; }
      for (const id of r.pieces) {
        const p = pieceById.get(id);
        if (!p) errs.push(`${tag} : morceau « ${id} » inconnu`);
        else if (p.region !== r.id) errs.push(`${tag} : morceau « ${id} » rattaché à ${p.region}`);
      }
      if (r.bbox !== undefined && (!Array.isArray(r.bbox) || r.bbox.length !== 4 || r.bbox.some((/** @type {any} */ n) => !Number.isFinite(n)))) errs.push(`${tag} : bbox invalide`);
    }
    // Tout morceau appartient à une région qui le liste.
    for (const p of pieceById.values()) {
      const r = regionById.get(p.region);
      if (!r) errs.push(`morceau « ${p.id} » : région « ${p.region} » inconnue`);
      else if (!r.pieces.includes(p.id)) errs.push(`morceau « ${p.id} » : absent de la liste de ${r.id}`);
    }

    // Plages de zones des morceaux (construits, et à venir qui en portent une) : disjointes (réserve comprise), cf. §1.5.
    // R2 : les morceaux `planned` qui portent une plage réservée comptent aussi (leurs plages ne doivent pas se recouvrir).
    const ranges = [...pieceById.values()].filter((p) => isInt(p.zoneBase) && isInt(p.zoneReserve) && (p.status === 'built' || p.zoneReserve >= 1))
      .map((p) => ({ id: p.id, a: p.zoneBase, b: p.zoneBase + p.zoneReserve })).sort((x, y) => x.a - y.a);
    for (let i = 1; i < ranges.length; i++) if (ranges[i].a < ranges[i - 1].b) errs.push(`plages de zones : « ${ranges[i - 1].id} » et « ${ranges[i].id} » se chevauchent`);

    return errs.length ? bad('catalogue invalide : ' + errs.join(' ; ')) : good(raw);
  } catch (e) {
    return bad('catalogue : erreur inattendue de validation : ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Lot B6 : fichiers d'un morceau INSTALLÉ dont le catalogue annonce un autre contenu à VERSION ÉGALE (retouches des lieux publiées).
 * Comparaison par empreinte avec installed.json. Morceau allégé : la carte retirée volontairement ne compte pas. Version différente,
 * morceau incomplet ou entrée sans fichiers : rien (cas traités par ailleurs). `entry.maj` = mise à jour interrompue pendant la
 * recopie : les fichiers qu'il reste à ranger sont ceux absents de l'entrée.
 * @param {any} piece morceau construit du catalogue
 * @param {any} entry entrée de ce morceau dans installed.json (ou absente)
 * @returns {{ok:true,error:null,data:{names:string[],bytes:number,keepsMap:boolean}}|{ok:false,error:string,data:null}}
 */
export function pendingFiles(piece, entry) {
  try {
    if (!piece || !isObj(piece.files)) return bad('pendingFiles : morceau invalide');
    /** @type {string[]} */ const names = [];
    let bytes = 0, keepsMap = true;
    const state = entry?.maj?.state ?? entry?.state;
    const have = entry?.files;
    if (entry && entry.version === piece.version && (state === 'complet' || state === 'allégé') && isObj(have) && (entry.maj || Object.keys(have).length)) {
      const map = piece.tiers?.map ?? [];
      for (const [name, spec] of /** @type {[string,any][]} */ (Object.entries(piece.files))) {
        const h = have[name];
        if (!h && state === 'allégé' && map.includes(name)) continue;
        if (!spec.sha256 || (h && (!h.sha256 || h.sha256 === spec.sha256))) continue;
        names.push(name);
        bytes += spec.bytes;
        if (map.includes(name)) keepsMap = false;
      }
    }
    return good({ names, bytes, keepsMap });
  } catch (e) {
    console.error('catalog | pendingFiles | piece=%s', piece?.id, e);
    return bad('pendingFiles : ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Régions rangées par groupe, dans l'ordre du catalogue.
 * @param {any} cat catalogue VALIDÉ
 * @returns {{ok:true,error:null,data:{metropole:any[],'outre-mer':any[]}}|{ok:false,error:string,data:null}}
 */
export function regionsByGroup(cat) {
  try {
    if (!cat || !Array.isArray(cat.regions)) return bad('regionsByGroup : catalogue invalide');
    /** @type {{metropole:any[],'outre-mer':any[]}} */
    const out = { metropole: [], 'outre-mer': [] };
    for (const r of cat.regions) if (r && (r.group === 'metropole' || r.group === 'outre-mer')) out[r.group].push(r);
    return good(out);
  } catch (e) {
    return bad('regionsByGroup : ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * État d'une région à partir de la liste des morceaux installés (§1.3).
 *  - 'planned'   : aucun morceau construit (région « à venir », non téléchargeable) ;
 *  - 'none'      : au moins un morceau construit, aucun installé ;
 *  - 'partial'   : une partie seulement des morceaux construits est installée ;
 *  - 'installed' : tous les morceaux CONSTRUITS sont installés (les morceaux « planned » ne comptent pas, mais restent
 *                  listés dans `pendingPieces` pour afficher « Partielle — X à venir »).
 * Un morceau `base` (IDF, préchargé) compte toujours comme installé.
 * @param {any} cat catalogue VALIDÉ
 * @param {string} regionId
 * @param {Iterable<string>|null|undefined} installed identifiants de morceaux installés
 * @returns {{ok:true,error:null,data:{state:'planned'|'none'|'partial'|'installed',built:string[],installed:string[],missing:string[],pendingPieces:string[]}}|{ok:false,error:string,data:null}}
 */
export function regionState(cat, regionId, installed) {
  try {
    if (!cat || !Array.isArray(cat.regions) || !Array.isArray(cat.pieces)) return bad('regionState : catalogue invalide');
    const region = cat.regions.find((/** @type {any} */ r) => r.id === regionId);
    if (!region) return bad(`regionState : région « ${regionId} » inconnue`);
    const inst = new Set(installed ? [...installed] : []);
    /** @type {string[]} */ const built = [], have = [], missing = [], pending = [];
    for (const id of region.pieces) {
      const p = cat.pieces.find((/** @type {any} */ x) => x.id === id);
      if (!p) return bad(`regionState : morceau « ${id} » inconnu`);
      if (p.status !== 'built') { pending.push(id); continue; }
      built.push(id);
      if (p.base === true || inst.has(id)) have.push(id); else missing.push(id);
    }
    /** @type {'planned'|'none'|'partial'|'installed'} */
    let state;
    if (!built.length) state = 'planned';
    else if (!missing.length) state = 'installed';
    else if (!have.length) state = 'none';
    else state = 'partial';
    return good({ state, built, installed: have, missing, pendingPieces: pending });
  } catch (e) {
    return bad('regionState : ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** Identifiant d'un fond frontalier : préfixe imposé, donc jamais en collision avec un morceau ni avec une source de la carte. */
const FOND_ID_RE = /^fond-[a-z0-9][a-z0-9-]*$/;
/** Les deux seuls fichiers d'un fond (docs/CONCEPTION_FRONTIERES.md §3.1), triés. */
const FOND_FILES = ['fond.pmtiles', 'manifest.json'];

/**
 * Problèmes d'UNE entrée de `fonds` (liste vide : entrée acceptée). Interne ; l'appelant contient les exceptions.
 * @param {any} f @param {any} hosts @returns {string[]}
 */
function fondProblems(f, hosts) {
  /** @type {string[]} */ const errs = [];
  if (!isObj(f)) return ['fond : objet attendu'];
  const tag = `fond ${JSON.stringify(f.id)}`;
  if (typeof f.id !== 'string' || !FOND_ID_RE.test(f.id)) return [`${tag} : identifiant invalide (« fond-… » attendu)`];
  const why = forbiddenNameReason(f.id);
  if (why) errs.push(`${tag} : nom refusé (${why})`);
  if (typeof f.name !== 'string' || !f.name) errs.push(`${tag} : name manquant`);
  if (!STATUSES.includes(f.status)) errs.push(`${tag} : status « ${f.status} » inconnu`);
  if (f.status !== 'built') return errs;
  if (!(f.host in hosts)) errs.push(`${tag} : host « ${f.host} » absent de hosts`);
  if (!Number.isInteger(f.version) || f.version < 1) errs.push(`${tag} : version entière >= 1 attendue`);
  // Seule forme lue par le chargeur et le magasin de morceaux : packs/<id>/v<N>/.
  if (f.path !== `packs/${f.id}/v${f.version}/`) errs.push(`${tag} : path « ${f.path} » invalide (packs/${f.id}/v${f.version}/ attendu)`);
  if (!Array.isArray(f.bbox) || f.bbox.length !== 4 || f.bbox.some((/** @type {any} */ n) => !Number.isFinite(n))) errs.push(`${tag} : bbox invalide`);
  if (!isObj(f.files) || Object.keys(f.files).sort().join() !== FOND_FILES.join()) return [...errs, `${tag} : files : ${FOND_FILES.join(' et ')} attendus`];
  const sum = checkFiles(f.files, tag, errs);
  if (f.totalBytes !== sum) errs.push(`${tag} : totalBytes ${f.totalBytes} != somme des fichiers ${sum}`);
  if (f.tiers !== undefined) {
    if (!isObj(f.tiers)) errs.push(`${tag} : tiers invalide`);
    else for (const [t, list] of Object.entries(f.tiers)) {
      if (!Array.isArray(list) || list.some((/** @type {any} */ n) => !(n in f.files))) errs.push(`${tag} : tiers.${t} cite un fichier absent de files`);
    }
  }
  return errs;
}

/**
 * Fonds frontaliers (clé `fonds` du catalogue, hors de `validateCatalog`) présentés comme un catalogue ordinaire : un fond = une
 * région à un seul morceau, pour que le magasin de morceaux s'en serve tel quel. Chaque fond est validé seul : une entrée invalide
 * est écartée et signalée dans `errors`, jamais de refus du catalogue. Catalogue sans `fonds` : listes vides.
 * @param {any} cat catalogue VALIDÉ
 * @returns {{ok:true,error:null,data:{catalog:{format:number,registry:string,hosts:any,regions:any[],pieces:any[]},errors:{id:string,error:string}[]}}|{ok:false,error:string,data:null}}
 */
export function catalogueDesFonds(cat) {
  try {
    if (!cat || !isObj(cat.hosts) || !Array.isArray(cat.pieces)) return bad('catalogueDesFonds : catalogue invalide');
    /** @type {any[]} */ const regions = [], pieces = [];
    /** @type {{id:string,error:string}[]} */ const errors = [];
    if (cat.fonds !== undefined && !Array.isArray(cat.fonds)) errors.push({ id: '?', error: 'fonds : liste attendue' });
    const ids = new Set(cat.pieces.map((/** @type {any} */ p) => p.id));
    const tiles = new Set(); // empreintes des cartes déjà acceptées : deux fonds identiques = erreur de fabrication
    for (const f of Array.isArray(cat.fonds) ? cat.fonds : []) {
      const id = isObj(f) && typeof f.id === 'string' ? f.id : '?';
      try {
        const errs = fondProblems(f, cat.hosts);
        const sha = !errs.length && f.status === 'built' ? f.files['fond.pmtiles'].sha256 : null;
        if (!errs.length && ids.has(f.id)) errs.push(`fond « ${f.id} » : identifiant en double`);
        if (!errs.length && sha && tiles.has(sha)) errs.push(`fond « ${f.id} » : empreinte de carte en double`);
        if (errs.length) { errors.push({ id, error: errs.join(' ; ') }); continue; }
        ids.add(f.id);
        if (sha) tiles.add(sha);
        const piece = f.status === 'built'
          ? { id: f.id, name: f.name, region: f.id, kind: 'fond', status: 'built', host: f.host, path: f.path, version: f.version, bbox: f.bbox, files: f.files, totalBytes: f.totalBytes, tiers: f.tiers ?? { game: ['manifest.json'], map: ['fond.pmtiles'] } }
          : { id: f.id, name: f.name, region: f.id, kind: 'fond', status: 'planned' };
        pieces.push(piece);
        regions.push({ id: f.id, name: f.name, group: 'frontieres', pieces: [f.id], ...(piece.bbox ? { bbox: piece.bbox } : {}) });
      } catch (e) {
        console.error('catalog | catalogueDesFonds | id=%s', id, e);
        errors.push({ id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return good({ catalog: { format: 2, registry: cat.registry, hosts: cat.hosts, regions, pieces }, errors });
  } catch (e) {
    console.error('catalog | catalogueDesFonds | catalogue illisible', e);
    return bad('catalogueDesFonds : ' + (e instanceof Error ? e.message : String(e)));
  }
}
