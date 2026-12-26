// @ts-check
/**
 * zones-view.js — vue « Zones » (étape 22) : carte « avant découverte », liste triable, tri « près de moi », fiche de zone.
 *
 * Vue « Zones » = panneau (feuille basse À TROIS HAUTEURS sur téléphone : réduite / mi-hauteur / pleine, tirée à la poignée ou
 * repliée au bouton, voir sheet-snap.js ; colonne à gauche sur ordinateur) + carte « avant découverte » (style carte de jeu) :
 * une zone à 0 % est couverte d'un voile plein couleur parchemin, une zone > 0 % est dévoilée (aucune teinte, aucun code couleur
 * par pourcentage ; le % reste dans la liste). Le voile lit le feature-state `pct` de CHAQUE COMMUNE (arrondissement pour Paris),
 * posé sur les couches `zones-veil-*` de map-style.js : le dévoilement se fait toujours à la commune, à tous les zooms ; les contours
 * de départements / groupes sont seulement dessinés par-dessus. Le brouillard d'exploration
 * (canvas) est masqué tant que la vue est ouverte : dans une zone dévoilée la carte est entièrement claire (les contours et
 * noms de zones restent lisibles ; case « Brouillard » du filtre pour afficher quand même le brouillard réel).
 *
 * Feuille du bas (carte d'accueil) : toucher une zone de la carte, panneau « Zones » fermé, affiche un résumé (nom, % exploré,
 * lieux x / y, statut Maîtrisée) dans `#zone-sheet` ; repliée tant qu'aucune zone n'est touchée. Le contour de la zone touchée
 * est donc visible en permanence ; seul le voile des zones à 0 % est réservé à la vue « Zones ».
 *
 * Liste : paginée (PAGE lignes). Une liste complète (~1 300 communes, ~85 000 px de haut) dépassait la taille maximale de texture
 * du compositeur : le navigateur cessait de peindre la carte derrière la feuille (carte entièrement sombre / vide).
 *
 * Hiérarchie (Lot 1, A6 / A7) : Île-de-France > départements > groupes intercommunaux > communes (core/areas.js, chargée par
 * zones-data.js). Un fil d'Ariane (`#zones-crumbs`) indique le nœud courant et permet de remonter ; la liste ne montre que les
 * ENFANTS du nœud courant (groupes et communes directes peuvent se mélanger sous un département) ; toucher une ligne descend d'un
 * niveau (une commune ouvre sa fiche et recadre). Chaque ligne montre nom, %, lieux x / y, badge « Maîtrisée » ou compteur
 * « Communes maîtrisées X / Y » ; pourcentage d'un nœud = Σ explorées / Σ accessibles (core/areas.js `aggregate`, jamais une
 * moyenne). Tris et filtres s'appliquent au niveau courant ; une recherche porte sur TOUTES les zones (départements, groupes,
 * communes). Sur la carte (vue ouverte), toucher une zone descend d'un niveau ; le voile, lui, reste communal (map-style.js).
 * Si areas.json est indisponible, la liste plate des communes d'avant le Lot 1 reste affichée (repli).
 *
 * Pourcentage = cellules explorées accessibles / cellules accessibles (core/zones.js). Les calculs viennent de ZonesModel
 * (zones-data.js) ; ce module ne fait que de l'affichage et ne touche jamais un fichier ni la base.
 *
 * Position GPS : demandée UNIQUEMENT au clic sur « Utiliser ma position » (une seule lecture ponctuelle, aucun suivi).
 * Sans position (ou refusée), le tri « près de moi » se fait autour du centre de la carte.
 *
 * Bascule « Communes · Domaines skiables » (D7) : visible seulement s'il existe au moins une sortie de ski. Le mode « Domaines » est géré par
 * domains-view.js (liste, fiche) ; ici on ne fait qu'échanger les deux affichages (CSS : data-mode du panneau) et suspendre le rendu des
 * communes pendant que les domaines sont affichés. Le mode Communes est strictement celui d'avant.
 *
 * Troisième choix « Itinéraires » : visible dès qu'un itinéraire est publié ; géré par routes-view.js, même principe que les domaines.
 *
 * Présentateur (nouvelle interface, lot L1) : le rendu produit d'abord une DESCRIPTION (typedefs Liste et Fiche ci-dessous), puis la dessine
 * ici ou, si `presenter(p)` a été appelé, la donne à `p` sans dessiner. État, calculs et actions restent dans ce module.
 *
 * Aucune exception ne sort de ce module : erreurs loguées, message affiché dans le panneau.
 */
import { zoneVeilIds, zoneSelIds, levelLayerIds, DEPT_LABEL_SOURCE, setCommuneDetail, setZonesLook, setCommuneState, setCommuneLabelState, setNameGate, setFondsVisible, PCT_TINT_MIN } from './map-style.js';
import { fmtPct, fmtInt, fmtKm2, fmtKm, fmtDay, DEPT_NAMES, CAT_LABELS, poiDesc } from './format.js';
import { replierDescription } from './desc-clamp.js';
import { filterMastery, sortByPoiRemaining } from '../core/mastery.js';
import { childrenOf, sortNodes, rankNearNodes, isSoleDept, landingNode, isOverseasRegion } from '../core/areas.js';
import { setupSnapSheet } from './sheet-snap.js';
import { setupDomainsView } from './domains-view.js';
import { setupRoutesView } from './routes-view.js';

/**
 * @typedef {import('./zones-data.js').ZonesModel} ZonesModel
 * @typedef {Object} ZonesCtx
 * @property {any} map
 * @property {()=>ZonesModel|null} getModel  modèle chargé (null tant que les données ne sont pas prêtes)
 * @property {()=>string} getModelError      raison de l'indisponibilité des données
 * @property {()=>{setVisible:(v:boolean)=>void}|null} getFog
 * @property {number} cellM
 * @property {()=>void} [onOpen]             appelé à l'ouverture (ferme les autres panneaux)
 * @property {(pt:{x:number,y:number})=>boolean} [poiHit]  true si le point touché de la carte est un repère de lieu (le clic ne choisit alors pas de zone)
 * @property {number} [zoomCommuneMin]       seuil de zoom (config areas.zoomCommuneMin) à partir duquel contours et couleur deviennent communaux (défaut 10,5)
 * @property {()=>any} [getMastery]          vue « maîtrise » (mastery-view.js) : états, compteurs, liseré doré (null si absente)
 * @property {(zone:number)=>({date:string|null, sortieId:string, km:number|null}|null)} [getMasteryInfo]  date de maîtrise d'après le dernier rejeu
 * @property {(code:string)=>string[]} [getOffrePar]  noms des itinéraires qui offrent la commune
 * @property {()=>any} [getSouvenirs]        état des souvenirs (souvenir-state.js) : % souvenir par zone / nœud, mode libre (null si absent)
 * @property {()=>any} [getDomains]          contrôleur des domaines skiables (domains-state.js) : état, hasSki, getData ; null si absent (pas de bascule)
 * @property {(f:{domainId:string|null, sectorId:string|null, off?:boolean})=>void} [onDomainsFocus]  domaine / secteur ouvert en fiche (carte, D8) ; `off` : bascule fermée
 * @property {()=>any} [getRoutes]           contrôleur des itinéraires (routes-state.js) ; null si absent
 * @property {number} [portionDoneRatio]       part d'une portion à parcourir (config routes.portionDoneRatio)
 * @property {(ext:number[])=>string|null} [missingRegion]  région non installée sous un itinéraire (pas de fond de carte)
 * @property {(f:{routeId:string|null, off?:boolean})=>void} [onRoutesFocus]  itinéraire ouvert en fiche (carte) ; `off` : bascule fermée
 * @property {()=>boolean} [carteOccupee]   vrai : un écran neuf montre ses tracés, un toucher de carte ne choisit pas de commune
 * @property {()=>({lat:number, lon:number}|null)} [getCentre]  point « centre de la carte » de « près de moi » ; null ou absent : le centre
 */

/**
 * Ligne de la liste (le champ `type` dit lesquels des autres sont présents).
 * @typedef {Object} Ligne
 * @property {'titre'|'section'|'departement'|'commune'|'noeud'} type
 * @property {string} [texte]        titre de niveau ou de section
 * @property {string} [nom]
 * @property {string} [dept]         code du département
 * @property {number} [zone]         indice de la commune
 * @property {string} [id]           nœud de la hiérarchie
 * @property {string} [pct]          pourcentage affiché
 * @property {number} [valeur]       même pourcentage, 0..1 (barre)
 * @property {boolean} [maitrisee]
 * @property {boolean} [selectionnee]
 * @property {string} [souvenirs]    « +12 % » ou ''
 * @property {string} [detail]       ligne secondaire
 * @property {string|null} [villes]  « Villes maîtrisées : X / Y »
 * @property {string|null} [maitrise] idem pour un en-tête de département
 * @property {{trouves:number,total:number}|null} [lieux]
 * @property {()=>void} [ouvrir]     toucher de la ligne
 */
/**
 * Description de la liste. `lignes` null : la liste précédente reste (rien de neuf à montrer) ; `fil` undefined : inchangé, null : masqué.
 * @typedef {Object} Liste
 * @property {'attente'|'erreur'|'ok'} etat
 * @property {string} message
 * @property {boolean} erreur
 * @property {boolean} libre                            les % comptent les souvenirs
 * @property {boolean} hierarchie                       false : liste plate (repli)
 * @property {{id:string, libelle:string, courant:boolean, aller:()=>void}[]|null} [fil]
 * @property {{id:string, titre:string}|null} niveau
 * @property {{id:string, libelle:string, aller:()=>void}|null} retour  niveau du dessus
 * @property {{texte:string, detail:string, large:boolean|null}|null} synthese
 * @property {{visible:boolean, reference:string|null}|null} proche      tri « près de moi »
 * @property {Ligne[]|null} lignes                      la page courante seulement
 * @property {{num:number, total:number, aller:(n:number)=>void}|null} page  num commence à 1 ; aller(n) attend l'indice à partir de 0 (page suivante : aller(num))
 * @property {string} tri
 * @property {string} filtre
 * @property {string} recherche
 * @property {boolean} brouillard
 */
/**
 * Description de la fiche d'une commune. Aucun nom de lieu non découvert n'y figure.
 * @typedef {Object} Fiche
 * @property {number} zone
 * @property {string} nom
 * @property {{code:string, nom:string}} departement
 * @property {string} code           code INSEE ou ''
 * @property {string} sousTitre
 * @property {string} pct
 * @property {number} valeur
 * @property {boolean} avecSouvenirs
 * @property {string[]} lignes
 * @property {string|null} offert    « Maîtrisée · dont x % offerts » : commune offerte par une récompense, sinon null
 * @property {null|{aucun:string}|{compte:string, trouves:number, total:number, maitrise:{texte:string, gagnee:boolean}|null, liste:{nom:string, description:string, voir:()=>void}[], autres:string|null, reste:string|null}} lieux
 * @property {()=>void} recadrer
 * @property {()=>void} fermer
 */
/**
 * @typedef {Object} Presentateur
 * @property {(l:Liste)=>void} [liste]
 * @property {(f:Fiche|null)=>void} [fiche]   null : plus de commune sélectionnée
 * @property {(texte:string, erreur:boolean)=>void} [message]  message hors rendu (calcul, position)
 */

/** Lignes par page de la liste (la hauteur de défilement reste bornée : voir l'en-tête du fichier). */
const PAGE = 25;

/** Libellé sans accent ni casse, pour la recherche. @param {string} s */
function norm(s) { return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); }

/**
 * Arrondi à 4 décimales (évite de reposer un feature-state pour une variation invisible). Une valeur strictement positive reste
 * au moins 0,0001 : la carte ne dévoile que les zones > 0 % (map-style.js), une zone commencée ne doit pas retomber à « zéro »
 * (donc rester voilée).
 * @param {number} v
 */
