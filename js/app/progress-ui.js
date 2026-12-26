// @ts-check
/**
 * progress-ui.js — badge « Niv. N », panneau Profil, écran de révélation et bandeaux d'XP (étapes 9 et 10 de la spec
 * docs/SPEC_NIVEAUX_MAITRISE.md). C'est aussi le « contrôleur » du rejeu : il décide QUAND recalculer (après import,
 * sortie en direct, correction de mode, réimport, recalcul de configuration, lancement) et compare le résultat à
 * l'état précédent pour annoncer un gain. Le calcul et la base passent par progress-service.js (jamais d'accès direct).
 *
 * Présentateur (nouvelle interface, lot L1) : `presenter(p)` reçoit le résumé du profil au lieu qu'il soit dessiné ; le détail (niveau et
 * XP, temps forts, bonus, villes) se construit dans un hôte fourni, par `remplir(nom, hote)`. `nomDepartement(fn)` donne les noms.
 *
 * Tout texte affiché passe par `textContent`. Aucune exception ne sort de ce module : erreurs loguées, message affiché.
 */
import { thresholds, levelFromXp } from '../core/progress.js';
import { haloTier, displayRadiusM, hintRange, flairRangeM } from '../core/halo.js';
import { fmtDistance as fmtDist } from '../core/compass.js';
import { fmtInt, fmtKm, fmtHa, fmtDay, fmtPct, MONTHS_FR, XP_SOURCE_LABELS, DEPT_NAMES, scopeOfText } from './format.js';
import { showToast, reducedMotion } from './toast.js';
import { setupProfileSheet } from './profile-sheet.js';

/**
 * @typedef {Object} ProgressUiCtx
 * @property {any} cfg
 * @property {any} map
 * @property {{compute:(o?:any)=>Promise<any>, readCache:()=>Promise<any>}} service
 * @property {()=>any} getModel                   ZonesModel ou null
 * @property {()=>any} getStore
 * @property {()=>string|null} busyReason          raison pour différer un calcul (import / direct en cours), sinon null
 * @property {()=>void} [onOpen]
 * @property {(result:any)=>void} [onResult]       appelé à chaque nouveau résultat (vues dérivées)
 * @property {()=>({explored:number}|null)} [getMasterySummary]  compteur « villes maîtrisées X / Y » courant
 * @property {()=>(any|null)} [getSouvenirSummary]  synthèse des souvenirs (souvenir-state.js) : AFFICHAGE seulement, jamais dans l'XP
 * @property {()=>void} [openSouvenirs]             ouvre l'écran Souvenirs
 * @property {()=>({dept:string,mastered:number,masterable:number}[])} [getMasteryByDept]  compteurs « maîtrisées X / Y » par département (feuille « Villes maîtrisées »)
 * @property {()=>void} [openZones]                 ouvre la vue Zones (bouton « Voir dans Zones » de la feuille « Villes maîtrisées »)
 * @property {()=>({on:boolean, cells:number, loading:boolean, error:string, hasStore:boolean}|null)} [getExplorerView]  état de la vue d'explorateur (halo)
 * @property {(on:boolean)=>Promise<{ok:boolean,error:string|null}>} [setExplorerView]  interrupteur « Vue d'explorateur » (AFFICHAGE seulement)
 */

/**
 * Résumé du profil donné au présentateur. `niveau` null : rien à montrer (voir `vide`).
 * @typedef {Object} ResumeProfil
 * @property {string} statut         « Mise à jour… », erreur ou note ; '' sinon
 * @property {boolean} erreur
 * @property {string} vide
 * @property {{niveau:number, xp:number, progres:number, prochainXp:number|null, max:boolean}|null} niveau  progres : 0..1
 * @property {{maitrisees:number, total:number|null}|null} villes
 * @property {number} lieux
 * @property {{nombre:number, dernier:string}|null} tempsForts
 * @property {string} titre          titre du joueur ; '' s'il n'y en a pas
 * @property {string} souvenirs      ligne des souvenirs ; '' sans le module
 * @property {(()=>void)|null} rejouer
 */
/** @typedef {{profil?:(r:ResumeProfil)=>void}} PresentateurProfil */

