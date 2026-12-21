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
 */
import { createPackStore } from './pack-store.js';
import { regionsByGroup, regionState } from '../core/catalog.js';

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
 * @property {string[]} removable      morceaux présents dans le registre (Supprimer)
 * @property {string[]} lightenable    morceaux complets ayant une carte de fond (Alléger)
 * @property {number} lightenBytes     octets libérés par « Alléger »
 * @property {PieceView[]} pieces
 */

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
    /** @type {string[]} */ const toInstall = [], removable = [], lightenable = [], pendingNames = [];
    let bytes = 0, toFetch = 0, lightenBytes = 0, hasBase = false;
    let anyIncomplete = false, anyUpdate = false, anyNone = false, anyLight = false;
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
      if (!e) { anyNone = true; toInstall.push(id); toFetch += p.totalBytes; pieces.push({ id, name: p.name, line: `${p.name} · ${size} · non installé`, state: 'none' }); continue; }
      removable.push(id);
      if (e.state === 'incomplet') {
        anyIncomplete = true; toInstall.push(id);
        const have = Math.min(p.totalBytes, Math.max(0, Number(e.bytes) || 0));
        toFetch += p.totalBytes - have;
        pieces.push({ id, name: p.name, line: `${p.name} · ${size} · incomplet`, state: 'incomplete' });
      } else if (e.version !== p.version) {
        anyUpdate = true; toInstall.push(id); toFetch += p.totalBytes;
        pieces.push({ id, name: p.name, line: `${p.name} · ${size} · mise à jour disponible`, state: 'update' });
      } else if (e.state === 'allégé') {
        anyLight = true;
        // Remettre la carte = retélécharger seulement les fichiers de fond manquants.
        const mapBytes = (p.tiers?.map ?? []).reduce((/** @type {number} */ s, /** @type {string} */ n) => s + (p.files[n]?.bytes ?? 0), 0);
        toInstall.push(id); toFetch += mapBytes;
        pieces.push({ id, name: p.name, line: `${p.name} · ${fmtSize(p.totalBytes - mapBytes)} · allégé (sans carte de fond)`, state: 'light' });
      } else {
        const mapBytes = (p.tiers?.map ?? []).reduce((/** @type {number} */ s, /** @type {string} */ n) => s + (p.files[n]?.bytes ?? 0), 0);
        if (mapBytes > 0) { lightenable.push(id); lightenBytes += mapBytes; }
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
    else if (anyUpdate) { state = 'update'; action = 'update'; label = 'Mise à jour disponible' + pend; }
    else if (anyNone) { state = 'none'; action = 'install'; label = (pend ? 'Partielle' : 'Non installée') + pend; }
    else if (anyLight) { state = 'light'; action = 'restore'; label = 'Allégée, sans carte de fond' + pend; }
    else { state = 'complete'; action = 'done'; label = (pend ? 'Partielle' : 'Installée') + pend; }
    return { ok: true, error: null, data: { id: region.id, name: region.name, state, label, bytes, toFetch, action, toInstall, removable, lightenable, lightenBytes, pieces } };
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
    return Object.entries(pcs).filter(([, e]) => e && (e.state === 'complet' || e.state === 'allégé')).map(([id, e]) => `${id}:${e.state}:${e.version ?? ''}`).sort().join('|');
  } catch (e) {
    console.error('regions-ui | signature des morceaux installés impossible', e);
    return '?';
  }
}

/**
 * Branche l'écran sur le DOM existant (index.html).
 * @param {RegionsCtx} ctx
 * @returns {{open:()=>Promise<void>, close:()=>void, isOpen:()=>boolean}}
 */
