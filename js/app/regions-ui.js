// @ts-check
/**
 * regions-ui.js — écran « Régions » (docs/SPEC_REGIONS_A_LA_DEMANDE.md §3.2-3.6, lot R1d). Profil › Régions.
 *
 * Ce module ne touche NI au cache du navigateur, NI au réseau : tout passe par pack-store.js (stockage, téléchargement vérifié).
 * Règle d'or : un téléchargement ne part QUE d'un toucher sur un bouton (« Télécharger », « Reprendre », « Mettre à jour »,
 * « Remettre la carte » ou « Télécharger » de la feuille de confirmation). Ouvrir l'écran ne fait AUCUNE requête réseau : il lit
 * seulement le registre local (installed.json) et l'estimation d'espace du navigateur.
 *
 * Deux parties : (1) des fonctions PURES (état et libellés d'une région, tailles, durée restante) exportées pour les tests ;
 * (2) `setupRegionsUi`, qui branche le DOM de index.html (#regions-panel). Contrat : aucune exception ne sort, erreurs loguées.
 * Présentateur (nouvelle interface, lot L1) : `presenter(p)` lui donne les vues, la jauge, la progression, la confirmation et les messages ;
 * les actions qu'il reçoit (télécharger, alléger, supprimer, annuler) sont celles de cet écran, avec les mêmes garde-fous.
 */
import { createPackStore } from './pack-store.js';
import { regionsByGroup, regionState, pendingFiles, catalogueDesFonds } from '../core/catalog.js';

/** Au-delà de ce poids, une feuille de confirmation précède le téléchargement (§3.2). */
export const CONFIRM_BYTES = 50_000_000;

/**
 * Taille lisible en Mo décimaux (« 25 Mo »), 1 Mo minimum pour un fichier non vide ; au-delà de 1 Go, « 1,2 Go ».
 * @param {number|null|undefined} bytes
 * @returns {string}
 */
export function fmtSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1).replace('.', ',') + ' Go';
  if (bytes === 0) return '0 Mo';
  return Math.max(1, Math.round(bytes / 1e6)).toLocaleString('fr-FR') + ' Mo';
}

/**
 * Durée restante en langage court (« 2 min », « 40 s »).
 * @param {number|null} seconds null si inconnu
 * @returns {string}
 */
export function fmtEta(seconds) {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  return `${Math.ceil(seconds / 60)} min`;
}

/**
 * Temps restant estimé sur les 10 dernières secondes (§3.3).
 * @param {{t:number,loaded:number}[]} samples relevés (t en ms), du plus ancien au plus récent
 * @param {number} total octets à recevoir au total
 * @returns {number|null} secondes, ou null tant que l'estimation n'est pas fiable
 */
export function etaSeconds(samples, total) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const last = samples[samples.length - 1];
  const first = samples.find((s) => last.t - s.t <= 10_000) ?? samples[0];
  const dt = (last.t - first.t) / 1000, dl = last.loaded - first.loaded;
  if (dt <= 0 || dl <= 0) return null;
  return Math.max(0, (total - last.loaded) / (dl / dt));
}

/**
 * @typedef {Object} PieceView
 * @property {string} id
 * @property {string} name
 * @property {string} line  ex. « Alpes du Nord · 25 Mo · installé »
 * @property {'none'|'incomplete'|'complete'|'light'|'update'|'base'|'planned'} state
 */
/**
 * @typedef {Object} RegionView
 * @property {string} id
 * @property {string} name
 * @property {'base'|'planned'|'none'|'incomplete'|'update'|'complete'|'light'} state
 * @property {string} label            texte d'état sous le nom (« Partielle — Auvergne à venir »)
 * @property {number} bytes            poids des morceaux construits (non base)
 * @property {number} toFetch          octets restant à télécharger
 * @property {'install'|'resume'|'update'|'restore'|'done'|null} action  bouton unique à droite (null : aucun)
 * @property {string[]} toInstall      morceaux à (re)télécharger, dans l'ordre du catalogue
 * @property {boolean} [partiel]       reprise hors ligne d'une partie seulement des morceaux (posé au toucher)
 * @property {string[]} local          morceaux dont la reprise est une recopie sur l'appareil (aucun réseau, lot B6)
 * @property {string[]} removable      morceaux présents dans le registre (Supprimer)
 * @property {string[]} lightenable    morceaux complets ayant une carte de fond (Alléger)
 * @property {number} lightenBytes     octets libérés par « Alléger »
 * @property {PieceView[]} pieces
 */

/**
 * Octets d'un morceau incomplet déjà présents et réutilisables par l'installateur : mêmes version, empreinte et taille que le
 * catalogue. Sans liste de fichiers au registre, le compteur d'octets fait foi. PUR.
 * @param {any} p morceau du catalogue @param {any} e entrée d'installed.json
 * @returns {number}
 */
function octetsPresents(p, e) {
  if (e.version !== p.version) return 0; // autre version : tout repart
  const n = e.files && typeof e.files === 'object'
    ? Object.entries(e.files).reduce((s, [name, f]) => {
      const spec = p.files?.[name];
      return spec && spec.sha256 === /** @type {any} */ (f)?.sha256 && spec.bytes === /** @type {any} */ (f).bytes ? s + spec.bytes : s;
    }, 0)
    : Number(e.bytes) || 0;
  return Math.min(p.totalBytes, Math.max(0, n));
}

/** @type {WeakMap<object, any>} catalogue reçu -> catalogue avec ses fonds (calculé, et journalisé, une seule fois) */
const avecFonds = new WeakMap();

