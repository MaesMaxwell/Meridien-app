// @ts-check
/**
 * main.js — point d'entrée de l'application (couche UI : ne touche jamais directement un fichier ou la base,
 * tout passe par origin-files.js / store-idb.js).
 *
 * Démarrage (fail fast sur la configuration, fail safe ensuite) :
 *  1. config.json -> loadConfig (invalide => écran d'erreur bloquant) ; grille dérivée, comparée à data/grid.json ;
 *  2. chargement COMPLET de pc.pmtiles et idf.pmtiles (progression affichée) ;
 *  3. création de la carte MapLibre (sans rotation ni inclinaison).
 * Aucune requête hors de l'origine : le style n'a que des URL locales, les requêtes de MapLibre passent par
 * `transformRequest` qui refuse tout ce qui n'est pas de l'origine.
 */
import * as maplibregl from '../../vendor/maplibre-gl/maplibre-gl.mjs';
import { loadConfig, configGridKey } from '../core/config.js';
import { gridForConfig, isBandGrid } from '../core/grid-bands.js';
import { loadJson } from './origin-files.js';
import { registerPmtiles } from './pmtiles-source.js';
import { buildStyle, installPatterns, PALETTE, INK_RGB, setPieceDepts, resetPieceDepts, setMapPieces, setMapFonds } from './map-style.js';
import { newPlanes } from '../core/world.js';
import { createFogLayer } from './fog-layer.js';
import { createAtlasInk } from './atlas-ink.js';
import { createZoneContours } from './zone-contours.js';
import { openStore } from './store-idb.js';
import { fmtBytes } from './format.js';
import { setupImportUi } from './import-ui.js';
import { loadZonesData, packsFromCatalog, pieceMapEntries, fondsInstalles } from './zones-data.js';
import { validateCatalog } from '../core/catalog.js';
import { setupZonesView } from './zones-view.js';
import { createZoneChip } from './zone-chip.js';
import { setupPoiLayer } from './poi-layer.js';
import { setupPoiUi } from './poi-ui.js';
import { setupLiveUi } from './live-ui.js';
import { setupFollowRoute } from './follow-route.js';
import { setupCompassUi } from './compass-ui.js';
import { hintRange, flairRangeM } from '../core/halo.js';
import { getHintSeen, setHintSeen } from './halo-service.js';
import { showToast } from './toast.js';
import { createBusy } from './busy.js';
import { setupSortiesUi } from './sorties-ui.js';
import { runRecomputeFlow } from './recompute-flow.js';
import { syncSkiRule } from './ski-sync.js';
import { runBandsMigration, isBandsMigration } from './migration-flow.js';
import { setupDataUi, applyStoredVehicleSettings } from './data-ui.js';
import { setupOffline, applyUpdate } from './offline.js';
import { setupMasteryView } from './mastery-view.js';
import { createProgressService, dataSignatures } from './progress-service.js';
import { createDomainsService } from './domains-service.js';
import { createDomainsState } from './domains-state.js';
import { setupDomainsLayer } from './domains-layer.js';
import { createRoutesService } from './routes-service.js';
import { createRoutesState } from './routes-state.js';
import { setupRoutesLayer } from './routes-layer.js';
import { createRecompensesState } from './recompenses-state.js';
import { setupProgressUi } from './progress-ui.js';
import { createPoiCercle } from './poi-cercle.js';
import { reducedMotion } from './toast.js';
import { setupNav } from './nav-ui.js';
import { setupRecenter } from './recenter-ui.js';
import { OVERVIEW_ZOOM } from '../core/recenter.js';
import { setupWelcome } from './welcome-ui.js';
import { setupAttribution } from './attribution-ui.js';
import { setupRegionsUi } from './regions-ui.js';
import { setupMajRappel } from './maj-rappel.js';
import { buildTerritories, driftTarget, missingRegionName, routeBoxes } from '../core/territories.js';
import { setupTerritories } from './territory-ui.js';
import { createPackStore } from './pack-store.js';
import { createSouvenirState } from './souvenir-state.js';
import { setupSouvenirsUi } from './souvenirs-ui.js';
import { createExplorerView } from './explorer-view.js';
import { syncPhotoPlanes, getPhotoMode, setPhotoMode, countPhotos } from './photo-service.js';
import { offerPhotoMigration } from './photo-migration.js';
import { photoPoints } from '../core/photo-trace.js';
import { createLoadingScreen } from './loading-screen.js';
import { setupUiSwitch, markBootOk, fallbackToOldUi } from './ui-switch.js';

/** Vue initiale : Paris. */
const START_CENTER = /** @type {[number, number]} */ ([2.3522, 48.8566]);
const START_ZOOM = 11;
/** Plafond de sécurité de l'écran de chargement (ms) : au-delà il se ferme et l'appli reste utilisable (plan A1 : 20 s). */
const LOADING_MAX_MS = 20000;
/** Au-delà de ce délai depuis l'ouverture, dès que la carte est utilisable, l'écran se ferme ; les zones finissent derrière (indicateur). */
const LOADING_SOFT_MS = 5000;
/**
 * Retour terrain (iPhone, 2026-12-14) : l'ancien `maxBounds` (IDF + Alpes) agissait comme un mur dur (le geste se bloquait près des
 * bords) et `minZoom` 8 empêchait de prendre du recul. Il n'y a plus de mur : on peut glisser et dézoomer librement (zoom 4 = toute la
 * France sur 390 px). Au-delà de la couverture (z < 6, ou hors des deux archives) il n'y a aucune tuile : fond uni + brouillard,
 * et AUCUNE requête (les PMTiles sont en mémoire ; rien ne dépend de la position).
 * Seul garde-fou : un recentrage DOUX, déclenché à la FIN du geste (jamais pendant) si le centre a dérivé hors de TOUS les territoires
 * utilisables (lot R10b : la métropole élargie, plus chaque région d'outre-mer installée ; core/territories.js) ; il ramène vers la boîte
 * la plus proche. Dans une boîte, aucun recadrage programmatique (fitBounds, easeTo, suivi GPS) n'est jamais annulé.
 */
const MIN_ZOOM = 4;
const MAX_ZOOM = 18;
/** Territoires utilisables de repli (métropole seule) tant que `app.territories` n'est pas posé ; boîte identique à l'ancien mur unique. */
const METRO_ONLY = buildTerritories(null, []);

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const params = new URLSearchParams(location.search);
const DEBUG = params.has('debug');

/** Contexte partagé de l'appli (exposé sur window.__meridien uniquement en mode ?debug). */
const app = /** @type {{[k:string]:any}} */ ({});

// Morceaux régionaux installés : lus dans installed.json (cache « mregion-v1 », via pack-store.js), plus aucune liste en dur (lot R1e).
// Tout le chargement de l'appli (fond de carte, style, zones, lieux, domaines) en dépend : un morceau absent n'est jamais demandé.
if (DEBUG) /** @type {any} */ (window).__meridien = app; // accès aux objets depuis la console / les tests

/**
 * Affiche un écran d'erreur bloquant (échec de configuration ou de chargement indispensable).
 * @param {string} text
 */
function showFatal(text) {
  try {
    if (loadingUi) loadingUi.finish('erreur fatale');
    $('loading').hidden = true;
    $('fatal-text').textContent = text;
    $('fatal').hidden = false;
  } catch (e) { console.error('main | affichage de l\'erreur impossible', e); }
}

/**
 * Contrôleur de l'écran de chargement (loading-screen.js) : null tant qu'il n'est pas créé ou s'il est indisponible (l'écran est alors
 * simplement masqué à la fin, comme avant).
 * @type {{report:(id:string, fraction?:number, detail?:string)=>void, finish:(reason?:string)=>void, isOpen:()=>boolean, percent:()=>number}|null}
 */
let loadingUi = null;

/**
 * Signale une étape du démarrage (voir STAGES dans loading-screen.js : poids et phrases). Ne lève jamais.
 * @param {string} id @param {number} [fraction] avancement de l'étape (0 à 1) @param {string} [detail] phrase complète sous la barre
 */
function setLoading(id, fraction, detail) {
  // Durée de chaque étape du démarrage, au journal (mesure sur l'appareil).
  if (id !== perfStep.id) {
    const now = performance.now();
    if (perfStep.id) console.info('perf | étape=%s durée=%sms fin=%sms', perfStep.id, String(Math.round(now - perfStep.t)), String(Math.round(now)));
    perfStep.id = id; perfStep.t = now;
  }
  try { if (loadingUi) loadingUi.report(id, fraction, detail); } catch (e) { console.error('main | écran de chargement : étape non signalée', e); }
}

/** Étape de démarrage en cours (mesure). */
const perfStep = { id: '', t: 0 };

/** Indicateur discret « zones en cours » (visible une fois l'écran de chargement fermé). @param {string} text vide : masqué */
function setPending(text) {
  try { const el = $('zones-pending'); el.textContent = text; el.hidden = !text; } catch (e) { console.error('main | indicateur des zones non mis à jour', e); }
}

/** Ferme l'écran de chargement (idempotent), ou le masque directement s'il n'a pas pu être créé. @param {string} reason */
function closeLoading(reason) {
  console.info('perf | écran fermé à %sms | %s', String(Math.round(performance.now())), reason);
  try { if (loadingUi) loadingUi.finish(reason); else $('loading').hidden = true; } catch (e) { console.error('main | écran de chargement non fermé', e); }
}

/** @param {string} text */
function setStatus(text) { $('status').textContent = text; }

// Filet de sécurité global : une erreur imprévue est loguée et n'arrête pas l'appli.
window.addEventListener('error', (ev) => console.error('main | erreur non interceptée | %s', ev.message, ev.error));
window.addEventListener('unhandledrejection', (ev) => console.error('main | promesse rejetée non interceptée', ev.reason));

/**
 * Démarre l'application.
 * @returns {Promise<void>}
 */