function r4(v) { return v > 0 ? Math.max(0.0001, Math.round(v * 10000) / 10000) : 0; }

/** @param {number|null} p pourcentage 0..1 ou null (aucune cellule accessible) */
function pctText(p) { return p === null ? '—' : fmtPct(p); }

/**
 * Branche la vue « Zones » sur le DOM de index.html.
 * @param {ZonesCtx} ctx
 * @returns {{open:()=>void, close:()=>void, isOpen:()=>boolean, refresh:()=>void, select:(zone:number, fit?:boolean)=>void, notifyChanged:()=>void, restyle:()=>void, domainsChanged:(s:any)=>void, routesChanged:(s:any)=>void, syncMapStates:()=>void, mode:()=>'communes'|'domains'|'routes',
 *   presenter:(p:Presentateur|null)=>{ok:boolean,error:string|null,data:null}, aller:(id:string)=>void, regions:()=>void, page:(n:number)=>void, trier:(cle:string)=>void, filtrer:(cle:string)=>void,
 *   rechercher:(q:string)=>void, grouper:(on:boolean)=>void, brouillard:(on:boolean)=>void, modeCarte:(on:boolean)=>void, affichage:(m:'communes'|'domains'|'routes')=>void,
 *   deselectionner:()=>void, localiser:()=>void, centrer:()=>void}}
 */