/**
 * Catalogue de l'écran : le catalogue des régions, complété des fonds frontaliers (groupe « frontieres », un fond = une région à un
 * morceau) pour que le magasin de morceaux et `describeRegion` les traitent comme le reste. Sans fond, ou si les fonds sont
 * illisibles : le catalogue reçu, tel quel. Ne lève jamais.
 * @param {any} cat catalogue validé (ou null)
 * @returns {any}
 */
export function catalogueAvecFonds(cat) {
  try {
    if (!cat || !Array.isArray(cat.fonds) || !cat.fonds.length) return cat;
    if (avecFonds.has(cat)) return avecFonds.get(cat);
    let out = cat;
    const view = catalogueDesFonds(cat);
    if (!view.ok) console.error('regions-ui | fonds frontaliers illisibles | reason=%s', view.error);
    else {
      for (const e of view.data.errors) console.error('regions-ui | fond frontalier écarté | id=%s reason=%s', e.id, e.error);
      if (view.data.catalog.regions.length) out = { ...cat, regions: [...cat.regions, ...view.data.catalog.regions], pieces: [...cat.pieces, ...view.data.catalog.pieces] };
    }
    avecFonds.set(cat, out);
    return out;
  } catch (e) {
    console.error('regions-ui | fonds frontaliers non ajoutés | reason=%s', e instanceof Error ? e.message : String(e), e);
    return cat;
  }
}

/**
 * Décrit une région à partir du catalogue et du registre des morceaux installés. PUR : ni DOM ni réseau.
 * @param {any} cat catalogue validé
 * @param {any} region entrée `regions[]` du catalogue
 * @param {{pieces?:Record<string,any>}|null|undefined} registry contenu d'installed.json (null : rien d'installé)
 * @returns {{ok:true,error:null,data:RegionView}|{ok:false,error:string,data:null}}
 */