/** Activité -> locution de distance (« 340 km à vélo ») et nom court. */
const ACT_PHRASE = /** @type {Record<string,string>} */ ({ marche: 'à pied', course: 'en courant', velo: 'à vélo', randonnee: 'en randonnée', ski: 'de ski' });
const ACT_NAME = /** @type {Record<string,string>} */ ({ marche: 'marche', course: 'course', velo: 'vélo', randonnee: 'randonnée', ski: 'ski' });
/** Nombre à une décimale, virgule française. */
/** Pas de la frise par mois : mois visibles à l'ouverture et ajoutés par « Mois précédents ». */
const MONTHS_STEP = 3;
const fmt1 = (/** @type {number} */ n) => (Math.round(n * 10) / 10).toFixed(1).replace('.', ',');

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
/** Crée un élément avec classe et texte. */
function el(/** @type {string} */ tag, /** @type {string} */ cls, /** @type {string} */ text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * Prises données à la nouvelle interface (parmi les fonctions rendues par setupProgressUi).
 * @typedef {Object} ProgressPresentation
 * @property {(p:PresentateurProfil|null)=>{ok:boolean,error:string|null,data:null}} presenter  branche (ou retire, null) la nouvelle interface
 * @property {(nom:string, hote:HTMLElement|null)=>{ok:boolean,error:string|null,data:null}} remplir  détail 'niveau', 'temps', 'bonus' ou 'villes'
 * @property {(fn:((code:string)=>(string|null|undefined))|null)=>void} nomDepartement
 */

/**
 * Branche le niveau, le profil, la révélation et le rejeu.
 * @param {ProgressUiCtx} ctx
 */
export function setupProgressUi(ctx) {
  const cfg = ctx.cfg;
  const panel = $('profile-panel'), badge = $('level-badge'), reveal = $('reveal');
  /** @type {any} dernier résultat (allégé) */
  let result = null;
  let updating = false, opened = false, lastError = '';
  /** Baseline pour l'annonce : résultat AVANT la série de modifications en cours. */
  let baseline = /** @type {any} */ (null), hasBaseline = false;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  let wantReport = false;
  let filter = /** @type {'levels'|'cities'|'all'} */ ('levels');
  let note = '';
  /** Nombre de mois affichés dans la frise de la feuille « Temps forts » (3 au départ, +3 à chaque « Mois précédents »). */
  let monthsShown = MONTHS_STEP;
  /** Constructeur de la feuille actuellement ouverte (Temps forts, Bonus, Niveau et XP, Villes) : sert à la redessiner quand le résultat change. */
  /** @type {((host:HTMLElement)=>void)|null} */
  let sheetBuild = null;
  /** Présentateur de la nouvelle interface ; null : ce module dessine. @type {PresentateurProfil|null} */
  let presentateur = null;
  /** Détail affiché dans un hôte du présentateur. @type {{hote:HTMLElement, build:(h:HTMLElement)=>void}|null} */
  let externe = null;
  /** Nom d'un département d'après son code ; null : la table d'Île-de-France. @type {((code:string)=>(string|null|undefined))|null} */
  let nomDept = null;
  /** @param {string} code */
  function departement(code) {
    try { const n = nomDept?.(code); if (n) return n; } catch (e) { console.error('progress-ui | nom de département illisible | code=%s', code, e); }
    return DEPT_NAMES[/** @type {keyof typeof DEPT_NAMES} */ (code)] ?? 'Département';
  }
  /** (Re)construit le détail dans l'hôte du présentateur ; ne lève jamais. @returns {{ok:boolean, error:string|null, data:null}} */
  function remplirExterne() {
    if (!externe) return { ok: true, error: null, data: null };
    try {
      externe.hote.replaceChildren(); externe.build(externe.hote);
      return { ok: true, error: null, data: null };
    } catch (e) {
      console.error('progress-ui | détail non construit', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
    }
  }
  /** Redessine le détail là où il est : hôte du présentateur, sinon feuille du Profil. @param {HTMLElement} host @param {(h:HTMLElement)=>void} build */
  function redessiner(host, build) {
    if (externe && externe.hote === host) remplirExterne(); else if (sheet) sheet.refresh(build);
  }
  /** Une seule fonction pour ouvrir une feuille quelconque (le mécanisme de P3-1 est réutilisé tel quel). @param {string} title @param {(host:HTMLElement)=>void} build */
  function openSheet(title, build) {
    try { if (!sheet) return; sheetBuild = build; sheet.open(title, build); } catch (e) { console.error('progress-ui | ouverture de la feuille', e); }
  }
  /** Ligne-bouton de la page (cible 56 px) qui ouvre une feuille. @param {string} id @param {string} head @param {string} sub @param {()=>void} onClick */
  function rowLink(id, head, sub, onClick) {
    const b = el('button', 'btn row-link', ''); b.type = 'button'; b.id = id;
    b.append(el('strong', '', head), el('span', '', sub));
    b.addEventListener('click', onClick);
    return b;
  }

  /** Feuille basse du Profil (P3-1). Éléments absents (page incomplète) : on le logue et la ligne « Temps forts » n'est pas proposée. */
  const sheet = (() => {
    try {
      const g = (/** @type {string} */ id) => { const x = document.getElementById(id); if (!x) throw new Error('élément absent : ' + id); return x; };
      return setupProfileSheet({ root: g('profile-sheet'), back: g('profile-sheet-back'), grip: g('profile-sheet-grip'), title: g('profile-sheet-title'), body: g('profile-sheet-body'), closeBtn: g('profile-sheet-close') }, { onClose: () => { sheetBuild = null; } });
    } catch (e) { console.error('progress-ui | feuille du profil indisponible', e); return null; }
  })();

  /** @param {string} z indice */
  const zoneName = (/** @type {number|null|undefined} */ z) => {
    const m = ctx.getModel();
    return z === null || z === undefined ? '' : (m && m.zones[z] ? m.zones[z].name : `zone ${z}`);
  };

  /** Index id -> perSortie du résultat courant. */
  function sortieMap(/** @type {any} */ r) { return new Map(r.perSortie.map((/** @type {any} */ p) => [p.id, p])); }

  /** Phrase « Niveau 7 atteint le … grâce à ta sortie de 18 km vers Montreuil (+1 240 XP, 3 lieux) ». */
  function levelSentence(/** @type {any} */ e, /** @type {Map<string, any>} */ sm) {
    const p = sm.get(e.sortieId);
    let t = `Niveau ${e.level} atteint le ${fmtDay(e.date)}`;
    if (!p) return t;
    t += ` grâce à ta sortie de ${fmtKm(p.humanKm * 1000)}`;
    if (p.topZone !== null && p.topZone !== undefined) t += ` vers ${zoneName(p.topZone)}`;
    const bits = [`+${fmtInt(p.xp)} XP`];
    if (p.poiCount > 0) bits.push(`${p.poiCount} lieu${p.poiCount > 1 ? 'x' : ''}`);
    return t + ` (${bits.join(', ')})`;
  }

  /** Texte d'un événement de la frise. */
  function eventText(/** @type {any} */ e, /** @type {Map<string, any>} */ sm) {
    switch (e.type) {
      case 'level': return levelSentence(e, sm);
      case 'zone': return `Première visite de ${zoneName(e.zone)} (${fmtDay(e.date)})`;
      case 'mastery': return `${zoneName(e.zone)} maîtrisée le ${fmtDay(e.date)} (+${fmtInt(e.bonus)} XP)`;
      case 'record': {
        const d = fmtDay(e.date);
        if (e.kind === 'discovery') return `Record de découverte : ${fmtHa((e.value * cfg.grid.cellM * cfg.grid.cellM) / 10000)} de terrain neuf en une sortie (${d})`;
        if (e.kind === 'zones') return `Record : ${e.value} commune${e.value > 1 ? 's' : ''} nouvelle${e.value > 1 ? 's' : ''} en une sortie (${d})`;
        return `Record : sortie à pied / vélo de ${fmtKm(e.value * 1000)} (${d})`;
      }
      default: return '';
    }
  }

  // ------------------------------------------------------------------ badge
  function renderBadge() {
    try {
      if (!result) { badge.hidden = true; return; }
      const lv = result.level;
      badge.hidden = false;
      $('level-badge-num').textContent = String(lv.level); // chiffre affiché (serif) ; le texte « Niv. N » reste pour les lecteurs d'écran
      $('level-badge-text').textContent = `Niv. ${lv.level}`;
      /** @type {HTMLElement} */ ($('level-badge-bar').firstElementChild).style.width = (lv.isMax ? 100 : Math.max(2, lv.progress * 100)).toFixed(1) + '%';
      badge.setAttribute('aria-label', `Niveau ${lv.level}, ouvrir mon profil`);
      badge.classList.toggle('updating', updating);
    } catch (e) { console.error('progress-ui | badge impossible', e); }
  }

  // ------------------------------------------------------------------ profil
  /** Résumé du profil (sans DOM). @returns {ResumeProfil} */
  function decrireProfil() {
    const statut = updating ? 'Mise à jour…' : (lastError ? 'Calcul impossible : ' + lastError : note);
    const d = /** @type {ResumeProfil} */ ({ statut, erreur: !!lastError, vide: '', niveau: null, villes: null, lieux: 0, tempsForts: null, titre: '', souvenirs: '', rejouer: null });
    if (!result) { d.vide = updating ? 'Calcul de ta progression…' : (lastError ? '' : 'Pas encore de progression à afficher.'); return d; }
    const r = result, lv = r.level;
    const ms = ctx.getMasterySummary ? ctx.getMasterySummary() : null;
    d.niveau = { niveau: lv.level, xp: r.totalXp, progres: lv.isMax ? 1 : lv.progress, prochainXp: lv.isMax ? null : lv.nextXp, max: lv.isMax };
    d.villes = { maitrisees: ms ? ms.mastered : r.masteredZones.length, total: ms ? ms.masterable : null };
    d.lieux = r.discoveredPoiCount ?? 0;
    if (r.events.length > 0 || lv.level > 1 || r.perSortie.length > 0) {
      d.tempsForts = { nombre: r.events.length, dernier: r.events.length ? eventText(r.events[r.events.length - 1], sortieMapCached()) : '' };
    }
    d.titre = r.titles && r.titles.hasData ? r.titles.label : '';
    d.souvenirs = ligneSouvenirs();
    if (lv.level > 1 || r.perSortie.length > 0) d.rejouer = () => showReveal({ replay: true });
    return d;
  }

  /** Ligne des souvenirs (compteur à part) ; '' si le module est absent. */
  function ligneSouvenirs() {
    const sv = ctx.getSouvenirSummary ? ctx.getSouvenirSummary() : null;
    if (!sv) return '';
    return sv.points > 0
      ? `Souvenirs : ${fmtInt(sv.points)} point${sv.points > 1 ? 's' : ''} · ${fmtInt(sv.communes)} commune${sv.communes > 1 ? 's' : ''} · +${fmtPct(sv.pctTotal)} ${scopeOfText(ctx.getModel ? ctx.getModel() : null)}` + (sv.outside > 0 ? ` · ${fmtInt(sv.outside)} hors carte` : '')
      : 'Souvenirs : aucun pour l\'instant';
  }

  /** Fiche de synthèse + frise. */
  function renderPanel() {
    try {
      if (presentateur) {
        try { presentateur.profil?.(decrireProfil()); } catch (e) { console.error('progress-ui | présentateur en échec', e); }
        remplirExterne();
        return;
      }
      const status = $('profile-status');
      status.textContent = updating ? 'Mise à jour…' : (lastError ? 'Calcul impossible : ' + lastError : note);
      status.className = lastError ? 'err' : 'note';
      status.hidden = !status.textContent;
      const body = $('profile-body');
      if (!result) { body.replaceChildren(el('p', '', updating ? 'Calcul de ta progression…' : (lastError ? '' : 'Pas encore de progression à afficher.'))); return; }
      const r = result, lv = r.level;
      const frag = document.createDocumentFragment();

      // En-tête : grand chiffre en serif, barre vermillon, XP courant et prochain seuil (planche « Profil »).
      // P3-3 : le bloc niveau (chiffre compact, barre, XP) est UN seul bouton « Niveau et XP » (id conservé) quand la feuille existe.
      const lvBox = el(sheet ? 'button' : 'div', 'lv-box');
      if (sheet) { const lb = /** @type {HTMLButtonElement} */ (lvBox); lb.type = 'button'; lb.id = 'btn-niveau-xp'; lb.setAttribute('aria-label', `Niveau ${lv.level}, ${fmtInt(r.totalXp)} XP : ouvrir le détail`); lb.addEventListener('click', () => openSheet('Niveau et XP', renderSheetNiveau)); }
      const hero = el('div', 'lv-hero');
      hero.append(el('div', 'lv-big', String(lv.level)), el('div', 'lv-label', 'NIVEAU'));
      lvBox.appendChild(hero);
      if (lv.isMax) lvBox.appendChild(el('div', 'lv-sub', `${fmtInt(r.totalXp)} XP : niveau maximal atteint.`));
      else {
        const bar = el('div', 'pbar big'); const i = el('i', ''); i.style.width = (lv.progress * 100).toFixed(1) + '%'; bar.appendChild(i); lvBox.appendChild(bar);
        const sub = el('div', 'lv-sub');
        sub.append(el('span', '', `${fmtInt(r.totalXp)} XP`), el('span', '', `Niveau ${lv.level + 1} à ${fmtInt(lv.nextXp)} XP`));
        lvBox.appendChild(sub);
      }
      frag.appendChild(lvBox);

      // Grille 2 × 2 de tuiles de progression (P3-3) : villes, lieux (affichage seul), temps forts, bonus actifs (titre sur une ligne tronquée).
      const ms = ctx.getMasterySummary ? ctx.getMasterySummary() : null;
      const tiles = el('div', 'stat-tiles');
      // La tuile « villes maîtrisées » ouvre la feuille du même nom (total + détail par département).
      const t1 = el(sheet ? 'button' : 'div', 'stat-tile gold'); if (sheet) { const b1 = /** @type {HTMLButtonElement} */ (t1); b1.type = 'button'; b1.id = 'btn-villes'; b1.addEventListener('click', () => openSheet('Communes maîtrisées', renderSheetVilles)); } t1.append(el('strong', '', String(ms ? ms.mastered : r.masteredZones.length)), el('span', '', ms ? `communes maîtrisées sur ${fmtInt(ms.masterable)}` : 'communes maîtrisées'));
      const t2 = el('div', 'stat-tile'); t2.append(el('strong', '', fmtInt(r.discoveredPoiCount ?? 0)), el('span', '', 'lieux découverts'));
      tiles.append(t1, t2);

      // Temps forts (P3-1) : une seule ligne ; la frise, le filtre et « Rejouer » sont dans la feuille, construits à l'ouverture.
      if (sheet && (r.events.length > 0 || lv.level > 1 || r.perSortie.length > 0)) {
        const tf = el('button', 'btn row-link', ''); tf.type = 'button'; tf.id = 'btn-temps-forts';
        const last = r.events.length ? eventText(r.events[r.events.length - 1], sortieMapCached()) : '';
        tf.append(el('strong', '', `Temps forts · ${fmtInt(r.events.length)}`), el('span', '', last ? `dernier : ${last}` : 'Rejouer ma progression'));
        tf.addEventListener('click', openTempsForts);
        tiles.appendChild(tf);
      }

      // Bonus actifs (P3-2/P3-3) : tuile ; le détail (titre, palier, bonus, interrupteur, règles) est dans la feuille « Bonus actifs ».
      if (sheet) {
        const tt = r.titles && r.titles.hasData ? r.titles.label : '';
        tiles.appendChild(rowLink('btn-bonus', 'Bonus actifs', tt ? `Ton titre : ${tt}` : 'Titre, série, vue d\'explorateur, repérage', () => openSheet('Bonus actifs', renderSheetBonus)));
      }
      frag.appendChild(tiles);

      // Souvenirs (photos, lieux déclarés) : compteur À PART, qui n'entre dans aucun calcul d'XP, de lieu ni de maîtrise.
      const line = ligneSouvenirs();
      if (line) {
        const sc = el('div', 'souv-tile');
        sc.appendChild(el('p', 'note', line));
        // Le bouton « Mes souvenirs » est la tuile #btn-souvenirs du pied de page (P3-3) : pas de doublon ici.
        frag.appendChild(sc);
      }

      body.replaceChildren(frag);
      if (sheet && sheet.isOpen() && sheetBuild) sheet.refresh(sheetBuild); // nouveau résultat pendant que la feuille est ouverte (celle qui est ouverte)
    } catch (e) { console.error('progress-ui | affichage du profil impossible', e); }
  }

  /** Ouvre la feuille « Temps forts » : la frise est construite ICI, pas dans la page. */
  function openTempsForts() {
    try { monthsShown = MONTHS_STEP; openSheet('Temps forts', renderSheetTempsForts); } catch (e) { console.error('progress-ui | ouverture des temps forts', e); }
  }

  /**
   * Contenu de la feuille « Temps forts » : historique + « Rejouer ma progression », filtre, frise par mois.
   * @param {HTMLElement} host corps de la feuille
   */
  function renderSheetTempsForts(host) {
    if (!result) return;
    const r = result, lv = r.level;
    // Carte « historique » + rejeu de la progression (uniquement s'il y a une progression à rejouer).
    if (lv.level > 1 || r.perSortie.length > 0) {
      const card = el('div', 'lv-card');
      if (lv.level > 1) card.appendChild(el('p', '', `Ton historique t'a fait gagner ${lv.level - 1} niveau${lv.level - 1 > 1 ? 'x' : ''}.`));
      const rb = el('button', 'btn primary', 'Rejouer ma progression'); rb.type = 'button'; rb.addEventListener('click', () => showReveal({ replay: true }));
      card.appendChild(rb); host.appendChild(card);
    }
    const sel = /** @type {HTMLSelectElement} */ (document.createElement('select'));
    sel.setAttribute('aria-label', 'Filtrer les temps forts');
    for (const [v, t] of [['levels', 'Niveaux'], ['cities', 'Communes'], ['all', 'Tout']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; sel.appendChild(o); }
    sel.value = filter;
    sel.addEventListener('change', () => { filter = /** @type {any} */ (sel.value); monthsShown = MONTHS_STEP; redessiner(host, renderSheetTempsForts); });
    host.appendChild(sel);
    host.appendChild(timeline(r, sortieMapCached(), host));
  }


  /**
   * Feuille « Bonus actifs » : titre, prochain palier, série, vue d'explorateur (avec son interrupteur), flair, règles.
   * Contenu repris tel quel de l'ancienne page (renderTitleBlock + renderBonusBlock).
   * @param {HTMLElement} host corps de la feuille
   */
  function renderSheetBonus(host) {
    if (!result) return;
    const frag = document.createDocumentFragment();
    renderTitleBlock(frag, result);
    renderBonusBlock(frag, result);
    // Le message de l'interrupteur (réglage non enregistré) est affiché ici : le statut de la page est masqué par la feuille.
    if (note) frag.appendChild(el('p', 'err', note));
    host.appendChild(frag);
  }

  /**
   * Feuille « Niveau et XP » : origine de l'XP, prochains niveaux, records (les trois blocs repliés d'avant, ici dépliés).
   * @param {HTMLElement} host corps de la feuille
   */
  function renderSheetNiveau(host) {
    if (!result) return;
    const r = result, lv = r.level, sm = sortieMapCached();
    const ms = ctx.getMasterySummary ? ctx.getMasterySummary() : null;
    host.appendChild(el('div', 'kicker', `D'où vient ton XP (total ${fmtInt(r.totalXp)})`));
    const dl = el('dl', 'counts');
    for (const k of /** @type {const} */ (['cells', 'effort', 'poi', 'zone', 'mastery'])) { dl.append(el('dt', '', XP_SOURCE_LABELS[k]), el('dd', '', fmtInt(r.bySource[k]))); }
    // Bonus des récompenses d'itinéraire : ajouté au total à part des sorties, donc dit à part.
    if (r.recompenses) dl.append(el('dt', '', 'Récompenses d\'itinéraire'), el('dd', '', fmtInt(r.recompenses.xp)));
    host.appendChild(dl);
    // Rappel chiffré des villes maîtrisées (même information que la pastille or, sous forme de phrase).
    host.appendChild(el('p', 'note', ms ? `Communes maîtrisées : ${ms.mastered} / ${ms.masterable}` : `Communes maîtrisées : ${r.masteredZones.length}`));
    if (!lv.isMax) {
      host.appendChild(el('div', 'kicker', 'Prochains niveaux'));
      const T = thresholds(cfg);
      const ul = el('ul', 'thr');
      for (let n = lv.level + 1; n <= Math.min(lv.level + 3, T.length); n++) ul.appendChild(el('li', '', `Niveau ${n} : ${fmtInt(T[n - 1])} XP (encore ${fmtInt(T[n - 1] - r.totalXp)})`));
      host.appendChild(ul);
    }
    const rec = r.records;
    const recs = [];
    if (rec.bestDiscovery) recs.push(`Plus grosse découverte : ${fmtHa(rec.bestDiscovery.hectares)} en une sortie (${fmtDay(sm.get(rec.bestDiscovery.sortieId)?.date)})`);
    if (rec.mostZones) recs.push(`Le plus de communes nouvelles en une sortie : ${rec.mostZones.count} (${fmtDay(sm.get(rec.mostZones.sortieId)?.date)})`);
    if (rec.longestHuman) recs.push(`Plus longue sortie à pied / vélo : ${fmtKm(rec.longestHuman.km * 1000)} (${fmtDay(sm.get(rec.longestHuman.sortieId)?.date)})`);
    if (rec.bestDay) recs.push(`Meilleure journée : +${fmtInt(rec.bestDay.xp)} XP${rec.bestDay.day ? ' le ' + fmtDay(rec.bestDay.day) : ''}`);
    if (recs.length) { host.appendChild(el('div', 'kicker', 'Records')); const u = el('ul', 'thr'); for (const t of recs) u.appendChild(el('li', '', t)); host.appendChild(u); }
  }

  /**
   * Feuille « Villes maîtrisées » : total, détail par département (core/mastery.js via mastery-view), bouton « Voir dans Zones ».
   * @param {HTMLElement} host corps de la feuille
   */
  function renderSheetVilles(host) {
    if (!result) return;
    const ms = ctx.getMasterySummary ? ctx.getMasterySummary() : null;
    host.appendChild(el('p', '', ms ? `${ms.mastered} communes maîtrisées sur ${fmtInt(ms.masterable)}` : `${result.masteredZones.length} communes maîtrisées`));
    const depts = ctx.getMasteryByDept ? ctx.getMasteryByDept() : [];
    if (depts.length) {
      host.appendChild(el('div', 'kicker', 'Par département'));
      const dl = el('dl', 'counts');
      for (const d of depts) dl.append(el('dt', '', `${departement(d.dept)} (${d.dept})`), el('dd', '', `${d.mastered} / ${d.masterable}`));
      host.appendChild(dl);
    }
    if (ctx.openZones) {
      const zb = el('button', 'btn primary', 'Voir dans Zones'); zb.type = 'button'; zb.id = 'btn-villes-zones';
      // Nouvelle interface : il n'y a plus d'écran « Zones », le bouton mène à la liste des communes.
      if (presentateur) zb.textContent = 'Voir les communes';
      zb.addEventListener('click', () => { try { ctx.openZones?.(); } catch (e) { console.error('progress-ui | ouverture de Zones', e); } });
      host.appendChild(zb);
    }
  }

  /** Texte « Encore 340 km à vélo pour devenir Grand rouleur » (ski : en heures). @param {any} m nextMilestone */
  function milestoneText(m) {
    const amount = m.unit === 'h' ? `${fmt1(m.remaining)} h de ski` : `${fmtInt(Math.ceil(m.remaining))} km ${ACT_PHRASE[m.activity] ?? ''}`.trim();
    return m.viaPrincipal ? `Encore ${amount} pour devenir ${m.rankName}` : `Encore ${amount} pour atteindre le rang ${m.rankName}`;
  }

  /** Titre principal (serif), pastilles, répartition du temps et prochain palier. @param {DocumentFragment} frag @param {any} r */
  function renderTitleBlock(frag, r) {
    const t = r.titles;
    if (!t) return;
    const box = el('div', 'title-block');
    if (!t.hasData) {
      box.appendChild(el('p', 'note', 'Titre : pas encore assez de sorties chronométrées à pied ou à vélo pour en calculer un.'));
      frag.appendChild(box); return;
    }
    box.appendChild(el('div', 'kicker', 'Ton titre'));
    box.appendChild(el('div', 'title-label', t.label));
    const pills = el('div', 'title-pills');
    if (t.regular) pills.appendChild(el('span', 'pill', cfg.titles.names.regular));
    if (pills.childElementCount) box.appendChild(pills);
    // Répartition du TEMPS humain par activité (c'est elle qui décide du titre).
    const shares = Object.entries(t.byActivity).map(([k, v]) => [k, /** @type {any} */ (v).share]).filter(([, s]) => /** @type {number} */ (s) >= 0.01).sort((a, b) => /** @type {number} */ (b[1]) - /** @type {number} */ (a[1]));
    if (shares.length) box.appendChild(el('p', 'note', 'Ton temps : ' + shares.slice(0, 4).map(([k, s]) => `${Math.round(/** @type {number} */ (s) * 100)} % ${ACT_NAME[/** @type {string} */ (k)]}`).join(' · ') + (t.principal === 'polyvalent' ? ` : aucune activité n'atteint ${Math.round(cfg.titles.principalShare * 100)} % de ton temps.` : '')));
    const ms = t.nextMilestone;
    if (ms) {
      const nm = el('div', 'next-ms');
      nm.appendChild(el('p', '', milestoneText(ms)));
      const steps = cfg.titles.ranks[ms.activity].steps;
      let prev = 0; for (const s of steps) { if (s.min >= ms.target) break; prev = s.min; }
      const value = ms.target - ms.remaining;
      const bar = el('div', 'pbar'); const i = el('i', ''); i.style.width = Math.min(100, Math.max(2, ((value - prev) / (ms.target - prev)) * 100)).toFixed(1) + '%'; bar.appendChild(i);
      nm.appendChild(bar);
      box.appendChild(nm);
    } else if (t.principal && t.principal !== 'polyvalent') box.appendChild(el('p', 'note', 'Dernier rang de cette activité atteint.'));
    frag.appendChild(box);
  }

  /** Bonus actifs : série hebdomadaire (XP) et vue d'explorateur (affichage). @param {DocumentFragment} frag @param {any} r */
  function renderBonusBlock(frag, r) {
    const sc = cfg.streak, tiers = cfg.explorerView.tiers;
    const streakOn = sc.maxBonusPct > 0 && sc.bonusPerWeekPct > 0;
    const hintTiers = cfg.explorerView.hintTiers;
    if (!streakOn && tiers.length === 0 && hintTiers.length === 0) return;
    const box = el('div', 'bonus-box');
    box.appendChild(el('div', 'kicker', 'Bonus actifs'));
    if (streakOn) {
      const s = r.titles ? r.titles.streak : null;
      const row = el('div', 'bonus-row');
      row.appendChild(el('strong', '', 'Série hebdomadaire'));
      let line;
      if (!s) line = 'Pas encore de date de référence pour calculer la série.';
      else if (s.bonusPct > 0) line = `${s.length} semaine${s.length > 1 ? 's' : ''} de suite : +${s.bonusPct} % d'XP cette semaine, jusqu'à dimanche (plafond +${sc.maxBonusPct} %).`;
      else if (s.length > 0) line = `Série lancée (${s.length} semaine). Le bonus de +${sc.bonusPerWeekPct} % démarre la semaine prochaine si tu ressors ${sc.activeMinSorties} fois.`;
      else line = `Pas de série en cours : ${sc.activeMinSorties} sorties à pied ou à vélo de ${sc.activeMinMinutes} min ou plus dans la même semaine la lancent${s.needThisWeek > 0 && s.currentCount > 0 ? ` (il t'en manque ${s.needThisWeek} cette semaine)` : ''}.`;
      row.appendChild(el('p', '', line));
      if (s && s.best > 1) row.appendChild(el('p', 'note', `Record de série : ${s.best} semaines.`));
      box.appendChild(row);
    }
    if (tiers.length) {
      const lv = r.level.level, tier = haloTier(lv, cfg);
      const ev = ctx.getExplorerView ? ctx.getExplorerView() : null;
      const row = el('div', 'bonus-row');
      row.appendChild(el('strong', '', 'Vue d\'explorateur'));
      let line;
      if (tier.pct > 0) line = `+${tier.pct} % de rayon affiché (niveau ${tier.level})` + (tier.next ? ` — prochain palier au niveau ${tier.next.level} (+${tier.next.pct} %).` : ' — palier maximal.');
      else if (tier.next) line = `Premier palier au niveau ${tier.next.level} (+${tier.next.pct} %).`;
      else line = '';
      if (line) row.appendChild(el('p', '', line));
      if (tier.pct > 0) {
        row.appendChild(el('p', 'note', `Rayon affiché : ${(displayRadiusM(lv, cfg)).toFixed(1).replace('.', ',')} m au lieu de ${cfg.discovery.radiusM} m. Une bande en plus apparaît autour de tes traces à pied et à vélo, en brouillard léger. Elle est seulement visible : elle ne compte ni dans les %, ni dans l'XP, ni dans les lieux, ni dans la maîtrise, et jamais pour un trajet en véhicule.`));
        if (ev && ctx.setExplorerView) {
          const lab = el('label', 'check'); const cb = /** @type {HTMLInputElement} */ (document.createElement('input')); cb.type = 'checkbox'; cb.id = 'explorer-view-switch'; cb.checked = ev.on; cb.disabled = !ev.hasStore;
          lab.append(cb, document.createTextNode(' Afficher la vue d\'explorateur'));
          cb.addEventListener('change', () => { void (async () => { try { const w = await ctx.setExplorerView?.(cb.checked); if (w && !w.ok) { note = 'Réglage non enregistré : ' + w.error; renderPanel(); } } catch (e) { console.error('progress-ui | interrupteur de la vue d\'explorateur', e); } })(); });
          row.appendChild(lab);
          const st = ev.loading ? 'Calcul de la bande en plus…' : ev.error ? 'Vue d\'explorateur indisponible : la carte reste en rendu normal.' : !ev.on ? 'Éteinte : la carte est rendue comme avant.' : '';
          if (st) row.appendChild(el('p', ev.error ? 'err' : 'note', st));
        }
      }
      box.appendChild(row);
    }
    // Bonus de repérage : portée des « ? » (et flair au dernier palier) selon le niveau. Légende courte, valeurs lues dans la config.
    if (hintTiers.length) {
      const lv = r.level.level, hr = hintRange(lv, cfg), ev = cfg.explorerView, flair = flairRangeM(lv, cfg);
      const row = el('div', 'bonus-row');
      row.appendChild(el('strong', '', 'Flair de repérage'));
      row.appendChild(el('p', '', `Les « ? » apparaissent jusqu'à ${hr.hintM} m de tes traces` + (hr.level ? ` (niveau ${hr.level})` : '') + (hr.next ? ` — prochain palier au niveau ${hr.next.level} : ${hr.next.hintM} m.` : ' — palier maximal.')));
      if (flair > 0) row.appendChild(el('p', '', `« Où explorer ? » signale aussi le lieu inconnu le plus proche, jusqu'à ${fmtDist(flair)} (sans le nommer).`));
      else if (ev.flairM > 0) row.appendChild(el('p', 'note', `Au niveau ${ev.flairLevel} : « Où explorer ? » signalera le lieu inconnu le plus proche, jusqu'à ${fmtDist(ev.flairM)}.`));
      row.appendChild(el('p', 'note', `Paliers : ${[`base ${cfg.ui.poiHintRadiusM} m`, ...hintTiers.map((x) => `niveau ${x.level} ${x.hintM} m`)].join(' · ')}. Repérage seulement : ni % ni XP ; un lieu ne compte qu'à moins de ${cfg.zones.poiRadiusM} m.`));
      box.appendChild(row);
    }
    // Règles, repliées.
    const d = el('details', 'opts'); d.appendChild(el('summary', '', 'Règles des titres et des bonus'));
    const ul = el('ul', 'thr');
    const T = cfg.titles;
    ul.appendChild(el('li', '', `Titre : l'activité qui occupe au moins ${Math.round(T.principalShare * 100)} % de ton temps à pied ou à vélo ; sinon « ${T.names.polyvalent} ».`));
    ul.appendChild(el('li', '', `Activité d'une sortie : le type importé ; sinon la vitesse (moins de ${T.walkMaxKmh} km/h marche, moins de ${T.runMaxKmh} km/h course, au-delà vélo). Une marche d'au moins ${T.hikeMinKm} km hors Paris et petite couronne est une randonnée.`));
    for (const [k, v] of Object.entries(T.ranks)) ul.appendChild(el('li', '', `${ACT_NAME[k][0].toUpperCase() + ACT_NAME[k].slice(1)} : ` + /** @type {any} */ (v).steps.map((/** @type {any} */ s) => `${s.name} ${fmtInt(s.min)} ${/** @type {any} */ (v).unit}`).join(' · ')));
    ul.appendChild(el('li', '', `« ${T.names.explorer} » : au moins ${Math.round(T.noveltyHigh * 100)} % de terrain neuf sur ${T.noveltyWindowDays} jours ; « ${T.names.faithful} » : ${Math.round(T.noveltyLow * 100)} % ou moins.`));
    if (streakOn) ul.appendChild(el('li', '', `Série : une semaine (lundi à dimanche) est active avec ${sc.activeMinSorties} sorties d'au moins ${sc.activeMinMinutes} min. +${sc.bonusPerWeekPct} % d'XP par semaine active de suite, jusqu'à +${sc.maxBonusPct} %. « ${T.names.regular} » : ${sc.regularMinWeeks} semaines actives sur ${sc.regularWindowWeeks}.`));
    if (tiers.length) ul.appendChild(el('li', '', `Vue d'explorateur : ${tiers.map((x) => `niveau ${x.level} +${x.pct} %`).join(', ')} de rayon affiché. Affichage seulement.`));
    d.appendChild(ul); box.appendChild(d);
    frag.appendChild(box);
  }

  /** @type {{r:any, m:Map<string,any>}|null} */
  let smCache = null;
  function sortieMapCached() { if (!smCache || smCache.r !== result) smCache = { r: result, m: sortieMap(result) }; return smCache.m; }

  /** Frise groupée par année / mois (récent d'abord), filtrée, limitée aux `monthsShown` mois les plus récents. */
  function timeline(/** @type {any} */ r, /** @type {Map<string, any>} */ sm, /** @type {HTMLElement} */ host) {
    const wrap = el('div', 'frise');
    const evs = r.events.filter((/** @type {any} */ e) => filter === 'all' || (filter === 'levels' ? e.type === 'level' : (e.type === 'zone' || e.type === 'mastery')));
    if (evs.length === 0) { wrap.appendChild(el('p', 'note', 'Rien à afficher pour ce filtre.')); return wrap; }
    /** @type {Map<string, any[]>} */
    const groups = new Map();
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i];
      const k = e.date ? e.date.slice(0, 7) : 'inconnue';
      const a = groups.get(k); if (a) a.push(e); else groups.set(k, [e]);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === 'inconnue' ? 1 : b === 'inconnue' ? -1 : a < b ? 1 : -1));
    // Par mois, à la demande : seuls les `monthsShown` mois les plus récents sont construits (même ordre et même contenu qu'avant).
    for (const k of keys.slice(0, monthsShown)) {
      const title = k === 'inconnue' ? 'Date inconnue' : `${MONTHS_FR[Number(k.slice(5)) - 1]} ${k.slice(0, 4)}`;
      wrap.appendChild(el('h4', 'fr-month', title));
      const ul = el('ul', 'fr-list');
      for (const e of /** @type {any[]} */ (groups.get(k))) {
        const li = document.createElement('li');
        const b = el('button', 'fr-item ' + e.type, eventText(e, sm)); b.type = 'button';
        b.addEventListener('click', () => void fitSortie(e.sortieId));
        li.appendChild(b); ul.appendChild(li);
      }
      wrap.appendChild(ul);
    }
    if (keys.length > monthsShown) {
      const more = el('button', 'btn fr-more', 'Mois précédents'); more.type = 'button';
      more.addEventListener('click', () => { monthsShown += MONTHS_STEP; redessiner(host, renderSheetTempsForts); });
      wrap.appendChild(more);
    }
    return wrap;
  }

  /** Recadre la carte sur une sortie (relue de la base : seule sa géométrie est utile). */
  async function fitSortie(/** @type {string} */ id) {
    try {
      const st = ctx.getStore();
      if (!st) return;
      const g = await st.getSortie(id);
      if (!g.ok || !g.data || !g.data.track) { showToast('Sortie introuvable.', { kind: 'info' }); return; }
      const t = g.data.track;
      let a = 1e9, b = 1e9, c = -1e9, d = -1e9;
      for (let i = 0; i < t.lat.length; i++) { const la = t.lat[i] / 1e6, lo = t.lon[i] / 1e6; if (la < a) a = la; if (la > c) c = la; if (lo < b) b = lo; if (lo > d) d = lo; }
      if (a > c) return;
      closeReveal(); close();
      ctx.map.fitBounds([[b, a], [d, c]], { padding: 50, maxZoom: 16, duration: 600 });
    } catch (e) { console.error('progress-ui | recadrage sur la sortie impossible', e); }
  }

  function open() {
    try { if (ctx.onOpen) ctx.onOpen(); opened = true; panel.hidden = false; renderPanel(); } catch (e) { console.error('progress-ui | ouverture impossible', e); }
  }
  function close() { try { opened = false; panel.hidden = true; if (sheet) sheet.close(); } catch (e) { console.error('progress-ui | fermeture impossible', e); } }

  // ------------------------------------------------------------------ révélation
  /** @type {ReturnType<typeof setTimeout>|null} */
  let anim = null;
  let skipFn = /** @type {(()=>void)|null} */ (null);

  /** Temps forts d'un historique (1re sortie, 1re ville maîtrisée, record, niveaux 10/20/30…). */
  function highlights(/** @type {any} */ r) {
    const sm = sortieMap(r);
    /** @type {{title:string, text:string, sortieId:string|null}[]} */
    const out = [];
    const first = r.perSortie.find((/** @type {any} */ p) => p.date) ?? r.perSortie[0];
    if (first) out.push({ title: 'Ta première sortie', text: `${fmtDay(first.date)} : ${fmtKm(first.humanKm * 1000)}, +${fmtInt(first.xp)} XP`, sortieId: first.id });
    const m = r.events.find((/** @type {any} */ e) => e.type === 'mastery');
    if (m) out.push({ title: 'Ta première commune maîtrisée', text: `${zoneName(m.zone)}, le ${fmtDay(m.date)}`, sortieId: m.sortieId });
    const b = r.records.bestDiscovery;
    if (b) out.push({ title: 'Ta plus grosse découverte', text: `${fmtHa(b.hectares)} de terrain neuf en une sortie (${fmtDay(sm.get(b.sortieId)?.date)})`, sortieId: b.sortieId });
    for (const e of r.events) if (e.type === 'level' && e.level % 10 === 0) out.push({ title: `Niveau ${e.level}`, text: levelSentence(e, sm), sortieId: e.sortieId });
    return out;
  }

  function stopAnim() { if (anim) { clearTimeout(anim); anim = null; } skipFn = null; }
  function closeReveal() { try { stopAnim(); reveal.hidden = true; } catch (e) { console.error('progress-ui | fermeture de la révélation', e); } }

  /**
   * Écran de révélation : compteur de 1 au niveau N (~3 s, touchable pour passer, immédiat si « réduire les animations »),
   * puis temps forts. `replay` : rejoue toute la frise (niveaux franchis et villes maîtrisées) pas à pas.
   * @param {{replay?:boolean}} [o]
   */
  function showReveal(o = {}) {
    try {
      if (!result) return;
      stopAnim();
      if (ctx.onOpen) ctx.onOpen();
      close();
      const r = result, N = r.level.level;
      const num = $('reveal-level'), list = $('reveal-list'), xpEl = $('reveal-xp');
      $('reveal-title').textContent = o.replay ? 'Ta progression, pas à pas' : 'Ton historique te donne le niveau';
      list.replaceChildren(); xpEl.textContent = '';
      reveal.hidden = false;
      const quick = reducedMotion();
      const finish = () => {
        num.textContent = String(N);
        xpEl.textContent = `${fmtInt(r.totalXp)} XP`;
        list.replaceChildren();
        for (const h of highlights(r)) {
          const li = document.createElement('li');
          const b = el('button', 'hl', ''); b.type = 'button';
          b.append(el('strong', '', h.title), el('span', '', h.text));
          if (h.sortieId) b.addEventListener('click', () => void fitSortie(/** @type {string} */ (h.sortieId)));
          li.appendChild(b); list.appendChild(li);
        }
        stopAnim();
      };
      if (!o.replay) {
        if (quick || N <= 1) { finish(); return; }
        num.textContent = '1';
        let n = 1;
        const step = Math.max(15, Math.round(3000 / N));
        skipFn = finish;
        const tick = () => { n++; num.textContent = String(n); if (n >= N) finish(); else anim = setTimeout(tick, step); };
        anim = setTimeout(tick, step);
        return;
      }
      // Rejeu de la frise : niveaux franchis et villes maîtrisées, dans l'ordre chronologique.
      const sm = sortieMap(r);
      const steps = r.events.filter((/** @type {any} */ e) => e.type === 'level' || e.type === 'mastery');
      num.textContent = '1';
      if (quick || steps.length === 0) {
        list.replaceChildren();
        for (const e of steps.slice(-60)) list.appendChild(el('li', 'step', eventText(e, sm)));
        num.textContent = String(N); xpEl.textContent = `${fmtInt(r.totalXp)} XP`; return;
      }
      const delay = Math.min(500, Math.max(30, Math.round(9000 / steps.length)));
      let i = 0;
      const render = (/** @type {any} */ e) => {
        if (e.type === 'level') num.textContent = String(e.level);
        const li = el('li', 'step ' + e.type, eventText(e, sm)); list.appendChild(li);
        while (list.children.length > 60) list.firstElementChild?.remove();
        list.scrollTop = list.scrollHeight;
      };
      skipFn = () => { while (i < steps.length) render(steps[i++]); num.textContent = String(N); xpEl.textContent = `${fmtInt(r.totalXp)} XP`; stopAnim(); };
      const tick = () => {
        if (i >= steps.length) { num.textContent = String(N); xpEl.textContent = `${fmtInt(r.totalXp)} XP`; stopAnim(); return; }
        render(steps[i++]); anim = setTimeout(tick, delay);
      };
      anim = setTimeout(tick, delay);
    } catch (e) { console.error('progress-ui | écran de révélation impossible', e); }
  }

  // ------------------------------------------------------------------ rejeu et annonce
  /** Annonce d'un changement : écran de révélation après gros import, sinon bandeau discret. */
  function announce(/** @type {any} */ prev, /** @type {any} */ cur) {
    try {
      const prevN = prev ? prev.perSortie.length : 0, added = cur.perSortie.length - prevN;
      // Passage de palier de TITRE (rang de l'activité principale) : annoncé par un bandeau, jamais au tout premier calcul.
      try {
        const a = prev && prev.titles && prev.titles.hasData ? prev.titles : null, c = cur.titles && cur.titles.hasData ? cur.titles : null;
        if (a && c && c.rank && c.principal !== 'polyvalent' && (!a.rank || a.principal !== c.principal || c.rank.index > a.rank.index)) showToast(`Nouveau titre : ${c.baseName} !`, { kind: 'level', ms: 6000 });
      } catch (e) { console.error('progress-ui | annonce du titre impossible', e); }
      const minReveal = cfg.xp.revealMinSorties ?? 20;
      if (added > 0 && (added >= minReveal || prevN === 0)) { showReveal(); return; }
      const dx = cur.totalXp - (prev ? prev.totalXp : 0);
      // Récompense d'itinéraire ouverte : le bonus s'annonce comme un gain, même sans nouvelle sortie.
      const bonus = (cur.recompenses?.xp ?? 0) - (prev?.recompenses?.xp ?? 0);
      const pl = prev ? prev.level.level : 1, cl = cur.level.level;
      if (dx > 0 && (added > 0 || (prev && bonus > 0))) {
        showToast(`+${fmtInt(dx)} XP`, { kind: 'xp' });
        if (cl > pl) showToast(`Niveau ${cl} !`, { kind: 'level', ms: 6000 });
      } else if (prev && Math.abs(dx) > 0.0005) {
        showToast(cl !== pl ? `Niveau recalculé : ${cl} (était ${pl})` : 'Progression recalculée.', { kind: 'info' });
      }
    } catch (e) { console.error('progress-ui | annonce impossible', e); }
  }

  /** Lance un calcul maintenant. @param {boolean} report annoncer le changement */
  async function run(report) {
    timer = null;
    const why = ctx.busyReason();
    if (why) { timer = setTimeout(() => void run(report), 1500); return; } // import / direct en cours : on attend sa fin
    if (!ctx.getModel() || !ctx.getStore()) return;
    const base = baseline, hadBase = hasBaseline;
    baseline = null; hasBaseline = false; wantReport = false;
    updating = true; lastError = ''; renderBadge(); if (opened) renderPanel();
    let r;
    try { r = await ctx.service.compute(); } catch (e) { r = { ok: false, error: e instanceof Error ? e.message : String(e) }; console.error('progress-ui | calcul', e); }
    updating = false;
    if (!r.ok) { lastError = r.error; console.error('progress-ui | calcul impossible | %s', r.error); renderBadge(); if (opened) renderPanel(); return; }
    result = r.data.result; smCache = null;
    if (timer) { baseline = base; hasBaseline = hadBase; wantReport = report; } // un autre calcul est déjà prévu : on annoncera à la fin
    renderBadge(); if (opened) renderPanel();
    try { if (ctx.onResult) ctx.onResult(result); } catch (e) { console.error('progress-ui | onResult', e); }
    if (report && !timer && hadBase) announce(base, result);
  }

  /**
   * Demande un recalcul différé (regroupe les modifications rapprochées). À appeler après toute modification des sorties.
   * @param {boolean} [report] annoncer le gain (défaut vrai)
   */
  function schedule(report = true) {
    try {
      if (report && !hasBaseline) { baseline = result; hasBaseline = true; }
      if (report) wantReport = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void run(wantReport), 800);
    } catch (e) { console.error('progress-ui | planification impossible', e); }
  }

  /** Premier calcul au lancement (cache relu si valide, sinon rejeu), sans annonce. Résout quand terminé. */
  async function start() {
    try {
      // Affichage immédiat depuis le cache (même périmé : il est marqué « mise à jour… » pendant le calcul).
      const c = await ctx.service.readCache();
      if (c.ok && c.data && !result) { result = c.data.result; renderBadge(); try { if (ctx.onResult) ctx.onResult(result); } catch (e) { console.error('progress-ui | onResult', e); } }
      await run(false);
    } catch (e) { console.error('progress-ui | démarrage', e); }
  }

  // ------------------------------------------------------------------ branchements
  badge.addEventListener('click', () => { if (opened) close(); else open(); });
  $('btn-profile').addEventListener('click', () => { if (opened) close(); else open(); });
  $('profile-close').addEventListener('click', close);
  // « Mes souvenirs » : tuile #btn-souvenirs du pied du Profil (P3-3). Branchement perdu quand le bouton dynamique a été retiré.
  // openSouvenirs → souvenirsUi.open → openSorties → closePanels : le Profil se ferme tout seul, comme avant P3-3.
  const souvBtn = document.getElementById('btn-souvenirs');
  if (souvBtn) souvBtn.addEventListener('click', () => { try { ctx.openSouvenirs?.(); } catch (e) { console.error('progress-ui | ouverture des souvenirs', e); } });
  $('reveal-close').addEventListener('click', closeReveal);
  $('reveal-profile').addEventListener('click', () => { closeReveal(); open(); });
  $('reveal-replay').addEventListener('click', () => showReveal({ replay: true }));
  $('reveal-box').addEventListener('click', (ev) => { const t = /** @type {HTMLElement} */ (ev.target); if (skipFn && !t.closest('button')) { const f = skipFn; f(); } });

  // ------------------------------------------------------------------ prises de la nouvelle interface (lot L1)
  /** Contenus détaillés, constructibles dans n'importe quel hôte. */
  const CONTENUS = /** @type {Record<string,(h:HTMLElement)=>void>} */ ({ niveau: renderSheetNiveau, temps: renderSheetTempsForts, bonus: renderSheetBonus, villes: renderSheetVilles });

  /**
   * Branche (ou retire, avec null) un présentateur ; Profil ouvert : il est aussitôt redonné ou redessiné.
   * @param {PresentateurProfil|null} p
   * @returns {{ok:boolean, error:string|null, data:null}}
   */
  function presenter(p) {
    try {
      presentateur = p || null;
      if (!presentateur) externe = null;
      if (opened) renderPanel();
      return { ok: true, error: null, data: null };
    } catch (e) {
      console.error('progress-ui | présentateur non branché', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
    }
  }

  /**
   * Construit un détail ('niveau', 'temps', 'bonus', 'villes') dans l'hôte et le tient à jour avec le Profil ; `hote` null : on arrête.
   * @param {string} nom @param {HTMLElement|null} hote
   * @returns {{ok:boolean, error:string|null, data:null}}
   */
  function remplir(nom, hote) {
    try {
      if (!hote) { externe = null; return { ok: true, error: null, data: null }; }
      const build = CONTENUS[nom];
      if (!build) { console.error('progress-ui | contenu inconnu | nom=%s', nom); return { ok: false, error: 'contenu inconnu : ' + nom, data: null }; }
      if (nom === 'temps') monthsShown = MONTHS_STEP;
      externe = { hote, build };
      return remplirExterne();
    } catch (e) {
      console.error('progress-ui | détail impossible | nom=%s', nom, e);
      return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
    }
  }

  return {
    presenter, remplir,
    /** Source des noms de département (null : table d'Île-de-France). @param {((code:string)=>(string|null|undefined))|null} fn */
    nomDepartement(fn) { nomDept = typeof fn === 'function' ? fn : null; },
    open, close, isOpen: () => opened, schedule, start, showReveal, closeReveal,
    /** Redessine le panneau s'il est ouvert (ex. synthèse des souvenirs changée) sans recalculer la progression. */
    rerender() { try { if (opened) renderPanel(); } catch (e) { console.error('progress-ui | redessin', e); } },
    getResult: () => result,
    /** Infos de maîtrise d'une zone d'après le dernier rejeu : {date, sortieId, km} ou null. */
    masteryInfo(/** @type {number} */ zone) {
      if (!result) return null;
      const e = result.events.find((/** @type {any} */ x) => x.type === 'mastery' && x.zone === zone);
      if (!e) return null;
      const p = result.perSortie.find((/** @type {any} */ x) => x.id === e.sortieId);
      return { date: e.date, sortieId: e.sortieId, km: p ? p.humanKm : null, bonus: e.bonus };
    },
    levelFromXp: (/** @type {number} */ x) => levelFromXp(x, cfg),
  };
}