export function setupRegionsUi(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = $('regions-panel'), gauge = $('reg-gauge'), listEl = $('reg-list'), msgEl = $('reg-msg'), homeEl = $('reg-home');
  const progBox = $('reg-progress'), progLine = $('reg-prog-line');
  const bar = /** @type {HTMLProgressElement} */ ($('reg-bar'));
  const sheet = $('reg-sheet'), sheetText = $('reg-sheet-text');
  const sheetOk = /** @type {HTMLButtonElement} */ ($('reg-sheet-ok')), sheetNo = /** @type {HTMLButtonElement} */ ($('reg-sheet-no'));
  const tabs = /** @type {Record<string,HTMLButtonElement>} */ ({ metropole: /** @type {any} */ ($('reg-tab-metropole')), 'outre-mer': /** @type {any} */ ($('reg-tab-outre-mer')) });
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
  /** @param {string} t @param {boolean} [err] */
  function say(t, err = false) { msgEl.textContent = t; msgEl.className = err ? 'err' : ''; msgEl.hidden = !t; }

  /** Crée un élément avec classe et texte (jamais de HTML injecté). */
  function el(/** @type {string} */ tag, /** @type {string} */ cls, /** @type {string} */ text) {
    const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n;
  }

  // ---- jauge d'espace --------------------------------------------------------------------------------------------------
  async function renderGauge() {
    try {
      const cat = ctx.getCatalog();
      const si = await store.storageInfo();
      const base = (cat?.pieces ?? []).filter((/** @type {any} */ p) => p.base === true).reduce((/** @type {number} */ s, /** @type {any} */ p) => s + (p.totalBytes || 0), 0);
      const inst = Object.values(registry?.pieces ?? {}).reduce((/** @type {number} */ s, /** @type {any} */ e) => s + (Number(e.bytes) || 0), 0);
      const free = si.ok && si.data.quota !== null && si.data.usage !== null ? si.data.quota - si.data.usage : null;
      const prot = si.ok && si.data.persisted !== null ? (si.data.persisted ? 'oui' : 'non') : 'inconnu';
      gauge.replaceChildren(
        el('div', 'reg-g1', `Cartes : ${fmtSize(base + inst)} · Espace libre ${free === null ? 'inconnu' : '~' + fmtSize(free)}`),
        el('div', 'reg-g2', `Stockage protégé : ${prot} · Wi-Fi conseillé`),
      );
    } catch (e) { console.error('regions-ui | jauge d\'espace impossible', e); gauge.textContent = 'Espace disque : estimation indisponible.'; }
  }

  // ---- liste -----------------------------------------------------------------------------------------------------------
  /** Redessine la liste de l'onglet courant (aucun réseau : registre déjà lu). */
  function renderList() {
    try {
      listEl.replaceChildren();
      const cat = ctx.getCatalog();
      if (!cat) { listEl.appendChild(el('li', 'reg-empty', 'Catalogue des régions indisponible. L\'Île-de-France reste utilisable.')); return; }
      const g = regionsByGroup(cat);
      if (!g.ok) { listEl.appendChild(el('li', 'reg-empty', 'Catalogue illisible.')); return; }
      const regs = /** @type {any[]} */ (g.data[/** @type {'metropole'|'outre-mer'} */ (group)]);
      // Île-de-France d'abord (incluse), puis les régions téléchargeables, puis celles « à venir ».
      const views = regs.map((r) => ({ r, v: describeRegion(cat, r, registry) })).filter((x) => x.v.ok).map((x) => ({ r: x.r, v: /** @type {RegionView} */ (x.v.data) }));
      const rank = (/** @type {RegionView} */ v) => (v.state === 'base' ? 0 : v.state === 'planned' ? 2 : 1);
      views.sort((a, b) => rank(a.v) - rank(b.v));
      for (const { v } of views) listEl.appendChild(renderRow(v, cat));
    } catch (e) { console.error('regions-ui | affichage de la liste impossible', e); say('Affichage impossible : ' + (e instanceof Error ? e.message : String(e)), true); }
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
        const off = !online() || downloading;
        b.disabled = off;
        b.setAttribute('aria-label', `${ACTION_TEXT[v.action]} ${v.name}, ${fmtSize(v.toFetch)}`);
        // Le toucher est le seul déclencheur d'un téléchargement.
        b.addEventListener('click', () => askDownload(v));
        if (!online()) { b.textContent = 'Hors ligne'; }
      }
      head.appendChild(b);
    }
    li.appendChild(head);

    // « Voir sur la carte » : seulement pour une région UTILISABLE (installée ou incluse) dont le catalogue donne l'emprise (R10b).
    const rg = cat && Array.isArray(cat.regions) ? cat.regions.find((/** @type {any} */ r) => r.id === v.id) : null;
    if (ctx.onViewOnMap && rg && Array.isArray(rg.bbox) && ['complete', 'light', 'base', 'update'].includes(v.state)) {
      const vb = /** @type {HTMLButtonElement} */ (el('button', 'btn reg-view', 'Voir sur la carte'));
      vb.type = 'button'; vb.setAttribute('aria-label', `Voir ${v.name} sur la carte`);
      vb.addEventListener('click', () => {
        try {
          const r = ctx.onViewOnMap ? ctx.onViewOnMap(v.id) : { ok: false, error: 'indisponible' };
          if (!r.ok) { console.error('regions-ui | voir sur la carte refusé | region=%s reason=%s', v.id, r.error); say(r.error || 'Impossible de montrer cette région sur la carte.', true); }
        } catch (e) { console.error('regions-ui | voir sur la carte en échec', e); say('Impossible de montrer cette région sur la carte.', true); }
      });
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
          a.addEventListener('click', () => askConfirm(`Alléger ${v.name} ? La carte de fond disparaît (${fmtSize(v.lightenBytes)} libérés), ta progression reste.`, 'Alléger', () => void doLighten(v, cat)));
          row.appendChild(a);
        }
        if (v.removable.length) {
          const d = /** @type {HTMLButtonElement} */ (el('button', 'btn danger', 'Supprimer'));
          d.type = 'button'; d.disabled = downloading;
          d.addEventListener('click', () => askConfirm(`Supprimer ${v.name} ? Les cartes et les lieux de cette région sont retirés de l'appareil. Tes traces sont gardées.`, 'Supprimer', () => void doRemove(v)));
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
  }
  function closeSheet() { sheetAction = null; sheet.hidden = true; progBox.hidden = !downloading; }
  sheetNo.addEventListener('click', closeSheet);
  sheetOk.addEventListener('click', () => {
    const a = sheetAction; closeSheet();
    try { if (a) a(); } catch (e) { console.error('regions-ui | action confirmée en échec', e); say('Action impossible : ' + (e instanceof Error ? e.message : String(e)), true); }
  });

  /**
   * Toucher sur « Télécharger » / « Reprendre » / « Mettre à jour » / « Remettre la carte ».
   * Au-delà de 50 Mo : feuille de confirmation d'abord (le téléchargement part sur le toucher de la feuille).
   * @param {RegionView} v
   */
  function askDownload(v) {
    if (downloading || !online()) return;
    if (v.toFetch > CONFIRM_BYTES) {
      askConfirm(`${fmtSize(v.toFetch)}. En 4G : 1 à 5 min, l'écran doit rester allumé. Continuer ?`, 'Télécharger', () => void runDownload(v));
    } else void runDownload(v);
  }

  // ---- téléchargement (appelé UNIQUEMENT depuis un gestionnaire de toucher ci-dessus) ----------------------------------
  /** @param {RegionView} v */
  async function runDownload(v) {
    if (downloading) return;
    const cat = ctx.getCatalog();
    if (!cat) return;
    downloading = true; abort = new AbortController(); say('');
    progBox.hidden = false; bar.value = 0; progLine.textContent = `${v.name} · préparation…`;
    /** @type {{t:number,loaded:number}[]} */ const samples = [];
    let doneBefore = 0; // octets des morceaux déjà terminés dans cette série
    const total = v.toFetch;
    renderList();
    /** @type {string|null} */ let failure = null;
    try {
      for (const id of v.toInstall) {
        const piece = cat.pieces.find((/** @type {any} */ p) => p.id === id);
        const have = (() => { const e = registry?.pieces?.[id]; return e && e.version === piece.version ? Math.min(piece.totalBytes, Number(e.bytes) || 0) : 0; })();
        const r = await store.installPiece(cat, id, {
          fromUserGesture: true, // gestionnaire de toucher : seul chemin vers un téléchargement
          signal: abort.signal,
          onProgress: (/** @type {{loaded:number}} */ p) => {
            const loaded = Math.max(0, doneBefore + p.loaded - have);
            const now = Date.now(); samples.push({ t: now, loaded }); while (samples.length > 2 && now - samples[0].t > 12_000) samples.shift();
            bar.max = Math.max(1, total); bar.value = Math.min(total, loaded);
            const eta = fmtEta(etaSeconds(samples, total));
            progLine.textContent = `${v.name} · ${fmtSize(loaded)} / ${fmtSize(total)}${eta ? ' · ' + eta : ''}`;
          },
        });
        if (!r.ok) { failure = r.error; break; }
        doneBefore += Math.max(0, piece.totalBytes - have);
        if (r.data?.persisted === true) console.info('regions-ui | stockage protégé accordé par le navigateur');
      }
    } catch (e) { console.error('regions-ui | téléchargement : erreur inattendue', e); failure = e instanceof Error ? e.message : String(e); }
    downloading = false; abort = null; progBox.hidden = true;
    if (failure === 'annulé') say('Téléchargement annulé. Ce qui est déjà vérifié est gardé : touche « Reprendre ».');
    else if (failure) { console.error('regions-ui | téléchargement échoué | region=%s reason=%s', v.id, failure); say('Téléchargement interrompu : ' + failure + ' Touche « Reprendre » pour continuer.', true); }
    else say(`${v.name} : installée.`);
    await refresh();
  }

  function cancel() {
    try { if (abort) { abort.abort(); progLine.textContent = 'Annulation…'; } } catch (e) { console.error('regions-ui | annulation impossible', e); }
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
    try {
      // Le premier relevé fixe la référence ; les suivants affichent le bandeau si le jeu de morceaux utilisables a changé.
      const sig = installedSignature(registry);
      if (baseSig === null) baseSig = sig;
      if (reloadBox) reloadBox.hidden = sig === baseSig;
    } catch (e) { console.error('regions-ui | bandeau de rechargement impossible', e); }
    renderList();
    await renderGauge();
  }

  function setGroup(/** @type {string} */ g) {
    group = g; say('');
    for (const [k, b] of Object.entries(tabs)) { b.setAttribute('aria-selected', k === g ? 'true' : 'false'); b.classList.toggle('on', k === g); }
    renderList();
  }
  tabs.metropole.addEventListener('click', () => setGroup('metropole'));
  tabs['outre-mer'].addEventListener('click', () => setGroup('outre-mer'));
  for (const ev of ['online', 'offline']) window.addEventListener(ev, () => { if (!panel.hidden) renderList(); });

  async function open() {
    try { if (ctx.onOpen) ctx.onOpen(); } catch (e) { console.error('regions-ui | onOpen', e); }
    panel.hidden = false; say('');
    // Rappel « écran d'accueil » : seulement hors mode appli installée.
    const standalone = (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches) || /** @type {any} */ (navigator).standalone === true;
    homeEl.hidden = standalone;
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

  if (reloadGo) reloadGo.addEventListener('click', () => {
    try { if (ctx.onReload) ctx.onReload(); else location.reload(); } catch (e) { console.error('regions-ui | rechargement impossible', e); say('Rechargement impossible : ferme puis rouvre Méridien.', true); }
  });
  $('btn-regions').addEventListener('click', () => { if (panel.hidden) void open(); else close(); });
  $('regions-close').addEventListener('click', close);
  return { open, close, isOpen: () => !panel.hidden };
}