async function start() {
  // 0. Mode hors ligne : au premier lancement, le Service Worker précharge l'appli (poids lu dans precache.json ; les Alpes ne sont plus préchargées, lot R1e), progression affichée ;
  //    les données ci-dessous sont ensuite lues depuis ce cache. Un échec n'est jamais fatal : l'appli reste utilisable en ligne.
  try {
    const ls = createLoadingScreen({ root: $('loading'), bar: /** @type {HTMLProgressElement} */ ($('loading-bar')), text: $('loading-text'), pct: $('loading-pct'), maxMs: LOADING_MAX_MS });
    if (ls.ok && ls.data) loadingUi = ls.data; else console.error('main | écran de chargement indisponible | %s', ls.error);
  } catch (e) { console.error('main | écran de chargement indisponible', e); }
  setLoading('prepare', 0, 'Préparation du mode hors ligne…');
  const mo = (/** @type {number} */ o) => (o / 1048576).toFixed(1);
  let updateReady = false;
  let firstRun = false; // vrai si CE lancement a dû précharger l'appli (tout premier lancement) : déclenche l'invitation « Choisis tes régions »
  // Poids du premier lancement : LU dans precache.json (jamais écrit en dur). Échec = texte sans chiffre, jamais fatal.
  try {
    const pj = await loadJson('precache.json');
    if (pj.ok && pj.data && Number.isFinite(pj.data.totalBytes)) {
      $('first-size').textContent = `environ ${Math.round(pj.data.totalBytes / 1e6)} Mo`;
    } else console.error('main | poids du premier lancement illisible | %s', pj.ok ? 'totalBytes absent' : pj.error);
  } catch (e) { console.error('main | poids du premier lancement : erreur inattendue', e); }
  const off = await setupOffline({
    onFirstProgress: (l, t) => { firstRun = true; setLoading('prepare', t > 0 ? l / t : 0, `Téléchargement pour le mode hors ligne… ${mo(l)} / ${mo(t)} Mo (une seule fois)`); },
    // Les messages de progression peuvent arriver APRÈS l'événement « version prête » : on ne revient jamais en arrière.
    onUpdateProgress: (l, t) => { if (updateReady) return; $('update-text').textContent = `Mise à jour en préparation… ${t > 0 ? Math.round((100 * l) / t) : 0} %`; $('update-bar').hidden = false; $('update-go').hidden = true; },
    onUpdateReady: () => { updateReady = true; $('update-text').textContent = 'Une nouvelle version de Méridien est prête.'; $('update-go').hidden = false; $('update-force').hidden = true; $('update-bar').hidden = false; },
    // Mise à jour reportée pour ne pas perdre les Alpes hors ligne (lot R1e) : message + sortie de secours, jamais automatique.
    onUpdateDeferred: (m) => { try { updateReady = false; $('update-text').textContent = m; $('update-go').hidden = true; $('update-force').hidden = false; $('update-bar').hidden = false; } catch (e) { console.error('main | message de mise à jour reportée impossible', e); } },
  });
  app.offline = off;
  try {
    $('update-go').addEventListener('click', () => { void applyUpdate(); });
    // « Mettre à jour quand même » : choix explicite de l'utilisateur. La migration est abandonnée (écriture dans installed.json),
    // puis une nouvelle installation est demandée ; elle réussit et activate pourra supprimer l'ancien cache.
    $('update-force').addEventListener('click', () => {
      void (async () => {
        try {
          const ab = await createPackStore().abandonMigration();
          if (!ab.ok) { console.error('main | abandon de la migration refusé | %s', ab.error); $('update-text').textContent = 'Impossible de continuer : ' + ab.error; return; }
          $('update-force').hidden = true; $('update-text').textContent = 'Mise à jour en préparation…';
          const reg = await navigator.serviceWorker.getRegistration();
          if (reg) await reg.update();
        } catch (e) { console.error('main | mise à jour forcée impossible', e); $('update-text').textContent = 'Mise à jour impossible : ' + (e instanceof Error ? e.message : String(e)); }
      })();
    });
    $('offline-info').textContent = off.ok
      ? "Mode hors ligne : actif. Une fois chargée, l'appli fonctionne sans réseau (même en mode avion)."
      : off.error + " L'appli fonctionne tant que vous avez du réseau.";
  } catch (e) { console.error('main | message hors ligne impossible', e); }
  if (!off.ok) console.error('main | %s', off.error);

  // 1. Configuration (échec bruyant).
  setLoading('config', 0);
  const cj = await loadJson('config.json');
  if (!cj.ok) return showFatal('Lecture de config.json impossible.\n' + cj.error);
  let cfg;
  try { cfg = loadConfig(cj.data); } catch (e) {
    console.error('main | config invalide', e);
    return showFatal('config.json invalide :\n' + (e instanceof Error ? e.message : String(e)));
  }
  const g = gridForConfig(cfg); // grille par bandes (défaut) ou locale selon config.grid.kind
  if (!g.ok) return showFatal('Grille invalide : ' + g.error);
  const gj = await loadJson('data/grid.json');
  if (!gj.ok) return showFatal('Lecture de data/grid.json impossible.\n' + gj.error);
  const grid = g.data;
  if (isBandGrid(grid)) {
    // grid.json v2 : paramètres de la grille par bandes (le rectangle `data` ne sert qu'aux outils).
    const b = /** @type {any} */ (grid), j = gj.data;
    if (j.version !== 2 || j.kind !== 'bands' || j.cellM !== b.cellM || j.chunk !== b.chunk || j.mPerDeg !== b.mPerDeg || j.rows !== b.rows || j.blocksPerBand !== b.blocksPerBand || j.rowStride !== b.rowStride) {
      return showFatal(`Incohérence : data/grid.json (v${j.version}, ${j.kind ?? 'local'}, ${j.cellM} m) ne correspond pas à config.json (bandes, ${b.cellM} m). Régénérer les données (npm run build-data).`);
    }
  } else if (gj.data.nx !== grid.nx || gj.data.ny !== grid.ny || gj.data.cellM !== grid.cellM) {
    return showFatal(`Incohérence : data/grid.json (${gj.data.nx}x${gj.data.ny}, ${gj.data.cellM} m) ne correspond pas à config.json (${grid.nx}x${grid.ny}, ${grid.cellM} m). Régénérer les données (npm run build-data).`);
  }
  app.cfg = cfg; app.grid = grid;

  setLoading('regions', 0);
  // 1b. Catalogue des régions (docs/SPEC_REGIONS_A_LA_DEMANDE.md §2.3) et liste des paquets installés. Un catalogue illisible n'est pas fatal :
  //     l'Île-de-France reste utilisable seule (erreur loguée). `zoneBase` vient du catalogue et est recontrôlé contre le manifeste (loadPack).
  /** @type {{id:string,dir:string,zoneBase:number,version?:number}[]} */
  let packList = [];
  // Morceaux réellement installés (installed.json) : « complet » ou « allégé ». Illisible ou sans API de cache : Île-de-France seule (loguée).
  /** @type {string[]} */ let installedIds = [];
  /** @type {any} */ let packStore = null;
  /** @type {Record<string, any>} registre des morceaux installés (fichiers présents par morceau) : décide quelles CARTES existent */
  let installedPieces = {};
  /** @type {{key:string, path:string, label:string, read:()=>Promise<any>}[]} cartes des fonds frontaliers installés */
  let fondMaps = [];
  try {
    packStore = createPackStore();
    const vi = await packStore.verifyInstalled();
    if (vi.ok) installedIds = vi.data.usable;
    else console.error('main | morceaux installés illisibles, Île-de-France seule | %s', vi.error);
    const li = vi.ok ? await packStore.listInstalled() : vi;
    if (li.ok) installedPieces = li.data.pieces || {};
    else if (vi.ok) console.error('main | registre des morceaux illisible, cartes régionales ignorées | %s', li.error);
  } catch (e) { console.error('main | morceaux installés : erreur inattendue, Île-de-France seule', e); installedIds = []; installedPieces = {}; }
  try {
    const cj2 = await loadJson('data/catalog.json');
    const vc = cj2.ok ? validateCatalog(cj2.data) : cj2;
    if (!vc.ok) console.error('main | catalogue des régions indisponible, Île-de-France seule | %s', vc.error);
    else {
      app.catalog = vc.data; // catalogue validé : lu par l'écran Régions (R1d)
      // Les fonds frontaliers sortent de la liste AVANT les paquets : ni zones, ni lieux, ni territoires, ni comptage.
      const fd = fondsInstalles(vc.data, installedIds, installedPieces, packStore);
      fondMaps = fd.maps;
      for (const e of fd.errors) console.error('main | fond frontalier écarté | id=%s error=%s', e.id, e.error);
      installedIds = fd.others;
      const pl = packsFromCatalog(vc.data, installedIds, installedPieces);
      if (!pl.ok) console.error('main | liste des paquets illisible, Île-de-France seule | %s', pl.error);
      else {
        packList = pl.data.packs;
        for (const e of pl.data.errors) console.error('main | paquet installé écarté | id=%s error=%s', e.id, e.error);
      }
    }
  } catch (e) { console.error('main | catalogue des régions : erreur inattendue, Île-de-France seule', e); packList = []; }
  app.packList = packList;
  app.installedPieces = installedPieces;
  // Territoires de la carte (R10b) : métropole + régions d'outre-mer INSTALLÉES (emprise lue dans le catalogue). Fixés au démarrage, comme les
  // morceaux : une région installée ensuite apparaît après rechargement. Un catalogue sans emprise ne bloque rien (région non proposée, loguée).
  try {
    const tb = buildTerritories(app.catalog || null, packList.map((p) => p.id));
    if (tb.ok) {
      app.territories = tb.data.list;
      for (const s of tb.data.skipped) console.error('main | territoire écarté | id=%s error=%s', s.id, s.error);
    } else console.error('main | territoires indisponibles, métropole seule | %s', tb.error);
  } catch (e) { console.error('main | territoires : erreur inattendue, métropole seule', e); }
  const alpesInstalled = packList.some((p) => p.id === 'alpes');
  app.alpesInstalled = alpesInstalled;
  // Alpes v2 : dossier INSTALLÉ des Alpes (« packs/alpes » en v1, « packs/alpes/v2 » après mise à jour) : domaines.json est lu là, pas à un chemin fixe.
  app.alpesDir = packList.find((p) => p.id === 'alpes')?.dir || null;

  // 2. Cartes PMTiles lues en entier (aucune requête Range).
  // Fonds régionaux (R4c) : UN fond par morceau installé dont la carte est présente, lu depuis le stockage des morceaux (pack-store : les
  // parties d'un fond découpé sont recollées). Jamais de requête vers un morceau non installé ; un morceau « allégé » (sans fichier de carte)
  // n'a ni fond ni couche. NON bloquant : un échec laisse l'Île-de-France (et les autres morceaux) utilisables.
  const pieceMaps = pieceMapEntries(app.catalog, packList, installedPieces, packStore);
  app.mapPieces = pieceMaps.map((e) => e.key);
  const pieceKeys = new Set(app.mapPieces);
  /** @type {Record<string, [number, number]>} */
  const prog = { pc: [0, 1], idf: [0, 1] };
  // Les fonds frontaliers comptent dans les cartes NON indispensables (et dans la progression), jamais dans app.mapPieces.
  for (const e of fondMaps) pieceKeys.add(e.key);
  for (const k of pieceKeys) prog[k] = [0, 1];
  const mb = (/** @type {number} */ o) => (o / 1048576).toFixed(1);
  const reg = await registerPmtiles(maplibregl, [
    { key: 'idf', path: 'data/idf.pmtiles', label: 'IDF' },
    { key: 'pc', path: 'data/pc.pmtiles', label: 'Petite Couronne' },
    ...pieceMaps,
    ...fondMaps,
  ], (key, loaded, total) => {
    prog[key] = [loaded, total];
    let l = 0, t = 0;
    for (const v of Object.values(prog)) { l += v[0]; t += v[1]; }
    setLoading('maps', t > 0 ? l / t : 0, `Chargement des cartes… ${mb(l)} / ${mb(t)} Mo`);
  });
  if (!reg.ok) return showFatal('Chargement de la carte impossible : ' + reg.error);
  // Les fonds de l'Île-de-France sont indispensables ; les fonds régionaux ne le sont pas (échec loggué, carte vide dans la région).
  const essential = reg.data.failed.filter((f) => !pieceKeys.has(f.key));
  if (essential.length > 0) {
    return showFatal('Fichier de carte manquant ou illisible :\n' + essential.map((f) => `- ${f.key} : ${f.error}`).join('\n'));
  }
  // Morceaux dont le fond est réellement chargé : seuls ceux-là reçoivent une source, des couches et des couleurs de communes.
  const mapLoaded = app.mapPieces.filter((k) => !reg.data.failed.some((f) => f.key === k));
  for (const k of app.mapPieces) if (!mapLoaded.includes(k)) console.error('main | fond du morceau %s indisponible, l\'Île-de-France reste utilisable', k);
  app.mapLoaded = mapLoaded;
  app.alpesTiles = mapLoaded.includes('alpes');
  setMapPieces(mapLoaded);
  // Fonds frontaliers réellement lisibles : un fond défaillant est simplement absent de la carte (erreur loguée par registerPmtiles).
  const fondsLoaded = fondMaps.map((e) => e.key).filter((k) => !reg.data.failed.some((f) => f.key === k));
  setMapFonds(fondsLoaded);

  // 3. Carte.
  setLoading('map', 0);
  const base = new URL('.', document.baseURI).href;
  const style = buildStyle({ glyphsUrl: base + 'fonts/{fontstack}/{range}.pbf', zoomGroupMin: cfg.areas.zoomGroupMin, zoomCommuneMin: cfg.areas.zoomCommuneMin, installed: mapLoaded, fonds: fondsLoaded,
    deptLabel: { minZoom: cfg.areas.deptLabelMinZoom, fadeEndZoom: cfg.areas.deptLabelFadeEndZoom, px: cfg.areas.deptLabelPx, pxHi: cfg.areas.deptLabelPxHi } });
  const map = new maplibregl.Map({
    container: 'map',
    style,
    center: START_CENTER,
    zoom: START_ZOOM,
    minZoom: MIN_ZOOM,
    maxZoom: MAX_ZOOM,
    // Pas de maxBounds (mur dur, geste bloqué) : recentrage doux en fin de geste, voir plus bas.
    attributionControl: false,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    renderWorldCopies: false,
    fadeDuration: 0,
    // Garde-fou : toute requête de MapLibre vers une autre origine est neutralisée et loguée.
    transformRequest: (url) => {
      try {
        const u = new URL(url, document.baseURI);
        if (u.origin === location.origin || u.protocol === 'blob:' || u.protocol === 'data:' || u.protocol === 'pmtiles:') return { url };
        console.error('main | requête hors origine bloquée | url=%s', url);
        return { url: 'data:application/octet-stream;base64,' };
      } catch (e) {
        console.error('main | URL illisible bloquée | url=%s', url, e);
        return { url: 'data:application/octet-stream;base64,' };
      }
    },
  });
  installPatterns(map); // motifs de la carte, fabriqués à la demande du style (habillage seulement ; ne lève jamais)
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  app.map = map;
  // Recentrage doux : à la FIN d'un déplacement seulement (le geste et l'inertie ne sont jamais freinés), si le centre est sorti de la
  // France élargie, on revient vers son bord le plus proche. Aucune requête réseau, jamais fatal ; le retour ne se redéclenche pas
  // (le nouveau centre est dans la boîte).
  map.on('moveend', () => {
    try {
      const terr = Array.isArray(app.territories) && app.territories.length ? app.territories : (METRO_ONLY.ok ? METRO_ONLY.data.list : []);
      // Itinéraires affichés : leur emprise est permise aussi, même sans la région installée (ex. Soufrière sans Guadeloupe).
      const shownRoutes = [...(app.routesLayer ? app.routesLayer.extents() : []), ...(app.followRoute ? app.followRoute.extents() : [])];
      const r = driftTarget(map.getCenter(), shownRoutes.length ? terr.concat(routeBoxes(shownRoutes)) : terr);
      if (!r.ok) { console.error('main | recentrage doux : calcul impossible | %s', r.error); return; }
      if (r.data.moved) map.easeTo({ center: [r.data.lng, r.data.lat], duration: 700 });
    } catch (e) { console.error('main | recentrage doux impossible', e); }
  });

  // Les erreurs de tuile/glyphe ne sont jamais fatales : loguées, la carte continue.
  map.on('error', (ev) => {
    const err = ev && ev.error;
    console.error('map | erreur MapLibre | %s', err && err.message ? err.message : String(err), err);
  });
  await new Promise((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(undefined); } };
    map.once('load', fin);
    setTimeout(fin, 15000); // ne jamais rester bloqué sur l'écran de chargement
  });
  // L'écran de chargement RESTE : il se ferme quand le niveau est prêt (ou au plafond de sécurité), voir loadZones.
  setStatus('Carte prête');
  // Navigation du bas et accueil du premier lancement (indépendants du reste : une panne ici n'empêche rien).
  try { app.nav = setupNav({ closeAll: () => closePanels('') }); } catch (e) { console.error('main | navigation indisponible', e); }
  // Mentions de la carte (bouton « i ») : obligation de licence, indépendantes de la carte et des données.
  try { const at = setupAttribution(); if (at.ok) app.attribution = at.data; else console.error('main | mentions de la carte indisponibles | %s', at.error); } catch (e) { console.error('main | mentions de la carte indisponibles', e); }
  try { app.welcome = setupWelcome(); } catch (e) { console.error('main | accueil indisponible', e); }
  // Invitation « Choisis tes régions » : seulement à la fin du tout premier préchargement, et pas si des Alpes sont déjà installées.
  try {
    const inv = $('regions-invite');
    if (firstRun && !alpesInstalled) inv.hidden = false;
    $('regions-invite-later').addEventListener('click', () => { inv.hidden = true; });
    $('regions-invite-go').addEventListener('click', () => { inv.hidden = true; $('btn-regions').click(); });
  } catch (e) { console.error('main | invitation aux régions indisponible', e); }

  // 4. Stockage local puis plans de découverte (relus depuis la base ; factices si ?demo, sans toucher à la base).
  app.vehicleDefaults = { ...cfg.vehicle }; // copie intacte pour « Valeurs par défaut »
  const planes = await initPlanes(grid, cfg);
  app.planes = planes;
  if (app.store) {
    // Seuils véhicule personnalisés (réglages locaux) : appliqués en place avant tout import ou sortie en direct.
    const vs = await applyStoredVehicleSettings(app.store, cfg);
    if (!vs.ok) console.error('main | seuils personnalisés ignorés | %s', vs.error);
  }
  const fogR = createFogLayer({
    map, container: map.getContainer(), grid, planes,
    fogRgb: PALETTE.fog, glimpseRgb: PALETTE.fogGlimpse, alphaUnknown: PALETTE.fogAlpha, alphaGlimpse: PALETTE.glimpseAlpha,
    alphaMastered: cfg.ui.masteredFogOpacity, // voile atténué dans les communes maîtrisées (réglage ui.masteredFogOpacity)
    hatch: PALETTE.hatchAlpha ? { rgb: PALETTE.hatchRgb, alpha: PALETTE.hatchAlpha } : null, // opacité nulle : aucun motif à peindre
    souvenir: { rgb: PALETTE.fogSouvenir, alpha: PALETTE.souvenirAlpha }, // 4e état « souvenir » (inactif tant qu'aucun plan n'est posé)
    halo: { rgb: PALETTE.fog, alpha: cfg.explorerView.haloAlpha }, // brouillard léger de la vue d'explorateur (inactif tant qu'aucun plan halo n'est posé)
  });
  if (fogR.ok) app.fog = fogR.data;
  else { console.error('main | brouillard indisponible | %s', fogR.error); setStatus('Brouillard indisponible'); }
  // P2-3a : limites des groupes en tirets, peintes par l'encre sur le brouillard. Jamais fatal : sans elles, l'encre fonctionne seule.
  let overlay = null;
  if (cfg.contours && cfg.contours.enabled) {
    try {
      const cr = createZoneContours({ map, cfg: cfg.contours, isSuppressed: () => !!(app.zonesView && app.zonesView.isOpen()) });
      if (cr.ok) { app.contours = cr.data; overlay = cr.data; }
      else console.error('main | limites de groupes indisponibles | %s', cr.error);
    } catch (e) { console.error('main | limites de groupes indisponibles', e); }
  }
  // Encre d'atlas (DZ2/DZ3) : canvas juste au-dessus du brouillard (créé tout de suite après lui : même z-index, ordre du DOM). Chargement
  // paresseux d'atlas.json ; jamais fatal : sans lui l'appli se comporte exactement comme avant.
  try {
    const inkR = createAtlasInk({ map, container: map.getContainer(), cfg: cfg.atlas, overlay, colors: INK_RGB, fogVersion: () => (app.fog ? app.fog.stats().draws : 0) });
    if (inkR.ok) app.atlasInk = inkR.data;
    else console.error('main | encre d\'atlas indisponible | %s', inkR.error);
  } catch (e) { console.error('main | encre d\'atlas indisponible', e); }
  await refreshStatus();

  // 4b. Souvenirs (docs/SPEC_SOUVENIRS.md) : état partagé (points, plan dérivé, % par zone, réglages d'affichage). Indépendant de la
  //     découverte : il ne fournit que des données d'AFFICHAGE (lavis sépia, % souvenirs, Carnet). Sans base (démo), il reste vide.
  try {
    app.souvenirState = createSouvenirState({
      cfg, grid, getStore: () => app.store || null, getModel: () => app.zones || null, getFog: () => app.fog || null,
      onChange: () => {
        try { if (app.zonesView) app.zonesView.restyle(); } catch (e) { console.error('main | vue zones non mise à jour (souvenirs)', e); }
        try { if (app.progress) app.progress.rerender(); } catch (e) { console.error('main | profil non mis à jour (souvenirs)', e); }
        try { if (app.souvenirsUi) { app.souvenirsUi.refresh(); app.souvenirsUi.syncPrefs(); } } catch (e) { console.error('main | écran souvenirs non mis à jour', e); }
      },
    });
    void app.souvenirState.reload();
  } catch (e) { console.error('main | souvenirs indisponibles', e); }

  // 5. Écran d'import (désactivé avec un message clair si la base est indisponible ou en mode démo).
  try {
    app.importUi = setupImportUi({
      cfg, planes,
      getStore: () => app.store || null,
      getFog: () => app.fog || null,
      getMap: () => app.map || null,
      onOpen: () => closePanels('import'),
      onChanged: async () => { await refreshStatus(); planesChanged(); },
      unavailableReason: app.demo ? 'Mode démo : import désactivé (données factices).' : 'Stockage local indisponible : ' + (app.storeError || 'raison inconnue'),
    });
  } catch (e) { console.error('main | écran d import indisponible', e); setStatus('Import indisponible'); }

  // 5b. Niveaux et maîtrise (spec niveaux) : vue de maîtrise sur la carte, service de rejeu (Worker + cache), badge / profil.
  try {
    app.mastery = setupMasteryView({ map, cfg, getModel: () => app.zones || null, getFog: () => app.fog || null });
    // Cercle de 7 m autour des lieux trouvés (lot Z10) : facultatif, les médailles restent peintes sans lui.
    try {
      app.poiCercle = createPoiCercle({ map, getModel: () => app.zones || null, redraw: () => app.fog?.redraw(), reduit: reducedMotion });
    } catch (e) { console.error('main | cercle des lieux indisponible', e); }
    // Peintre du brouillard : médailles visibles même dans une zone encore voilée, puis cercles des lieux.
    if (app.fog) app.fog.setPainter((g, w, h) => {
      try { g.save(); app.mastery.punch(g, w, h); g.restore(); } catch (e) { console.error('main | médailles non peintes', e); }
      app.poiCercle?.peindre(g, w, h);
    });
    // Vue d'explorateur (AFFICHAGE seul) : le niveau courant décide du palier ; le halo se met à jour à chaque nouveau résultat.
    app.explorerView = createExplorerView({
      cfg, getStore: () => app.store || null, getFog: () => app.fog || null,
      onChange: () => { try { if (app.progress) app.progress.rerender(); } catch (e) { console.error('main | profil non mis à jour (vue d\'explorateur)', e); } },
    });
    app.progressService = createProgressService({ getStore: () => app.store || null, cfg, getModel: () => app.zones || null, getBonus: () => app.recompenses?.bonus() ?? null });
    app.progress = setupProgressUi({
      cfg, map, service: app.progressService,
      getModel: () => app.zones || null, getStore: () => app.store || null,
      busyReason: progressBusyReason,
      onOpen: () => closePanels('profile'),
      onResult: (res) => {
        if (res && res.level) closeLoading('niveau prêt'); // premier niveau affiché (cache ou rejeu) : fin de l'écran de chargement
        if (res) appliquerLieuxAcquis(res.retiresAcquis ?? []);
        try { if (app.zonesView && app.zonesView.isOpen()) app.zonesView.refresh(); } catch (e) { console.error('main | vue zones non rafraîchie', e); }
        // Bonus de repérage : la portée des « ? » suit le niveau ACTUEL (affichage et annonces seulement).
        try { if (res && res.level) applyHintRange(res.level.level); } catch (e) { console.error('main | portée des « ? » non appliquée', e); }
        // Niveau (donc palier de vue) : halo relu du cache ou recalculé ; jamais bloquant, jamais fatal.
        try { if (app.explorerView && res && res.level) void app.explorerView.sync(res.level.level); } catch (e) { console.error('main | vue d\'explorateur non synchronisée', e); }
      },
      getExplorerView: () => (app.explorerView ? app.explorerView.state() : null),
      setExplorerView: (on) => (app.explorerView ? app.explorerView.setOn(on) : Promise.resolve({ ok: false, error: 'vue d\'explorateur indisponible' })),
      getMasterySummary: () => (app.mastery ? app.mastery.summary() : null),
      getMasteryByDept: () => (app.mastery ? app.mastery.byDept() : []),
      openZones: () => { if (app.zonesView) app.zonesView.open(); }, // « Voir dans Zones » (feuille Villes maîtrisées) ; Zones ferme le Profil via onOpen
      getSouvenirSummary: () => (app.souvenirState && app.souvenirState.isLoaded() ? app.souvenirState.summary() : null),
      openSouvenirs: () => { if (app.souvenirsUi) app.souvenirsUi.open(); },
    });
  } catch (e) { console.error('main | niveaux et maîtrise indisponibles', e); }

  // 5c. Domaines skiables (docs/SPEC_DOMAINE_SKI.md, D6) : service (cache meta.domains + Worker) et contrôleur. Rien ne se charge ni ne se
  //     calcule tant qu'aucune sortie de ski n'est enregistrée ; le premier passage est DIFFÉRÉ (fin de start), hors du chemin critique.
  //     Un échec ici n'empêche jamais d'utiliser le reste de l'appli.
  try {
    app.domainsService = createDomainsService({ getStore: () => app.store || null, cfg, isAvailable: () => !!app.alpesInstalled, domainsDir: () => app.alpesDir || null });
    app.domains = createDomainsState({
      service: app.domainsService, cfg, busyReason: progressBusyReason, off: () => !!app.demo || !app.store,
      unavailableReason: () => (app.alpesInstalled ? null : 'Installe Auvergne-Rhône-Alpes dans Régions pour voir les domaines skiables.'),
      onChange: (s) => {
        try { if (app.zonesView && app.zonesView.domainsChanged) app.zonesView.domainsChanged(s); } catch (e) { console.error('main | vue des domaines non mise à jour', e); }
        try { if (app.domainsLayer) app.domainsLayer.refresh(); } catch (e) { console.error('main | carte des domaines non mise à jour', e); }
      },
    });
    // Carte « Domaines » (D8) : tracés de pistes, remontées et médailles, SEULEMENT quand la bascule est affichée (source vide sinon).
    app.domainsLayer = setupDomainsLayer({ map, getSnapshot: () => (app.domains ? app.domains.get() : null), getData: () => (app.domains ? app.domains.getData() : Promise.resolve({ ok: false, error: 'domaines indisponibles', data: null })) });
  } catch (e) { console.error('main | domaines skiables indisponibles', e); }

  // 5d. Itinéraires GPX (docs/CONCEPTION_ITINERAIRES_GPX.md §6) : service et contrôleur. Index vide : statut « off », rien ne change à l'écran.
  //     Le fichier des itinéraires n'est demandé que par un bouton. Un échec ici n'empêche jamais d'utiliser le reste de l'appli.
  try {
    app.routesService = createRoutesService({ getStore: () => app.store || null, cfg });
    app.routes = createRoutesState({
      service: app.routesService, cfg, busyReason: progressBusyReason, off: () => !!app.demo || !app.store,
      onChange: (s) => {
        try { if (app.zonesView && app.zonesView.routesChanged) app.zonesView.routesChanged(s); } catch (e) { console.error('main | vue des itinéraires non mise à jour', e); }
        try { if (app.routesLayer) app.routesLayer.refresh(); } catch (e) { console.error('main | carte des itinéraires non mise à jour', e); }
        try { if (app.followRoute) void app.followRoute.refresh(); } catch (e) { console.error('main | itinéraire à suivre non mis à jour', e); }
        // Récompenses : à chaque état établi (pas pendant l'avancement d'un calcul ou d'un téléchargement).
        try { if (app.recompenses && !s.progress && !s.download) void app.recompenses.refresh(); } catch (e) { console.error('main | récompenses non mises à jour', e); }
      },
    });
  } catch (e) { console.error('main | itinéraires indisponibles', e); }
  // Récompenses d'itinéraire (communes offertes, bonus d'XP) : valent pour les deux interfaces. Un échec laisse l'appli telle quelle.
  try {
    app.recompenses = createRecompensesState({
      cfg, getStore: () => app.store || null, getModel: () => app.zones || null, off: () => !!app.demo,
      getRoutes: () => app.routes?.get() ?? null,
      getNoms: () => (app.routes ? app.routes.getData() : Promise.resolve({ ok: true, error: null, data: null })),
      loadTable: () => loadJson('recompenses.json'),
      onApplique: recompensesAppliquees,
    });
  } catch (e) { console.error('main | récompenses indisponibles', e); }
  // Carte « Itinéraires » (T10) : tracés SEULEMENT quand la vue est ouverte ; son échec n'affecte ni la liste ni les autres couches.
  try {
    app.routesLayer = setupRoutesLayer({ map, getSnapshot: () => (app.routes ? app.routes.get() : null), getData: () => (app.routes ? app.routes.getData() : Promise.resolve({ ok: false, error: 'itinéraires indisponibles', data: null })) });
  } catch (e) { console.error('main | carte des itinéraires indisponible', e); }

  // 6. Vue « Zones » : le panneau existe tout de suite ; ses données (zones, raster, accessibles) se chargent en arrière-plan.
  try {
    app.zonesView = setupZonesView({
      map, cellM: grid.cellM, zoomCommuneMin: cfg.areas.zoomCommuneMin, // contours de communes au même seuil que la couleur communale
      getModel: () => app.zones || null,
      getModelError: () => app.zonesError || '',
      getFog: () => app.fog || null,
      onOpen: () => closePanels('zones'),
      getMastery: () => app.mastery || null,
      getSouvenirs: () => app.souvenirState || null,
      getDomains: () => app.domains || null, // bascule « Domaines skiables » (D7) ; absente si le contrôleur n'a pas démarré
      onDomainsFocus: (f) => { try { if (app.domainsLayer) { if (f.off) app.domainsLayer.hide(); else app.domainsLayer.show(f); } } catch (e) { console.error('main | carte des domaines indisponible', e); } },
      getRoutes: () => app.routes || null, // bascule « Itinéraires » ; absente tant qu'aucun itinéraire n'est publié
      portionDoneRatio: cfg.routes.portionDoneRatio,
      missingRegion: (ext) => missingRegionName(app.catalog, app.territories, ext),
      onRoutesFocus: (f) => { try { if (app.routesLayer) { if (f.off) app.routesLayer.hide(); else app.routesLayer.show(f); } } catch (e) { console.error('main | carte des itinéraires indisponible', e); } },
      getMasteryInfo: (z) => (app.progress ? app.progress.masteryInfo(z) : null),
      getOffrePar: (code) => app.recompenses?.offrePar(code) ?? [],
      carteOccupee: () => ['ski', 'domaine', 'itineraires', 'itineraire'].includes(app.n2?.courant?.()),
      getCentre: () => app.n2Centre?.() ?? null, // nouvelle interface : « près de moi » part du centre visible
      poiHit: (pt) => { try { return !!(app.poiLayer && app.poiLayer.hitTest(pt)); } catch (e) { console.error('main | toucher de lieu impossible', e); return false; } },
    });
  } catch (e) { console.error('main | vue zones indisponible', e); }
  // 6a. Puce de zone du mode Carte (P2-1) : commune / groupe sous le centre de l'écran, selon le zoom. Un échec ici n'empêche rien d'autre.
  try {
    const zc = createZoneChip({
      map, cfg, getModel: () => app.zones || null, getMastery: () => app.mastery || null, getSouvenirs: () => app.souvenirState || null,
      isLive: () => !!(app.liveUi && app.liveUi.state() !== 'idle'),
      getFollow: () => (app.liveUi ? app.liveUi.getFollow() : null), // P2-2 : en sortie, la puce suit la position (masquée si on roule vite ou en véhicule)
      getAnchor: () => app.n2Centre?.() ?? app.n2Home?.anchor?.() ?? null, // nouvelle interface : le centre visible au-dessus de la feuille, sinon la position cadrée par l'accueil
      openZone: (z) => { if (app.zonesView) { app.zonesView.open(); app.zonesView.select(z, false); } }, // ouvre Zones sur la zone, sans bouger la carte
    });
    if (zc.ok) app.zoneChip = zc.data; else console.error('main | puce de zone indisponible | %s', zc.error);
  } catch (e) { console.error('main | puce de zone indisponible', e); }
  // Lieux découverts sur la carte (source vide au départ ; remplie quand les données de zones sont prêtes).
  try { app.poiLayer = setupPoiLayer({ map, getModel: () => app.zones || null, maxHints: cfg.explorerView.hintMaxShown }); } catch (e) { console.error('main | couche de lieux indisponible', e); }
  // Légende des icônes et feuille d'un lieu touché (la date de découverte vient du rejeu de la progression, hors fil principal).
  try {
    if (app.poiLayer) {
      app.poiUi = setupPoiUi({
        map, cfg, layer: app.poiLayer, getModel: () => app.zones || null,
        getDiscoveries: async () => (app.progressService && app.progressService.poiDiscoveries ? app.progressService.poiDiscoveries() : null),
      });
    }
  } catch (e) { console.error('main | interface des lieux indisponible', e); }
  void loadZones(grid, cfg, planes);

  // 6b. Boussole d'exploration (Lot 3 C, G0) : zone non explorée la plus proche, calculée sur l'appareil (aucun réseau, rien d'enregistré).
  try {
    app.compass = setupCompassUi({ cfg, map, getStore: () => app.store || null, getModel: () => app.zones || null, getFlairM: () => flairRangeM(app.playerLevel || 0, cfg), get overviewZoom() { return overviewZoom(); } });
  } catch (e) { console.error('main | boussole d\'exploration indisponible', e); }

  // 7. Sortie en direct (GPS) ; une éventuelle sortie interrompue est proposée à la reprise.
  // Itinéraire à suivre pendant le direct : facultatif, son échec n'empêche jamais de lancer une sortie.
  try {
    const fr = setupFollowRoute({ map, cfg, getRoutes: () => app.routes || null });
    if (fr.ok) app.followRoute = fr.data; else console.error('main | suivi d\'itinéraire indisponible | %s', fr.error);
  } catch (e) { console.error('main | suivi d\'itinéraire indisponible', e); }
  try {
    app.liveUi = setupLiveUi({
      cfg, grid, map, planes, demo: !!app.demo,
      getStore: () => app.store || null,
      getFog: () => app.fog || null,
      getModel: () => app.zones || null,       // lieux en direct (Lot 3 B)
      getPoiLayer: () => app.poiLayer || null,
      getHintRangeM: () => hintRange(app.playerLevel || 0, cfg).hintM, // bonus de repérage : portée des « ? » et de l'annonce en direct
      getCompass: () => app.compass || null,    // boussole d'exploration en direct (Lot 3 C, G0)
      getFollowRoute: () => app.followRoute || null,
      onOpen: () => closePanels('live'),
      onFix: () => { try { if (app.zoneChip) app.zoneChip.refresh(); } catch (e) { console.error('main | puce de zone non rafraîchie (position)', e); } relayerPosition(); }, // une mise à jour par point GPS (apaisée par la puce)
      onSaved: async () => { await refreshStatus(); planesChanged(); },
    });
    void app.liveUi.checkInterrupted();
  } catch (e) { console.error('main | sortie en direct indisponible', e); }
  // 7b. Bouton « Me recentrer sur ma position » : toujours visible ; position = celle du direct, sinon fix ponctuel si l'autorisation est déjà accordée.
  try { const rc = setupRecenter({ map, getLivePos: () => (app.liveUi ? app.liveUi.getLastPos() : null), get overviewZoom() { return overviewZoom(); } }); if (!rc.ok) console.error('main | recentrage indisponible | %s', rc.error); } catch (e) { console.error('main | recentrage indisponible', e); }

  // 7c. Bouton de territoire (R10b) : seulement si une région d'outre-mer est installée ; vole vers la métropole ou un DOM.
  try {
    const tu = setupTerritories({ map, getTerritories: () => app.territories || [], startCenter: START_CENTER, startZoom: START_ZOOM });
    if (tu.ok) app.territory = tu.data; else console.error('main | bouton de territoire indisponible | %s', tu.error);
  } catch (e) { console.error('main | bouton de territoire indisponible', e); }

  // 8. Liste des sorties et correction du mode (recalcul complet de la découverte).
  try {
    app.busy = createBusy();
    app.sortiesUi = setupSortiesUi({
      cfg, planes, busy: app.busy,
      getStore: () => app.store || null,
      getFog: () => app.fog || null,
      onOpen: () => closePanels('sorties'),
      onChanged: async () => { await refreshStatus(); planesChanged(); },
      blockReason,
    });
  } catch (e) { console.error('main | liste des sorties indisponible', e); }

  // 8a. Écran « Souvenirs » (bascule Sorties | Souvenirs) : import de photos avec revue, lieu à la main, Carnet, réglages.
  try {
    if (app.souvenirState) {
      app.souvenirsUi = setupSouvenirsUi({
        cfg, state: app.souvenirState, demo: !!app.demo,
        getStore: () => app.store || null, getMap: () => app.map || null, getModel: () => app.zones || null,
        openSorties: () => { if (app.sortiesUi) app.sortiesUi.open(); },
        closeAll: () => closePanels(''),
        // Lot 3 : photos comptées comme des traces (estimation avant enregistrement, recalcul après import / suppression, réglage, rappel « Plus tard »).
        estimateGain: (o) => (app.progressService ? app.progressService.estimatePhotoGain(o) : Promise.resolve({ ok: false, error: 'calcul indisponible', data: null })),
        afterPhotosChanged: () => photoSync(),
        setPhotosAsTraces: (on) => setPhotosAsTraces(on),
        remindPhotos: () => remindPhotos(),
      });
      app.souvenirsUi.syncPrefs();
    }
  } catch (e) { console.error('main | écran souvenirs indisponible', e); try { $('btn-souvenirs').hidden = true; $('seg-souvenirs').hidden = true; } catch (e2) { console.warn('main | masquage souvenirs impossible (éléments absents) | ' + (e2 instanceof Error ? e2.message : String(e2))); } }

  // 8b. Panneau « Données » : sauvegarde, réimport, suppression totale, seuils véhicule.
  try {
    app.dataUi = setupDataUi({
      cfg, defaults: app.vehicleDefaults, demo: !!app.demo, planes, busy: app.busy,
      getStore: () => app.store || null,
      getModel: () => app.zones || null, // indicateur « sorties hors des régions couvertes » (lot 4b)
      getFog: () => app.fog || null,
      onOpen: () => closePanels('data'),
      onChanged: async () => { await refreshStatus(); planesChanged(); if (app.sortiesUi) void app.sortiesUi.reload(); if (app.souvenirState) void app.souvenirState.reload(); },
      afterPhotosChanged: () => photoSync(), // réimport de souvenirs seuls : plans remis en phase avec les photos restaurées
      blockReason,
    });
  } catch (e) { console.error('main | panneau données indisponible', e); }

  // 8d. Écran « Régions » (lot R1d) : lecture du registre local seulement à l'ouverture ; aucun téléchargement sans toucher sur un bouton.
  //     Si le module ne démarre pas, le bouton est masqué plutôt que de rester sans effet.
  try {
    app.regionsUi = setupRegionsUi({ getCatalog: () => app.catalog || null, onOpen: () => closePanels('regions'), onViewOnMap: (id) => viewRegionOnMap(id) });
  } catch (e) { console.error('main | écran régions indisponible', e); try { $('btn-regions').hidden = true; } catch (e2) { console.warn('main | masquage bouton régions impossible (absent) | ' + (e2 instanceof Error ? e2.message : String(e2))); } }

  // 8e. Rappel discret « une région a une mise à jour » (lot B6) : en ligne seulement, une fois par mise à jour ; mène à Profil > Régions.
  try {
    if (app.regionsUi) {
      const rap = setupMajRappel({
        catalog: app.catalog || null,
        registry: { pieces: installedPieces },
        onOpen: (group) => { $('btn-regions').click(); if (group === 'outre-mer' || group === 'frontieres') $('reg-tab-' + group).click(); },
      });
      if (!rap.ok && app.catalog) console.error('main | rappel de mise à jour indisponible | %s', rap.error);
    }
  } catch (e) { console.error('main | rappel de mise à jour indisponible', e); }

  // 9. Configuration de grille modifiée depuis le dernier lancement : recalcul complet à partir des traces conservées.
  //    Les trois remises en phase (grille, règle ski, photos) sont ENCHAÎNÉES (un seul écran d'attente à la fois) : la dernière, « photos »,
  //    lit l'état des plans enregistré par les précédentes (tout recalcul complet y inscrit l'état photo qu'il a utilisé).
  if (app.store && app.store.meta.needsRecompute) void recomputeForConfig(cfg, planes).then(() => photoSync());
  // 9b. Règle ski (K7b) : si l'empreinte de la config `ski` a changé (ou n'a jamais été enregistrée) et que la base contient des
  //     sorties de ski, les plans du brouillard sont recalculés une fois (recalcul existant, écran d'attente). Non lancé dans le même
  //     démarrage qu'un recalcul de grille (9) : celui-ci applique déjà la règle ; l'empreinte sera vérifiée au lancement suivant.
  else if (app.store && !app.demo) void syncSkiRule({ store: app.store, cfg, planes, busy: app.busy, onSuccess: async () => { if (app.fog) app.fog.invalidate(); await refreshStatus(); planesChanged(); } }).then(() => photoSync());

  // 10. Domaines skiables : premier passage différé (après l'affichage de la carte, le brouillard et les vues de base).
  try { if (app.domains) app.domains.schedule(3000); } catch (e) { console.error('main | premier calcul des domaines non planifié', e); }

  // 11. Itinéraires : premier passage différé, après celui des domaines.
  try { if (app.routes) app.routes.schedule(3500); } catch (e) { console.error('main | premier calcul des itinéraires non planifié', e); }

  // 12. Carte, brouillard et boutons sont en place : l'écran n'attend plus les zones au-delà de LOADING_SOFT_MS.
  setTimeout(() => closeLoading('carte utilisable'), Math.max(0, LOADING_SOFT_MS - performance.now()));

  // 13. Interrupteur d'interface (écran Données), puis coquille de la nouvelle interface si elle est choisie.
  try { const sw = setupUiSwitch({ busyReason: progressBusyReason }); if (!sw.ok) console.error('main | interrupteur d\'interface indisponible | %s', sw.error); } catch (e) { console.error('main | interrupteur d\'interface indisponible', e); }
  void startNewUi();

  if (DEBUG) setupDebug();
}