export function describeRegion(cat, region, registry) {
  try {
    if (!cat || !Array.isArray(cat.pieces) || !region) return { ok: false, error: 'describeRegion : catalogue ou région invalide', data: null };
    const reg = registry?.pieces ?? {};
    /** @type {PieceView[]} */ const pieces = [];
    /** @type {string[]} */ const toInstall = [], removable = [], lightenable = [], pendingNames = [], local = [], restore = [];
    let bytes = 0, toFetch = 0, lightenBytes = 0, hasBase = false;
    let anyIncomplete = false, anyUpdate = false, anyNone = false, anyLight = false;
    let updBytes = 0, updKeepsMap = true, updHasMap = false; // lot B6 : mise à jour par fichiers ; « carte conservée » seulement s'il y en a une
    let restoreBytes = 0, anyMaj = false; // cartes des morceaux allégés ; mise à jour interrompue (recopie, ou changement de dossier)
    /** @type {string[]} */ const absent = []; // morceaux jamais installés
    let absentBytes = 0;
    for (const id of region.pieces) {
      const p = cat.pieces.find((/** @type {any} */ x) => x.id === id);
      if (!p) return { ok: false, error: `describeRegion : morceau « ${id} » inconnu`, data: null };
      if (p.status !== 'built') {
        pendingNames.push(String(p.name).replace(/\s*\(reste\)\s*$/i, ''));
        pieces.push({ id, name: p.name, line: `${p.name} · à venir`, state: 'planned' });
        continue;
      }
      if (p.base === true) { hasBase = true; pieces.push({ id, name: p.name, line: `${p.name} · incluse avec l'appli`, state: 'base' }); continue; }
      bytes += p.totalBytes;
      const e = reg[id];
      const size = fmtSize(p.totalBytes);
      if (!e) { anyNone = true; absent.push(id); absentBytes += p.totalBytes; toInstall.push(id); toFetch += p.totalBytes; pieces.push({ id, name: p.name, line: `${p.name} · ${size} · non installé`, state: 'none' }); continue; }
      removable.push(id);
      const pf = pendingFiles(p, e);
      if (!pf.ok) return { ok: false, error: pf.error, data: null };
      if (e.state === 'incomplet') {
        anyIncomplete = true; toInstall.push(id);
        if (e.maj || e.prev) anyMaj = true;
        if (e.maj && pf.data.names.length) local.push(id); // fichiers déjà vérifiés et en attente
        // `enAttente` : octets de mise à jour déjà téléchargés et vérifiés (posé par l'écran, jamais écrit au registre).
        toFetch += e.maj && pf.data.names.length ? Math.max(0, pf.data.bytes - (Number(e.enAttente) || 0)) : p.totalBytes - octetsPresents(p, e);
        pieces.push({ id, name: p.name, line: `${p.name} · ${size} · incomplet`, state: 'incomplete' });
      } else if (e.version !== p.version) {
        anyUpdate = true; updKeepsMap = false; toInstall.push(id); toFetch += p.totalBytes;
        pieces.push({ id, name: p.name, line: `${p.name} · ${size} · mise à jour disponible`, state: 'update' });
      } else if (pf.data.names.length) {
        const reste = Math.max(0, pf.data.bytes - (Number(e.enAttente) || 0));
        anyUpdate = true; toInstall.push(id); toFetch += reste; updBytes += pf.data.bytes;
        if (!pf.data.keepsMap) updKeepsMap = false;
        const garde = pf.data.keepsMap && e.state !== 'allégé';
        if (e.state !== 'allégé') updHasMap = true;
        pieces.push({ id, name: p.name, line: `${p.name} · ${size} · mise à jour disponible (${fmtSize(reste)}${garde ? ', carte conservée' : ''})`, state: 'update' });
      } else if (e.state === 'allégé') {
        anyLight = true;
        // Remettre la carte = retélécharger seulement les fichiers de fond manquants.
        const mapBytes = (p.tiers?.map ?? []).reduce((/** @type {number} */ s, /** @type {string} */ n) => s + (p.files[n]?.bytes ?? 0), 0);
        restore.push(id); restoreBytes += mapBytes; toInstall.push(id); toFetch += mapBytes;
        pieces.push({ id, name: p.name, line: `${p.name} · ${fmtSize(p.totalBytes - mapBytes)} · allégé (sans carte de fond)`, state: 'light' });
      } else {
        const mapBytes = (p.tiers?.map ?? []).reduce((/** @type {number} */ s, /** @type {string} */ n) => s + (p.files[n]?.bytes ?? 0), 0);
        // Un fond frontalier n'est QUE sa carte : « Alléger » ne laisserait rien, jamais proposé.
        if (mapBytes > 0 && p.kind !== 'fond') { lightenable.push(id); lightenBytes += mapBytes; }
        pieces.push({ id, name: p.name, line: `${p.name} · ${size} · installé`, state: 'complete' });
      }
    }
    const rs = regionState(cat, region.id, Object.keys(reg));
    if (!rs.ok) return { ok: false, error: rs.error, data: null };
    /** @type {RegionView['state']} */ let state;
    /** @type {RegionView['action']} */ let action;
    let label;
    const pend = pendingNames.length ? ` — ${pendingNames.join(' et ')} à venir` : '';
    if (rs.data.state === 'planned') { state = 'planned'; action = null; label = 'À venir'; }
    else if (!bytes && hasBase) { state = 'base'; action = null; label = 'Incluse avec l\'appli'; }
    else if (anyIncomplete) { state = 'incomplete'; action = 'resume'; label = 'Incomplète' + pend; }
    else if (anyUpdate) { state = 'update'; action = 'update'; label = 'Mise à jour disponible'; }
    else if (anyNone) { state = 'none'; action = 'install'; label = (pend ? 'Partielle' : 'Non installée') + pend; }
    else if (anyLight) { state = 'light'; action = 'restore'; label = 'Allégée, sans carte de fond' + pend; }
    else { state = 'complete'; action = 'done'; label = (pend ? 'Partielle' : 'Installée') + pend; }
    // Une mise à jour (ou la reprise d'une mise à jour) ne remet jamais la carte d'un morceau allégé.
    if (action === 'update' || anyMaj) {
      for (const id of restore) toInstall.splice(toInstall.indexOf(id), 1);
      toFetch -= restoreBytes;
    }
    // Un morceau jamais installé ne part jamais avec « Mettre à jour » (D-B6-3), ni avec « Reprendre » après une mise à jour coupée :
    // il reste proposé ensuite par « Télécharger ». « Reprendre » après une PREMIÈRE installation coupée le garde (il a été demandé).
    if (action === 'update' || anyMaj) {
      for (const id of absent) toInstall.splice(toInstall.indexOf(id), 1);
      toFetch -= absentBytes;
    }
    // Le poids annoncé est celui qui sera réellement téléchargé (le poids total de la région est affiché à part).
    if (action === 'update') {
      if (updBytes || toFetch !== bytes) label += ` : ${fmtSize(toFetch)}${updBytes && updKeepsMap && updHasMap ? ', carte conservée' : ''}`;
      label += pend;
    } else if (action && action !== 'done' && toFetch !== bytes) {
      const carte = action !== 'restore' && restore.some((id) => toInstall.includes(id));
      label += ` · ${fmtSize(toFetch)} à télécharger${carte ? ', carte de fond comprise' : ''}`;
    }
    return { ok: true, error: null, data: { id: region.id, name: region.name, state, label, bytes, toFetch, action, local, toInstall, removable, lightenable, lightenBytes, pieces } };
  } catch (e) {
    console.error('regions-ui | describeRegion | region=%s reason=%s', region?.id, e instanceof Error ? e.message : String(e), e);
    return { ok: false, error: 'describeRegion : ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

/** Libellé du bouton d'action selon son type. @type {Record<string,string>} */
const ACTION_TEXT = { install: 'Télécharger', resume: 'Reprendre', update: 'Mettre à jour', restore: 'Remettre la carte', done: '✓' };

/** Texte du bandeau de confidentialité (spec §4, mot pour mot). */
export const PRIVACY_TEXT = 'Méridien télécharge des cartes, pas tes données. Quand tu installes une région, le serveur des cartes (GitHub) voit qu\'un appareil a téléchargé cette région, comme un site voit quelle page tu ouvres. Il ne voit jamais ta position, tes sorties ni ta progression. Rien n\'est téléchargé sans que tu touches « Télécharger ».';

/**
 * Une région telle que la reçoit le présentateur. `agir`, `alleger`, `supprimer`, `voir` : null quand le geste n'existe pas.
 * @typedef {Object} LigneRegion
 * @property {RegionView} vue
 * @property {string} resume                  poids et état
 * @property {string|null} action             libellé du bouton (« Télécharger », « ✓ », « Hors ligne »…)
 * @property {boolean} desactivee
 * @property {(()=>void)|null} agir           à n'appeler QUE sur un toucher : c'est ce qui peut lancer un téléchargement
 * @property {(()=>void)|null} alleger        demande confirmation
 * @property {(()=>void)|null} supprimer      demande confirmation
 * @property {(()=>void)|null} voir           « Voir sur la carte »
 */
/**
 * @typedef {Object} ListeRegions
 * @property {string} groupe                  'metropole' | 'outre-mer' | 'frontieres'
 * @property {boolean} frontieres             l'onglet « Frontières » existe
 * @property {string|null} vide               pourquoi la liste est vide
 * @property {LigneRegion[]} regions
 * @property {(()=>void)|null} recharger      les morceaux ont changé : recharger la page
 */
/**
 * @typedef {Object} PresentateurRegions
 * @property {(l:ListeRegions)=>void} [liste]
 * @property {(j:{cartes:string, stockage:string}|null)=>void} [jauge]   null : estimation indisponible
 * @property {(p:{texte:string, valeur:number, max:number, annuler:()=>void}|null)=>void} [progression]  null : aucun téléchargement à montrer
 * @property {(c:{texte:string, ok:string, confirmer:()=>void, annuler:()=>void}|null)=>void} [confirmation]
 * @property {(texte:string, erreur:boolean)=>void} [message]
 */

/**
 * @typedef {Object} RegionsCtx
 * @property {()=>any} getCatalog catalogue validé (null si indisponible)
 * @property {()=>void} [onOpen] appelé à l'ouverture (ferme les autres panneaux)
 * @property {any} [store] magasin de morceaux (tests) ; par défaut createPackStore()
 * @property {(regionId:string)=>{ok:boolean,error:string|null}} [onViewOnMap] « Voir sur la carte » : ferme les écrans et fait voler la carte vers la région ; {ok:false,error} si impossible (ex. installée après le démarrage : rechargement nécessaire)
 * @property {()=>void} [onReload] recharge la page (tests) ; par défaut location.reload(). Appelé SEULEMENT sur toucher du bouton « Recharger »
 */

/**
 * Signature des morceaux UTILISABLES (complet ou allégé) d'un registre installed.json : « id:état:version » triés. Les données de zones,
 * la hiérarchie, la carte et les domaines sont assemblées une fois au démarrage (main.js) à partir de ce jeu : si la signature change après
 * un téléchargement, un allègement ou une suppression, il faut recharger la page pour que l'appli en tienne compte. Pure ; ne lève jamais.
 * @param {{pieces?:Record<string,any>}|null|undefined} registry
 * @returns {string}
 */
export function installedSignature(registry) {
  try {
    const pcs = registry && registry.pieces ? registry.pieces : {};
    // `revision` (lot B6) : une mise à jour à version égale doit elle aussi proposer de recharger.
    return Object.entries(pcs).filter(([, e]) => e && (e.state === 'complet' || e.state === 'allégé')).map(([id, e]) => `${id}:${e.state}:${e.version ?? ''}${e.revision ? ':r' + e.revision : ''}`).sort().join('|');
  } catch (e) {
    console.error('regions-ui | signature des morceaux installés impossible', e);
    return '?';
  }
}

/**
 * Branche l'écran sur le DOM existant (index.html).
 * @param {RegionsCtx} ctx
 * @returns {{open:()=>Promise<void>, close:()=>void, isOpen:()=>boolean, presenter:(p:PresentateurRegions|null)=>{ok:boolean,error:string|null,data:null}, groupe:(g:string)=>void}}
 */
export function setupRegionsUi(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = $('regions-panel'), gauge = $('reg-gauge'), listEl = $('reg-list'), msgEl = $('reg-msg'), homeEl = $('reg-home');
  const progBox = $('reg-progress'), progLine = $('reg-prog-line');
  const bar = /** @type {HTMLProgressElement} */ ($('reg-bar'));
  const sheet = $('reg-sheet'), sheetText = $('reg-sheet-text');
  const sheetOk = /** @type {HTMLButtonElement} */ ($('reg-sheet-ok')), sheetNo = /** @type {HTMLButtonElement} */ ($('reg-sheet-no'));
  const tabs = /** @type {Record<string,HTMLButtonElement>} */ ({ metropole: /** @type {any} */ ($('reg-tab-metropole')), 'outre-mer': /** @type {any} */ ($('reg-tab-outre-mer')), frontieres: /** @type {any} */ ($('reg-tab-frontieres')) });
  const frontNote = $('reg-front-note');
  /** Catalogue de l'écran, fonds frontaliers compris. */
  const catalogue = () => catalogueAvecFonds(ctx.getCatalog());
  /** Régions de l'onglet « Frontières » (vide : onglet caché). */
  const fondRegions = (/** @type {any} */ cat) => (cat && Array.isArray(cat.regions) ? cat.regions.filter((/** @type {any} */ r) => r && r.group === 'frontieres') : []);
  const store = ctx.store ?? createPackStore();
  // Bandeau « Recharger » : visible quand le jeu de morceaux utilisables a changé depuis le démarrage (voir installedSignature).
  const reloadBox = document.getElementById('reg-reload'), reloadGo = document.getElementById('reg-reload-go');
  /** @type {string|null} signature au premier relevé du registre (= celle que main.js a chargée) */ let baseSig = null;

  let group = 'metropole';
  /** @type {Set<string>} régions dépliées */ const expanded = new Set();
  /** @type {any} */ let registry = null;
  /** @type {AbortController|null} */ let abort = null;
  let downloading = false;
  /** @type {(()=>void)|null} action en attente dans la feuille de confirmation */ let sheetAction = null;

  const online = () => !(typeof navigator !== 'undefined' && navigator.onLine === false);
  /** Présentateur de la nouvelle interface ; null : ce module dessine. @type {PresentateurRegions|null} */
  let presentateur = null;
  /** Le jeu de morceaux utilisables a changé depuis le démarrage. */
  let aRecharger = false;
  /** Appelle le présentateur ; sa panne est journalisée et n'arrête rien. @param {keyof PresentateurRegions} methode @param {...any} args */
  function presente(methode, ...args) {
    try { /** @type {any} */ (presentateur)?.[methode]?.(...args); } catch (e) { console.error('regions-ui | présentateur en échec | methode=%s', methode, e); }
  }
  /** Redonne l'avancement du téléchargement (lu dans le bloc de l'écran, tenu à jour dans les deux modes). */
  function suivre() {
    if (presentateur) presente('progression', progBox.hidden ? null : { texte: progLine.textContent || '', valeur: bar.value, max: bar.max, annuler: cancel });
  }

  /** @param {string} t @param {boolean} [err] */
  function say(t, err = false) { msgEl.textContent = t; msgEl.className = err ? 'err' : ''; msgEl.hidden = !t; if (presentateur) presente('message', t, err); }

  /** Crée un élément avec classe et texte (jamais de HTML injecté). */
  function el(/** @type {string} */ tag, /** @type {string} */ cls, /** @type {string} */ text) {
    const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n;
  }

  // ---- jauge d'espace --------------------------------------------------------------------------------------------------
  async function renderGauge() {
    try {
      const cat = catalogue();
      const si = await store.storageInfo();
      const base = (cat?.pieces ?? []).filter((/** @type {any} */ p) => p.base === true).reduce((/** @type {number} */ s, /** @type {any} */ p) => s + (p.totalBytes || 0), 0);
      const inst = Object.values(registry?.pieces ?? {}).reduce((/** @type {number} */ s, /** @type {any} */ e) => s + (Number(e.bytes) || 0), 0);
      const free = si.ok && si.data.quota !== null && si.data.usage !== null ? si.data.quota - si.data.usage : null;
      const prot = si.ok && si.data.persisted !== null ? (si.data.persisted ? 'oui' : 'non') : 'inconnu';
      const cartes = `Cartes : ${fmtSize(base + inst)} · Espace libre ${free === null ? 'inconnu' : '~' + fmtSize(free)}`;
      const stockage = `Stockage protégé : ${prot} · Wi-Fi conseillé`;
      if (presentateur) { presente('jauge', { cartes, stockage }); return; }
      gauge.replaceChildren(el('div', 'reg-g1', cartes), el('div', 'reg-g2', stockage));
    } catch (e) {
      console.error('regions-ui | jauge d\'espace impossible', e);
      gauge.textContent = 'Espace disque : estimation indisponible.';
      if (presentateur) presente('jauge', null);
    }
  }

  // ---- liste -----------------------------------------------------------------------------------------------------------
  /**
   * Vues des régions de l'onglet courant : Île-de-France d'abord (incluse), puis les téléchargeables, puis celles « à venir ».
   * @param {any} cat @returns {{vide:string|null, vues:RegionView[]}}
   */
  function vuesCourantes(cat) {
    if (!cat) return { vide: 'Catalogue des régions indisponible. L\'Île-de-France reste utilisable.', vues: [] };
    const g = regionsByGroup(cat);
    if (!g.ok) return { vide: 'Catalogue illisible.', vues: [] };
    const regs = /** @type {any[]} */ (group === 'frontieres' ? fondRegions(cat) : g.data[/** @type {'metropole'|'outre-mer'} */ (group)]);
    const views = regs.map((r) => describeRegion(cat, r, registry)).filter((v) => v.ok).map((v) => /** @type {RegionView} */ (v.data));
    const rank = (/** @type {RegionView} */ v) => (v.state === 'base' ? 0 : v.state === 'planned' ? 2 : 1);
    views.sort((a, b) => rank(a) - rank(b));
    return { vide: null, vues: views };
  }

  /** Redonne (présentateur) ou redessine la liste de l'onglet courant (aucun réseau : registre déjà lu). */
  function renderList() {
    try {
      const cat = catalogue();
      const { vide, vues } = vuesCourantes(cat);
      if (presentateur) {
        presente('liste', { groupe: group, frontieres: fondRegions(cat).length > 0, vide, regions: vues.map((v) => ligneRegion(v, cat)), recharger: aRecharger ? recharger : null });
        return;
      }
      listEl.replaceChildren();
      if (vide) { listEl.appendChild(el('li', 'reg-empty', vide)); return; }
      for (const v of vues) listEl.appendChild(renderRow(v, cat));
    } catch (e) { console.error('regions-ui | affichage de la liste impossible', e); say('Affichage impossible : ' + (e instanceof Error ? e.message : String(e)), true); }
  }

  /** Entrée du catalogue d'une vue. @param {any} cat @param {string} id */
  const regionDe = (cat, id) => (cat && Array.isArray(cat.regions) ? cat.regions.find((/** @type {any} */ r) => r.id === id) : null);

  /** Le bouton principal d'une région : libellé, état, et si la coupure de réseau le bloque. @param {RegionView} v */
  function etatBouton(v) {
    const horsLigne = v.action !== 'done' && !online() && !v.local.length; // une recopie locale reste possible sans réseau
    return { horsLigne, desactive: v.action === 'done' || horsLigne || downloading, texte: horsLigne ? 'Hors ligne' : ACTION_TEXT[/** @type {string} */ (v.action)] };
  }

  /** « Voir sur la carte » : seulement pour une région UTILISABLE (installée ou incluse) dont le catalogue donne l'emprise (R10b). @param {RegionView} v @param {any} rg */
  const voirPossible = (v, rg) => !!(ctx.onViewOnMap && rg && rg.group !== 'frontieres' && Array.isArray(rg.bbox) && ['complete', 'light', 'base', 'update'].includes(v.state));

  /** @param {RegionView} v */
  function voirSurCarte(v) {
    try {
      const r = ctx.onViewOnMap ? ctx.onViewOnMap(v.id) : { ok: false, error: 'indisponible' };
      if (!r.ok) { console.error('regions-ui | voir sur la carte refusé | region=%s reason=%s', v.id, r.error); say(r.error || 'Impossible de montrer cette région sur la carte.', true); }
    } catch (e) { console.error('regions-ui | voir sur la carte en échec', e); say('Impossible de montrer cette région sur la carte.', true); }
  }

  /** @param {RegionView} v @param {any} cat */
  const demanderAllegement = (v, cat) => askConfirm(`Alléger ${v.name} ? La carte de fond disparaît (${fmtSize(v.lightenBytes)} libérés), ta progression reste.`, 'Alléger', () => void doLighten(v, cat));

  /** @param {RegionView} v @param {any} rg */
  function demanderSuppression(v, rg) {
    const retire = rg && rg.group === 'frontieres' ? 'La carte de fond est retirée de l\'appareil.' : 'Les cartes et les lieux de cette région sont retirés de l\'appareil.';
    askConfirm(`Supprimer ${v.name} ? ${retire} Tes traces sont gardées.`, 'Supprimer', () => void doRemove(v));
  }

  /** @param {RegionView} v @param {any} cat @returns {LigneRegion} */
  function ligneRegion(v, cat) {
    const rg = regionDe(cat, v.id);
    const bouton = v.action ? etatBouton(v) : null;
    return {
      vue: v, resume: v.bytes ? `${fmtSize(v.bytes)} · ${v.label}` : v.label,
      action: bouton ? bouton.texte : null, desactivee: bouton ? bouton.desactive : true,
      // Même garde que le bouton : un bouton désactivé n'agit pas.
      agir: bouton && !bouton.desactive ? () => askDownload(v) : null,
      alleger: v.lightenable.length && !downloading ? () => demanderAllegement(v, cat) : null,
      supprimer: v.removable.length && !downloading ? () => demanderSuppression(v, rg) : null,
      voir: voirPossible(v, rg) ? () => voirSurCarte(v) : null,
    };
  }

  /** @param {RegionView} v @param {any} cat */
  function renderRow(v, cat) {
    const li = el('li', 'reg-row' + (v.state === 'planned' ? ' planned' : ''), '');
    const head = el('div', 'reg-head', '');
    const open = expanded.has(v.id);
    const nameBtn = /** @type {HTMLButtonElement} */ (el('button', 'reg-name', ''));
    nameBtn.type = 'button'; nameBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    nameBtn.append(el('span', 'reg-n', v.name), el('span', 'reg-meta', v.bytes ? `${fmtSize(v.bytes)} · ${v.label}` : v.label));
    nameBtn.addEventListener('click', () => { if (expanded.has(v.id)) expanded.delete(v.id); else expanded.add(v.id); renderList(); });
    head.appendChild(nameBtn);

    if (v.action) {
      const b = /** @type {HTMLButtonElement} */ (el('button', 'btn reg-act' + (v.action === 'done' ? ' done' : v.action === 'install' ? ' primary' : ''), ACTION_TEXT[v.action]));
      b.type = 'button';
      if (v.action === 'done') { b.disabled = true; b.setAttribute('aria-label', `${v.name} : installée`); }
      else {
        const etat = etatBouton(v);
        b.disabled = etat.desactive;
        b.setAttribute('aria-label', `${ACTION_TEXT[v.action]} ${v.name}, ${fmtSize(v.toFetch)}`);
        // Le toucher est le seul déclencheur d'un téléchargement.
        b.addEventListener('click', () => askDownload(v));
        if (etat.horsLigne) { b.textContent = etat.texte; }
      }
      head.appendChild(b);
    }
    li.appendChild(head);

    const rg = regionDe(cat, v.id);
    if (voirPossible(v, rg)) {
      const vb = /** @type {HTMLButtonElement} */ (el('button', 'btn reg-view', 'Voir sur la carte'));
      vb.type = 'button'; vb.setAttribute('aria-label', `Voir ${v.name} sur la carte`);
      vb.addEventListener('click', () => voirSurCarte(v));
      li.appendChild(vb);
    }

    if (open) {
      const det = el('div', 'reg-detail', '');
      const ul = el('ul', 'reg-pieces', '');
      for (const p of v.pieces) ul.appendChild(el('li', 'rp-' + p.state, p.line));
      det.appendChild(ul);
      if (v.state === 'planned') det.appendChild(el('p', 'note', 'Pas encore construite : rien à télécharger pour l\'instant.'));
      if (v.lightenable.length || v.removable.length) {
        const row = el('div', 'btn-row reg-sec', '');
        if (v.lightenable.length) {
          const a = /** @type {HTMLButtonElement} */ (el('button', 'btn', 'Alléger'));
          a.type = 'button'; a.disabled = downloading;
          a.addEventListener('click', () => demanderAllegement(v, cat));
          row.appendChild(a);
        }
        if (v.removable.length) {
          const d = /** @type {HTMLButtonElement} */ (el('button', 'btn danger', 'Supprimer'));
          d.type = 'button'; d.disabled = downloading;
          d.addEventListener('click', () => demanderSuppression(v, rg));
          row.appendChild(d);
        }
        det.appendChild(row);
      }
      li.appendChild(det);
    }
    return li;
  }

  // ---- feuille de confirmation (bas d'écran, zone du pouce) -----------------------------------------------------------
  /** @param {string} text @param {string} okLabel @param {()=>void} action */
  function askConfirm(text, okLabel, action) {
    sheetText.textContent = text; sheetOk.textContent = okLabel;
    sheetOk.className = 'btn ' + (okLabel === 'Supprimer' ? 'danger' : 'primary');
    sheetAction = action; sheet.hidden = false; progBox.hidden = true;
    if (presentateur) { suivre(); presente('confirmation', { texte: text, ok: okLabel, confirmer: confirmer, annuler: closeSheet }); }
  }
  function closeSheet() { sheetAction = null; sheet.hidden = true; progBox.hidden = !downloading; if (presentateur) { presente('confirmation', null); suivre(); } }
  /** « Oui » de la feuille de confirmation : l'action en attente, une seule fois. */
  function confirmer() {
    const a = sheetAction; closeSheet();
    try { if (a) a(); } catch (e) { console.error('regions-ui | action confirmée en échec', e); say('Action impossible : ' + (e instanceof Error ? e.message : String(e)), true); }
  }
  sheetNo.addEventListener('click', closeSheet);
  sheetOk.addEventListener('click', confirmer);

  /**
   * Toucher sur « Télécharger » / « Reprendre » / « Mettre à jour » / « Remettre la carte ».
   * Au-delà de 50 Mo : feuille de confirmation d'abord (le téléchargement part sur le toucher de la feuille).
   * @param {RegionView} v
   */
  function askDownload(v) {
    if (downloading) return;
    // Hors ligne : seuls les morceaux à recopier sur l'appareil sont repris, sans feuille de confirmation (rien à télécharger).
    if (!online()) {
      if (!v.local.length) return;
      v = { ...v, partiel: v.local.length < v.toInstall.length, toInstall: v.local, toFetch: 0 };
    }
    if (v.toFetch > CONFIRM_BYTES) {
      askConfirm(`${fmtSize(v.toFetch)}. En 4G : 1 à 5 min, l'écran doit rester allumé. Continuer ?`, 'Télécharger', () => void runDownload(v));
    } else void runDownload(v);
  }

  // ---- téléchargement (appelé UNIQUEMENT depuis un gestionnaire de toucher ci-dessus) ----------------------------------
  /** @param {RegionView} v */
  async function runDownload(v) {
    if (downloading) return;
    const cat = catalogue();
    if (!cat) return;
    downloading = true; abort = new AbortController(); say('');
    progBox.hidden = false; bar.value = 0; progLine.textContent = `${v.name} · préparation…`;
    suivre();
    /** @type {{t:number,loaded:number}[]} */ const samples = [];
    let doneBefore = 0; // octets des morceaux déjà terminés dans cette série
    const total = v.toFetch;
    renderList();
    /** @type {string|null} */ let failure = null;
    try {
      for (const id of v.toInstall) {
        const piece = cat.pieces.find((/** @type {any} */ p) => p.id === id);
        // Octets déjà sur l'appareil ; mise à jour par fichiers (lot B6) : tout sauf les fichiers changés.
        const have = (() => {
          const e = registry?.pieces?.[id];
          const pf = pendingFiles(piece, e);
          if (pf.ok && pf.data.names.length) return Math.max(0, piece.totalBytes - pf.data.bytes + (Number(e?.enAttente) || 0));
          return e ? octetsPresents(piece, e) : 0;
        })();
        const r = await store.installPiece(cat, id, {
          fromUserGesture: true, // gestionnaire de toucher : seul chemin vers un téléchargement
          signal: abort.signal,
          onProgress: (/** @type {{loaded:number}} */ p) => {
            const loaded = Math.max(0, doneBefore + p.loaded - have);
            const now = Date.now(); samples.push({ t: now, loaded }); while (samples.length > 2 && now - samples[0].t > 12_000) samples.shift();
            bar.max = Math.max(1, total); bar.value = Math.min(total, loaded);
            const eta = fmtEta(etaSeconds(samples, total));
            if (total > 0) progLine.textContent = `${v.name} · ${fmtSize(loaded)} / ${fmtSize(total)}${eta ? ' · ' + eta : ''}`;
            suivre();
          },
        });
        if (!r.ok) { failure = r.error; break; }
        doneBefore += Math.max(0, piece.totalBytes - have);
        if (r.data?.persisted === true) console.info('regions-ui | stockage protégé accordé par le navigateur');
      }
    } catch (e) { console.error('regions-ui | téléchargement : erreur inattendue', e); failure = e instanceof Error ? e.message : String(e); }
    downloading = false; abort = null; progBox.hidden = true;
    suivre();
    await refresh();
    // Lot B6 : une mise à jour par fichiers interrompue laisse la région en place et utilisable : le dire, avec le bon bouton.
    const intacte = v.state === 'update' && v.toInstall.every((id) => ['complet', 'allégé'].includes(registry?.pieces?.[id]?.state));
    const suite = intacte ? 'La région actuelle reste utilisable : touche « Mettre à jour » pour continuer.' : 'Touche « Reprendre » pour continuer.';
    if (failure === 'annulé') say('Téléchargement annulé. Ce qui est déjà vérifié est gardé. ' + suite);
    else if (failure) { console.error('regions-ui | téléchargement échoué | region=%s reason=%s', v.id, failure); say('Téléchargement interrompu : ' + failure + ' ' + suite, true); }
    else if (v.partiel) say(`${v.name} : reprise terminée. Le reste demande une connexion.`);
    else {
      // Morceaux jamais installés et laissés de côté (« Mettre à jour », reprise d'une mise à jour coupée) : la région n'est
      // pas « installée » tant qu'ils manquent. Une première installation les a dans `toInstall` : ils ne comptent pas ici.
      const manquants = v.pieces.filter((p) => p.state === 'none' && !v.toInstall.includes(p.id)).length;
      if (manquants) say(`${v.name} : mise à jour terminée. ${manquants === 1 ? 'Un morceau reste' : `${manquants} morceaux restent`} à télécharger.`);
      else say(v.state === 'update' ? `${v.name} : mise à jour installée.` : `${v.name} : installée.`);
    }
  }

  function cancel() {
    try { if (abort) { abort.abort(); progLine.textContent = 'Annulation…'; suivre(); } } catch (e) { console.error('regions-ui | annulation impossible', e); }
  }
  $('reg-cancel').addEventListener('click', cancel);

  /** @param {RegionView} v @param {any} cat */
  async function doLighten(v, cat) {
    say('');
    for (const id of v.lightenable) {
      const r = await store.lightenPiece(cat, id);
      if (!r.ok) { console.error('regions-ui | alléger refusé | piece=%s reason=%s', id, r.error); say('Allègement impossible : ' + r.error, true); await refresh(); return; }
    }
    say(`${v.name} allégée : ${fmtSize(v.lightenBytes)} libérés.`);
    await refresh();
  }

  /** @param {RegionView} v */
  async function doRemove(v) {
    say('');
    for (const id of v.removable) {
      const r = await store.removePiece(id);
      if (!r.ok) { console.error('regions-ui | suppression refusée | piece=%s reason=%s', id, r.error); say('Suppression impossible : ' + r.error, true); await refresh(); return; }
    }
    say(`${v.name} supprimée. Tes traces sont gardées.`);
    await refresh();
  }

  // ---- ouverture / fermeture -------------------------------------------------------------------------------------------
  /** Relit le registre local (cache seulement, aucun réseau) puis redessine. */
  async function refresh() {
    try {
      const li = await store.listInstalled();
      if (li.ok) registry = li.data;
      else { registry = null; console.error('regions-ui | registre illisible | %s', li.error); say('Registre des régions illisible : ' + li.error, true); }
    } catch (e) { registry = null; console.error('regions-ui | lecture du registre impossible', e); }
    await noterAttente();
    try {
      // Le premier relevé fixe la référence ; les suivants affichent le bandeau si le jeu de morceaux utilisables a changé.
      const sig = installedSignature(registry);
      if (baseSig === null) baseSig = sig;
      aRecharger = sig !== baseSig;
      if (reloadBox) reloadBox.hidden = !aRecharger;
    } catch (e) { console.error('regions-ui | bandeau de rechargement impossible', e); }
    renderList();
    await renderGauge();
  }

  /** Pose `enAttente` sur les entrées du registre en mémoire (lecture du cache seulement). Ne lève jamais. */
  async function noterAttente() {
    try {
      const cat = catalogue();
      if (!cat || !store.stagedBytes) return;
      for (const [id, e] of Object.entries(registry?.pieces ?? {})) {
        const r = await store.stagedBytes(cat, id);
        // Échec : non fatal, le poids annoncé ne déduit simplement pas l'attente de ce morceau.
        if (!r.ok) console.error('regions-ui | attente de mise à jour illisible | piece=%s reason=%s', id, r.error);
        else if (r.data.bytes) /** @type {any} */ (e).enAttente = r.data.bytes;
      }
    } catch (e) { console.error('regions-ui | attente de mise à jour illisible', e); }
  }

  function setGroup(/** @type {string} */ g) {
    group = g; say('');
    frontNote.hidden = g !== 'frontieres';
    for (const [k, b] of Object.entries(tabs)) { b.setAttribute('aria-selected', k === g ? 'true' : 'false'); b.classList.toggle('on', k === g); }
    renderList();
  }
  tabs.metropole.addEventListener('click', () => setGroup('metropole'));
  tabs['outre-mer'].addEventListener('click', () => setGroup('outre-mer'));
  tabs.frontieres.addEventListener('click', () => setGroup('frontieres'));
  for (const ev of ['online', 'offline']) window.addEventListener(ev, () => { if (!panel.hidden) renderList(); });

  async function open() {
    try { if (ctx.onOpen) ctx.onOpen(); } catch (e) { console.error('regions-ui | onOpen', e); }
    panel.hidden = false; say('');
    // Rappel « écran d'accueil » : seulement hors mode appli installée.
    const standalone = (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches) || /** @type {any} */ (navigator).standalone === true;
    homeEl.hidden = standalone;
    // Sans fond publié, l'onglet « Frontières » n'existe pas : l'écran reste celui d'avant.
    tabs.frontieres.hidden = fondRegions(catalogue()).length === 0;
    if (group === 'frontieres' && tabs.frontieres.hidden) group = 'metropole';
    setGroup(group);
    await refresh();
  }
  function close() {
    try {
      if (panel.hidden) return;
      // Fermer l'écran n'interrompt pas un téléchargement en cours ? Si : on l'annule (la page ne garde aucun travail caché).
      if (downloading) cancel();
      closeSheet(); panel.hidden = true;
    } catch (e) { console.error('regions-ui | fermeture', e); }
  }

  /** Recharge la page : appelé seulement sur un toucher. */
  function recharger() {
    try { if (ctx.onReload) ctx.onReload(); else location.reload(); } catch (e) { console.error('regions-ui | rechargement impossible', e); say('Rechargement impossible : ferme puis rouvre Méridien.', true); }
  }
  if (reloadGo) reloadGo.addEventListener('click', recharger);
  $('btn-regions').addEventListener('click', () => { if (panel.hidden) void open(); else close(); });
  $('regions-close').addEventListener('click', close);
  // --- Prises de la nouvelle interface (lot L1).
  /**
   * Branche (ou retire, avec null) un présentateur ; écran ouvert : liste, jauge et progression sont aussitôt redonnées.
   * @param {PresentateurRegions|null} p
   * @returns {{ok:boolean, error:string|null, data:null}}
   */
  function presenter(p) {
    try {
      presentateur = p || null;
      if (!panel.hidden) { renderList(); suivre(); void renderGauge(); }
      return { ok: true, error: null, data: null };
    } catch (e) {
      console.error('regions-ui | présentateur non branché', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
    }
  }
  /** Change d'onglet. @param {string} g */
  function groupe(g) {
    try {
      if (!Object.prototype.hasOwnProperty.call(tabs, g)) { console.error('regions-ui | onglet inconnu | groupe=%s', g); return; }
      setGroup(g);
    } catch (e) { console.error('regions-ui | changement d\'onglet impossible | groupe=%s', g, e); }
  }
  return { open, close, isOpen: () => !panel.hidden, presenter, groupe };
}