export function setupZonesView(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = $('zones-panel');
  const listEl = $('zones-list');
  const cardEl = $('zone-card');
  const msgEl = $('zones-msg');
  const summaryEl = $('zones-summary');
  const sheetEl = $('zone-sheet');
  const sortEl = /** @type {HTMLSelectElement} */ ($('zones-sort'));
  const searchEl = /** @type {HTMLInputElement} */ ($('zones-search'));
  const groupEl = /** @type {HTMLInputElement} */ ($('zones-group'));
  const fogEl = /** @type {HTMLInputElement} */ ($('zones-fog'));
  const mfilterEl = /** @type {HTMLSelectElement} */ ($('zones-mfilter'));
  const nearBox = $('zones-near');
  const scrollEl = $('zones-scroll');
  const refEl = $('zones-ref');
  const crumbsEl = $('zones-crumbs');
  const searchBar = $('zones-searchbar');
  const searchBtn = $('zones-search-btn');
  const map = ctx.map;
  /** Référence « centre de la carte » : le point fourni par ctx.getCentre (partie visible), sinon le centre de la carte. */
  function centreRef() {
    try { const v = ctx.getCentre?.(); if (v) return { lat: v.lat, lon: v.lon }; } catch (e) { console.error('zones-view | centre visible illisible', e); }
    const c = map.getCenter();
    return { lat: c.lat, lon: c.lng };
  }
  /** Menus de l'en-tête (tri, filtre) : un seul ouvert à la fois. */
  const pops = /** @type {Record<'sort'|'filter', {btn:HTMLElement, pop:HTMLElement}>} */ ({
    sort: { btn: $('zones-sort-btn'), pop: $('zones-pop-sort') },
    filter: { btn: $('zones-filter-btn'), pop: $('zones-pop-filter') },
  });
  /** @type {'sort'|'filter'|null} */
  let popOpen = null;
  // Feuille à trois hauteurs : le défilement de la liste est celui de #zones-scroll (la feuille elle-même ne défile pas).
  const snapSheet = setupSnapSheet({ panel, grip: $('zones-grip'), head: $('zones-head'), toggle: $('zones-toggle') });

  /** État des souvenirs (null si le module est absent : l'écran se comporte alors exactement comme avant). */
  const sv = () => { try { return ctx.getSouvenirs ? ctx.getSouvenirs() : null; } catch (e) { warnOnce('état des souvenirs', e); return null; } };
  /**
   * Stats À AFFICHER : celles du modèle, ou leur union avec les souvenirs si le MODE LIBRE est actif (réglage personnel, sans effet
   * sur l'XP, les lieux ni la maîtrise : seuls les % et la couleur de la carte changent). `withS` : le suffixe « avec souvenirs » s'impose.
   * @param {ZonesModel} model
   * @returns {{ok:true,error:null,data:import('./zones-data.js').StatsBundle,withS:boolean}|{ok:false,error:string,data:null,withS:boolean}}
   */
  function dstats(model) {
    const sb = model.getStats();
    if (!sb.ok) return { ...sb, withS: false };
    const s = sv();
    if (!s || !s.isFree()) return { ...sb, withS: false };
    const d = s.display(sb.data, model.zones);
    return { ok: true, error: null, data: d.bundle, withS: d.withSouvenirs };
  }
  /**
   * Cellules d'une commune EN PARTIE couverte par une zone dessinée qui sont offertes et non parcourues (0 sinon). Lues sur les
   * statistiques du modèle : en mode libre, les souvenirs ne doivent pas être pris pour des cases offertes.
   * @param {ZonesModel} model @param {number} zone @returns {number}
   */
  function cellulesOffertes(model, zone) {
    const sb = model.getStats();
    const s = /** @type {any} */ (sb.ok ? sb.data.stats[zone] : null);
    return s && !s.offert && s.parcouru !== undefined ? Math.max(0, s.explored - s.parcouru) : 0;
  }
  /** Petit libellé « +12 % » du pourcentage SOUVENIR d'une zone (mode libre éteint seulement : sinon il est déjà dans le %). @param {number} zone */
  function svZone(zone) {
    const s = sv(); if (!s || s.isFree()) return '';
    const z = s.zoneStat(zone);
    return z && z.souv > 0 ? '+' + fmtPct(z.pct) : '';
  }
  /** Idem pour un nœud de la hiérarchie. @param {string} id */
  function svNode(id) {
    const s = sv(); if (!s || s.isFree()) return '';
    const z = s.nodeStat(id);
    return z && z.souv > 0 && z.pct !== null ? '+' + fmtPct(z.pct) : '';
  }

  let opened = false;
  /** Affichage de la feuille : communes (défaut) ou domaines skiables (bascule D7). */
  /** @type {'communes'|'domains'|'routes'} */
  let mode = 'communes';
  /** @type {number} zone sélectionnée (-1 : aucune) */
  let selected = -1;
  /** @type {{lat:number, lon:number, source:'gps'|'center', acc?:number, at?:number}|null} point de référence du tri « près de moi » */
  let nearRef = null;
  /** Version du modèle dont les états de carte ont été posés (évite de tout reposer inutilement). */
  let pushedVersion = -1;
  /** @type {Float32Array|null} dernier pourcentage posé par commune */
  let pushedPct = null;
  let renderToken = 0;
  /** Le dernier rendu affichait-il des stats d'union (mode libre) ? Sert au suffixe « avec souvenirs » des lignes. */
  let freeNow = false;
  const freeBanner = $('zones-free-banner');
  /** Nœud courant de la hiérarchie (id de areas.json ; '' tant que la hiérarchie n'est pas initialisée). */
  /** Valeur de `navId` du niveau « Régions » (au-dessus des racines de la hiérarchie : Île-de-France, Auvergne-Rhône-Alpes...). */
  const ALL = '*';
  let navId = '';
  /** Au prochain rendu, la page est choisie pour que la zone sélectionnée soit visible dans la liste. */
  let revealSel = false;
  /** Étiquettes des départements posées sur la carte (une seule fois). */
  let deptLabelsDone = false;
  /** @type {{tree:any, list:any[]}|null} toutes les entrées cherchables (nœuds hors racine + communes), construites une fois */
  let candCache = null;
  /** Page courante de la liste (remise à 0 à chaque changement de tri / filtre / recherche). */
  let page = 0;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let changeTimer = null;
  const warned = new Set();
  /** @param {string} what @param {unknown} e */
  function warnOnce(what, e) { if (!warned.has(what)) { warned.add(what); console.error('zones-view | %s', what, e); } }

  /**
   * États visibles des icônes d'en-tête : Trier actif si le tri n'est plus celui par défaut, Filtrer actif si un filtre de
   * maîtrise ou le brouillard est choisi (le nom accessible l'indique aussi, pas seulement la couleur).
   */
  function updateTools() {
    try {
      const sortOn = sortEl.value !== 'pctDesc', filterOn = mfilterEl.value !== 'all' || fogEl.checked;
      pops.sort.btn.classList.toggle('on', sortOn);
      pops.sort.btn.setAttribute('aria-label', sortOn ? 'Trier les zones (tri modifié)' : 'Trier les zones');
      pops.filter.btn.classList.toggle('on', filterOn);
      pops.filter.btn.setAttribute('aria-label', filterOn ? 'Filtrer les zones (filtre actif)' : 'Filtrer les zones');
    } catch (e) { warnOnce('états des icônes', e); }
  }

  /** Ferme le menu ouvert (tri ou filtre), s'il y en a un. */
  function closePop() {
    try {
      if (!popOpen) return;
      const p = pops[popOpen]; p.pop.hidden = true; p.btn.setAttribute('aria-expanded', 'false');
      popOpen = null;
    } catch (e) { warnOnce('fermeture du menu', e); }
  }

  /**
   * Ouvre / ferme le menu de tri ou de filtre. Feuille réduite : elle passe d'abord à mi-hauteur (le menu serait coupé sinon).
   * @param {'sort'|'filter'} name
   */
  function togglePop(name) {
    try {
      const was = popOpen === name;
      closePop();
      if (was) return;
      setSearch(false);
      if (window.innerWidth < 700 && snapSheet.get() === 'peek') snapSheet.set('half');
      const p = pops[name]; p.pop.hidden = false; p.btn.setAttribute('aria-expanded', 'true');
      popOpen = name;
    } catch (e) { console.error('zones-view | menu impossible', e); }
  }

  /**
   * Déplie / replie le champ de recherche (loupe de l'en-tête). Replié, le champ est vidé : la liste redevient celle du niveau
   * courant. La recherche porte toujours sur toutes les zones (voir render).
   * @param {boolean} open
   */
  function setSearch(open) {
    try {
      if (open === !searchBar.hidden) return;
      searchBar.hidden = !open;
      searchBtn.setAttribute('aria-expanded', String(open));
      searchBtn.classList.toggle('on', open);
      if (open) {
        closePop();
        if (window.innerWidth < 700 && snapSheet.get() === 'peek') snapSheet.set('half');
        searchEl.focus();
      } else if (searchEl.value) {
        searchEl.value = ''; page = 0; void render();
      }
    } catch (e) { console.error('zones-view | recherche impossible', e); }
  }

  /** Présentateur de la nouvelle interface ; null : ce module dessine. @type {Presentateur|null} */
  let presentateur = null;
  /** Appelle le présentateur ; sa panne est journalisée et n'arrête rien. @param {'liste'|'fiche'|'message'} methode @param {...any} args */
  function presente(methode, ...args) {
    try { /** @type {any} */ (presentateur)?.[methode]?.(...args); } catch (e) { console.error('zones-view | présentateur en échec | methode=%s', methode, e); }
  }

  /** @param {string} t @param {boolean} [err] */
  function say(t, err = false) { msgEl.textContent = t; msgEl.className = err ? 'err' : ''; msgEl.hidden = !t; if (presentateur) presente('message', t, err); }

  /** @type {Map<number, {zone:number,total:number,found:number,state:'none'|'open'|'mastered'}>} états de maîtrise du dernier rendu */
  let mstate = new Map();

  /** Message durable lié au dernier clic sur « Utiliser ma position » (refus, indisponible) : survit au rafraîchissement de la liste. */
  let locNote = '';

  /**
   * Affiche / masque le voile des zones à 0 % (vue « Zones » ouverte) et règle l'aspect des contours. Le contour de sélection reste visible.
   * @param {boolean} on
   */
  function setLayers(on) {
    for (const id of zoneVeilIds()) {
      try { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); } catch (e) { warnOnce('couche ' + id, e); }
    }
    for (const id of zoneSelIds()) {
      try { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible'); } catch (e) { warnOnce('couche ' + id, e); }
    }
    // Contours et noms des groupes / départements : seulement dans la vue « Zones ».
    for (const id of levelLayerIds()) {
      try { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); } catch (e) { warnOnce('couche ' + id, e); }
    }
    // Contours et noms de communes : retenus jusqu'au zoom où la couleur devient communale (même granularité que la couleur).
    const failed = setCommuneDetail(map, on, ctx.zoomCommuneMin ?? 10.5);
    if (failed.length) warnOnce('contours de communes ' + failed.join(','), null);
    // Contours foncés sur le voile (rétablis à la fermeture).
    const lookFailed = setZonesLook(map, on);
    if (lookFailed.length) warnOnce('aspect des contours ' + lookFailed.join(','), null);
    // DZ7 : vue « Zones » = noms de zones lisibles (porte levée) ; carte d'accueil = noms seulement dans les communes découvertes.
    const gateFailed = setNameGate(map, !on);
    if (gateFailed.length) warnOnce('porte des noms ' + gateFailed.join(','), null);
    // Fonds frontaliers : sans communes ni voile, masqués tant que la vue est ouverte.
    const fondsFailed = setFondsVisible(map, !on);
    if (fondsFailed.length) warnOnce('fonds frontaliers ' + fondsFailed.join(','), null);
  }

  /**
   * Pose le pourcentage `pct` de chaque commune sur les deux sources (états de carte) : le voile du style (map-style.js) couvre la
   * commune à 0 % et la dévoile au-delà. Un seul état par commune (plus de pourcentage départemental ni de groupe : le dévoilement
   * ne suit pas le niveau de contours affiché).
   * @param {ZonesModel} model
   * @param {import('./zones-data.js').StatsBundle} b
   */
  function pushChoropleth(model, b) {
    try {
      const n = model.zones.length;
      if (!pushedPct || pushedPct.length !== n) { pushedPct = new Float32Array(n).fill(-1); }
      for (const s of b.stats) {
        const zone = model.zones[s.zone];
        if (!zone.code) continue;
        const pct = r4(s.pct);
        const prev = pushedPct[s.zone];
        if (prev === pct) continue;
        pushedPct[s.zone] = pct;
        setCommuneState(map, zone, { pct });
        // DZ7 : le nom de la commune suit sa découverte. Seules les communes découvertes (ou qui viennent de cesser de l'être) sont
        // posées : les ~35 000 autres gardent l'état absent, qui masque leur nom.
        if (pct > PCT_TINT_MIN || prev > PCT_TINT_MIN) setCommuneLabelState(map, zone, { pct });
      }
      pushedVersion = model.version;
    } catch (e) { warnOnce('choroplèthe', e); }
  }

  /** Minuteur du report de synchronisation des états de carte (DZ7). */
  let mapSyncTimer = /** @type {ReturnType<typeof setTimeout>|null} */ (null);

  /**
   * DZ7 — Pose les pourcentages sur la carte SANS ouvrir la vue : sur la carte d'accueil, un nom de commune n'apparaît que si sa commune est
   * découverte, ce qui exige `pct` même quand l'onglet Zones n'a jamais été ouvert. Le calcul des % (~1 s sur téléphone, mis en cache par
   * le modèle) est reporté hors du chemin critique ; sans modèle, rien n'est fait. Ne lève jamais.
   * @returns {{ok:true,error:null,data:{pushed:boolean}}|{ok:false,error:string,data:null}}
   */
  function syncMapStates() {
    try {
      const model = ctx.getModel();
      if (!model) return { ok: true, error: null, data: { pushed: false } };
      const sb = dstats(model);
      if (!sb.ok) { console.error('zones-view | états de carte non posés | %s', sb.error); return { ok: false, error: sb.error, data: null }; }
      if (pushedVersion === model.version) return { ok: true, error: null, data: { pushed: false } };
      pushChoropleth(model, sb.data);
      return { ok: true, error: null, data: { pushed: true } };
    } catch (e) {
      console.error('zones-view | synchronisation des états de carte impossible', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
    }
  }

  /**
   * Planifie `syncMapStates`. Une demande déjà en attente est conservée (limitation, pas de report) : pendant une sortie en direct, les plans
   * changent sans cesse et le calcul des % (~1 s) ne doit pas se répéter plus d'une fois par délai. Si la vue « Zones » est ouverte, son
   * propre rendu pose déjà les états.
   * @param {number} [delayMs]
   */
  function scheduleMapSync(delayMs = 8000) {
    try {
      if (mapSyncTimer) return;
      mapSyncTimer = setTimeout(() => { mapSyncTimer = null; if (!opened) syncMapStates(); }, delayMs);
    } catch (e) { console.error('zones-view | synchronisation des états de carte non planifiée', e); }
  }

  /**
   * Marque (ou démarque) une zone comme sélectionnée sur la carte.
   * @param {ZonesModel} model @param {number} z @param {boolean} on
   */
  function markSelected(model, z, on) {
    try {
      if (z < 0) return;
      setCommuneState(map, model.zones[z], { sel: on });
    } catch (e) { warnOnce('sélection', e); }
  }

  /** Marge du recadrage : on garde la zone visible à côté du panneau. @returns {{top:number,bottom:number,left:number,right:number}} */
  function fitPadding() {
    const r = panel.getBoundingClientRect();
    if (window.innerWidth >= 700) return { top: 60, bottom: 50, left: Math.round(r.width) + 24, right: 24 };
    // Partie basse masquée = tout ce qui est sous le haut du panneau (ou de la feuille de zone) ; sinon, juste le bas d'écran.
    const dock = document.getElementById('dock');
    const covered = (!panel.hidden ? snapSheet.top() : dock ? dock.getBoundingClientRect().top : window.innerHeight); // hauteur CIBLE de la feuille
    return { top: 80, bottom: Math.max(16, Math.round(window.innerHeight - covered) + 16), left: 20, right: 20 };
  }

  /** @param {number[]} b boîte [minLon, minLat, maxLon, maxLat] */
  function fitBBox(b) {
    try {
      map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: fitPadding(), maxZoom: 15, duration: 600 });
    } catch (e) { warnOnce('recadrage', e); }
  }

  /** @param {ZonesModel} model @param {number} z */
  function fitZone(model, z) { fitBBox(model.zones[z].bbox); }

  /**
   * Nom court d'un nœud de la hiérarchie pour l'écran (`shortName` d'areas.json, sinon le nom officiel).
   * @param {any} tree @param {string} id
   */
  function nodeLabel(tree, id) {
    const n = tree.nodes.get(id);
    return n ? (n.shortName || n.name) : id;
  }

  /**
   * Chaîne d'ancêtres d'une commune, de la racine à la feuille : [R11, D91, G91-…, C91001].
   * @param {any} tree @param {number} z
   * @returns {string[]}
   */
  function chainOfZone(tree, z) {
    /** @type {string[]} */
    const ids = [tree.leafIdOfZone[z]];
    for (let id = tree.parentOfZone[z]; id; id = tree.nodes.get(id)?.parent ?? null) ids.unshift(id);
    return ids;
  }

  /**
   * Va sur un nœud de la hiérarchie : la liste montre ses enfants, la carte se recadre sur sa boîte, la fiche de commune se ferme.
   * @param {string} id @param {boolean} [fit] recadrer la carte (défaut oui)
   */
  /** Remonte au niveau « Régions » (liste des racines de la hiérarchie) ; la carte garde sa vue. */
  function goRegions() {
    try {
      if (selected >= 0) clearSelection();
      navId = ALL; page = 0; revealSel = false;
      void render(); scrollEl.scrollTop = 0;
    } catch (e) { console.error('zones-view | navigation vers les régions impossible', e); }
  }

  function goTo(id, fit = true) {
    try {
      const model = ctx.getModel();
      const n = model && model.tree ? model.tree.nodes.get(id) : null;
      if (!model || !n) return;
      if (selected >= 0) clearSelection();
      // Région à un seul département (DOM) : on atterrit directement sur ses groupes (le niveau « département » est sauté).
      navId = model.tree ? landingNode(model.tree, id) : id; page = 0; revealSel = false;
      void render(); scrollEl.scrollTop = 0;
      if (fit) fitBBox(n.bbox);
    } catch (e) { console.error('zones-view | navigation impossible', e); }
  }

  /**
   * Toucher d'une zone sur la carte (vue ouverte) : descend d'UN niveau depuis le nœud courant le long de la chaîne de la zone
   * touchée (si elle est hors du nœud courant, on repart de leur plus proche ancêtre commun). Une commune ouvre sa fiche.
   * @param {ZonesModel} model @param {number} z
   */
  function descendTo(model, z) {
    const tree = model.tree;
    if (!tree) { select(z, true); return; }
    const chain = chainOfZone(tree, z);
    /** @type {string[]} */
    const cur = [];
    for (let id = navId === ALL ? '' : (navId || tree.roots[0]); id; id = tree.nodes.get(id)?.parent ?? null) cur.unshift(id);
    let common = -1;
    while (common + 1 < cur.length && common + 1 < chain.length && cur[common + 1] === chain[common + 1]) common++;
    const next = chain[common + 1];
    if (!next || next[0] === 'C') select(z, true); // la commune elle-même : fiche + recadrage
    else goTo(next, true);
  }

  /**
   * Sélectionne une zone : fiche + contour + recadrage.
   * @param {number} z @param {boolean} [fit]
   */
  function select(z, fit = true) {
    try {
      const model = ctx.getModel();
      if (!model || !(z >= 0 && z < model.zones.length)) return;
      if (selected >= 0) markSelected(model, selected, false);
      selected = z;
      markSelected(model, z, true);
      renderCard(model);
      renderSheet();
      // Hiérarchie : la liste passe sur le parent de la commune (ses sœurs) si on n'y est pas déjà ou si la ligne n'est pas affichée.
      if (opened && model.tree) {
        const par = model.tree.parentOfZone[z];
        if (par !== navId || !listEl.querySelector(`.zrow[data-z="${z}"]`)) { navId = par; revealSel = true; void render(); }
      }
      // Feuille pleine : on la ramène à mi-hauteur pour que la zone choisie reste visible sur la carte ; réduite : on la déplie
      // pour montrer la fiche.
      if (opened && window.innerWidth < 700 && snapSheet.get() !== 'half') snapSheet.set('half');
      if (fit) fitZone(model, z);
      for (const el of listEl.querySelectorAll('.zrow.sel')) el.classList.remove('sel');
      const row = listEl.querySelector(`.zrow[data-z="${z}"]`);
      if (row) row.classList.add('sel');
    } catch (e) { console.error('zones-view | sélection impossible', e); }
  }

  function clearSelection() {
    try {
      const model = ctx.getModel();
      if (model && selected >= 0) markSelected(model, selected, false);
      selected = -1;
      cardEl.hidden = true; cardEl.replaceChildren();
      if (presentateur && opened) presente('fiche', null);
      for (const el of listEl.querySelectorAll('.zrow.sel')) el.classList.remove('sel');
      renderSheet();
    } catch (e) { console.error('zones-view | désélection impossible', e); }
  }

  /**
   * Feuille du bas : résumé de la zone touchée (nom, département, % exploré, lieux x / y, statut). Masquée si le panneau
   * « Zones » est ouvert (la fiche complète y est affichée) ou si aucune zone n'est sélectionnée.
   */
  function renderSheet() {
    // Vue fermée : la feuille du bas est la fiche ; vue ouverte : c'est renderCard qui la donne.
    if (presentateur && !opened) presente('fiche', lireFiche());
    try {
      const model = ctx.getModel();
      if (opened || selected < 0 || !model) { sheetEl.hidden = true; return; }
      const sb = dstats(model);
      if (!sb.ok) { sheetEl.hidden = true; return; }
      const z = model.zones[selected], s = sb.data.stats[selected];
      $('zs-name').textContent = z.name;
      $('zs-dept').textContent = `${DEPT_NAMES[/** @type {keyof typeof DEPT_NAMES} */ (z.dept)] ?? 'Département'} · ${z.dept}`;
      $('zs-pct').textContent = fmtPct(s.pct);
      // Souvenirs : « Exploré 34 % · Souvenirs +12 % » (mode libre éteint) ; mode libre : le % comprend les souvenirs, suffixe + bandeau.
      const sx = /** @type {any} */ (s);
      $('zs-pct-label').textContent = (sb.withS ? 'Explorée avec souvenirs' : 'Explorée')
        + (sx.offert && s.accessible > 0 ? `, dont ${fmtPct(1 - sx.parcouru / s.accessible)} offerts` : '');
      const offertes = cellulesOffertes(model, selected);
      if (offertes > 0 && s.accessible > 0) $('zs-pct-label').textContent += `, dont ${fmtPct(offertes / s.accessible)} offerts`;
      const svt = svZone(selected);
      $('zs-souv-row').hidden = !svt;
      $('zs-souv').textContent = svt;
      $('zs-free-note').hidden = !sb.withS;
      $('zs-bar').style.width = Math.max(s.pct > 0 ? 1 : 0, Math.min(100, s.pct * 100)).toFixed(1) + '%';
      const ps = model.getPoi();
      const c = ps.ok ? ps.data.counts[selected] : null;
      $('zs-poi').textContent = c && c.total > 0 ? `${c.found} / ${c.total}` : '—';
      const mv = ctx.getMastery ? ctx.getMastery() : null;
      const ms = mv ? (mv.states() || [])[selected] : null;
      let status = 'En cours';
      if (ms && ms.state === 'mastered') status = 'Maîtrisée';
      else if (ms && ms.state === 'open') { const n = ms.total - ms.found; status = `Encore ${n} lieu${n > 1 ? 'x' : ''}`; }
      else if (ms && ms.state === 'none') status = 'Sans lieu';
      $('zs-status').textContent = status;
      $('zs-status-tile').classList.toggle('gold', !!ms && ms.state === 'mastered');
      sheetEl.hidden = false;
    } catch (e) { console.error('zones-view | feuille de zone impossible', e); sheetEl.hidden = true; }
  }

  /**
   * Barre de progression « % » (largeur proportionnelle).
   * @param {number} pct 0..1
   */
  function bar(pct) {
    const b = document.createElement('div'); b.className = 'pbar';
    const i = document.createElement('i'); i.style.width = Math.max(pct > 0 ? 1 : 0, Math.min(100, pct * 100)).toFixed(1) + '%';
    b.appendChild(i);
    return b;
  }

  /**
   * Description de la fiche de la zone sélectionnée ; null : aucune sélection ou statistiques indisponibles.
   * @param {ZonesModel} model @returns {Fiche|null}
   */
  function decrireFiche(model) {
    if (selected < 0) return null;
    const sb = dstats(model);
    if (!sb.ok) return null;
    const zi = selected, z = model.zones[zi], s = sb.data.stats[zi];
    const dept = DEPT_NAMES[/** @type {keyof typeof DEPT_NAMES} */ (z.dept)] ?? 'Département';
    // Mode libre : le numérateur comprend les souvenirs ; on le dit pour ne pas faire croire que ces cellules ont été parcourues.
    // Commune offerte par une récompense : comptée à 100 %, on dit à part ce qui a été réellement parcouru et ce qui est offert.
    const sx = /** @type {any} */ (s);
    const ms = ctx.getMastery && ctx.getMastery() ? (ctx.getMastery().states() || [])[zi] : null;
    const offert = ms?.offert || sx.offert ? texteOffert(sx, z.code) : null;
    // Commune en partie couverte par une zone : les cases offertes comptent dans le %, jamais dans les cellules explorées.
    const offertes = cellulesOffertes(model, zi);
    const lignes = sx.offert ? [`${fmtInt(sx.parcouru)} cellules explorées sur ${fmtInt(s.accessible)} accessibles`] : [
      `${fmtInt(s.explored - offertes)} cellules ${sb.withS ? 'explorées ou en souvenir' : 'explorées'} sur ${fmtInt(s.accessible)} accessibles`,
      ...(offertes > 0 && s.accessible > 0 ? [`${fmtPct(offertes / s.accessible)} en plus offerts par un itinéraire`] : []),
      `Reste environ ${fmtKm2(s.accessible - s.explored, ctx.cellM)} à parcourir (cellules de ${ctx.cellM} m)`,
    ];
    if (offert) lignes.push(offert);
    const svc = svZone(zi);
    if (svc) lignes.push(`Souvenirs : ${svc} de la commune vue en photo ou déclarée (ne compte pas dans l'exploré)`);
    if (sb.withS) lignes.push('Réglage personnel — sans effet en V2 : ce pourcentage compte aussi mes souvenirs.');
    return {
      zone: zi, nom: z.name, departement: { code: z.dept, nom: dept }, code: z.code || '',
      sousTitre: `${dept} (${z.dept})${z.code ? ' · code INSEE ' + z.code : ''}`,
      pct: fmtPct(s.pct), valeur: s.pct, avecSouvenirs: sb.withS, lignes, offert,
      lieux: decrireLieux(model, zi),
      recadrer: () => fitZone(model, selected),
      fermer: clearSelection,
    };
  }

  /**
   * « Maîtrisée · dont 98 % offerts (nom de l'itinéraire) ». @param {any} s statistique de la commune @param {string|undefined} code
   */
  function texteOffert(s, code) {
    const part = s.offert && s.accessible > 0 ? ` · dont ${fmtPct(1 - s.parcouru / s.accessible)} offerts` : '';
    const par = code ? ctx.getOffrePar?.(code) ?? [] : [];
    return `Maîtrisée${part}${par.length ? ` par ${par.join(', ')}` : ''}`;
  }

  /** La fiche pour le présentateur ; ne lève jamais. @returns {Fiche|null} */
  function lireFiche() {
    try { const m = ctx.getModel(); return m ? decrireFiche(m) : null; } catch (e) { console.error('zones-view | description de la fiche impossible | zone=%s', selected, e); return null; }
  }

  /**
   * Lieux de la zone dans la fiche : compteur « découverts / total », NOMS des seuls lieux découverts (jamais un nom ni une
   * catégorie de lieu non découvert), et le nombre de lieux restants.
   * @param {ZonesModel} model @param {number} z @returns {Fiche['lieux']}
   */
  function decrireLieux(model, z) {
    const ps = model.getPoi();
    if (!ps.ok) return null;
    const c = ps.data.counts[z];
    const offerte = model.offertes.has(z);
    if (c && c.total === 0) return { aucun: offerte ? 'Aucun lieu répertorié dans cette commune.' : 'Aucun lieu répertorié dans cette commune : elle ne peut pas être maîtrisée.' };
    if (!c) return null;
    // Maîtrise : date et sortie d'après le dernier rejeu d'XP ; « encore n lieux » sinon (noms toujours cachés).
    const ms = mstate.get(z) ?? (ctx.getMastery && ctx.getMastery() ? (ctx.getMastery().states() || [])[z] : null);
    /** @type {{texte:string, gagnee:boolean}|null} */
    let maitrise = null;
    if (ms && ms.state === 'mastered' && ms.offert && !ms.gagnee) {
      // Offerte sans avoir trouvé ses lieux : pas de « maîtrisée le … », les lieux restent à trouver.
      const n = ms.total - ms.found;
      maitrise = { gagnee: true, texte: `Maîtrisée, offerte par un itinéraire${n > 0 ? ` : ${n} lieu${n > 1 ? 'x' : ''} à trouver` : ''}` };
    } else if (ms && ms.state === 'mastered') {
      const info = ctx.getMasteryInfo ? ctx.getMasteryInfo(z) : null;
      maitrise = { gagnee: true, texte: info ? `Maîtrisée le ${fmtDay(info.date)}${info.km !== null ? ' (sortie de ' + fmtKm(info.km * 1000) + ')' : ''}` : 'Maîtrisée (date en cours de calcul)' };
    } else if (ms && ms.state === 'open') {
      const n = ms.total - ms.found;
      maitrise = { gagnee: false, texte: `Encore ${n} lieu${n > 1 ? 'x' : ''} pour maîtriser cette commune` };
    } else if (ms && ms.state === 'none') maitrise = { gagnee: false, texte: 'Pas assez de lieux répertoriés pour être maîtrisée.' };
    const found = model.poisOfZone(z).filter((p) => ps.data.discovered.has(p.id));
    const n = c.total - c.found;
    return {
      compte: `Lieux découverts : ${c.found} / ${c.total}`, trouves: c.found, total: c.total, maitrise,
      liste: found.slice(0, 40).map((p) => ({
        nom: p.name + (CAT_LABELS[p.cat] ? ' (' + CAT_LABELS[p.cat] + ')' : ''),
        description: poiDesc(p) || '',
        voir: () => { try { const a = p.pts[0]; map.flyTo({ center: [a[1], a[0]], zoom: Math.max(map.getZoom(), 16), duration: 600 }); } catch (e) { warnOnce('lieu', e); } },
      })),
      autres: found.length > 40 ? `… et ${found.length - 40} autres lieux découverts.` : null,
      reste: c.found < c.total ? `${n} lieu${n > 1 ? 'x' : ''} à découvrir : le nom n'apparaît qu'après votre passage.` : null,
    };
  }

  /** Fiche de la zone sélectionnée : donnée au présentateur, sinon dessinée dans le panneau. @param {ZonesModel} model */
  function renderCard(model) {
    if (presentateur) { presente('fiche', lireFiche()); return; }
    cardEl.replaceChildren();
    const f = decrireFiche(model);
    if (!f) { cardEl.hidden = true; return; }
    cardEl.hidden = false;
    const head = document.createElement('div'); head.className = 'card-head';
    const h = document.createElement('h3'); h.textContent = f.nom;
    const x = document.createElement('button'); x.type = 'button'; x.className = 'btn small'; x.textContent = 'Fermer la fiche';
    x.addEventListener('click', f.fermer);
    head.append(h, x);
    const sub = document.createElement('div'); sub.className = 'sub'; sub.textContent = f.sousTitre;
    const big = document.createElement('div'); big.className = 'big'; big.textContent = f.pct;
    if (f.avecSouvenirs) { const t = document.createElement('small'); t.className = 'avec-souv'; t.textContent = ' avec souvenirs'; big.appendChild(t); }
    const lines = document.createElement('div'); lines.className = 'lines';
    for (const t of f.lignes) { const d = document.createElement('div'); d.textContent = t; lines.appendChild(d); }
    cardEl.append(head, sub, big, bar(f.valeur), lines);
    dessinerLieux(f.lieux);
    const act = document.createElement('div'); act.className = 'btn-row';
    const fit = document.createElement('button'); fit.type = 'button'; fit.className = 'btn small'; fit.textContent = 'Recadrer sur la zone';
    fit.addEventListener('click', f.recadrer);
    act.appendChild(fit);
    cardEl.appendChild(act);
  }

  /** @param {Fiche['lieux']} l */
  function dessinerLieux(l) {
    if (!l) return;
    if ('aucun' in l) { const n = document.createElement('div'); n.className = 'poibox note'; n.textContent = l.aucun; cardEl.appendChild(n); return; }
    const box = document.createElement('div'); box.className = 'poibox';
    const t = document.createElement('div'); t.className = 'poi-count'; t.textContent = l.compte;
    box.appendChild(t);
    if (l.maitrise) { const m = document.createElement('div'); m.className = l.maitrise.gagnee ? 'mastery-line mastered' : 'mastery-line'; m.textContent = l.maitrise.texte; box.appendChild(m); }
    if (l.liste.length > 0) {
      const ul = document.createElement('ul'); ul.className = 'poilist';
      for (const p of l.liste) {
        const li = document.createElement('li');
        const b = document.createElement('button'); b.type = 'button'; b.className = 'poi-item';
        b.textContent = p.nom;
        b.addEventListener('click', p.voir);
        li.appendChild(b);
        // Description : seulement ici, dans la liste des lieux DÉCOUVERTS, en texte brut.
        if (p.description) {
          const d = document.createElement('p'); d.className = 'poi-desc'; d.textContent = p.description; li.appendChild(d);
          const more = document.createElement('button'); more.type = 'button'; more.className = 'desc-more'; li.appendChild(more);
          replierDescription(d, more);
        }
        ul.appendChild(li);
      }
      box.appendChild(ul);
      if (l.autres) { const m = document.createElement('div'); m.className = 'note'; m.textContent = l.autres; box.appendChild(m); }
    }
    if (l.reste) { const r = document.createElement('div'); r.className = 'poi-rest'; r.textContent = l.reste; box.appendChild(r); }
    cardEl.appendChild(box);
  }

  /** Texte de la référence du tri « près de moi ». */
  function refText() {
    if (!nearRef) return '';
    if (nearRef.source === 'gps') {
      const hh = nearRef.at ? new Date(nearRef.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '';
      return `Autour de votre position (relevée à ${hh}${nearRef.acc ? ', précision ±' + Math.round(nearRef.acc) + ' m' : ''}).`;
    }
    return 'Autour du centre de la carte.';
  }

  /**
   * Ligne d'une commune.
   * @param {ZonesModel} model @param {import('../core/zones.js').ZoneStat} s @param {string} [extra] texte secondaire (distance…)
   * @param {{zone:number,total:number,found:number}[]|null} [poiCounts] compteurs de lieux par zone
   * @returns {Ligne}
   */
  function ligneCommune(model, s, extra, poiCounts) {
    const z = model.zones[s.zone];
    const pcnt = poiCounts ? poiCounts[s.zone] : null;
    return {
      type: 'commune', zone: s.zone, nom: z.name, pct: fmtPct(s.pct), valeur: s.pct, selectionnee: s.zone === selected,
      maitrisee: mstate.get(s.zone)?.state === 'mastered', souvenirs: svZone(s.zone),
      lieux: pcnt && pcnt.total > 0 ? { trouves: pcnt.found, total: pcnt.total } : null,
      detail: `reste ${fmtKm2(s.accessible - s.explored, ctx.cellM)}` + (pcnt && pcnt.total > 0 ? ` · lieux ${pcnt.found}/${pcnt.total}` : '') + (extra ? ' · ' + extra : '') + (freeNow ? ' · avec souvenirs' : ''),
      ouvrir: () => select(s.zone, true),
    };
  }

  /**
   * Description du fil d'Ariane : Île-de-France › Essonne › Paris-Saclay ; le dernier maillon est le nœud courant.
   * @param {ZonesModel} model @returns {NonNullable<Liste['fil']>|null} null : pas de hiérarchie
   */
  function decrireFil(model) {
    const tree = model.tree;
    if (!tree) return null;
    /** @type {string[]} */
    const chain = [];
    for (let id = navId === ALL ? '' : navId; id; id = tree.nodes.get(id)?.parent ?? null) chain.unshift(id);
    // Département unique d'une région (DOM) : maillon sauté, « Régions › Guadeloupe › Cap Excellence ». Quand on EST sur ce département,
    // la région (maillon précédent) devient le maillon courant.
    for (let i = chain.length - 1; i >= 0; i--) if (isSoleDept(tree, chain[i])) chain.splice(i, 1);
    // Plusieurs régions : un maillon « Régions » au-dessus de la racine (bouton, ou texte courant au niveau des régions).
    if (tree.roots.length > 1) chain.unshift(ALL);
    return chain.map((id, i) => ({
      id, libelle: id === ALL ? 'Régions' : nodeLabel(tree, id), courant: i === chain.length - 1,
      aller: () => { if (id === ALL) goRegions(); else goTo(id, true); },
    }));
  }

  /** Dessine le fil d'Ariane : chaque ancêtre est un bouton (remonter), le nœud courant est un texte. @param {NonNullable<Liste['fil']>} fil */
  function dessinerFil(fil) {
    const frag = document.createDocumentFragment();
    fil.forEach((c, i) => {
      if (i > 0) { const sep = document.createElement('span'); sep.className = 'crumb-sep'; sep.setAttribute('aria-hidden', 'true'); sep.textContent = '›'; frag.appendChild(sep); }
      if (c.courant) {
        const cur = document.createElement('span'); cur.className = 'crumb cur'; cur.setAttribute('aria-current', 'location'); cur.textContent = c.libelle;
        frag.appendChild(cur);
      } else {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'crumb'; b.textContent = c.libelle;
        b.addEventListener('click', c.aller);
        frag.appendChild(b);
      }
    });
    crumbsEl.hidden = false;
    crumbsEl.replaceChildren(frag);
  }

  /**
   * Ligne d'un nœud (département ou groupe) : nom, %, nombre de communes, lieux x / y, reste à parcourir, compteur
   * « Communes maîtrisées X / Y » ; toucher = descendre d'un niveau.
   * @param {ZonesModel} model @param {import('../core/areas.js').AreaChild} c @param {import('../core/areas.js').AreaAgg} a @param {string} [extra]
   * @returns {Ligne}
   */
  function ligneNoeud(model, c, a, extra) {
    const leaves = model.tree?.nodes.get(c.id)?.leafCount ?? 0;
    return {
      type: 'noeud', id: c.id, nom: c.name, pct: pctText(a.pct), valeur: a.pct ?? 0, maitrisee: !!a.golden, souvenirs: svNode(c.id),
      lieux: a.poiTotal > 0 ? { trouves: a.poiFound, total: a.poiTotal } : null,
      detail: `${leaves} commune${leaves > 1 ? 's' : ''}` + (a.poiTotal > 0 ? ` · lieux ${a.poiFound}/${a.poiTotal}` : '')
        + ` · reste ${fmtKm2(a.accessible - a.explored, ctx.cellM)}` + (extra ? ' · ' + extra : '') + (freeNow ? ' · avec souvenirs' : ''),
      villes: a.masterable > 0 ? `Communes maîtrisées : ${a.mastered} / ${a.masterable}` : null,
      ouvrir: () => goTo(c.id, true),
    };
  }

  /** Élément de liste d'une ligne. @param {Ligne} l @returns {HTMLElement} */
  function dessinerLigne(l) {
    const li = document.createElement('li');
    if (l.type === 'titre') { li.className = 'zlevel'; li.textContent = l.texte ?? ''; return li; }
    if (l.type === 'section') { li.className = 'zsec'; li.textContent = l.texte ?? ''; return li; }
    if (l.type === 'departement') {
      li.className = 'zgroup';
      const t = document.createElement('span'); t.textContent = l.nom ?? '';
      const p = document.createElement('span'); p.textContent = l.pct ?? '';
      if (l.maitrise) { const mm = document.createElement('span'); mm.className = 'zmast'; mm.textContent = l.maitrise; li.append(t, p, mm, bar(l.valeur ?? 0)); }
      else li.append(t, p, bar(l.valeur ?? 0));
      return li;
    }
    const noeud = l.type === 'noeud';
    const b = document.createElement('button'); b.type = 'button';
    if (noeud) { b.className = 'zrow znode'; b.dataset.node = l.id; }
    else { b.className = 'zrow'; b.dataset.z = String(l.zone); if (l.selectionnee) b.classList.add('sel'); }
    const top = document.createElement('div'); top.className = 'ztop';
    const nm = document.createElement('span'); nm.className = 'zname'; nm.textContent = l.nom ?? '';
    if (l.maitrisee) { const bd = document.createElement('span'); bd.className = 'badge-m'; bd.textContent = 'Maîtrisée'; nm.append(' ', bd); }
    const pc = document.createElement('span'); pc.className = 'zpct'; pc.textContent = l.pct ?? '';
    top.append(nm, pc);
    if (l.souvenirs) { const t = document.createElement('span'); t.className = 'zsouv'; t.textContent = l.souvenirs; t.title = 'Souvenirs : vus en photo ou déclarés, hors exploré'; t.setAttribute('aria-label', 'Souvenirs ' + l.souvenirs); top.appendChild(t); }
    if (noeud) { const go = document.createElement('span'); go.className = 'zgo'; go.setAttribute('aria-hidden', 'true'); go.textContent = '›'; top.appendChild(go); }
    const sub = document.createElement('div'); sub.className = 'zsub'; sub.textContent = l.detail ?? '';
    b.append(top, bar(l.valeur ?? 0), sub);
    if (l.villes) { const m = document.createElement('div'); m.className = 'zmast'; m.textContent = l.villes; b.appendChild(m); }
    if (l.ouvrir) b.addEventListener('click', l.ouvrir);
    li.appendChild(b);
    return li;
  }

  /**
   * Toutes les entrées cherchables : départements, groupes et communes (pas la racine). Construit une fois par hiérarchie.
   * @param {ZonesModel} model
   * @returns {import('../core/areas.js').AreaChild[]}
   */
  function candidates(model) {
    const tree = model.tree;
    if (!tree) return [];
    if (candCache && candCache.tree === tree) return candCache.list;
    /** @type {import('../core/areas.js').AreaChild[]} */
    const list = [];
    for (const n of tree.nodes.values()) if (n.parent !== null) list.push({ id: n.id, kind: n.kind, level: n.level, zone: null, name: nodeLabel(tree, n.id) });
    // Zone fantôme (R4a : numéro d'un morceau non installé) : pas de feuille (leafIdOfZone null), jamais proposée à la recherche.
    for (let i = 0; i < tree.zoneCount; i++) if (tree.leafIdOfZone[i] !== null) list.push({ id: tree.leafIdOfZone[i], kind: 'commune', level: 3, zone: i, name: tree.zones[i].name });
    candCache = { tree, list };
    return list;
  }

  /** Une fois la hiérarchie chargée : étiquettes des départements sur la carte (source GeoJSON locale). @param {ZonesModel} model */
  function setDeptLabels(model) {
    if (deptLabelsDone || !model.tree) return;
    try {
      const src = map.getSource(DEPT_LABEL_SOURCE);
      if (!src) return;
      const features = [];
      for (const n of model.tree.nodes.values()) {
        if (n.kind !== 'dept') continue;
        features.push({ type: 'Feature', properties: { name: nodeLabel(model.tree, n.id) }, geometry: { type: 'Point', coordinates: [n.centroid[1], n.centroid[0]] } });
      }
      src.setData({ type: 'FeatureCollection', features });
      deptLabelsDone = true;
    } catch (e) { warnOnce('étiquettes de départements', e); }
  }

  /** Description de départ : rien de neuf à montrer. @returns {Liste} */
  function listeVide() {
    return { etat: 'attente', message: '', erreur: false, libre: false, hierarchie: false, niveau: null, retour: null, synthese: null, proche: null, lignes: null, page: null,
      tri: sortEl.value, filtre: mfilterEl.value, recherche: searchEl.value, brouillard: fogEl.checked };
  }

  /** Description interrompue par une erreur : la liste affichée reste. @param {Liste} d @param {string} message @returns {Liste} */
  function echec(d, message) { d.etat = 'erreur'; d.message = message; d.erreur = true; return d; }

  /** Change de page et remonte en haut de la liste. @param {number} n indice à partir de 0 */
  function allerPage(n) {
    page = Math.max(0, Math.trunc(n) || 0); void render(); scrollEl.scrollTop = 0;
  }

  /**
   * Calcule la description de la liste au niveau courant (et repose au besoin les couleurs et étiquettes de la carte).
   * @param {ZonesModel} model @returns {Liste}
   */
  function decrire(model) {
    const d = listeVide();
      const sb = dstats(model);
      if (!sb.ok) return echec(d, 'Calcul impossible : ' + sb.error);
      const b = sb.data;
      freeNow = sb.withS;
      d.libre = freeNow;
      const pst = model.getPoi();
      const pcounts = pst.ok ? pst.data.counts : null;
      // Maîtrise (second canal) : états, compteurs globaux / par département, filtre.
      const mv = ctx.getMastery ? ctx.getMastery() : null;
      const mlist = mv ? mv.states() : null;
      mstate = new Map(mlist ? mlist.map((/** @type {any} */ x) => [x.zone, x]) : []);
      const msum = mv ? mv.summary() : null;
      /** @type {Map<string, {mastered:number, masterable:number}>} */
      const mdept = new Map((mv ? mv.byDept() : []).map((/** @type {any} */ d) => [d.dept, d]));
      /** @type {Set<number>|null} */
      let allowed = null;
      if (mlist && mfilterEl.value !== 'all') {
        const fr = filterMastery(mlist, /** @type {any} */ (mfilterEl.value));
        if (fr.ok) allowed = new Set(fr.data.map((x) => x.zone));
      }
      const pass = (/** @type {number} */ zone) => !allowed || allowed.has(zone);
      // Hiérarchie : agrégats par nœud (repli sur la liste plate si elle est indisponible).
      const tree = model.tree;
      /** Mode libre : agrégats recalculés sur les stats d'union (mêmes règles Σ/Σ) ; sinon ceux du modèle, strictement comme avant. */
      let aggRes = null;
      if (tree) {
        if (freeNow && sv()) {
          const m = sv().displayAgg(tree, b, mlist);
          aggRes = m ? { ok: true, error: null, data: m } : { ok: false, error: 'agrégats affichés impossibles', data: null };
        } else aggRes = model.getAreaAgg(mlist);
      }
      if (aggRes && !aggRes.ok) warnOnce('agrégats', aggRes.error);
      const agg = aggRes && aggRes.ok ? aggRes.data : null;
      const hier = !!(tree && agg);
      if (pushedVersion !== model.version) pushChoropleth(model, b);
      if (hier) setDeptLabels(model);
      if (tree && navId === ALL && tree.roots.length < 2) navId = landingNode(tree, tree.roots[0]);
      if (tree && navId !== ALL && (!navId || !tree.nodes.has(navId))) navId = landingNode(tree, tree.roots[0]);
      d.hierarchie = hier;
      d.message = sortEl.value === 'near' ? locNote : ''; d.erreur = !!locNote;

      const key = sortEl.value;
      const q = norm(searchEl.value.trim());
      /** Lignes à afficher, dans l'ordre (toutes pages) ; seule la page courante est ensuite construite dans le DOM. */
      /** @type {{s?:any, child?:import('../core/areas.js').AreaChild, extra:string}[]} */
      const entries = [];
      let grouped = false;
      /** @type {string} titre de la liste (niveau courant) */
      let levelTitle = '';
      d.proche = { visible: key === 'near', reference: null };
      if (hier && tree && agg) {
        d.fil = decrireFil(model);
        const haut = d.fil && d.fil.length > 1 ? d.fil[d.fil.length - 2] : null;
        d.retour = haut ? { id: haut.id, libelle: haut.libelle, aller: haut.aller } : null;
        /** Niveau « Régions » : somme des racines (Σ explorées / Σ accessibles, jamais une moyenne de pourcentages). */
        const rootsAgg = () => {
          let e = 0, a = 0, m = 0, mm = 0;
          for (const r of tree.roots) { const x = agg.get(r); if (x) { e += x.explored; a += x.accessible; m += x.mastered; mm += x.masterable; } }
          return { explored: e, accessible: a, pct: a > 0 ? e / a : null, mastered: m, masterable: mm };
        };
        const cur = navId === ALL ? rootsAgg() : agg.get(navId);
        // Une ligne (visible aussi feuille réduite) ; le détail (cellules) est dans l'infobulle.
        const svSum = navId === ALL ? '' : svNode(navId);
        d.synthese = {
          large: !!svSum || freeNow, // deux lignes autorisées quand la mention souvenirs s'ajoute
          texte: `${navId === ALL ? 'Toutes les régions' : nodeLabel(tree, navId)} : ${cur ? pctText(cur.pct) : '—'} découvert` + (freeNow ? ' avec souvenirs' : '') + (svSum ? ` · souvenirs ${svSum}` : '') + (cur && mlist ? ` · ${cur.mastered} / ${cur.masterable} communes maîtrisées` : ''),
          detail: cur ? `${fmtInt(cur.explored)} / ${fmtInt(cur.accessible)} cellules accessibles explorées` : '',
        };
        /** @type {import('../core/areas.js').AreaChild[]} */
        let base;
        if (q) base = candidates(model);
        else {
          const ch = childrenOf(tree, navId === ALL ? null : navId);
          if (!ch.ok) return echec(d, 'Niveau illisible : ' + ch.error);
          // Noms courts à l'écran, y compris pour le tri par nom (l'ordre affiché est l'ordre alphabétique affiché).
          base = ch.data.map((c) => (c.zone === null ? { ...c, name: nodeLabel(tree, c.id) } : c));
        }
        // Filtre de maîtrise appliqué au niveau courant : une commune selon son état, un nœud selon ses villes maîtrisées.
        /** @type {Map<string,number>} */
        const almostBy = new Map();
        if (mlist && mfilterEl.value === 'almost') {
          for (const m of mlist) {
            if (m.state !== 'open' || m.total - m.found !== 1) continue;
            for (let id = /** @type {string|null} */ (tree.parentOfZone[m.zone]); id; id = tree.nodes.get(id)?.parent ?? null) almostBy.set(id, (almostBy.get(id) ?? 0) + 1);
          }
        }
        const mf = mfilterEl.value;
        const passChild = (/** @type {import('../core/areas.js').AreaChild} */ c) => {
          if (!mlist || mf === 'all') return true;
          if (c.zone !== null) return pass(c.zone);
          const a = agg.get(c.id);
          if (!a) return false;
          return mf === 'mastered' ? a.golden : mf === 'almost' ? (almostBy.get(c.id) ?? 0) > 0 : mf === 'none' ? a.masterable === 0 : true;
        };
        const items = base.filter((c) => (!q || norm(c.name).includes(q)) && passChild(c));
        /** @param {import('../core/areas.js').AreaChild} c extra de recherche : où se trouve le résultat */
        const where = (c) => {
          if (!q) return '';
          const par = c.zone !== null ? tree.parentOfZone[c.zone] : tree.nodes.get(c.id)?.parent;
          return par ? nodeLabel(tree, par) : '';
        };
        if (key === 'near') {
          if (!nearRef) nearRef = { ...centreRef(), source: 'center' };
          if (d.proche) d.proche.reference = refText();
          const r = rankNearNodes(tree, items, agg, nearRef.lat, nearRef.lon, model.cfg);
          if (!r.ok) return echec(d, 'Classement impossible : ' + r.error);
          const byId = new Map(items.map((c) => [c.id, c]));
          for (const it of r.data) {
            const c = byId.get(it.id);
            if (c) entries.push({ child: c, extra: [where(c), `à ${it.distKm < 0.05 ? '0' : it.distKm.toFixed(1).replace('.', ',')} km`].filter(Boolean).join(' · ') });
          }
          if (r.data.length === 0 && items.length > 0) { d.message = `Aucune zone à moins de ${model.cfg.zones.nearKm} km de ce point (hors des régions couvertes ?).`; d.erreur = false; }
        } else {
          const sortKey = /** @type {'pctAsc'|'pctDesc'|'remainingDesc'|'poiRemainingAsc'|'name'} */ (key === 'poiRemaining' ? 'poiRemainingAsc' : key);
          const so = sortNodes(items, agg, sortKey);
          if (!so.ok) return echec(d, 'Tri impossible : ' + so.error);
          for (const c of so.data) entries.push({ child: c, extra: where(c) });
        }
        if (q) levelTitle = `Résultats de la recherche · ${entries.length}`;
        else {
          const kinds = new Set(base.map((c) => c.kind));
          const nm = kinds.size === 1 && kinds.has('region') ? 'Régions' : kinds.size === 1 && kinds.has('dept') ? 'Départements' : kinds.size === 1 && kinds.has('commune') ? 'Communes' : kinds.has('commune') ? 'Groupes et communes' : 'Groupes de communes';
          levelTitle = `${nm} · ${entries.length}${entries.length !== base.length ? ' sur ' + base.length : ''}`;
        }
      } else {
        // Repli : liste plate des communes (hiérarchie indisponible), comme avant le Lot 1.
        d.fil = null;
        // Une seule ligne (visible aussi feuille réduite) ; le détail (cellules) est dans l'infobulle.
        d.synthese = {
          large: null, // liste plate : la classe de la synthèse n'est pas touchée
          texte: `${model.packs && model.packs.ids && model.packs.ids.length > 0 ? 'Régions installées' : 'Île-de-France'} : ${fmtPct(b.total.pct)} découvert` + (freeNow ? ' avec souvenirs' : '') + (msum ? ` · ${msum.mastered} / ${msum.masterable} communes maîtrisées` : ''),
          detail: `${fmtInt(b.total.explored)} / ${fmtInt(b.total.accessible)} cellules accessibles explorées`,
        };
        const add = (/** @type {any} */ st, /** @type {string} */ extra) => { entries.push({ s: st, extra }); };
        if (key === 'near') {
          if (!nearRef) nearRef = { ...centreRef(), source: 'center' };
          if (d.proche) d.proche.reference = refText();
          const r = model.rankNear(nearRef.lat, nearRef.lon);
          if (!r.ok) return echec(d, 'Classement impossible : ' + r.error);
          const items = r.data.filter((it) => (!q || norm(it.name).includes(q)) && pass(it.zone));
          for (const it of items) add(b.stats[it.zone], `à ${it.distKm < 0.05 ? '0' : it.distKm.toFixed(1).replace('.', ',')} km`);
          if (r.data.length === 0) { d.message = `Aucune zone à moins de ${model.cfg.zones.nearKm} km de ce point (hors des régions couvertes ?).`; d.erreur = false; }
        } else {
          /** @type {{ok:boolean, error?:string, data:any[]}} */
          let sorted;
          if (key === 'poiRemaining' && mlist) {
            // « Lieux restants » : les communes les plus proches de la maîtrise d'abord (core/mastery.js).
            const so = sortByPoiRemaining(mlist, model.zones);
            sorted = so.ok ? { ok: true, data: so.data.map((x) => b.stats[x.zone]) } : { ok: false, error: so.error, data: [] };
          } else {
            sorted = model.sorted(/** @type {'pctAsc'|'pctDesc'|'name'|'remainingDesc'} */ (key === 'poiRemaining' ? 'remainingDesc' : key));
          }
          if (!sorted.ok) return echec(d, 'Tri impossible : ' + sorted.error);
          const items = sorted.data.filter((s) => (!q || norm(model.zones[s.zone].name).includes(q)) && pass(s.zone));
          if (groupEl.checked) {
            // Regroupement par département, % départemental en en-tête ; l'ordre dans le groupe suit le tri choisi.
            for (const d of b.byDept) {
              const inDept = items.filter((s) => model.zones[s.zone].dept === d.dept);
              if (inDept.length === 0) continue;
              grouped = true;
              for (const s of inDept) add(s, '');
            }
          } else {
            for (const s of items) add(s, '');
          }
        }
      }
      // Niveau « Régions » : métropole puis outre-mer, séparés par un en-tête discret (tri stable : l'ordre choisi est gardé dans chaque
      // section ; aucun effet sur les agrégats). Seulement s'il y a des régions des deux sortes et hors recherche.
      /** @type {Map<string,string>} id de région -> section */
      const secOf = new Map();
      if (tree && agg && navId === ALL && !q) {
        const sec = (/** @type {any} */ e) => (e.child && isOverseasRegion(tree.nodes.get(e.child.id)) ? 'Outre-mer' : 'Métropole');
        const kinds = new Set(entries.map(sec));
        if (kinds.size > 1) {
          const metro = entries.filter((e) => sec(e) === 'Métropole'), om = entries.filter((e) => sec(e) === 'Outre-mer');
          entries.splice(0, entries.length, ...metro, ...om);
          for (const e of entries) if (e.child) secOf.set(e.child.id, sec(e));
        }
      }
      // Hiérarchie : la page affichée est celle qui contient la zone sélectionnée (sélection par la carte ou « Voir dans Zones »).
      if (revealSel && selected >= 0) {
        const idx = entries.findIndex((e) => (e.child ? e.child.zone : e.s?.zone) === selected);
        if (idx >= 0) page = Math.floor(idx / PAGE);
      }
      revealSel = false;
      // Pagination : PAGE lignes par page (hauteur du défilement bornée), en-tête de département répété si le groupe continue.
      const count = entries.length;
      const pages = Math.max(1, Math.ceil(count / PAGE));
      if (page >= pages) page = pages - 1;
      /** @type {Ligne[]} */
      const lignes = [];
      if (levelTitle) lignes.push({ type: 'titre', texte: levelTitle });
      /** @type {string|null} */
      let curDept = null;
      /** @type {string|null} */
      let curSec = null;
      for (const e of entries.slice(page * PAGE, (page + 1) * PAGE)) {
        if (e.child && secOf.size) {
          const sc = secOf.get(e.child.id) ?? null;
          if (sc && sc !== curSec) { curSec = sc; lignes.push({ type: 'section', texte: sc }); }
        }
        if (e.child && agg) {
          lignes.push(e.child.zone !== null ? ligneCommune(model, b.stats[e.child.zone], e.extra, pcounts) : ligneNoeud(model, e.child, /** @type {any} */ (agg.get(e.child.id)), e.extra));
          continue;
        }
        const dept = model.zones[e.s.zone].dept;
        if (grouped && dept !== curDept) {
          curDept = dept;
          const dp = b.byDept.find((x) => x.dept === dept);
          if (dp) {
            const md = mdept.get(dp.dept);
            lignes.push({
              type: 'departement', dept: dp.dept, nom: `${DEPT_NAMES[/** @type {keyof typeof DEPT_NAMES} */ (dp.dept)] ?? 'Département'} (${dp.dept})`, pct: fmtPct(dp.pct), valeur: dp.pct,
              maitrise: md ? `Communes maîtrisées : ${md.mastered} / ${md.masterable}` : null,
            });
          }
        }
        lignes.push(ligneCommune(model, e.s, e.extra, pcounts));
      }
      d.lignes = lignes;
      if (pages > 1) d.page = { num: page + 1, total: pages, aller: allerPage };
      d.niveau = { id: hier ? navId : '', titre: levelTitle };
      if (count === 0 && !d.message) { d.message = q ? 'Aucune zone ne correspond à la recherche.' : mfilterEl.value !== 'all' ? 'Aucune zone à ce niveau ne correspond au filtre.' : 'Aucune zone.'; d.erreur = false; }
      d.etat = 'ok';
      return d;
  }

  /** Dessine la description dans le panneau. @param {Liste} d */
  function dessiner(d) {
    if (d.niveau || d.synthese) freeBanner.hidden = !d.libre;
    if (d.lignes) { const gl = groupEl.closest('label'); if (gl) gl.style.display = d.hierarchie ? 'none' : ''; } // « Par département » : remplacé par le niveau Départements
    if (d.proche) { nearBox.hidden = !d.proche.visible; if (d.proche.reference !== null) refEl.textContent = d.proche.reference; }
    if (d.fil === null) { crumbsEl.hidden = true; crumbsEl.replaceChildren(); } else if (d.fil) dessinerFil(d.fil);
    if (d.synthese) {
      if (d.synthese.large !== null) summaryEl.classList.toggle('wrap', d.synthese.large);
      summaryEl.textContent = d.synthese.texte; summaryEl.title = d.synthese.detail;
    }
    say(d.message, d.erreur);
    if (!d.lignes) return;
    const frag = document.createDocumentFragment();
    for (const l of d.lignes) frag.appendChild(dessinerLigne(l));
    if (d.page) {
      const pg = d.page;
      const li = document.createElement('li'); li.className = 'zmore';
      const mk = (/** @type {string} */ label, /** @type {number} */ to, /** @type {boolean} */ off) => {
        const bt = document.createElement('button'); bt.type = 'button'; bt.className = 'btn small'; bt.textContent = label; bt.disabled = off;
        bt.addEventListener('click', () => pg.aller(to));
        return bt;
      };
      const lab = document.createElement('span'); lab.className = 'zpage'; lab.textContent = `Page ${pg.num} / ${pg.total}`;
      li.append(mk('Précédent', pg.num - 2, pg.num === 1), lab, mk('Suivant', pg.num, pg.num >= pg.total));
      frag.appendChild(li);
    }
    listEl.replaceChildren(frag);
  }

  /** Recalcule (si besoin) la liste, le fil d'Ariane et le résumé, puis les donne au présentateur ou les dessine. */
  async function render() {
    const token = ++renderToken;
    if (mode !== 'communes') return; // bascule « Domaines skiables » ou « Itinéraires » affichée : le rendu des communes est suspendu (reprend au retour)
    try {
      const model = ctx.getModel();
      if (!model) {
        const message = ctx.getModelError() || 'Chargement des données de zones…', erreur = !!ctx.getModelError();
        if (presentateur) { presente('liste', { ...listeVide(), etat: erreur ? 'erreur' : 'attente', message, erreur, lignes: [] }); return; }
        listEl.replaceChildren(); summaryEl.textContent = ''; summaryEl.removeAttribute('title'); crumbsEl.hidden = true;
        say(message, erreur);
        return;
      }
      if (!model.statsReady()) {
        say('Calcul des pourcentages…');
        // Laisse le navigateur afficher le message avant un calcul qui peut prendre ~1 s sur téléphone.
        await new Promise((r) => setTimeout(r, 30));
        if (token !== renderToken) return;
      }
      const d = decrire(model);
      if (presentateur) presente('liste', d); else dessiner(d);
      if (d.lignes && selected >= 0) renderCard(model);
    } catch (e) {
      console.error('zones-view | affichage de la liste impossible', e);
      say('Affichage impossible : ' + (e instanceof Error ? e.message : String(e)), true);
    }
  }

  /** Une position ponctuelle, uniquement sur clic. */
  function locate() {
    try {
      sortEl.value = 'near'; updateTools();
      if (!navigator.geolocation) { nearRef = null; locNote = 'Cet appareil ne fournit pas la géolocalisation : tri autour du centre de la carte.'; void render(); return; }
      if (!window.isSecureContext) { nearRef = null; locNote = 'La position exige une connexion HTTPS : tri autour du centre de la carte.'; void render(); return; }
      say('Recherche de votre position…');
      navigator.geolocation.getCurrentPosition((p) => {
        nearRef = { lat: p.coords.latitude, lon: p.coords.longitude, source: 'gps', acc: p.coords.accuracy, at: Date.now() };
        locNote = '';
        sortEl.value = 'near'; updateTools();
        void render();
      }, (err) => {
        nearRef = null;
        const why = err && err.code === 1 ? 'Position refusée (autorisez la localisation pour ce site dans les réglages du navigateur).'
          : err && err.code === 3 ? 'La position a mis trop de temps à répondre.' : 'Position indisponible.';
        locNote = why + ' Tri autour du centre de la carte.';
        sortEl.value = 'near'; updateTools();
        void render();
      }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 });
    } catch (e) {
      console.error('zones-view | géolocalisation impossible', e);
      nearRef = null; locNote = 'Position indisponible : tri autour du centre de la carte.'; void render();
    }
  }

  function open() {
    try {
      if (ctx.onOpen) ctx.onOpen();
      opened = true;
      panel.hidden = false;
      snapSheet.refresh(); // la feuille vient d'être affichée : hauteurs recalculées d'après l'écran courant
      page = 0;
      // Une commune est déjà sélectionnée (feuille du bas, « Voir dans Zones ») : la liste s'ouvre sur ses sœurs.
      try {
        const m = ctx.getModel();
        if (m && m.tree && selected >= 0) { navId = m.tree.parentOfZone[selected]; revealSel = true; }
      } catch (e) { warnOnce('ouverture sur la sélection', e); }
      setLayers(true);
      if (mode === 'domains' && dv) dv.show(); // la carte reprend les tracés du domaine ouvert
      if (mode === 'routes' && rv) rv.show();
      renderSheet(); // masque la feuille du bas : la fiche complète est dans le panneau
      try { const mv = ctx.getMastery ? ctx.getMastery() : null; if (mv) mv.sync(); } catch (e) { warnOnce('maîtrise', e); }
      const fog = ctx.getFog();
      if (fog) fog.setVisible(fogEl.checked);
      void render();
    } catch (e) { console.error('zones-view | ouverture impossible', e); }
  }

  function close() {
    try {
      opened = false;
      closePop(); setSearch(false);
      panel.hidden = true;
      if (mode === 'domains' && dv) dv.hide(); // les tracés de domaine quittent la carte (le mode est retenu pour la prochaine ouverture)
      if (mode === 'routes' && rv) rv.hide();
      setLayers(false);
      const fog = ctx.getFog();
      if (fog) fog.setVisible(true);
      renderSheet(); // la zone sélectionnée (s'il y en a une) repasse dans la feuille du bas
    } catch (e) { console.error('zones-view | fermeture impossible', e); }
  }

  /** Les plans ont changé (import, direct, recalcul) : on met à jour la vue si elle est ouverte. */
  function notifyChanged() {
    const model = ctx.getModel();
    if (model) model.invalidate();
    if (!opened) scheduleMapSync(); // DZ7 : les noms de la carte d'accueil suivent la découverte
    if (!opened && selected < 0) return;
    if (changeTimer) clearTimeout(changeTimer);
    changeTimer = setTimeout(() => { changeTimer = null; if (opened) void render(); else renderSheet(); }, 400);
  }

  // --- Branchements ---
  $('btn-zones').addEventListener('click', () => { if (opened) close(); else open(); });
  $('zones-close').addEventListener('click', close);
  searchBtn.addEventListener('click', () => setSearch(searchBar.hidden));
  pops.sort.btn.addEventListener('click', () => togglePop('sort'));
  pops.filter.btn.addEventListener('click', () => togglePop('filter'));
  // Un tap hors du menu (ou Échap) le referme ; Échap dans le champ referme la recherche.
  document.addEventListener('pointerdown', (ev) => {
    try {
      if (!popOpen) return;
      const t = /** @type {Node} */ (ev.target);
      if (pops[popOpen].pop.contains(t) || pops[popOpen].btn.contains(t)) return;
      closePop();
    } catch (e) { warnOnce('tap hors menu', e); }
  }, true);
  document.addEventListener('keydown', (ev) => {
    try {
      if (ev.key !== 'Escape' || !opened) return;
      if (popOpen) { const b = pops[popOpen].btn; closePop(); b.focus(); } else if (!searchBar.hidden) { setSearch(false); searchBtn.focus(); }
    } catch (e) { warnOnce('touche Échap', e); }
  });
  /** Le tri vient de changer (menu ou présentateur). */
  function triChange() {
    page = 0;
    updateTools();
    if (sortEl.value !== 'near') closePop(); // « près de moi » garde le menu ouvert (position, centre de la carte)
    if (sortEl.value === 'near' && (!nearRef || nearRef.source === 'center')) nearRef = { ...centreRef(), source: 'center' };
    void render();
  }
  const grouperChange = () => { page = 0; void render(); };
  const filtreChange = () => { page = 0; updateTools(); void render(); };
  const brouillardChange = () => { updateTools(); const fog = ctx.getFog(); if (fog && opened) fog.setVisible(fogEl.checked); };
  sortEl.addEventListener('change', triChange);
  groupEl.addEventListener('change', grouperChange);
  mfilterEl.addEventListener('change', filtreChange);
  fogEl.addEventListener('change', brouillardChange);
  updateTools();
  let searchTimer = /** @type {ReturnType<typeof setTimeout>|null} */ (null);
  searchEl.addEventListener('input', () => { if (snapSheet.get() === 'peek' && window.innerWidth < 700) snapSheet.set('half'); if (searchTimer) clearTimeout(searchTimer); searchTimer = setTimeout(() => { page = 0; void render(); }, 150); });
  $('zones-locate').addEventListener('click', locate);
  /** « Centre de la carte » : référence du tri « près de moi ». */
  function centrer() { nearRef = { ...centreRef(), source: 'center' }; locNote = ''; page = 0; void render(); }
  $('zones-center').addEventListener('click', centrer);
  $('zs-more').addEventListener('click', () => { open(); });
  $('zs-close').addEventListener('click', clearSelection);
  // Clic sur la carte : fiche de la zone touchée (zone déterminée par le raster précis, pas par les tuiles).
  //  - panneau « Zones » ouvert : descend d'un niveau de la hiérarchie (une commune : fiche dans le panneau + recadrage) ;
  //  - aucun panneau ouvert : feuille du bas, sans recadrer (l'utilisateur vient de choisir ce point) ;
  //  - un autre panneau est ouvert (sortie en direct…) : rien.
  map.on('click', (/** @type {any} */ ev) => {
    try {
      if (!opened && document.body.classList.contains('panel-open')) return;
      if (opened && mode !== 'communes') return; // domaines ou itinéraires affichés : un toucher de carte ne choisit pas de commune
      if (!opened && ctx.carteOccupee?.()) return; // idem pour les écrans ski et itinéraires de la nouvelle interface
      if (!opened && ctx.poiHit && ctx.poiHit(ev.point)) return; // carte d'accueil : toucher d'un repère de lieu => sa feuille s'ouvre (poi-ui.js), pas de zone choisie
      const model = ctx.getModel();
      if (!model) return;
      const z = model.zoneAt(ev.lngLat.lat, ev.lngLat.lng);
      if (z >= 0) { if (opened && model.tree) descendTo(model, z); else select(z, opened); }
      else if (!opened) clearSelection();
    } catch (e) { console.error('zones-view | clic sur la carte', e); }
  });
  setLayers(false); // contour de sélection visible dès le départ, voile masqué

  /**
   * Les souvenirs ont changé (import, suppression, mode libre, % recalculés) : couleurs de la carte et affichages sont reposés.
   * N'invalide PAS le modèle de découverte (aucun plan de découverte n'a bougé).
   */
  function restyle() {
    try { pushedVersion = -1; renderSheet(); if (opened) void render(); else scheduleMapSync(); } catch (e) { warnOnce('mise à jour des souvenirs', e); }
  }

  // --- Bascule « Communes · Domaines skiables » (D7).
  const modeBar = $('zones-mode');
  const modeBtns = { communes: $('zones-mode-communes'), domains: $('zones-mode-domains'), routes: $('zones-mode-routes') };
  /** Vue des domaines (liste, fiche) : créée seulement si le contrôleur existe ; une panne de création laisse les communes intactes. */
  /** @type {ReturnType<typeof setupDomainsView>|null} */
  let dv = null;
  try {
    if (ctx.getDomains) {
      dv = setupDomainsView({
        getSnapshot: () => { const d = ctx.getDomains ? ctx.getDomains() : null; return d ? d.get() : null; },
        getData: () => { const d = ctx.getDomains ? ctx.getDomains() : null; return d ? d.getData() : Promise.resolve({ ok: false, error: 'domaines indisponibles', data: null }); },
        fitBBox,
        ensureHalf: () => { if (window.innerWidth < 700 && snapSheet.get() !== 'half') snapSheet.set('half'); },
        getCenter: () => { const c = map.getCenter(); return { lat: c.lat, lon: c.lng }; },
        onFocus: (f) => { try { if (ctx.onDomainsFocus) ctx.onDomainsFocus(f); } catch (e) { warnOnce('carte des domaines', e); } },
      });
    }
  } catch (e) { console.error('zones-view | vue des domaines indisponible', e); dv = null; }

  // --- Troisième choix « Itinéraires » (conception §6.3) : vue créée seulement si le contrôleur existe ; une panne laisse le reste intact.
  /** @type {ReturnType<typeof setupRoutesView>|null} */
  let rv = null;
  try {
    if (ctx.getRoutes) {
      const routes = () => (ctx.getRoutes ? ctx.getRoutes() : null);
      rv = setupRoutesView({
        getSnapshot: () => { const r = routes(); return r ? r.get() : null; },
        getData: () => { const r = routes(); return r ? r.getData() : Promise.resolve({ ok: false, error: 'itinéraires indisponibles', data: null }); },
        download: () => { const r = routes(); if (r) void r.download(); },
        retry: () => { const r = routes(); if (r) r.schedule(0); },
        doneRatio: ctx.portionDoneRatio ?? 0.6,
        missingRegion: ctx.missingRegion,
        fitBBox,
        ensureHalf: () => { if (window.innerWidth < 700 && snapSheet.get() !== 'half') snapSheet.set('half'); },
        onFocus: (f) => { try { if (ctx.onRoutesFocus) ctx.onRoutesFocus(f); } catch (e) { warnOnce('carte des itinéraires', e); } },
      });
    }
  } catch (e) { console.error('zones-view | vue des itinéraires indisponible', e); rv = null; }

  /** La barre n'apparaît que s'il y a un choix à faire (domaines ou itinéraires) ; chaque bouton suit sa propre condition. */
  function updateModeBar() {
    const d = ctx.getDomains ? ctx.getDomains() : null, r = ctx.getRoutes ? ctx.getRoutes() : null;
    const hasDomains = !!dv && !!d && d.hasSki(), hasRoutes = !!rv && !!r && r.visible();
    modeBar.hidden = !hasDomains && !hasRoutes;
    modeBtns.domains.hidden = !hasDomains;
    modeBtns.routes.hidden = !hasRoutes;
    if ((mode === 'domains' && !hasDomains) || (mode === 'routes' && !hasRoutes)) setMode('communes');
  }

  /**
   * Change d'affichage : « Communes » (défaut), « Domaines skiables » ou « Itinéraires ». Les menus de tri / filtre / recherche des communes
   * sont fermés ; au retour, la liste des communes est redessinée.
   * @param {'communes'|'domains'|'routes'} m
   */
  function setMode(m) {
    try {
      if ((m === 'domains' && !dv) || (m === 'routes' && !rv)) return;
      if (m === mode) return;
      closePop(); setSearch(false);
      const was = mode;
      mode = m;
      panel.dataset.mode = m;
      for (const k of /** @type {('communes'|'domains'|'routes')[]} */ (['communes', 'domains', 'routes'])) if (modeBtns[k]) modeBtns[k].setAttribute('aria-pressed', String(m === k));
      if (was === 'domains' && dv) dv.hide();
      if (was === 'routes' && rv) rv.hide();
      if (m === 'communes') { if (opened) { void render(); scrollEl.scrollTop = 0; } return; }
      if (selected >= 0) clearSelection();
      const v = m === 'domains' ? dv : rv;
      if (v && opened) { v.show(); scrollEl.scrollTop = 0; }
    } catch (e) { console.error('zones-view | changement d\'affichage impossible', e); }
  }

  /**
   * Le contrôleur des domaines a un nouvel état (calcul fini, import...) : la bascule apparaît dès qu'il existe une sortie de ski et disparaît
   * sans (retour aux communes) ; la vue des domaines se met à jour si elle est affichée. Ne lève jamais.
   * @param {any} s
   */
  function domainsChanged(s) {
    try {
      updateModeBar();
      if (dv && mode === 'domains') dv.update();
    } catch (e) { warnOnce('bascule des domaines', e); }
  }

  /** Nouvel état des itinéraires (même principe que les domaines). Ne lève jamais. @param {any} s */
  function routesChanged(s) {
    try {
      updateModeBar();
      if (rv && mode === 'routes') rv.update();
    } catch (e) { warnOnce('bascule des itinéraires', e); }
  }
  try {
    modeBtns.communes.addEventListener('click', () => setMode('communes'));
    modeBtns.domains.addEventListener('click', () => setMode('domains'));
  } catch (e) { console.error('zones-view | bascule des domaines indisponible (éléments absents)', e); dv = null; } // les communes restent entièrement fonctionnelles
  try { modeBtns.routes.addEventListener('click', () => setMode('routes')); } catch (e) { console.error('zones-view | bascule des itinéraires indisponible (élément absent)', e); rv = null; }
  panel.dataset.mode = 'communes';

  // --- Prises de la nouvelle interface (lot L1). Mêmes états et mêmes effets que les commandes du panneau.
  /**
   * Branche (ou retire, avec null) un présentateur. La vue ouverte est aussitôt redonnée ou redessinée.
   * @param {Presentateur|null} p
   * @returns {{ok:boolean, error:string|null, data:null}}
   */
  function presenter(p) {
    try {
      presentateur = p || null;
      if (opened) void render(); else renderSheet();
      return { ok: true, error: null, data: null };
    } catch (e) {
      console.error('zones-view | présentateur non branché', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
    }
  }
  /** Contient toute erreur d'une prise. @param {string} nom @param {()=>void} fn */
  function prise(nom, fn) { try { fn(); } catch (e) { console.error('zones-view | action impossible | prise=%s', nom, e); } }
  /** Valeur d'un menu, ignorée si le menu ne la propose pas. @param {HTMLSelectElement} el @param {string} v @param {()=>void} suite */
  function choisir(el, v, suite) {
    if (![...el.options].some((o) => o.value === v)) { console.error('zones-view | choix inconnu | menu=%s valeur=%s', el.id, v); return; }
    el.value = v; suite();
  }
  const prises = {
    presenter,
    /** Descend (ou remonte) sur un nœud de la hiérarchie. */
    aller: (/** @type {string} */ id) => prise('aller', () => goTo(id, true)),
    regions: () => prise('regions', goRegions),
    /** `n` : indice de page à partir de 0 (la première page est 0). */
    page: (/** @type {number} */ n) => prise('page', () => allerPage(n)),
    trier: (/** @type {string} */ v) => prise('trier', () => choisir(sortEl, v, triChange)),
    filtrer: (/** @type {string} */ v) => prise('filtrer', () => choisir(mfilterEl, v, filtreChange)),
    rechercher: (/** @type {string} */ q) => prise('rechercher', () => { searchEl.value = String(q ?? ''); page = 0; void render(); }),
    grouper: (/** @type {boolean} */ on) => prise('grouper', () => { groupEl.checked = !!on; grouperChange(); }),
    brouillard: (/** @type {boolean} */ on) => prise('brouillard', () => { fogEl.checked = !!on; brouillardChange(); }),
    /** « Mode carte » : l'aspect « avant découverte » de la carte (voile, contours), sans ouvrir ni fermer la vue. */
    modeCarte: (/** @type {boolean} */ on) => prise('modeCarte', () => {
      setLayers(!!on);
      const fog = ctx.getFog();
      if (fog) fog.setVisible(on ? fogEl.checked : true);
    }),
    affichage: (/** @type {'communes'|'domains'|'routes'} */ m) => prise('affichage', () => {
      if (!['communes', 'domains', 'routes'].includes(m)) { console.error('zones-view | mode inconnu | mode=%s', m); return; }
      setMode(m);
    }),
    deselectionner: () => prise('deselectionner', clearSelection),
    localiser: () => prise('localiser', locate),
    centrer: () => prise('centrer', centrer),
  };

  return { ...prises, open, close, isOpen: () => opened, refresh: () => void render(), select, notifyChanged, restyle, domainsChanged, routesChanged, syncMapStates: () => { if (mapSyncTimer) { clearTimeout(mapSyncTimer); mapSyncTimer = null; } scheduleMapSync(50); }, // syncMapStates : demande explicite (démarrage), sans attendre le délai de limitation
     mode: () => mode };
}