/**
 * Zoom de vue d'ensemble pour la boussole et le recentrage : seulement dans la nouvelle interface. Relu à chaque usage, car un échec de
 * la coquille (startNewUi) ramène à l'ancienne APRÈS le branchement de ces modules.
 * @returns {number|undefined} undefined : zooms habituels
 */
function overviewZoom() {
  return document.documentElement.getAttribute('data-ui') === 'nouvelle' ? OVERVIEW_ZOOM : undefined;
}

/**
 * Installe la coquille de la nouvelle interface. Tout échec (module absent, installation refusée) ramène à l'ancienne. Ne lève jamais.
 * @returns {Promise<void>}
 */
async function startNewUi() {
  if (document.documentElement.getAttribute('data-ui') !== 'nouvelle') return;
  try {
    const { setupShell } = await import('./ui2/shell.js');
    const r = setupShell({ app, busyReason: progressBusyReason });
    if (!r.ok) throw new Error(r.error || 'coquille refusée');
    markBootOk();
  } catch (e) {
    console.error('main | nouvelle interface indisponible, retour à l\'ancienne', e);
    try { app.n2?.retirer(); } catch (e2) { console.error('main | écrans neufs non retirés', e2); }
    fallbackToOldUi();
  }
}

/**
 * « Voir sur la carte » (écran Régions) : ferme les panneaux et fait voler la carte vers la région. Une région d'outre-mer installée
 * APRÈS le démarrage n'est pas encore un territoire (les morceaux sont assemblés au démarrage) : message clair, pas d'erreur.
 * @param {string} regionId id de région du catalogue (R11, R01...)
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
function viewRegionOnMap(regionId) {
  try {
    const region = app.catalog && Array.isArray(app.catalog.regions) ? app.catalog.regions.find((/** @type {any} */ r) => r.id === regionId) : null;
    if (!region) return { ok: false, error: 'Région inconnue du catalogue.', data: null };
    if (!app.territory) return { ok: false, error: 'La carte des territoires est indisponible pour l\'instant.', data: null };
    if (region.group === 'outre-mer') {
      if (!(app.territories || []).some((/** @type {any} */ t) => t.id === regionId)) {
        return { ok: false, error: 'Cette région vient d\'être installée : recharge Méridien (bouton « Recharger ») pour la voir sur la carte.', data: null };
      }
      const r = app.territory.flyTo(regionId);
      if (r.ok) closePanels('');
      return r;
    }
    if (!Array.isArray(region.bbox)) return { ok: false, error: 'Emprise de cette région inconnue.', data: null };
    const r = app.territory.flyToBBox(region.bbox);
    if (r.ok) closePanels('');
    return r;
  } catch (e) {
    console.error('main | voir sur la carte impossible | region=%s', regionId, e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}

/**
 * Raison pour laquelle un recalcul complet est impossible à cet instant (null si possible).
 * @returns {string|null}
 */
function blockReason() {
  if (app.demo) return 'Mode démo : recalcul désactivé (données factices).';
  if (!app.store) return 'Stockage local indisponible.';
  const imp = document.getElementById('import-progress');
  if (imp && !imp.hidden) return 'Un import est en cours : attendez sa fin avant de recalculer.';
  if (app.liveUi && app.liveUi.state() !== 'idle') return 'Une sortie en direct est en cours : terminez-la avant de recalculer.';
  return null;
}

/**
 * Un import, une sortie en direct ou un recalcul est-il en cours ? Le rejeu d'XP attend alors la fin (jamais de calcul pendant).
 * @returns {string|null}
 */
function progressBusyReason() {
  const imp = document.getElementById('import-progress');
  if (imp && !imp.hidden) return 'import en cours';
  if (app.liveUi && app.liveUi.state() !== 'idle') return 'sortie en direct en cours';
  if (app.busy && app.busy.isOpen()) return 'recalcul en cours';
  return null;
}

/**
 * Recalcul complet imposé par un changement de configuration de grille (`needsRecompute`) : les blocs enregistrés ne
 * correspondent plus à la grille courante, ils ne sont donc jamais affichés ; on les reconstruit depuis les traces.
 * @param {import('../core/config.js').Config} cfg
 * @param {{explored:any, glimpse:any}} planes
 */
async function recomputeForConfig(cfg, planes) {
  try {
    // Passage de la grille locale (g1) à la grille mondiale par bandes (g2) : écran de migration dédié (sauvegarde proposée,
    // progression, vérification du nombre de sorties et de leurs empreintes, ancien état conservé en cas d'échec).
    if (isBandsMigration(app.store.meta)) {
      await runBandsMigration({
        busy: app.busy, store: app.store, planes, cfg,
        onSuccess: async () => { if (app.fog) app.fog.invalidate(); await refreshStatus(); planesChanged(); },
      });
      return;
    }
    await runRecomputeFlow({
      busy: app.busy, store: app.store, planes, cfg, setGridKey: true,
      title: 'Configuration modifiée : recalcul',
      text: 'La grille ou les règles de découverte ont changé depuis le dernier lancement : le brouillard est reconstruit à partir des traces conservées…',
      onSuccess: async () => { if (app.fog) app.fog.invalidate(); await refreshStatus(); planesChanged(); },
    });
  } catch (e) { console.error('main | recalcul de configuration impossible', e); }
}

/**
 * Remet les plans en phase avec le réglage « photos comptées comme des traces » (Lot 3) : sans effet si rien n'a changé ; recalcul complet (écran
 * d'attente) si le réglage, une photo importée / supprimée ou un réimport l'exige ; écran d'information AVANT tout effet pour des photos déjà
 * importées dont le joueur n'a pas encore décidé. Ne lève jamais.
 * @returns {Promise<void>}
 */
async function photoSync() {
  try {
    if (!app.store || app.demo || !app.busy) return;
    const r = await syncPhotoPlanes({ busy: app.busy, store: app.store, cfg: app.cfg, planes: app.planes, onSuccess: photoApplied });
    if (!r.ok) { console.error('main | photos : synchronisation impossible | %s', r.error); return; }
    if (r.data.action === 'ask') await offerMigration();
    else if (app.souvenirState) await app.souvenirState.reload(); // le réglage a pu être posé en silence : l'état relit ses préférences
  } catch (e) { console.error('main | photos : synchronisation', e); }
}

/** Après un recalcul des plans dû aux photos : brouillard, statut, vues dérivées, souvenirs (plan sépia des épingles seules). */
async function photoApplied() {
  try {
    if (app.fog) app.fog.invalidate();
    await refreshStatus();
    planesChanged();
    if (app.souvenirState) await app.souvenirState.reload();
  } catch (e) { console.error('main | photos : mise à jour après recalcul', e); }
}

/**
 * Écran d'information (effet estimé, « Appliquer » / « Plus tard »). L'estimation a besoin des données de zones : on les attend (jusqu'à 90 s).
 * @returns {Promise<void>}
 */
async function offerMigration() {
  try {
    for (let i = 0; i < 450 && !app.zones; i++) await new Promise((res) => setTimeout(res, 200));
    const ls = await app.store.listSouvenirs();
    if (!ls.ok) { console.error('main | photos : lecture impossible | %s', ls.error); return; }
    await offerPhotoMigration({
      store: app.store, cfg: app.cfg, planes: app.planes, busy: app.busy, progressService: app.zones ? app.progressService : null,
      photos: photoPoints(ls.data), onApplied: photoApplied, onChanged: async () => { if (app.souvenirState) await app.souvenirState.reload(); },
    });
  } catch (e) { console.error('main | photos : écran d\'information', e); }
}

/**
 * Interrupteur « Compter mes photos comme des traces » (Profil › Données). Activer : écran d'information puis recalcul ; désactiver : recalcul
 * (retour exact à l'état d'avant). Refusé pendant un import, une sortie en direct ou un autre recalcul.
 * @param {boolean} on
 * @returns {Promise<{ok:boolean, error:string|null}>}
 */
async function setPhotosAsTraces(on) {
  try {
    const why = blockReason();
    if (why) return { ok: false, error: why };
    if (on) {
      const c = await countPhotos(app.store);
      if (!c.ok) return { ok: false, error: c.error };
      if (c.data > 0) { await offerMigration(); return { ok: true, error: null }; }
      const w = await setPhotoMode(app.store, true);
      if (!w.ok) return { ok: false, error: w.error };
      await photoSync();
      return { ok: true, error: null };
    }
    const w = await setPhotoMode(app.store, false);
    if (!w.ok) return { ok: false, error: w.error };
    await photoSync();
    return { ok: true, error: null };
  } catch (e) { console.error('main | photos : réglage', e); return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

/** Rappel à l'ouverture de l'écran Souvenirs : le joueur a répondu « Plus tard » et il reste des photos non comptées. */
async function remindPhotos() {
  try {
    if (!app.store || app.demo || !app.busy || app.busy.isOpen()) return;
    const m = await getPhotoMode(app.store);
    if (!m.ok || m.data.on !== false || !m.data.deferred) return;
    const c = await countPhotos(app.store);
    if (c.ok && c.data > 0) await offerMigration();
  } catch (e) { console.error('main | photos : rappel', e); }
}

/** Vrai une fois le premier calcul du niveau lancé : un bonus qui change ensuite est recalculé et annoncé. */
let progressionDemarree = false;

/** Les communes offertes ou le bonus ont changé : voile, villes, pourcentages, suggestions et niveau suivent. Ne lève jamais. */
function recompensesAppliquees() {
  const model = app.zones;
  try {
    if (app.fog && model) {
      const flags = new Uint8Array(model.zones.length);
      for (const z of model.offertes) flags[z] = 1;
      app.fog.setOffertes(model.raster, flags, model.contourRasters);
    }
  } catch (e) { console.error('main | voile des communes offertes non mis à jour', e); }
  try { if (app.mastery) app.mastery.sync(); } catch (e) { console.error('main | maîtrise non mise à jour (récompenses)', e); }
  try { if (app.zonesView && model) { app.zonesView.restyle(); app.zonesView.syncMapStates(); } } catch (e) { console.error('main | vue zones non mise à jour (récompenses)', e); }
  try { if (app.zoneChip) app.zoneChip.refresh(); } catch (e) { console.error('main | puce de zone non rafraîchie (récompenses)', e); }
  try { if (app.souvenirState && model) app.souvenirState.refreshStats(); } catch (e) { console.error('main | % souvenirs non mis à jour (récompenses)', e); }
  try { if (app.n2Home) app.n2Home.refresh(); } catch (e) { console.error('main | accueil non rafraîchi (récompenses)', e); }
  try { if (app.progress && progressionDemarree) app.progress.schedule(true); } catch (e) { console.error('main | rejeu non planifié (récompenses)', e); }
}

/** Vrai tant que les données de zones se lisent : jamais deux chargements à la fois. */
let zonesEnCours = false;

/**
 * « Réessayer » : relance le chargement des zones après un échec. Sans effet si elles sont là.
 * @returns {Promise<{ok:boolean, error:string|null, data:null}>}
 */
async function relancerZones() {
  try {
    if (!app.zones) {
      if (zonesEnCours) return { ok: false, error: 'chargement des zones en cours', data: null };
      if (!app.grid || !app.cfg || !app.planes) return { ok: false, error: 'démarrage inachevé', data: null };
      app.zonesError = '';
      await loadZones(app.grid, app.cfg, app.planes);
    }
    return app.zones ? { ok: true, error: null, data: null } : { ok: false, error: String(app.zonesError || 'zones indisponibles'), data: null };
  } catch (e) {
    console.error('main | relance des zones impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
app.relancerZones = relancerZones;

/** Écrans qui suivent la position pendant le direct. @type {Set<(p:{lat:number, lon:number, at:number})=>void>} */
const suiveurs = new Set();
/** S'abonne aux positions du direct ; rend la fonction de désabonnement. @param {(p:{lat:number, lon:number, at:number})=>void} fn */
app.surPosition = (fn) => { suiveurs.add(fn); return () => { suiveurs.delete(fn); }; };

/** Transmet la dernière position du direct aux abonnés ; un abonné en échec n'arrête ni les autres ni l'enregistrement. */
function relayerPosition() {
  try {
    const p = suiveurs.size ? app.liveUi?.getLastPos() : null;
    if (!p) return;
    for (const fn of suiveurs) { try { fn(p); } catch (e) { console.error('main | suiveur de position en échec', e); } }
  } catch (e) { console.error('main | position du direct non relayée', e); }
}

/**
 * Charge les données de zones sans bloquer l'affichage ; informe la vue à l'arrivée (ou en cas d'échec).
 * @param {import('../core/grid.js').Grid} grid
 * @param {import('../core/config.js').Config} cfg
 * @param {{explored:any, glimpse:any}} planes
 */
async function loadZones(grid, cfg, planes) {
  zonesEnCours = true;
  setLoading('zones', 0);
  setPending('Zones en cours de chargement…');
  try {
    const r = await loadZonesData({ grid, cfg, planes, packs: app.packList || [], onProgress: (done, total) => {
      // La lecture des paquets occupe l'essentiel de l'étape ; le reste est l'assemblage.
      setLoading('zones', (done / total) * 0.85, done < total ? `Chargement des zones… ${done} / ${total} paquets` : 'Assemblage des zones…');
      setPending(done < total ? `Zones en cours… ${done} / ${total}` : 'Assemblage des zones…');
    } });
    if (r.ok) {
      // Empreintes pour le cache du niveau : lues des fichiers publiés ; en cas d'échec le service les recalcule.
      const sg = await dataSignatures(app.catalog, app.installedPieces, r.data.packs.ids);
      if (sg.ok) /** @type {any} */ (r.data).signatures = sg.data;
      else console.warn('main | empreintes publiées ignorées, le niveau les recalculera | %s', sg.error);
    }
    if (r.ok) { app.zones = r.data; try { resetPieceDepts(); const dp = r.data.pieceDepts || {}; for (const id of r.data.packs.ids) if ((app.mapLoaded || []).includes(id) && !setPieceDepts(id, dp[id])) console.error('main | départements du morceau %s non enregistrés', id); } catch (e) { console.error('main | départements des morceaux non enregistrés', e); } try { r.data.setHintRadiusM(hintRange(app.playerLevel || 0, cfg).hintM); } catch (e) { console.error('main | portée des « ? » initiale', e); } } else { app.zonesError = 'Données de zones indisponibles : ' + r.error; console.error('main | %s', app.zonesError); }
  } catch (e) {
    app.zonesError = 'Données de zones indisponibles : ' + (e instanceof Error ? e.message : String(e));
    console.error('main | chargement des zones', e);
  }
  zonesEnCours = false;
  setLoading('zonesCalc', 0);
  // Contenus : un échec ici ne doit jamais empêcher la fermeture de l'écran de chargement (closeLoading plus bas).
  try { if (app.poiLayer) app.poiLayer.refresh(); } catch (e) { console.error('main | repères non rafraîchis', e); }
  app.poiCercle?.actualiser(); // lieux déjà trouvés : leur cercle, sans animation
  try { if (app.mastery) app.mastery.sync(); } catch (e) { console.error('main | maîtrise non synchronisée', e); }
  try { if (app.zonesView && app.zonesView.isOpen()) app.zonesView.refresh(); } catch (e) { console.error('main | vue zones non rafraîchie', e); }
  try { if (app.zoneChip) app.zoneChip.refresh(); } catch (e) { console.error('main | puce de zone non rafraîchie', e); }
  // DZ7 : pourcentages posés sur la carte (différé) pour que les noms de communes découvertes s'affichent sans ouvrir l'onglet Zones.
  try { if (app.zonesView && app.zones) app.zonesView.syncMapStates(); } catch (e) { console.error('main | états de carte non synchronisés', e); }
  // Souvenirs : les % par zone dépendent des données de zones (raster, accessible, hiérarchie) : on les calcule dès qu'elles arrivent.
  try { if (app.souvenirState && app.zones) app.souvenirState.refreshStats(); } catch (e) { console.error('main | % souvenirs non calculés', e); }
  // Récompenses d'abord : le bonus d'XP est connu avant le premier niveau affiché (pas de faux « +XP » à chaque lancement).
  try { if (app.recompenses && app.zones) await app.recompenses.refresh(); } catch (e) { console.error('main | récompenses non appliquées au démarrage', e); }
  progressionDemarree = true;
  // Niveau : lecture du cache puis rejeu si la clé a changé (réglages XP, grille, poi.json, sorties, modes corrigés).
  // L'écran de chargement se ferme au premier niveau affiché (onResult, voir 5b) ; filet : fin du démarrage de la progression ou erreur.
  try {
    if (app.progress && app.zones && app.store) { setLoading('level', 0); setPending('Calcul de ton niveau…'); await app.progress.start(); }
  } catch (e) { console.error('main | progression non démarrée', e); }
  setPending('');
  closeLoading('démarrage terminé');
}

/**
 * Bonus de repérage : mémorise le niveau ACTUEL du joueur et applique la portée correspondante aux repères « ? » de la carte. Les lieux
 * découverts, les % et l'XP ne sont pas touchés. Ne lève jamais.
 * @param {number} level niveau actuel (résultat du rejeu)
 */
function applyHintRange(level) {
  try {
    if (!Number.isFinite(level)) return;
    app.playerLevel = level;
    const hm = hintRange(level, app.cfg).hintM;
    const m = app.zones ? app.zones.setHintRadiusM(hm) : false;
    if (m && app.poiLayer) app.poiLayer.refresh();
    void announceHintRange(hm);
  } catch (e) { console.error('main | portée des « ? » non appliquée', e); }
}

/**
 * Toast au passage d'un palier de portée des « ? » (jamais au premier lancement : la portée courante est mémorisée en silence ; pas de
 * toast en baisse, la mémoire est recalée). Ne lève jamais.
 * @param {number} hintM portée actuelle (m)
 */
async function announceHintRange(hintM) {
  try {
    if (!app.store || app.demo) return;
    const seen = await getHintSeen(app.store);
    if (!seen.ok) { console.error('main | portée annoncée illisible | %s', seen.error); return; }
    if (seen.data === hintM) return;
    if (seen.data !== null && hintM > seen.data) showToast(`Ton flair s'aiguise : les « ? » apparaissent jusqu'à ${hintM} m`, { kind: 'level', ms: 6000 });
    const w = await setHintSeen(app.store, hintM);
    if (!w.ok) console.error('main | portée non mémorisée | %s', w.error);
  } catch (e) { console.error('main | annonce de la portée impossible', e); }
}

/** À appeler après toute modification des plans de découverte (import, direct, recalcul) : met à jour les vues dérivées. */
function planesChanged() {
  try { if (app.zonesView) app.zonesView.notifyChanged(); else if (app.zones) app.zones.invalidate(); } catch (e) { console.error('main | mise à jour des vues impossible', e); }
  try { if (app.poiLayer) app.poiLayer.schedule(); } catch (e) { console.error('main | mise à jour des lieux impossible', e); }
  app.poiCercle?.actualiser();
  try { if (app.zoneChip) app.zoneChip.refresh(); } catch (e) { console.error('main | puce de zone non rafraîchie', e); }
  // Maîtrise immédiate (liseré, célébration) sans attendre le rejeu ; le rejeu d'XP suit en arrière-plan.
  try { if (app.mastery) app.mastery.onPlanesChanged(); } catch (e) { console.error('main | maîtrise non mise à jour', e); }
  try { if (app.progress) app.progress.schedule(true); } catch (e) { console.error('main | rejeu non planifié', e); }
  // Domaines skiables : import, direct, correction de mode, suppression ou restauration peuvent changer les sorties de ski (clé de cache identique => aucun rejeu).
  try { if (app.domains) app.domains.schedule(1500); } catch (e) { console.error('main | recalcul des domaines non planifié', e); }
  // Itinéraires : une sortie ajoutée coûte une seule comparaison, une sortie supprimée quitte le cache.
  try { if (app.routes) app.routes.schedule(1500); } catch (e) { console.error('main | recalcul des itinéraires non planifié', e); }
  // Les % souvenirs sont le complément de l'exploré : ils suivent chaque changement des plans (calcul léger, aucun effet sur l'XP).
  try { if (app.souvenirState) app.souvenirState.refreshStats(); } catch (e) { console.error('main | % souvenirs non mis à jour', e); }
  // Accueil de la nouvelle interface (absent de l'ancienne) : le blanc le plus proche est recalculé.
  try { if (app.n2Home) app.n2Home.refresh(); } catch (e) { console.error('main | accueil non rafraîchi', e); }
  // Récompenses : un réimport peut en apporter (les réussites, elles, suivent le recalcul des itinéraires).
  try { if (app.recompenses) void app.recompenses.refresh(); } catch (e) { console.error('main | récompenses non relues', e); }
}
app.planesChanged = planesChanged;

/** Lieux nuls déjà trouvés : remis dans le jeu, puis lieux, communes et accueil redessinés (sans nouveau rejeu). @param {string[]} ids */
function appliquerLieuxAcquis(ids) {
  try {
    const r = app.zones?.setRetiresAcquis?.(ids);
    if (!r?.ok || !r.data) return;
    if (app.zonesView) app.zonesView.notifyChanged();
    if (app.poiLayer) app.poiLayer.schedule();
    if (app.poiCercle) { app.poiCercle.oublier(); app.poiCercle.actualiser(); }
    if (app.zoneChip) app.zoneChip.refresh();
    if (app.mastery) app.mastery.onPlanesChanged();
    if (app.n2Home) app.n2Home.refresh();
  } catch (e) { console.error('main | lieux nuls acquis non appliqués', e); }
}

/**
 * Ferme tous les panneaux sauf un (un seul panneau à la fois).
 * @param {string} except identifiant du panneau qui s'ouvre
 */
function closePanels(except) {
  try { if (app.compass) app.compass.close(); } catch (e) { console.error('main | fermeture de la boussole', e); }
  try { if (except !== 'import' && app.importUi) app.importUi.close(); } catch (e) { console.error('main | fermeture du panneau d import', e); }
  try { if (except !== 'zones' && app.zonesView && app.zonesView.isOpen()) app.zonesView.close(); } catch (e) { console.error('main | fermeture de la vue zones', e); }
  try { if (except !== 'live' && app.liveUi) app.liveUi.close(); } catch (e) { console.error('main | fermeture du panneau direct', e); }
  try { if (except !== 'regions' && app.regionsUi) app.regionsUi.close(); } catch (e) { console.error('main | fermeture de l\'écran régions', e); }
  try { if (except !== 'data' && app.dataUi) app.dataUi.close(); } catch (e) { console.error('main | fermeture du panneau données', e); }
  try { if (except !== 'profile' && app.progress) { app.progress.close(); app.progress.closeReveal(); } } catch (e) { console.error('main | fermeture du profil', e); }
  try { if (except !== 'sorties' && app.sortiesUi) app.sortiesUi.close(); } catch (e) { console.error('main | fermeture de la liste des sorties', e); }
  try { if (except !== 'sorties' && app.souvenirsUi) app.souvenirsUi.close(); } catch (e) { console.error('main | fermeture de l\'écran souvenirs', e); }
}

/**
 * Ouvre la base puis construit les deux plans (exploré, aperçu) : relus depuis la base, ou factices avec ?demo
 * (dans ce cas la base n'est pas ouverte : aucun risque de mélanger des données de test et des données réelles).
 * Si la base est inutilisable (navigation privée…), l'appli reste utilisable en lecture : plans vides, message affiché.
 * @param {import('../core/world.js').AnyGrid} grid
 * @param {import('../core/config.js').Config} cfg
 * @returns {Promise<{explored:import('../core/world.js').AnyPlane, glimpse:import('../core/world.js').AnyPlane}>}
 */
async function initPlanes(grid, cfg) {
  if (params.has('demo')) {
    app.demo = true;
    try {
      const { makeDemoPlanes } = await import('./demo-planes.js');
      const r = makeDemoPlanes(grid, cfg.discovery);
      if (r.ok) return r.data;
      console.error('main | plans de démo indisponibles | %s', r.error);
    } catch (e) { console.error('main | plans de démo : exception', e); }
  } else {
    const st = await openStore({ gridKey: configGridKey(cfg) });
    if (st.ok) {
      app.store = st.data;
      // Clé de grille différente : les blocs enregistrés appartiennent à une AUTRE grille, on ne les relit pas (plans vides,
      // puis recalcul complet depuis les traces : voir recomputeForConfig).
      const lp = st.data.meta.needsRecompute ? { ok: false, error: 'configuration de grille modifiée : recalcul nécessaire', data: null } : await st.data.loadPlanes(grid);
      if (lp.ok) {
        app.loadInfo = { chunks: lp.data.chunks, skipped: lp.data.skipped };
        return { explored: lp.data.explored, glimpse: lp.data.glimpse };
      }
      if (st.data.meta.needsRecompute) console.info('main | %s', lp.error);
      else { console.error('main | relecture des blocs impossible | %s', lp.error); app.storeError = lp.error; }
    } else {
      console.error('main | stockage local indisponible | %s', st.error);
      app.storeError = st.error;
    }
  }
  const np = newPlanes(grid);
  if (!np.ok) throw new Error('création des plans impossible : ' + np.error);
  return np.data;
}

/** Met à jour la ligne d'état : nombre de sorties et stockage utilisé. */
async function refreshStatus() {
  try {
    if (app.demo) { setStatus('Mode démo : données factices, rien n\'est enregistré'); if (app.welcome) app.welcome.update(null); return; }
    if (!app.store) { setStatus('Stockage local indisponible : ' + (app.storeError || 'raison inconnue')); if (app.welcome) app.welcome.update(null); return; }
    const c = await app.store.countSorties();
    if (app.welcome) app.welcome.update(c.ok ? c.data : null); // accueil du premier lancement : uniquement si aucune sortie
    const est = await app.store.estimate();
    let t = c.ok ? `${c.data} sortie${c.data > 1 ? 's' : ''}` : 'sorties : ?';
    if (est.ok && est.data) t += ` · stockage ${fmtBytes(est.data.usage)} / ${fmtBytes(est.data.quota)}`;
    if (app.store.meta.needsRecompute) t += ' · recalcul nécessaire (config de grille modifiée)';
    setStatus(t);
  } catch (e) { console.error('main | état impossible à afficher', e); }
}

/** Active le panneau de diagnostic (?debug) : FPS, niveau de zoom, accès aux objets via window.__meridien. */
function setupDebug() {
  const el = $('debug');
  el.hidden = false;
  /** @type {any} */ (window).__meridien = app;
  let frames = 0, last = performance.now(), fps = 0;
  const tick = () => {
    frames++;
    const now = performance.now();
    if (now - last >= 500) { fps = (frames * 1000) / (now - last); frames = 0; last = now; render(); }
    requestAnimationFrame(tick);
  };
  const render = () => {
    try {
      const m = app.map;
      const lines = [`fps ${fps.toFixed(0)}`, `zoom ${m ? m.getZoom().toFixed(2) : '-'}`];
      if (app.fog) { const s = app.fog.stats(); lines.push(`brouillard ${s.lastMs.toFixed(1)} ms (moy ${s.drawMs.toFixed(1)}) niv ${s.level} ts ${s.ts} px ${s.texels} texels`); lines.push(`  masque ${s.maskMs.toFixed(1)} · flou ${s.blurMs.toFixed(1)} (r ${s.blurR}) · composition ${s.composeMs.toFixed(1)} ms${s.mastered ? ' · zone maîtrisée' : ''}`); }
      if (app.atlasInk) { const s = app.atlasInk.stats(); lines.push(`atlas ${s.state} ${s.hidden ? 'caché' : s.atlasMs.toFixed(1) + ' ms (moy ' + s.atlasAvgMs.toFixed(1) + ')'} · ${s.labelsDrawn} noms`);
        if (s.contours) { const c = s.contours; lines.push(`  limites ${c.contoursMs.toFixed(1)} ms (méd ${c.contoursMedianMs.toFixed(1)}, max ${c.contoursMaxMs.toFixed(1)}) · trait ${c.strokeMs.toFixed(1)} · collecte ${c.collectMs.toFixed(1)} · ${c.drawnVertices}/${c.cacheVertices} sommets · communes ${c.drawnCommuneVertices}/${c.cacheCommuneVertices} · niv ${c.level}${c.solid ? ' plein' : ''}${c.capped ? ' PLAFOND' : ''}${c.buildPending ? ' CONSTRUCTION' : ''}`); } }
      if (app.fog) { const s = app.fog.stats(); if (s.halo) lines.push(`  halo ${s.haloMs.toFixed(1)} ms`); if (s.souvenirs) lines.push(`  souvenirs ${s.souvMs.toFixed(1)} ms`); }
      if (app.domainsLayer) { const s = app.domainsLayer.stats(); if (s.shown) lines.push(`domaines : ${s.n} éléments · construction ${s.buildMs.toFixed(1)} ms · source ${s.setMs.toFixed(1)} ms`); }
      if (app.poiLayer) lines.push(`lieux ${app.poiLayer.count()} découverts · ${app.poiLayer.hintCount()} « ? » · ${app.poiLayer.visibleCount()} affichés`);
      if (app.liveUi) { const d = app.liveUi._debug(); if (d.poiCost && d.poiCost.n > 0) lines.push(`direct : lieux ${d.poiCost.avgMs.toFixed(2)} ms moy, ${d.poiCost.maxMs.toFixed(2)} max (${d.poiCost.n} contrôles)`); }
      if (app.compass) { const d = app.compass._debug(); if (d.cost && d.cost.n > 0) lines.push(`boussole : ${d.cost.avgMs.toFixed(2)} ms moy, ${d.cost.maxMs.toFixed(2)} max (${d.cost.n} calculs)`); }
      el.textContent = lines.join('\n');
    } catch (e) { console.error('debug | rendu impossible', e); }
  };
  requestAnimationFrame(tick);
}

start().catch((e) => {
  console.error('main | démarrage interrompu', e);
  showFatal('Erreur inattendue au démarrage :\n' + (e instanceof Error ? e.message : String(e)));
});
