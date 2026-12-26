// @ts-check
/**
 * live-ui.js — mode « sortie en direct » (étape 24) : Démarrer / Arrêter, GPS haute précision, brouillard dissipé en direct,
 * tampon sauvegardé toutes les 10 s, Wake Lock, reprise d'une sortie interrompue, messages d'erreur clairs.
 *
 * Répartition : la logique (rejet des positions imprécises, classification véhicule sur fenêtre glissante, trous) est dans
 * live-recorder.js (pure, testée sous Node) ; ce module ne fait que brancher les API du navigateur
 * (geolocation, wakeLock, visibilitychange), le DOM, la base (via store-idb.js) et le brouillard (superposition).
 *
 * Limites assumées, dites à l'utilisateur dans l'interface :
 *  - une page web ne reçoit AUCUNE position écran verrouillé ou appli en arrière-plan : « Verrouiller l'écran ou changer
 *    d'appli coupe l'enregistrement » (message permanent) ; au retour, le segment manquant est marqué « trou » (cls=2) et
 *    n'est pas dissipé en ligne droite ;
 *  - le GPS exige HTTPS (ou localhost) ; sinon message explicite, aucun démarrage.
 *
 * Lot 3 B — lieux EN DIRECT (docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md §B) : à chaque mise à jour (<= 1/s ; 1 / economyEveryS en mode économie),
 * core/live-poi.js vérifie les lieux proches sur le plan principal ET la superposition : lieux trouvés (centre à <= 42 m d'une cellule
 * explorée, PROVISOIRES jusqu'à l'arrêt), repères « ? », pastille d'approche (distance + direction, sans nom) à <= live.approachM. Annonces :
 * bannière 4 s, jamais modale, regroupée, suspendue au-dessus de 15 km/h et en véhicule ; vibration et son désactivés par défaut. Aucun
 * capteur ni requête réseau en plus. À l'arrêt le calcul normal tranche ; le résumé dit combien de lieux sont confirmés / non retenus.
 *
 * Bandeau du direct : vitesse lissée (km/h, gros chiffres) et mode de déplacement. Le mode est TOUJOURS automatique en direct (aucun mode déclaré :
 * la déclaration manuelle n'existe qu'après coup, sur une sortie enregistrée) et la logique existante ne distingue que « à pied / vélo »
 * (exploré) de « véhicule » (aperçu seulement) : marche, course et vélo ne sont pas différenciés. Récompense d'un lieu découvert : voir showReward.
 *
 * Itinéraire à suivre (follow-route.js, facultatif) : à l'arrivée sur le tracé, bannière et bip, quels que soient la vitesse, le mode
 * véhicule et le réglage des annonces de lieux (on suit un itinéraire aussi à vélo). Pas de notification système : le GPS s'arrête dès que
 * la page n'est plus affichée.
 *
 * Aucune exception ne sort de ce module : erreurs loguées, message affiché, l'appli continue.
 */
import { LiveRecorder } from './live-recorder.js';
import { commitSorties } from './plane-commit.js';
import { fmtKm, poiDesc } from './format.js';
import { buildLivePoiIndex, liveCheck, markFound, bearingLabel, SpeedTracker, Announcer } from '../core/live-poi.js';
import { isMastered } from '../core/mastery.js';
import { poiReason } from './poi-reason.js';

/**
 * @typedef {Object} LiveCtx
 * @property {import('../core/config.js').Config} cfg
 * @property {import('../core/grid.js').Grid} grid
 * @property {any} map
 * @property {()=>any} getStore            Store ouvert ou null
 * @property {()=>{setOverlay:(p:any)=>void, invalidateOverlay:()=>void, invalidate:()=>void}|null} getFog
 * @property {{explored:any, glimpse:any}} planes   plans vivants (modifiés en place après enregistrement)
 * @property {boolean} demo                 mode démo : fonction désactivée
 * @property {()=>void} onOpen              ferme les autres panneaux
 * @property {()=>Promise<void>} onSaved    après enregistrement d'une sortie (état, vues dérivées)
 * @property {()=>(import('./zones-data.js').ZonesModel|null)} [getModel]  modèle des zones (lieux) ; absent ou null : pas de lieux en direct
 * @property {()=>({setLiveItems:(l:any)=>void}|null)} [getPoiLayer]  couche de lieux de la carte
 * @property {()=>number} [getHintRangeM]  bonus de repérage : portée (m) des « ? » et de l'approche, selon le niveau (absent : base)
 * @property {()=>void} [onFix]  appelé après chaque position acceptée (P2-2 : la puce de zone relit la position) ; erreurs contenues
 * @property {()=>({refresh:()=>Promise<void>, selected:()=>boolean, onFix:(lat:number,lon:number,t:number)=>{enter:boolean, name:string}, clear:()=>void}|null)} [getFollowRoute]  itinéraire à suivre ; absent ou null : pas de suivi
 * @property {()=>({liveTick:(pos:{lat:number,lon:number}, o:{overlay?:any, hide?:boolean})=>void, liveStop:()=>void}|null)} [getCompass]  boussole d'exploration (Lot 3 C, G0) ; absente ou null : pas de boussole en direct
 */

/** Intervalle de sauvegarde du tampon (ms). */
const SAVE_EVERY_MS = 10000;
/** Délai sans position avant d'avertir (ms). */
const NO_SIGNAL_MS = 15000;

/** @param {number} s secondes */
function fmtDur(s) {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), x = t % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
}

/**
 * Branche le mode direct sur le DOM de index.html.
 * @param {LiveCtx} ctx
 * @returns {{open:()=>void, close:()=>void, isRecording:()=>boolean, checkInterrupted:()=>Promise<void>, state:()=>string, getFollow:()=>({lat:number,lon:number,kmh:number,vehicle:boolean}|null), _debug:()=>any, _liveCheckNow:()=>void}}
 */
export function setupLiveUi(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = $('live-panel'), bar = $('live-bar');
  const startBtn = /** @type {HTMLButtonElement} */ ($('live-start')), stopBtn = /** @type {HTMLButtonElement} */ ($('live-stop')), retryBtn = /** @type {HTMLButtonElement} */ ($('live-retry'));
  const wakeEl = /** @type {HTMLInputElement} */ ($('live-wake')), followEl = /** @type {HTMLInputElement} */ ($('live-follow'));
  const msgEl = $('live-msg'), wakeStateEl = $('live-wake-state');
  const dot = $('live-dot'), ring = $('live-ring');
  const map = ctx.map;

  /** @type {'idle'|'starting'|'recording'|'saving'} */
  let state = 'idle';
  /** @type {LiveRecorder|null} */
  let rec = null;
  /** @type {number|null} */ let watchId = null;
  /** @type {ReturnType<typeof setInterval>|null} */ let tick = null;
  /** @type {ReturnType<typeof setTimeout>|null} */ let updTimer = null;
  let lastUpdate = 0, lastSaveAt = 0, savedCount = -1, saveWarned = false;
  /** @type {{lat:number, lon:number, acc:number|null, at:number}|null} */ let lastPos = null;
  /** @type {{reason:string|null, acc:number|null}} */ let lastFixInfo = { reason: null, acc: null };
  /** @type {any} */ let wake = null;
  let hiddenAt = 0;
  /** @type {any} sortie finalisée en attente d'un nouvel essai d'enregistrement */
  let pendingSortie = null;
  /** @type {LiveRecorder|null} enregistreur proposé à la reprise */
  let resumeRec = null;
  /** Vrai tant que le message affiché vient d'une erreur GPS passagère (effacé dès qu'une position valide arrive). */
  let gpsMsgShown = false;

  // --- Lieux en direct (Lot 3 B).
  /** @type {import('../core/live-poi.js').LivePoiIndex|null} */ let liveIdx = null;
  /** Lieux trouvés pendant la sortie (PROVISOIRES) : id -> zone. @type {Map<string, number>} */ const foundLive = new Map();
  /** Repères « ? » de la superposition, accumulés (clé = coordonnées). @type {Map<string, {lat:number,lon:number,distM:number}>} */ const hintsLive = new Map();
  /** Lieux par identifiant (noms, jamais exposés avant d'être trouvés). @type {Map<string, any>|null} */ let poiMap = null;
  /** @type {SpeedTracker} */ let speed = new SpeedTracker();
  /** @type {Announcer} */ let announcer = new Announcer(ctx.cfg.live);
  let lastPoiCheck = 0, poiCheckEveryMs = 1000;
  /** Modèle de zones dont l'indexation a échoué : pas de nouvel essai (ni de log) à chaque position. @type {any} */ let liveModelRefused = null;
  /** Horodatage (s) de la dernière position acceptée : même horloge que SpeedTracker (celle du GPS). */
  let lastFixT = 0;
  /** Mesures de coût du contrôle des lieux (?debug=1) : nombre, total et maximum en ms. */
  const poiCost = { n: 0, totalMs: 0, maxMs: 0, last: /** @type {any} */ (null) };
  /** @type {ReturnType<typeof setTimeout>|null} */ let bannerTimer = null;
  /** @type {any} */ let audio = null;
  const announceEl = /** @type {HTMLSelectElement} */ ($('live-announce')), vibrateEl = /** @type {HTMLInputElement} */ ($('live-vibrate'));
  const soundEl = /** @type {HTMLInputElement} */ ($('live-sound')), economyEl = /** @type {HTMLInputElement} */ ($('live-economy'));
  const speedValEl = $('live-speed-val'), modeEl = $('live-mode');
  const rewardEl = $('live-reward'), rewardXp = $('live-reward-xp'), rewardNote = $('live-reward-note'), rewardName = $('live-reward-name'), rewardWhy = $('live-reward-why');
  /** Lieux trouvés en attente de récompense : même file, mêmes règles d'attente et d'âge que les annonces (la récompense accompagne la bannière). @type {{t:number, name:string, cat:string, desc?:string}[]} */
  let rewardQ = [];
  /** @type {ReturnType<typeof setTimeout>|null} */ let rewardTimer = null;
  /** Durée d'affichage de la récompense (ms) : doit rester <= à la durée des animations CSS (#live-reward). */
  const REWARD_MS = 2700;
  /** Âge maximal (s) d'une récompense en attente : identique à celui de la file d'annonces (core/live-poi.js). */
  const REWARD_MAX_AGE_S = 180;
  const bannerEl = $('live-banner'), approachEl = $('live-approach'), approachArrow = $('live-approach-arrow'), approachText = $('live-approach-text');

  /** @param {string} t @param {boolean} [err] */
  function say(t, err = false) { msgEl.textContent = t; msgEl.className = err ? 'err' : ''; msgEl.hidden = !t; }

  // ---------------------------------------------------------------- réglages persistés (écran allumé / suivi)
  async function loadPrefs() {
    try {
      const st = ctx.getStore(); if (!st) return;
      const r = await st.getSettings();
      if (r.ok && r.data) {
        if (typeof r.data.liveWake === 'boolean') wakeEl.checked = r.data.liveWake;
        if (typeof r.data.liveFollow === 'boolean') followEl.checked = r.data.liveFollow;
        if (r.data.liveAnnounce === 'all' || r.data.liveAnnounce === 'stop' || r.data.liveAnnounce === 'none') announceEl.value = r.data.liveAnnounce;
        if (typeof r.data.liveVibrate === 'boolean') vibrateEl.checked = r.data.liveVibrate;
        if (typeof r.data.liveSound === 'boolean') soundEl.checked = r.data.liveSound;
        if (typeof r.data.liveEconomy === 'boolean') economyEl.checked = r.data.liveEconomy;
      }
    } catch (e) { console.error('live-ui | lecture des préférences', e); }
  }
  async function savePrefs() {
    try {
      const st = ctx.getStore(); if (!st) return;
      const cur = await st.getSettings();
      const base = cur.ok && cur.data ? cur.data : {};
      const r = await st.setSettings({ ...base, liveWake: wakeEl.checked, liveFollow: followEl.checked, liveAnnounce: announceEl.value, liveVibrate: vibrateEl.checked, liveSound: soundEl.checked, liveEconomy: economyEl.checked });
      if (!r.ok) console.error('live-ui | préférences non enregistrées | %s', r.error);
    } catch (e) { console.error('live-ui | enregistrement des préférences', e); }
  }

  // ---------------------------------------------------------------- disponibilité
  /** @returns {{ok:boolean, reason:string}} */
  function availability() {
    if (ctx.demo) return { ok: false, reason: 'Mode démo : la sortie en direct est désactivée (données factices).' };
    if (!ctx.getStore()) return { ok: false, reason: 'Stockage local indisponible : impossible d\'enregistrer une sortie (navigation privée ?).' };
    if (!window.isSecureContext) return { ok: false, reason: 'Le GPS exige une connexion sécurisée (HTTPS). Cette page est servie en HTTP : le navigateur bloque la position. Ouvrez l\'application par son adresse sécurisée (HTTPS).' };
    if (!navigator.geolocation) return { ok: false, reason: 'Ce navigateur ne fournit pas la géolocalisation.' };
    return { ok: true, reason: '' };
  }

  function refreshButtons() {
    const a = availability();
    const rec_ = state === 'recording' || state === 'starting';
    startBtn.hidden = rec_ || state === 'saving';
    stopBtn.hidden = !(state === 'recording' || state === 'starting');
    startBtn.disabled = !a.ok || !!resumeRec || !!pendingSortie;
    retryBtn.hidden = !pendingSortie;
    $('btn-live').classList.toggle('rec', state === 'recording');
    $('btn-live').textContent = state === 'recording' ? '● En direct' : 'Lancer une sortie';
    bar.hidden = state !== 'recording';
    $('live-st-state').textContent = state === 'recording' ? 'enregistrement en cours' : state === 'starting' ? 'démarrage…' : state === 'saving' ? 'enregistrement…' : 'arrêté';
    if (!a.ok && state === 'idle' && !msgEl.textContent) say(a.reason, true);
  }

  // ---------------------------------------------------------------- affichage
  /** Met à jour durée, distance, précision, mode, position. */
  function renderStats() {
    try {
      if (!rec) return;
      const s = rec.stats();
      const nowS = Date.now() / 1000;
      const elapsed = rec.startedAt > 0 ? nowS - rec.startedAt : 0;
      $('live-st-time').textContent = fmtDur(elapsed);
      $('live-st-dist').textContent = fmtKm(s.distanceM);
      $('live-st-pts').textContent = `${s.points}` + (s.rejected.accuracy > 0 ? ` (${s.rejected.accuracy} ignorées : précision insuffisante)` : '');
      $('live-st-mode').textContent = s.points < 2 ? '—' : s.vehicleNow ? 'en véhicule (aperçu seulement)' : 'à pied / vélo (exploré)';
      renderSpeedMode(s);
      $('live-bar-time').textContent = fmtDur(elapsed);
      $('live-bar-dist').textContent = fmtKm(s.distanceM);
      // Précision et signal
      const accEl = $('live-bar-acc'), accTxt = $('live-st-acc');
      const maxAcc = ctx.cfg.discovery.maxAccuracyM;
      let cls = 'acc', txt = 'GPS…';
      if (lastPos) {
        const age = Date.now() - lastPos.at;
        if (age > NO_SIGNAL_MS) { cls = 'acc poor'; txt = `aucun signal depuis ${Math.round(age / 1000)} s`; }
        else if (lastPos.acc === null) { txt = 'précision inconnue'; }
        else {
          const a = Math.round(lastPos.acc);
          if (lastPos.acc > maxAcc) { cls = 'acc poor'; txt = `±${a} m : insuffisante, points ignorés`; }
          else if (lastPos.acc <= 15) { cls = 'acc good'; txt = `±${a} m (bonne)`; }
          else if (lastPos.acc <= 30) { cls = 'acc mid'; txt = `±${a} m (moyenne)`; }
          else { cls = 'acc mid'; txt = `±${a} m (limite)`; }
        }
        $('live-st-pos').textContent = `${lastPos.lat.toFixed(5).replace('.', ',')} N, ${lastPos.lon.toFixed(5).replace('.', ',')} E`;
      } else { txt = 'en attente du premier signal…'; }
      accEl.className = cls; accEl.textContent = 'GPS ' + txt;
      accTxt.className = cls; accTxt.textContent = txt;
    } catch (e) { console.error('live-ui | affichage', e); }
  }

  /**
   * Vitesse courante (km/h, entier) et mode dans le bandeau. « – » tant qu'on n'a pas deux positions ou si le signal est perdu (une vitesse
   * périmée serait trompeuse). Mode : toujours « Auto » en direct ; véhicule = aperçu seulement (logique existante de live-recorder).
   * @param {{points:number, vehicleNow:boolean}} s
   */
  function renderSpeedMode(s) {
    try {
      const fresh = !!lastPos && Date.now() - lastPos.at <= NO_SIGNAL_MS && speed.pts.length >= 2;
      speedValEl.textContent = fresh ? String(Math.round(speed.kmh)) : '–';
      modeEl.textContent = s.points < 2 ? 'Auto' : s.vehicleNow ? 'Auto · véhicule' : 'Auto · à pied / vélo';
    } catch (e) { console.error('live-ui | vitesse et mode', e); }
  }

  /** Publie le bas réel du bandeau (--live-bar-bottom) : pastille d'approche, annonce et légende s'empilent dessous, sans le recouvrir. */
  function trackBarBottom() {
    try {
      const root = document.documentElement;
      if (!root || !root.style || typeof root.style.setProperty !== 'function') return;
      const apply = () => { try { if (!bar.hidden) root.style.setProperty('--live-bar-bottom', Math.round(bar.getBoundingClientRect().bottom) + 'px'); } catch (e) { console.error('live-ui | mesure du bandeau', e); } };
      if (typeof ResizeObserver === 'function') new ResizeObserver(apply).observe(bar);
      new MutationObserver(apply).observe(bar, { attributes: true, attributeFilter: ['hidden'] });
    } catch (e) { console.error('live-ui | suivi du bandeau', e); }
  }

  /** Positionne le point bleu et l'anneau de précision. */
  function updateDot() {
    try {
      if (!lastPos || state === 'idle') { dot.hidden = true; return; }
      dot.hidden = false;
      const p = map.project([lastPos.lon, lastPos.lat]);
      dot.style.transform = `translate(${p.x}px, ${p.y}px)`;
      const mpp = (78271.517 * Math.cos((lastPos.lat * Math.PI) / 180)) / Math.pow(2, map.getZoom());
      const px = lastPos.acc !== null && mpp > 0 ? Math.min(600, Math.max(0, lastPos.acc / mpp)) : 0;
      ring.style.width = ring.style.height = `${2 * px}px`;
      ring.style.left = ring.style.top = `${-px}px`;
    } catch (e) { console.error('live-ui | point de position', e); }
  }
  map.on('move', updateDot);
  map.on('zoom', updateDot);
  map.on('resize', updateDot);
  // Un geste de l'utilisateur sur la carte coupe le suivi automatique (il a pris la main).
  map.on('dragstart', () => { if (state === 'recording' && followEl.checked) { followEl.checked = false; void savePrefs(); } });

  // ---------------------------------------------------------------- Wake Lock
  async function acquireWake() {
    try {
      if (!wakeEl.checked) { wakeStateEl.textContent = 'Écran non maintenu allumé (option décochée) : s\'il se verrouille, l\'enregistrement est coupé.'; return; }
      if (!('wakeLock' in navigator)) {
        wakeStateEl.textContent = 'Ce navigateur ne peut pas garder l\'écran allumé : réglez le verrouillage automatique sur « Jamais » le temps de la sortie.';
        return;
      }
      if (wake) return;
      const wl = await /** @type {any} */ (navigator).wakeLock.request('screen');
      wake = wl;
      wl.addEventListener('release', () => { if (wake === wl) wake = null; });
      wakeStateEl.textContent = 'Écran maintenu allumé.';
    } catch (e) {
      wake = null;
      const name = e && /** @type {any} */ (e).name ? /** @type {any} */ (e).name : 'erreur';
      console.error('live-ui | Wake Lock refusé', e);
      wakeStateEl.textContent = `Écran allumé non obtenu (${name}) : réglez le verrouillage automatique sur « Jamais » le temps de la sortie.`;
    }
  }
  async function releaseWake() {
    try { const w = wake; wake = null; if (w) await w.release(); } catch (e) { console.error('live-ui | libération du Wake Lock', e); }
    wakeStateEl.textContent = '';
  }

  // ---------------------------------------------------------------- GPS
  /** @param {GeolocationPosition} pos */
  function onFix(pos) {
    try {
      if (!rec || state !== 'recording') return;
      const c = pos.coords;
      const acc = Number.isFinite(c.accuracy) ? c.accuracy : null;
      lastPos = { lat: c.latitude, lon: c.longitude, acc, at: Date.now() };
      const r = rec.addFix({ lat: c.latitude, lon: c.longitude, t: pos.timestamp / 1000, acc });
      lastFixInfo = { reason: r.ok ? r.data.reason : 'invalid', acc };
      updateDot();
      if (r.ok && r.data.accepted) {
        lastFixT = pos.timestamp / 1000;
        speed.push(lastFixT, c.latitude, c.longitude, ctx.cfg.live.slowKmh); // vitesse lissée : annonces et pastille
        if (gpsMsgShown) { gpsMsgShown = false; say('Enregistrement en cours. Gardez l\'application ouverte et l\'écran allumé.'); }
        scheduleUpdate();
        followFix(c.latitude, c.longitude, lastFixT);
        try { if (ctx.onFix) ctx.onFix(); } catch (e) { console.error('live-ui | rappel de position (onFix)', e); }
        if (followEl.checked) {
          try { map.easeTo({ center: [c.longitude, c.latitude], duration: 400, zoom: Math.max(map.getZoom(), 15.5) }); } catch (e) { console.error('live-ui | suivi', e); }
        }
      }
      renderStats();
    } catch (e) { console.error('live-ui | position reçue illisible', e); }
  }

  /** @param {GeolocationPositionError} err */
  function onGeoError(err) {
    try {
      if (err && err.code === 1) {
        say('Position refusée. Autorisez la localisation pour ce site (iPhone : Réglages > Confidentialité et sécurité > Service de localisation > Safari), puis rechargez la page. L\'enregistrement est arrêté.', true);
        void stop({ denied: true });
      } else if (err && err.code === 3) {
        gpsMsgShown = true;
        say('Pas de position reçue depuis un moment (délai dépassé). L\'enregistrement continue d\'attendre le signal.', true);
      } else {
        gpsMsgShown = true;
        say('Position indisponible pour l\'instant (signal GPS absent ?). L\'enregistrement continue d\'attendre.', true);
      }
    } catch (e) { console.error('live-ui | erreur GPS', e); }
  }

  function startWatch() {
    try {
      if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
      watchId = navigator.geolocation.watchPosition(onFix, onGeoError, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
    } catch (e) { console.error('live-ui | démarrage du suivi GPS', e); say('Démarrage du GPS impossible : ' + (e instanceof Error ? e.message : String(e)), true); }
  }
  function stopWatch() {
    try { if (watchId !== null) navigator.geolocation.clearWatch(watchId); } catch (e) { console.error('live-ui | arrêt du suivi GPS', e); }
    watchId = null;
  }

  // ---------------------------------------------------------------- mise à jour du brouillard et sauvegarde
  function scheduleUpdate() {
    if (updTimer) return;
    const wait = Math.max(0, 1000 - (Date.now() - lastUpdate));
    updTimer = setTimeout(() => { updTimer = null; doUpdate(); }, wait);
  }
  function doUpdate() {
    try {
      if (!rec || state !== 'recording') return;
      lastUpdate = Date.now();
      const r = rec.update();
      if (!r.ok) { console.error('live-ui | mise à jour du brouillard | %s', r.error); say('Brouillard en direct indisponible : ' + r.error, true); return; }
      const fog = ctx.getFog();
      if (fog) { if (rec.overlay) fog.setOverlay(rec.overlay); fog.invalidateOverlay(); }
      renderStats();
      if (Date.now() - lastPoiCheck >= poiCheckEveryMs) runLiveCheck();
      pumpAnnouncements();
      tickCompass();
    } catch (e) { console.error('live-ui | mise à jour', e); }
  }

  /**
   * Boussole d'exploration (Lot 3 C, G0) : transmet la position et la superposition de la sortie ; le module décide seul quand recalculer.
   * Ligne masquée en véhicule, au-dessus de la vitesse « rapide » (15 km/h : on ne lit pas l'écran en roulant) et en mode économie.
   */
  function tickCompass() {
    try {
      const c = ctx.getCompass ? ctx.getCompass() : null;
      if (!c || !rec || !lastPos) return;
      const hide = economyEl.checked || speed.kmh > ctx.cfg.live.fastKmh || rec.stats().vehicleNow;
      c.liveTick({ lat: lastPos.lat, lon: lastPos.lon }, { overlay: rec.overlay ? rec.overlay.explored : null, hide });
    } catch (e) { console.error('live-ui | boussole d\'exploration', e); }
  }

  // ---------------------------------------------------------------- lieux en direct (Lot 3 B)
  /** Remet à zéro l'état des lieux au démarrage ; si les zones se chargent encore, l'index sera construit dès leur arrivée. */
  function initLivePoi() {
    liveIdx = null; poiMap = null; liveModelRefused = null; foundLive.clear(); hintsLive.clear();
    speed = new SpeedTracker(); announcer = new Announcer(ctx.cfg.live); lastPoiCheck = 0;
    poiCost.n = 0; poiCost.totalMs = 0; poiCost.maxMs = 0;
    poiCheckEveryMs = economyEl.checked ? ctx.cfg.live.economyEveryS * 1000 : 1000;
    attachLivePoi();
    if (!liveIdx && !liveModelRefused) console.info('live-ui | lieux en direct en attente (données de zones pas chargées)');
  }

  /**
   * Construit l'index des lieux non découverts dès que le modèle de zones existe. Sans effet si l'index est prêt ou le modèle absent.
   * Seuls les lieux proches de la position COURANTE sont ensuite annoncés : ceux dépassés avant l'arrivée des zones sont jugés à l'arrêt.
   */
  function attachLivePoi() {
    let model = null;
    try {
      if (liveIdx) return;
      model = ctx.getModel ? ctx.getModel() : null;
      if (!model || model === liveModelRefused) return;
      const po = model.getPoi();
      if (!po.ok) { liveModelRefused = model; console.error('live-ui | lieux en direct indisponibles | %s', po.error); return; }
      const ix = buildLivePoiIndex(model.pois, po.data.discovered);
      if (!ix.ok) { liveModelRefused = model; console.error('live-ui | index des lieux impossible | %s', ix.error); return; }
      const byId = new Map(); for (const q of model.pois) byId.set(q.id, q);
      poiMap = byId; liveIdx = ix.data;
    } catch (e) { liveModelRefused = model; console.error('live-ui | initialisation des lieux en direct', e); liveIdx = null; }
  }

  /** Pousse les éléments en direct vers la couche de lieux (null : retrait). */
  function pushLiveItems() {
    try {
      const layer = ctx.getPoiLayer ? ctx.getPoiLayer() : null;
      if (!layer) return;
      layer.setLiveItems(foundLive.size === 0 && hintsLive.size === 0 ? null : { found: [...foundLive.keys()], hints: [...hintsLive.values()] });
    } catch (e) { console.error('live-ui | éléments en direct non transmis à la carte', e); }
  }

  /** Une vérification des lieux autour de la position courante (coût mesuré ; trop lent => espacement automatique). */
  function runLiveCheck() {
    try {
      if (!rec || !lastPos || !rec.overlay) return;
      attachLivePoi(); // zones arrivées après le départ
      if (!liveIdx) return;
      lastPoiCheck = Date.now();
      const t0 = performance.now();
      const vehicle = rec.stats().vehicleNow;
      const r = liveCheck(liveIdx, lastPos, { grid: ctx.grid, planes: ctx.planes, overlay: rec.overlay }, ctx.cfg, { vehicle, approach: !economyEl.checked, hintRadiusM: ctx.getHintRangeM ? ctx.getHintRangeM() : 0 });
      const ms = performance.now() - t0;
      poiCost.n++; poiCost.totalMs += ms; if (ms > poiCost.maxMs) poiCost.maxMs = ms;
      // Garde-fou de budget : un contrôle > 25 ms (téléphone très lent) espace les suivants (1 / 5 s) au lieu de peser sur le GPS.
      if (ms > 25 && poiCheckEveryMs < 5000) { poiCheckEveryMs = 5000; console.warn('live-ui | contrôle des lieux trop lent (%s ms) : espacé à 5 s', ms.toFixed(1)); }
      if (!r.ok) { console.error('live-ui | contrôle des lieux | %s', r.error); return; }
      poiCost.last = { found: r.data.found.length, hints: r.data.hints.length, approach: !!r.data.approach };
      let changed = false;
      const nowS = Date.now() / 1000;
      /** @type {string[]} */ const fresh = [];
      for (const id of r.data.found) {
        markFound(liveIdx, id);
        const p = poiMap ? poiMap.get(id) : null;
        foundLive.set(id, p && Number.isInteger(p.zone) ? p.zone : -1);
        if (p) { fresh.push(p.name); rewardQ.push({ t: nowS, name: p.name, cat: p.cat, desc: poiDesc(p) }); }
        changed = true;
      }
      for (const h of r.data.hints) { const k = h.lat + ',' + h.lon; if (!hintsLive.has(k)) { hintsLive.set(k, h); changed = true; } }
      // Un repère « ? » devenu un lieu trouvé n'est plus un repère (même coordonnées).
      for (const id of r.data.found) { const p = poiMap ? poiMap.get(id) : null; const a = p && p.pts && p.pts[0]; if (a && hintsLive.delete(a[0] + ',' + a[1])) changed = true; }
      if (fresh.length) announcer.add(nowS, announceText(fresh, r.data.found));
      if (changed) pushLiveItems();
      showApproach(r.data.approach);
    } catch (e) { console.error('live-ui | contrôle des lieux impossible', e); }
  }

  /**
   * Texte d'annonce d'un ou plusieurs lieux trouvés (+ « ville maîtrisée » si l'un d'eux complète sa commune).
   * @param {string[]} names @param {string[]} ids
   */
  function announceText(names, ids) {
    const xp = ctx.cfg.xp.poiFirst * names.length;
    let t = names.length === 1 ? `Lieu trouvé : ${names[0]} (+${xp} XP à l'enregistrement)` : `${names.length} lieux trouvés : ${names.join(', ')} (+${xp} XP à l'enregistrement)`;
    try {
      const model = ctx.getModel ? ctx.getModel() : null;
      const po = model ? model.getPoi() : null;
      if (model && po && po.ok) {
        const zs = new Set(); for (const id of ids) { const z = foundLive.get(id); if (z !== undefined && z >= 0) zs.add(z); }
        for (const z of zs) {
          const c = po.data.counts[z]; if (!c) continue;
          let liveN = 0; for (const zz of foundLive.values()) if (zz === z) liveN++;
          if (isMastered(c.total, c.found + liveN, ctx.cfg.zones.masteryMinPoi) && !isMastered(c.total, c.found + liveN - ids.filter((i) => foundLive.get(i) === z).length, ctx.cfg.zones.masteryMinPoi)) {
            t += ` · Commune maîtrisée : ${model.zones[z].name} ! (confirmée à l'enregistrement)`;
          }
        }
      }
    } catch (e) { console.error('live-ui | texte de maîtrise en direct', e); }
    return t;
  }

  /**
   * Pastille « ? à 180 m · nord-est » (sans nom ni catégorie). Masquée en véhicule, en mode économie, à grande vitesse ou si les annonces sont coupées.
   * @param {{distM:number, bearingDeg:number}|null} ap
   */
  function showApproach(ap) {
    try {
      const hide = !ap || economyEl.checked || announceEl.value === 'none' || speed.kmh > ctx.cfg.live.fastKmh || (rec ? rec.stats().vehicleNow : false);
      if (hide || !ap) { approachEl.hidden = true; return; }
      const d = Math.max(10, Math.round(ap.distM / 10) * 10);
      approachText.textContent = `? à ${d} m · ${bearingLabel(ap.bearingDeg)}`;
      approachArrow.style.transform = `rotate(${Math.round(ap.bearingDeg)}deg)`; // la carte est orientée nord : 0 deg = vers le haut
      approachEl.hidden = false;
    } catch (e) { console.error('live-ui | pastille d\'approche', e); }
  }

  /** Affiche une annonce si les règles (vitesse, arrêt, écart minimal, véhicule, mode) le permettent. */
  function pumpAnnouncements() {
    try {
      if (!rec) return;
      const nowS = Date.now() / 1000;
      rewardQ = rewardQ.filter((q) => nowS - q.t <= REWARD_MAX_AGE_S);
      if (announceEl.value === 'none') rewardQ.length = 0; // « Aucune » : ni bannière ni récompense
      const out = announcer.poll(nowS, { mode: /** @type {any} */ (announceEl.value), vehicle: rec.stats().vehicleNow, kmh: speed.kmh, slowFor: speed.slowFor(lastFixT) });
      if (!out) return;
      // La récompense part avec la bannière : mêmes conditions (jamais en véhicule, suspendue à grande vitesse), même regroupement.
      if (rewardQ.length) { const items = rewardQ; rewardQ = []; showReward(items); }
      showBanner(out.join(' · '), ctx.cfg.live.bannerS);
      alertUser();
    } catch (e) { console.error('live-ui | annonce impossible', e); }
  }
  /** Affiche la bannière pendant `seconds` secondes. @param {string} text @param {number} seconds */
  function showBanner(text, seconds) {
    bannerEl.textContent = text;
    bannerEl.hidden = false;
    if (bannerTimer) clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => { bannerTimer = null; bannerEl.hidden = true; bannerEl.textContent = ''; }, seconds * 1000);
  }

  // ---------------------------------------------------------------- itinéraire à suivre
  /** @returns {ReturnType<NonNullable<LiveCtx['getFollowRoute']>>} */
  function follow() {
    try { return ctx.getFollowRoute ? ctx.getFollowRoute() : null; } catch (e) { console.error('live-ui | suivi d\'itinéraire indisponible', e); return null; }
  }
  /** Arrivée sur l'itinéraire choisi : bannière (plus longue qu'une annonce de lieu), double bip, vibration si cochée. */
  function followFix(/** @type {number} */ lat, /** @type {number} */ lon, /** @type {number} */ t) {
    try {
      const f = follow();
      if (!f) return;
      const r = f.onFix(lat, lon, t);
      if (!r.enter) return;
      showBanner(`Vous êtes sur l'itinéraire : ${r.name}`, Math.max(8, ctx.cfg.live.bannerS));
      beep([660, 990]);
      if (vibrateEl.checked && typeof navigator.vibrate === 'function') navigator.vibrate([80, 60, 80]);
    } catch (e) { console.error('live-ui | arrivée sur l\'itinéraire non signalée', e); }
  }
  /** Bips courts générés localement (aucun fichier) ; sans audio débloqué : silence. @param {number[]} freqs */
  function beep(freqs) {
    try {
      if (!audio || audio.state === 'closed') return;
      freqs.forEach((hz, i) => {
        const o = audio.createOscillator(), g = audio.createGain();
        o.frequency.value = hz; g.gain.value = 0.08; o.connect(g); g.connect(audio.destination);
        o.start(audio.currentTime + i * 0.18); o.stop(audio.currentTime + i * 0.18 + 0.14);
      });
    } catch (e) { console.error('live-ui | bip d\'itinéraire', e); }
  }
  /**
   * Récompense courte d'un ou plusieurs lieux découverts : XP gagnée (provisoire jusqu'à l'enregistrement, comme la bannière), nom, UNE ligne
   * « pourquoi c'est un lieu » (poiReason : issue de la catégorie seule). Décorative (aria-hidden : la bannière est la version lue), jamais
   * bloquante (pointer-events: none), sans son. Mouvement réduit : seulement un fondu (CSS). L'XP affichée est celle de la bannière
   * (cfg.xp.poiFirst par lieu) : aucune règle d'XP n'est touchée.
   * @param {{t:number, name:string, cat:string, desc?:string}[]} items
   */
  function showReward(items) {
    try {
      if (!items.length) return;
      const n = items.length;
      rewardXp.textContent = `+${ctx.cfg.xp.poiFirst * n} XP`;
      rewardNote.textContent = 'confirmés à l\'arrêt';
      rewardName.textContent = n === 1 ? items[0].name : `${n} lieux découverts`;
      rewardWhy.textContent = n === 1 ? items[0].desc || poiReason(items[0].cat) : items.map((q) => q.name).join(', ');
      rewardWhy.className = n === 1 && items[0].desc ? 'desc' : ''; // une description tient sur trois lignes au plus
      // Redémarre l'animation si une récompense est déjà à l'écran (retrait puis remise de l'élément).
      rewardEl.hidden = true; void rewardEl.offsetWidth; rewardEl.hidden = false;
      if (rewardTimer) clearTimeout(rewardTimer);
      rewardTimer = setTimeout(() => { rewardTimer = null; rewardEl.hidden = true; }, REWARD_MS);
    } catch (e) { console.error('live-ui | récompense', e); }
  }
  function hideReward() {
    try { if (rewardTimer) { clearTimeout(rewardTimer); rewardTimer = null; } rewardEl.hidden = true; rewardQ = []; } catch (e) { console.error('live-ui | retrait de la récompense', e); }
  }

  /** Vibration et bip, SEULEMENT si les réglages (désactivés par défaut) sont cochés ; Safari iOS n'a pas de vibration : sans effet. */
  function alertUser() {
    try {
      if (vibrateEl.checked && typeof navigator.vibrate === 'function') navigator.vibrate(60);
    } catch (e) { console.error('live-ui | vibration', e); }
    try {
      if (soundEl.checked && audio && audio.state !== 'closed') {
        const o = audio.createOscillator(), g = audio.createGain();
        o.frequency.value = 880; g.gain.value = 0.05; o.connect(g); g.connect(audio.destination);
        o.start(); o.stop(audio.currentTime + 0.12);
      }
    } catch (e) { console.error('live-ui | bip', e); }
  }

  /** Débloque l'audio par le geste « Démarrer » (aucun fichier : bip généré localement). */
  function unlockAudio() {
    try {
      if ((!soundEl.checked && !follow()?.selected()) || audio) return;
      const AC = window.AudioContext || /** @type {any} */ (window).webkitAudioContext;
      if (AC) { audio = new AC(); if (audio.state === 'suspended') void audio.resume(); }
    } catch (e) { console.error('live-ui | audio indisponible', e); audio = null; }
  }

  /** Retire tout ce que la sortie avait posé sur la carte (lieux et « ? » en direct, bannière, pastille). */
  function clearLivePoi() {
    try {
      foundLive.clear(); hintsLive.clear(); liveIdx = null; poiMap = null;
      const compass = ctx.getCompass ? ctx.getCompass() : null;
      if (compass) compass.liveStop();
      announcer.clear(); hideReward();
      bannerEl.hidden = true; bannerEl.textContent = ''; approachEl.hidden = true;
      if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
      const layer = ctx.getPoiLayer ? ctx.getPoiLayer() : null;
      if (layer) layer.setLiveItems(null);
      if (audio) { try { void audio.close(); } catch (e) { console.debug('live-ui | fermeture audio (déjà fermé) | ' + (e instanceof Error ? e.message : String(e))); } audio = null; }
    } catch (e) { console.error('live-ui | retrait des lieux en direct', e); }
  }

  /** Sauvegarde le tampon (si de nouvelles positions existent). @param {boolean} [force] */
  async function persist(force = false) {
    try {
      const st = ctx.getStore();
      if (!rec || !st || rec.count === 0) return;
      if (!force && rec.count === savedCount) return;
      const n = rec.count;
      const r = await st.putLive(rec.snapshot());
      if (r.ok) { savedCount = n; lastSaveAt = Date.now(); saveWarned = false; }
      else if (!saveWarned) { saveWarned = true; console.error('live-ui | tampon non sauvegardé | %s', r.error); say('Attention : la sauvegarde automatique de la sortie échoue (' + r.error + '). Terminez la sortie dès que possible.', true); }
    } catch (e) { console.error('live-ui | sauvegarde du tampon', e); }
  }

  function startTimers() {
    stopTimers();
    tick = setInterval(() => {
      renderStats();
      updateDot();
      if (Date.now() - lastSaveAt >= SAVE_EVERY_MS) { lastSaveAt = Date.now(); void persist(); }
    }, 1000);
  }
  function stopTimers() {
    if (tick) clearInterval(tick); tick = null;
    if (updTimer) clearTimeout(updTimer); updTimer = null;
  }

  // ---------------------------------------------------------------- démarrage / arrêt
  /**
   * Démarre (ou reprend) l'enregistrement.
   * @param {LiveRecorder|null} [resume] enregistreur reconstruit depuis un tampon interrompu
   */
  async function start(resume = null) {
    try {
      if (state !== 'idle') return;
      const a = availability();
      if (!a.ok) { say(a.reason, true); refreshButtons(); return; }
      state = 'starting'; say(''); refreshButtons();
      rec = resume ?? new LiveRecorder({ cfg: ctx.cfg, grid: ctx.grid });
      if (!rec.ensurePlanes()) { rec = null; state = 'idle'; say('Mémoire insuffisante pour la sortie en direct.', true); refreshButtons(); return; }
      lastPos = null; lastFixInfo = { reason: null, acc: null }; savedCount = rec.count > 0 ? rec.count : -1; lastSaveAt = Date.now(); lastUpdate = 0;
      unlockAudio(); initLivePoi();
      const fog = ctx.getFog();
      if (resume) rec.update({ full: true });
      if (fog && rec.overlay) { fog.setOverlay(rec.overlay); }
      state = 'recording';
      refreshButtons(); renderStats();
      startWatch();
      startTimers();
      await acquireWake();
      void persist(true);
      say('Enregistrement en cours. Gardez l\'application ouverte et l\'écran allumé.');
    } catch (e) {
      console.error('live-ui | démarrage impossible', e);
      state = 'idle'; say('Démarrage impossible : ' + (e instanceof Error ? e.message : String(e)), true); refreshButtons();
    }
  }

  /** Nettoie l'état après une sortie terminée ou abandonnée. */
  function cleanup() {
    stopTimers(); stopWatch(); void releaseWake();
    try { follow()?.clear(); } catch (e) { console.error('live-ui | retrait de l\'itinéraire suivi', e); }
    clearLivePoi(); // lieux et « ? » en direct retirés AVANT le recalcul normal (planesChanged)
    const fog = ctx.getFog();
    if (fog) { try { fog.setOverlay(null); fog.invalidate(); } catch (e) { console.error('live-ui | retrait de la superposition', e); } }
    if (rec) rec.dispose();
    rec = null; lastPos = null; dot.hidden = true; state = 'idle';
    refreshButtons();
  }

  /**
   * Arrête, enregistre la sortie complète et applique la découverte (comme un import).
   * @param {{denied?:boolean}} [o]
   */
  async function stop(o = {}) {
    try {
      if (state !== 'recording' && state !== 'starting') return;
      state = 'saving'; refreshButtons();
      stopTimers(); stopWatch(); void releaseWake();
      const r0 = /** @type {LiveRecorder} */ (rec);
      await persist(true); // le tampon est à jour AVANT la finalisation : rien n'est perdu si l'enregistrement échoue
      const f = await r0.finalize();
      if (!f.ok) {
        if (/** @type {any} */ (f).code === 'empty') {
          const st = ctx.getStore(); if (st) await st.clearLive();
          cleanup(); say(o.denied ? 'Position refusée : aucune sortie enregistrée.' : f.error, !!o.denied);
        } else {
          pendingSortie = null;
          state = 'idle'; refreshButtons();
          say('Enregistrement impossible : ' + f.error + ' Le tampon reste sauvegardé : au prochain lancement, vous pourrez le reprendre ou l\'enregistrer.', true);
          const fog = ctx.getFog(); if (fog) { fog.setOverlay(null); fog.invalidate(); }
          r0.dispose(); rec = null; dot.hidden = true;
        }
        return;
      }
      await saveFinal(f.data, o.denied ? 'Position refusée. ' : '');
    } catch (e) {
      console.error('live-ui | arrêt', e);
      say('Erreur à l\'arrêt : ' + (e instanceof Error ? e.message : String(e)), true);
      state = 'idle'; refreshButtons();
    }
  }

  /**
   * Enregistre une sortie finalisée (nouvel essai possible si l'écriture échoue).
   * @param {any} sortie @param {string} [prefix]
   */
  async function saveFinal(sortie, prefix = '') {
    const store = ctx.getStore();
    state = 'saving'; refreshButtons(); say('Enregistrement de la sortie…');
    const r = await commitSorties({ store, planes: ctx.planes, grid: ctx.grid, cfg: ctx.cfg, sorties: [sortie], clearLive: true });
    if (!r.ok) {
      pendingSortie = sortie;
      state = 'idle'; refreshButtons();
      say('Enregistrement impossible : ' + r.error + ' La sortie est conservée en mémoire : « Réessayer l\'enregistrement ». Le tampon reste aussi sauvegardé.', true);
      return;
    }
    pendingSortie = null;
    const bounds = r.data.bounds;
    const dist = fmtKm(sortie.distanceM), dur = fmtDur(sortie.durationS);
    const mode = sortie.modeAuto === 'vehicule' ? 'véhicule' : sortie.modeAuto === 'mixte' ? 'mixte' : 'à pied / vélo';
    const liveFound = [...foundLive.keys()]; // lieux annoncés pendant la sortie : le calcul normal tranche
    cleanup();
    say(`${prefix}Sortie enregistrée : ${dist}, ${dur}, mode détecté : ${mode}.`);
    await ctx.onSaved();
    summarizeFound(liveFound);
    if (bounds) {
      try { map.fitBounds([[bounds[0], bounds[1]], [bounds[2], bounds[3]]], { padding: 40, maxZoom: 16, duration: 0 }); } catch (e) { console.error('live-ui | recadrage', e); }
    }
  }

  /**
   * Résumé à l'arrêt (L4) : parmi les lieux annoncés en direct, combien sont confirmés par le calcul normal et combien sont non retenus
   * (par exemple un trajet reclassé en véhicule après coup).
   * @param {string[]} ids
   */
  function summarizeFound(ids) {
    try {
      if (ids.length === 0) return;
      const model = ctx.getModel ? ctx.getModel() : null;
      const po = model ? model.getPoi() : null;
      if (!po || !po.ok) return;
      const ok = ids.filter((i) => po.data.discovered.has(i)).length, ko = ids.length - ok;
      const cur = msgEl.textContent || '';
      say(cur + ` ${ok} lieu${ok > 1 ? 'x' : ''} confirmé${ok > 1 ? 's' : ''}${ko > 0 ? `, ${ko} non retenu${ko > 1 ? 's' : ''} : trajet détecté en véhicule` : ''}.`);
    } catch (e) { console.error('live-ui | résumé des lieux', e); }
  }

  // ---------------------------------------------------------------- reprise d'une sortie interrompue
  async function checkInterrupted() {
    try {
      const st = ctx.getStore(); if (!st || ctx.demo) return;
      const g = await st.getLive();
      if (!g.ok || !g.data) return;
      const r = LiveRecorder.fromSnapshot(g.data, { cfg: ctx.cfg, grid: ctx.grid });
      if (!r.ok) {
        console.error('live-ui | tampon illisible | %s', r.error);
        say('Un tampon de sortie interrompue est illisible (' + r.error + '). Il a été supprimé.', true);
        await st.clearLive();
        return;
      }
      if (r.data.count < 2) { await st.clearLive(); return; }
      resumeRec = r.data;
      const s = r.data.stats();
      const d = new Date(r.data.startedAt * 1000);
      $('live-resume-info').textContent = `commencée le ${d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}, ${s.points} positions, ${fmtKm(s.distanceM)}`;
      $('live-resume').hidden = false;
      refreshButtons();
      open();
    } catch (e) { console.error('live-ui | recherche d\'une sortie interrompue', e); }
  }

  $('live-resume-go').addEventListener('click', () => { const r = resumeRec; if (!r) return; resumeRec = null; $('live-resume').hidden = true; void start(r); });
  $('live-resume-save').addEventListener('click', async () => {
    try {
      const r = resumeRec; if (!r) return;
      state = 'saving'; refreshButtons();
      const f = await r.finalize();
      if (!f.ok) {
        state = 'idle';
        if (/** @type {any} */ (f).code === 'empty') { const st = ctx.getStore(); if (st) await st.clearLive(); resumeRec = null; $('live-resume').hidden = true; say(f.error); } else say('Enregistrement impossible : ' + f.error, true);
        refreshButtons(); return;
      }
      resumeRec = null; $('live-resume').hidden = true;
      await saveFinal(f.data, 'Sortie interrompue reprise. ');
    } catch (e) { console.error('live-ui | enregistrement de la sortie interrompue', e); state = 'idle'; refreshButtons(); }
  });
  /** Abandon en deux temps : un second appui confirme (évite la perte accidentelle). */
  let dropArmed = false;
  $('live-resume-drop').addEventListener('click', async () => {
    try {
      const b = $('live-resume-drop');
      if (!dropArmed) { dropArmed = true; b.textContent = 'Confirmer l\'abandon'; setTimeout(() => { dropArmed = false; b.textContent = 'Abandonner'; }, 6000); return; }
      dropArmed = false; b.textContent = 'Abandonner';
      const st = ctx.getStore(); if (st) { const c = await st.clearLive(); if (!c.ok) { say('Suppression du tampon impossible : ' + c.error, true); return; } }
      resumeRec = null; $('live-resume').hidden = true; say('Sortie interrompue abandonnée.'); refreshButtons();
    } catch (e) { console.error('live-ui | abandon', e); }
  });

  // ---------------------------------------------------------------- visibilité de la page
  document.addEventListener('visibilitychange', () => {
    try {
      if (state !== 'recording' || !rec) return;
      if (document.hidden) {
        hiddenAt = Date.now();
        void persist(true); // sauvegarde immédiate : la page peut être gelée ou fermée
      } else {
        const away = hiddenAt ? Math.round((Date.now() - hiddenAt) / 1000) : 0;
        hiddenAt = 0;
        rec.markGap(); // le prochain point n'est PAS relié au précédent : pas de dissipation en ligne droite
        say(`Retour dans l'appli après ${away} s : l'enregistrement a pu être interrompu pendant ce temps ; le trou n'est pas dissipé en ligne droite.`, true);
        startWatch(); // iOS peut avoir arrêté le suivi pendant l'absence
        if (audio && audio.state !== 'running' && audio.state !== 'closed') void audio.resume(); // iOS suspend aussi le son
        void acquireWake(); // le Wake Lock est libéré quand la page est masquée
        renderStats();
      }
    } catch (e) { console.error('live-ui | changement de visibilité', e); }
  });
  window.addEventListener('pagehide', () => { try { if (state === 'recording') void persist(true); } catch (e) { console.error('live-ui | pagehide', e); } });

  // ---------------------------------------------------------------- panneau
  function open() {
    try { ctx.onOpen(); } catch (e) { console.error('live-ui | onOpen', e); }
    panel.hidden = false;
    refreshButtons();
    void follow()?.refresh();
  }
  function close() { panel.hidden = true; }

  $('btn-live').addEventListener('click', () => { if (panel.hidden) open(); else close(); });
  $('live-close').addEventListener('click', close);
  startBtn.addEventListener('click', () => void start(null));
  stopBtn.addEventListener('click', () => void stop());
  retryBtn.addEventListener('click', () => { const s = pendingSortie; if (s) void saveFinal(s); });
  wakeEl.addEventListener('change', () => { void savePrefs(); if (state === 'recording') { if (wakeEl.checked) void acquireWake(); else void releaseWake().then(() => { wakeStateEl.textContent = 'Écran non maintenu allumé (option décochée).'; }); } });
  followEl.addEventListener('change', () => void savePrefs());
  announceEl.addEventListener('change', () => { void savePrefs(); if (announceEl.value === 'none') { announcer.clear(); hideReward(); approachEl.hidden = true; bannerEl.hidden = true; } });
  vibrateEl.addEventListener('change', () => void savePrefs());
  soundEl.addEventListener('change', () => { void savePrefs(); if (soundEl.checked && state === 'recording') unlockAudio(); }); // cocher en cours de sortie : geste de l'utilisateur
  economyEl.addEventListener('change', () => { void savePrefs(); poiCheckEveryMs = economyEl.checked ? ctx.cfg.live.economyEveryS * 1000 : 1000; if (economyEl.checked) approachEl.hidden = true; });

  // Choisir un itinéraire est un geste : l'occasion de débloquer le son si la sortie est déjà en cours.
  const routeSel = $('live-route');
  if (routeSel) routeSel.addEventListener('change', () => { if (state === 'recording') unlockAudio(); });

  void loadPrefs();
  refreshButtons();
  trackBarBottom();

  return {
    /** Dernière position GPS suivie par la sortie en direct (copie), ou null hors enregistrement / sans fix : source du bouton de recentrage. */
    getLastPos: () => (state === 'recording' && lastPos ? { lat: lastPos.lat, lon: lastPos.lon, at: lastPos.at } : null),
    /**
     * Position et vitesse pour la puce de zone (P2-2), en lecture seule : { lat, lon, kmh (lissée), vehicle } ou null hors enregistrement,
     * sans position, ou si le signal est perdu (une position périmée serait trompeuse).
     */
    getFollow: () => {
      try {
        if (state !== 'recording' || !lastPos || !rec) return null;
        if (Date.now() - lastPos.at > NO_SIGNAL_MS) return null;
        return { lat: lastPos.lat, lon: lastPos.lon, kmh: Number.isFinite(speed.kmh) ? speed.kmh : 0, vehicle: !!rec.stats().vehicleNow };
      } catch (e) { console.error('live-ui | getFollow impossible', e); return null; }
    },
    open, close, isRecording: () => state === 'recording', checkInterrupted, state: () => state,
    _debug: () => ({ rec, state, lastPos, lastFixInfo, wake: !!wake, poiCost: { ...poiCost, avgMs: poiCost.n ? poiCost.totalMs / poiCost.n : 0 }, liveFound: [...foundLive.keys()], liveHints: hintsLive.size, speedKmh: speed.kmh, checkEveryMs: poiCheckEveryMs }),
    /** Test / mesure (?debug=1) : exécute un contrôle des lieux maintenant. */
    _liveCheckNow: () => { runLiveCheck(); pumpAnnouncements(); },
  };
}
