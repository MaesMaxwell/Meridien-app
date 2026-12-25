// @ts-check
/**
 * compass-ui.js — « boussole d'exploration » (Lot 3 C, étape G0 ; docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md §C.1).
 *
 * Ce que l'écran montre : la zone NON EXPLORÉE la plus proche (distance, direction, commune, % exploré de la commune), calculée sur
 * l'appareil par core/compass.js à partir des plans existants (cellules accessibles non explorées). SUGGESTION, pas un itinéraire :
 * aucun tracé, aucun routage, aucune XP liée au fait de la suivre. Le joueur décide toujours.
 *
 * Deux usages :
 *  - EN DIRECT : une ligne discrète dans le bandeau d'enregistrement (#live-compass), sans interaction, sans son, sans vibration, sans
 *    bannière. Recalcul au plus toutes les compass.refreshS secondes et seulement après compass.minMoveM mètres ; entre deux calculs
 *    la distance et la direction sont rafraîchies sans recherche (cellule d'ancrage connue). Ligne masquée en véhicule, au-dessus de
 *    live.fastKmh (on ne lit pas l'écran en roulant) et en mode économie ;
 *  - HORS DIRECT : pastille « Où explorer ? » ; un toucher ouvre une carte (#compass-card) et oriente la carte vers la zone suggérée,
 *    avec des cercles de 400 m sur les zones proposées ; « Suivante » parcourt les autres zones, le rayon est réglable (2 / 5 / 10 km).
 *    Carte d'info MOBILE : compacte, collée au-dessus de la barre du bas (jamais plus d'un tiers de l'écran), UNE ligne par défaut
 *    (flèche, distance, direction, zone) ; un toucher sur la ligne la déplie / la replie, la croix la ferme, un geste vers le bas la
 *    replie puis la ferme, un geste vers le haut la déplie. La carte reste visible et interactive tout autour.
 *    Point de départ : dernière position de la sortie en direct de cette session (< 30 min), sinon position de l'appareil SI l'utilisateur
 *    a déjà autorisé la localisation, sinon centre de la carte ; le bouton « Ma position » demande la localisation (geste explicite).
 *
 * Vie privée : zéro réseau, aucune position ni zone mémorisée (état en mémoire vive seulement, perdu à la fermeture). Seules les
 * préférences (boussole en direct oui/non, rayon) sont écrites dans les réglages locaux.
 *
 * Aucune exception ne sort de ce module : erreurs loguées, message affiché, l'appli continue. Le calcul est assez léger (< 1 ms pour
 * 5 km sur PC, mesuré en G0) pour rester sur le fil principal : pas de Worker.
 */
import { unexploredPatches, describePatch, compassLine, toward, fmtDistance, HERE_M, MAX_RADIUS_M } from '../core/compass.js';
import { bearingLabel } from '../core/live-poi.js';
import { nearestUnknownPoi } from '../core/poi.js';

/**
 * @typedef {Object} CompassCtx
 * @property {import('../core/config.js').Config} cfg
 * @property {any} map
 * @property {()=>any} getStore
 * @property {()=>(import('./zones-data.js').ZonesModel|null)} getModel
 * @property {()=>number} [getFlairM] portée (m) du flair au niveau actuel (0 ou absent : pas de flair)
 * @property {number} [overviewZoom] zoom le plus serré du cadrage d'une zone proposée, relu à chaque cadrage (absent : 15,5)
 */

/** Rayons proposés (m) : 2, 5 et 10 km. */
const RADII = [2000, 5000, 10000];
/** Âge maximal (ms) d'une dernière position de sortie pour qu'on la prenne comme point de départ. */
const LAST_POS_MAX_AGE_MS = 30 * 60 * 1000;
/** Rayon (m) des cercles dessinés autour des zones proposées. */
const CIRCLE_R_M = 200;
/** Zoom le plus serré du cadrage d'une zone proposée, sans l'option overviewZoom. */
const FOCUS_MAX_ZOOM = 15.5;

/**
 * Branche la boussole sur le DOM de index.html.
 * @param {CompassCtx} ctx
 * @returns {{open:()=>void, close:()=>void, isOpen:()=>boolean, liveTick:(pos:{lat:number,lon:number}, o:{overlay?:any, hide?:boolean})=>void, liveStop:()=>void, _debug:()=>any}}
 */
export function setupCompassUi(ctx) {
  const noop = { open() {}, close() {}, isOpen: () => false, liveTick() {}, liveStop() {}, _debug: () => ({ disabled: true }) };
  try {
    const $ = (/** @type {string} */ id) => document.getElementById(id);
    const btn = $('compass-btn'), card = $('compass-card'), mainEl = $('compass-main'), detailEl = $('compass-detail'), srcEl = $('compass-source');
    const nextBtn = /** @type {HTMLButtonElement|null} */ ($('compass-next')), locBtn = /** @type {HTMLButtonElement|null} */ ($('compass-locate'));
    const toggleBtn = $('compass-toggle'), moreEl = $('compass-more'), headEl = $('compass-head'), summaryEl = $('compass-summary'), arrowEl = $('compass-arrow');
    const closeBtn = $('compass-close'), radiusEl = /** @type {HTMLSelectElement|null} */ ($('compass-radius')), layer = $('compass-layer');
    const row = $('live-compass'), rowArrow = $('live-compass-arrow'), rowText = $('live-compass-text'), liveBar = $('live-bar');
    const liveOn = /** @type {HTMLInputElement|null} */ ($('live-compass-on'));
    const flairEl = $('compass-flair'); // facultatif : sans cet élément, pas de flair (la boussole reste complète)
    if (!btn || !card || !mainEl || !detailEl || !srcEl || !nextBtn || !locBtn || !closeBtn || !radiusEl || !layer || !toggleBtn || !moreEl || !headEl || !summaryEl || !arrowEl || !row || !rowArrow || !rowText || !liveBar || !liveOn) {
      console.error('compass-ui | éléments de la page manquants : boussole désactivée');
      return noop;
    }
    const map = ctx.map, C = ctx.cfg.compass;

    /** Préférences (seules données écrites). */
    const prefs = { live: true, radiusM: C.radiusM };
    /** Dernière position vue en direct, EN MÉMOIRE seulement. @type {{lat:number,lon:number,t:number}|null} */
    let lastLive = null;
    /** Carte d'info dépliée (détails visibles) ? Repliée à chaque ouverture : une seule ligne par défaut. */
    let expanded = false;
    /** Coût des recherches (?debug=1). */
    const cost = { n: 0, totalMs: 0, maxMs: 0 };

    /** @typedef {import('../core/compass.js').Patch & {zone:number, name:string|null, pct:number|null}} Item */
    /** @typedef {{ok:true, error:null, data:{items:Item[], accessibleSeen:number}}|{ok:false, pending?:boolean, error:string, data:null}} SearchResult */

    // ------------------------------------------------------------------ préférences
    async function loadPrefs() {
      try {
        const st = ctx.getStore(); if (!st) return;
        const r = await st.getSettings();
        if (r.ok && r.data) {
          if (typeof r.data.compassLive === 'boolean') prefs.live = r.data.compassLive;
          if (typeof r.data.compassRadiusM === 'number' && RADII.includes(r.data.compassRadiusM)) prefs.radiusM = r.data.compassRadiusM;
        }
      } catch (e) { console.error('compass-ui | lecture des préférences', e); }
      liveOn.checked = prefs.live;
      radiusEl.value = String(RADII.includes(prefs.radiusM) ? prefs.radiusM : 5000);
    }
    async function savePrefs() {
      try {
        const st = ctx.getStore(); if (!st) return;
        const cur = await st.getSettings();
        const base = cur.ok && cur.data ? cur.data : {};
        const r = await st.setSettings({ ...base, compassLive: prefs.live, compassRadiusM: prefs.radiusM });
        if (!r.ok) console.error('compass-ui | préférences non enregistrées | %s', r.error);
      } catch (e) { console.error('compass-ui | enregistrement des préférences', e); }
    }

    // ------------------------------------------------------------------ carte d'info : repli, dépliage, place en bas d'écran
    /**
     * Publie la hauteur réelle du bas d'écran (barre d'onglets + éventuelle feuille de zone / de lieu) dans --dock-real-h : la carte d'info
     * se pose juste au-dessus, sans jamais recouvrir la barre du bas ni la feuille.
     */
    function trackDock() {
      try {
        const dock = document.getElementById('dock'), root = document.documentElement;
        if (!dock || !root || !root.style || typeof root.style.setProperty !== 'function') return;
        const apply = () => { try { const h = Math.round(dock.getBoundingClientRect().height); if (h > 0) root.style.setProperty('--dock-real-h', h + 'px'); } catch (e) { console.error('compass-ui | hauteur du bas d\'écran', e); } };
        apply();
        if (typeof ResizeObserver === 'function') new ResizeObserver(apply).observe(dock);
      } catch (e) { console.error('compass-ui | suivi du bas d\'écran', e); }
    }

    /** @param {boolean} v déplier (true) ou replier (false) les détails */
    function setExpanded(v) {
      try {
        expanded = v;
        moreEl.hidden = !v; card.classList.toggle('expanded', v);
        toggleBtn.setAttribute('aria-expanded', v ? 'true' : 'false');
        // La carte change de hauteur : le cadrage de la carte tient compte de la nouvelle place (au prochain focus).
      } catch (e) { console.error('compass-ui | repli / dépliage', e); }
    }

    /**
     * Ligne unique de la carte repliée : flèche (vers la zone, carte orientée nord), distance, direction, zone.
     * @param {string} text @param {{distM:number, bearingDeg:number}|null} rel
     */
    function setSummary(text, rel) {
      try {
        summaryEl.textContent = text;
        arrowEl.style.visibility = rel && rel.distM >= HERE_M ? 'visible' : 'hidden';
        if (rel) arrowEl.style.transform = `rotate(${Math.round(rel.bearingDeg)}deg)`;
      } catch (e) { console.error('compass-ui | ligne de synthèse', e); }
    }

    // ------------------------------------------------------------------ flair (bonus de repérage, dernier palier de niveau)
    /**
     * Ligne de flair : lieu inconnu le plus proche du point de départ (distance + direction, JAMAIS le nom ni la catégorie). Vide si pas de
     * flair à ce niveau, pas de modèle, ou rien dans la portée. Ne lève jamais.
     * @param {{lat:number,lon:number}} src
     * @returns {string}
     */
    function flairText(src) {
      try {
        const range = ctx.getFlairM ? ctx.getFlairM() : 0;
        const model = ctx.getModel();
        if (!(range > 0) || !model) return '';
        const po = model.getPoi();
        if (!po.ok) return '';
        const r = nearestUnknownPoi(model.pois, po.data.discovered, src.lat, src.lon, range);
        if (!r.ok || !r.data) return r.ok ? `Flair : aucun lieu inconnu à moins de ${fmtDistance(range)}` : '';
        const t = toward(src, r.data.lat, r.data.lon);
        const dir = bearingLabel(t.bearingDeg);
        return `Flair : un lieu inconnu à ${fmtDistance(t.distM)} vers ${/^[eo]/.test(dir) ? "l'" : 'le '}${dir}`;
      } catch (e) { console.error('compass-ui | flair impossible', e); return ''; }
    }
    /** Affiche (ou masque) la ligne de flair. @param {string} text */
    function setFlair(text) { try { if (flairEl) { flairEl.textContent = text; flairEl.hidden = !text; } } catch (e) { console.error('compass-ui | ligne de flair', e); } }

    // ------------------------------------------------------------------ recherche
    /**
     * Journalise un refus de recherche : le chargement en cours est un état normal (info), le reste une erreur.
     * @param {string} where @param {{error:any, pending?:boolean}} r
     */
    function logSearchRefusal(where, r) {
      (r.pending ? console.info : console.error)('compass-ui | %s | %s', where, r.error);
    }

    /**
     * Cherche les zones non explorées autour d'une position et ajoute commune et % exploré (zones.json).
     * @param {{lat:number,lon:number}} pos @param {any|null} extra plan supplémentaire (superposition de la sortie en direct)
     * @param {number} radiusM @param {boolean} allowStats autoriser le calcul des % (coûteux la première fois) ; sinon seulement s'ils sont déjà prêts
     * @returns {SearchResult}
     */
    function search(pos, extra, radiusM, allowStats) {
      try {
        const model = ctx.getModel();
        if (!model) return { ok: false, pending: true, error: 'Les données de zones se chargent encore : réessaie dans un instant.', data: null };
        const t0 = performance.now();
        // Les communes offertes par une récompense ne sont pas suggérées.
        const explored = [model.planes.explored, extra, model.planOffert].filter(Boolean);
        const r = unexploredPatches(model.grid, model.accessible, explored, pos, radiusM, { minCells: C.minCells, maxPatches: C.maxPatches });
        const ms = performance.now() - t0;
        cost.n++; cost.totalMs += ms; if (ms > cost.maxMs) cost.maxMs = ms;
        if (!r.ok) return { ok: false, error: 'Calcul impossible : ' + r.error, data: null };
        /** @type {any[]|null} */ let stats = null;
        if (allowStats || model.statsReady()) { const s = model.getStats(); if (s.ok) stats = s.data.stats; }
        const items = r.data.patches.map((p) => {
          const zone = model.zoneAt(p.lat, p.lon);
          const z = zone >= 0 ? model.zones[zone] : null;
          const st = stats && zone >= 0 ? stats[zone] : null;
          return { ...p, zone, name: z ? z.name : null, pct: st && typeof st.pct === 'number' ? st.pct : null };
        });
        return { ok: true, error: null, data: { items, accessibleSeen: r.data.accessibleSeen } };
      } catch (e) {
        console.error('compass-ui | recherche impossible', e);
        return { ok: false, error: 'Calcul impossible : ' + (e instanceof Error ? e.message : String(e)), data: null };
      }
    }

    // ------------------------------------------------------------------ EN DIRECT : une ligne discrète
    /** @type {Item|null} */ let liveTarget = null;
    let liveCalcAt = 0, liveHasData = true;
    /** @type {{lat:number,lon:number}|null} */ let liveCalcPos = null;

    function hideRow() { row.hidden = true; liveBar.classList.remove('has-compass'); }

    /** @param {{lat:number,lon:number}} pos */
    function renderRow(pos) {
      if (!liveHasData) { hideRow(); return; } // hors des zones couvertes : rien à dire (pas de reproche, pas de bruit)
      if (!liveTarget) {
        rowArrow.style.visibility = 'hidden';
        rowText.textContent = `Rien à découvrir à moins de ${prefs.radiusM / 1000} km`;
      } else {
        const t = toward(pos, liveTarget.lat, liveTarget.lon);
        rowArrow.style.visibility = t.distM < HERE_M ? 'hidden' : 'visible';
        rowArrow.style.transform = `rotate(${Math.round(t.bearingDeg)}deg)`; // carte orientée nord : 0 deg = vers le haut
        rowText.textContent = compassLine(t, { name: liveTarget.name, pct: liveTarget.pct });
      }
      row.hidden = false; liveBar.classList.add('has-compass');
    }

    /**
     * Appelé par la sortie en direct à chaque mise à jour (<= 1/s). Recalcule rarement, rafraîchit l'affichage à chaque appel.
     * @param {{lat:number,lon:number}} pos @param {{overlay?:any, hide?:boolean}} o overlay = plan exploré de la sortie en cours ; hide = masquer (véhicule, vitesse, économie)
     */
    function liveTick(pos, o) {
      try {
        if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon)) return;
        lastLive = { lat: pos.lat, lon: pos.lon, t: Date.now() };
        if (!prefs.live || (o && o.hide)) { hideRow(); return; }
        const now = Date.now();
        const moved = liveCalcPos ? toward(liveCalcPos, pos.lat, pos.lon).distM : Infinity;
        if (liveCalcAt === 0 || (now - liveCalcAt >= C.refreshS * 1000 && moved >= C.minMoveM)) {
          liveCalcAt = now; liveCalcPos = { lat: pos.lat, lon: pos.lon };
          const r = search(pos, o ? o.overlay ?? null : null, prefs.radiusM, false);
          if (r.ok) { liveHasData = r.data.accessibleSeen > 0; liveTarget = r.data.items.find((p) => p.nearest) ?? null; }
          else { console.error('compass-ui | recherche en direct | %s', r.error); liveTarget = null; liveHasData = false; }
        }
        renderRow(pos);
      } catch (e) { console.error('compass-ui | mise à jour en direct', e); }
    }

    /** Fin de sortie : la ligne disparaît, le prochain démarrage recalcule tout. La dernière position reste en mémoire (point de départ hors direct). */
    function liveStop() {
      try { hideRow(); liveTarget = null; liveCalcAt = 0; liveCalcPos = null; liveHasData = true; } catch (e) { console.error('compass-ui | arrêt de la boussole en direct', e); }
    }

    // ------------------------------------------------------------------ HORS DIRECT : pastille, carte, cercles
    /** @type {{src:{lat:number,lon:number,kind:'live'|'device'|'center'}, res:SearchResult, idx:number}|null} */
    let session = null;
    /** @type {{el:HTMLElement, lat:number, lon:number, r:number}[]} */ let marks = [];

    function clearMarks() { for (const m of marks) m.el.remove(); marks = []; }
    function placeMarks() {
      try {
        for (const m of marks) {
          const p = map.project([m.lon, m.lat]);
          const mpp = (78271.517 * Math.cos((m.lat * Math.PI) / 180)) / Math.pow(2, map.getZoom());
          const d = m.r > 0 && mpp > 0 ? Math.min(900, Math.max(14, (2 * m.r) / mpp)) : 14;
          m.el.style.width = m.el.style.height = `${d}px`;
          m.el.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)`;
        }
      } catch (e) { console.error('compass-ui | placement des cercles', e); }
    }
    map.on('move', placeMarks);
    map.on('zoom', placeMarks);
    map.on('resize', placeMarks);

    /** Dessine les cercles des zones proposées (la zone courante en trait plein) et le point de départ. */
    function drawMarks() {
      clearMarks();
      if (!session) return;
      const mk = (/** @type {string} */ cls, /** @type {number} */ lat, /** @type {number} */ lon, /** @type {number} */ r) => {
        const el = document.createElement('i'); el.className = cls; layer.appendChild(el); marks.push({ el, lat, lon, r });
      };
      mk('cp-src', session.src.lat, session.src.lon, 0);
      if (session.res.ok) session.res.data.items.forEach((p, i) => mk(i === session.idx ? 'cp-circle cp-cur' : 'cp-circle', p.lat, p.lon, CIRCLE_R_M));
      placeMarks();
    }

    /** Oriente la carte vers la zone courante (en gardant le point de départ visible si possible). */
    function focusCurrent() {
      try {
        if (!session || !session.res.ok) return;
        const p = session.res.data.items[session.idx]; if (!p) return;
        const s = session.src;
        const w = Math.min(s.lon, p.lon), e = Math.max(s.lon, p.lon), south = Math.min(s.lat, p.lat), north = Math.max(s.lat, p.lat);
        // La carte d'info est en BAS : marge basse = haut de la carte d'info (mesuré : sa hauteur change) + marge ; marge haute = rangée badge / boutons.
        const H = window.innerHeight;
        const cardTop = card.hidden ? H : Math.floor(card.getBoundingClientRect().top);
        // cardTop vaut 0 hors navigateur réel (mesure impossible) : repli sur une réserve fixe. Le cadrage ne doit jamais écraser la zone visible.
        const bottom = cardTop > 0 && cardTop <= H ? Math.min(H - cardTop + 16, Math.round(H * 0.55)) : 150;
        map.fitBounds([[w, south], [e, north]], { padding: { top: 120, bottom, left: 50, right: 50 }, maxZoom: Number.isFinite(ctx.overviewZoom) ? ctx.overviewZoom : FOCUS_MAX_ZOOM, duration: 600 });
      } catch (e) { console.error('compass-ui | orientation de la carte', e); }
    }

    function renderCard() {
      try {
        if (!session) return;
        const s = session, r = s.res;
        setFlair(flairText(s.src)); // indépendant de la zone à explorer : affiché même si la recherche de zone échoue
        const kinds = { live: 'Calculé depuis ta dernière position en direct.', device: 'Calculé depuis la position de l\'appareil.', center: 'Calculé depuis le centre de la carte.' };
        srcEl.textContent = kinds[s.src.kind];
        locBtn.hidden = s.src.kind === 'device' || !navigator.geolocation || !window.isSecureContext;
        if (!r.ok) { mainEl.textContent = r.error; detailEl.textContent = ''; nextBtn.hidden = true; setSummary('Calcul impossible : touche pour voir', null); drawMarks(); return; }
        const items = r.data.items;
        nextBtn.hidden = items.length < 2;
        if (items.length === 0) {
          mainEl.textContent = r.data.accessibleSeen === 0
            ? 'Pas de voies connues dans ce rayon : cette zone n\'est peut-être pas couverte par les données.'
            : `Rien à découvrir à moins de ${prefs.radiusM / 1000} km : tout est exploré, ou presque.`;
          detailEl.textContent = '';
          setSummary(r.data.accessibleSeen === 0 ? 'Zone non couverte par les données' : `Rien à découvrir à moins de ${prefs.radiusM / 1000} km`, null);
          drawMarks(); return;
        }
        const p = items[s.idx];
        const rel = toward(s.src, p.lat, p.lon); // distance et direction depuis le point de départ, pas depuis l'ancrage de la zone
        const d = describePatch(rel, { name: p.name, pct: p.pct });
        mainEl.textContent = d.main + (items.length > 1 ? ` (${s.idx + 1}/${items.length})` : '');
        detailEl.textContent = d.detail;
        // Ligne repliée : « 1,2 km · nord-est · Montreuil » (ou « Juste ici · Montreuil »), le détail (% exploré, rang) est dans la partie dépliée.
        const dir = bearingLabel(rel.bearingDeg);
        setSummary([rel.distM < HERE_M ? 'Juste ici' : `${fmtDistance(rel.distM)} · ${dir}`, p.name].filter(Boolean).join(' · '), rel);
        drawMarks();
      } catch (e) { console.error('compass-ui | affichage de la carte d\'info', e); }
    }

    /**
     * Calcule depuis un point de départ et affiche.
     * @param {{lat:number,lon:number}} src @param {'live'|'device'|'center'} kind @param {boolean} [focus] oriente la carte
     */
    function run(src, kind, focus = true) {
      const res = search(src, null, prefs.radiusM, true);
      if (!res.ok) logSearchRefusal('recherche', res);
      // Zone la plus proche d'abord (le résultat est trié par distance au point de départ).
      if (res.ok) res.data.items.sort((a, b) => toward(src, a.lat, a.lon).distM - toward(src, b.lat, b.lon).distM);
      session = { src: { lat: src.lat, lon: src.lon, kind }, res, idx: 0 };
      renderCard();
      if (focus) focusCurrent();
    }

    /** Point de départ au toucher : sortie en direct récente, sinon centre de la carte (la localisation n'est demandée que par « Ma position »). */
    function startPoint() {
      if (lastLive && Date.now() - lastLive.t <= LAST_POS_MAX_AGE_MS) return { pos: { lat: lastLive.lat, lon: lastLive.lon }, kind: /** @type {const} */ ('live') };
      const c = map.getCenter();
      return { pos: { lat: c.lat, lon: c.lng }, kind: /** @type {const} */ ('center') };
    }

    function open() {
      try {
        const sp = startPoint();
        setExpanded(false); // une ligne par défaut : la carte reste visible
        card.hidden = false; btn.setAttribute('aria-expanded', 'true');
        run(sp.pos, sp.kind);
        // Localisation déjà autorisée : on affine sans rien demander (aucune fenêtre d'autorisation ne s'ouvre).
        if (sp.kind === 'center') void locate(true);
        // Pas de focus programmatique : la ligne de synthèse est annoncée (aria-live) et aucun anneau de focus ne masque la carte repliée.
      } catch (e) { console.error('compass-ui | ouverture', e); }
    }
    function close() {
      try { card.hidden = true; setExpanded(false); btn.setAttribute('aria-expanded', 'false'); session = null; clearMarks(); } catch (e) { console.error('compass-ui | fermeture', e); }
    }

    /**
     * Position de l'appareil (one-shot, locale). `silent` : seulement si l'autorisation est DÉJÀ accordée (jamais de fenêtre d'autorisation).
     * @param {boolean} silent
     */
    async function locate(silent) {
      try {
        if (!navigator.geolocation || !window.isSecureContext) return;
        if (silent) {
          const perm = /** @type {any} */ (navigator).permissions;
          if (!perm || !perm.query) return;
          const st = await perm.query({ name: 'geolocation' });
          if (st.state !== 'granted') return;
        }
        navigator.geolocation.getCurrentPosition((pos) => {
          try {
            if (card.hidden) return; // fermée entre-temps
            run({ lat: pos.coords.latitude, lon: pos.coords.longitude }, 'device');
          } catch (e) { console.error('compass-ui | position reçue', e); }
        }, (err) => {
          console.debug('compass-ui | position indisponible | code=%s', err && err.code);
          if (!silent && !card.hidden) srcEl.textContent = 'Position indisponible (autorisation refusée ou pas de signal) : calcul depuis le centre de la carte.';
        // Silencieux : une position récente suffit (60 s) ; bouton « Ma position » : position fraîche (le geste de l'utilisateur la demande).
        }, { enableHighAccuracy: false, maximumAge: silent ? 60000 : 0, timeout: 8000 });
      } catch (e) { console.error('compass-ui | localisation', e); }
    }

    // ------------------------------------------------------------------ branchements
    btn.addEventListener('click', () => { if (card.hidden) open(); else close(); });
    closeBtn.addEventListener('click', close);
    // Un toucher sur la ligne : déplie / replie (cible tactile pleine largeur, >= 52 px de haut).
    let swipedAt = 0;
    toggleBtn.addEventListener('click', () => { if (Date.now() - swipedAt < 400) return; setExpanded(!expanded); });
    // Geste vertical sur l'en-tête : vers le bas = replier puis fermer ; vers le haut = déplier.
    {
      /** @type {{y:number, id:number}|null} */ let g = null;
      headEl.addEventListener('pointerdown', (/** @type {any} */ ev) => { try { g = { y: ev.clientY, id: ev.pointerId }; } catch (e) { console.error('compass-ui | geste (début)', e); } });
      headEl.addEventListener('pointercancel', () => { g = null; });
      headEl.addEventListener('pointerup', (/** @type {any} */ ev) => {
        try {
          const s0 = g; g = null;
          if (!s0 || ev.pointerId !== s0.id) return;
          const dy = ev.clientY - s0.y;
          if (Math.abs(dy) < 36) return; // simple toucher : géré par « click »
          swipedAt = Date.now();
          if (dy > 0) { if (expanded) setExpanded(false); else close(); } else setExpanded(true);
        } catch (e) { console.error('compass-ui | geste', e); }
      });
    }
    nextBtn.addEventListener('click', () => {
      try {
        if (!session || !session.res.ok || session.res.data.items.length < 2) return;
        session.idx = (session.idx + 1) % session.res.data.items.length;
        renderCard(); focusCurrent();
      } catch (e) { console.error('compass-ui | zone suivante', e); }
    });
    locBtn.addEventListener('click', () => { void locate(false); });
    radiusEl.addEventListener('change', () => {
      try {
        const v = Number(radiusEl.value);
        if (!RADII.includes(v) || v > MAX_RADIUS_M) return;
        prefs.radiusM = v; void savePrefs();
        liveCalcAt = 0; // la ligne en direct se recalcule au prochain point
        if (session) run(session.src, session.src.kind);
      } catch (e) { console.error('compass-ui | changement de rayon', e); }
    });
    liveOn.addEventListener('change', () => { prefs.live = liveOn.checked; if (!prefs.live) hideRow(); void savePrefs(); });
    card.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { close(); try { btn.focus(); } catch (e) { console.debug('compass-ui | focus ignoré | ' + (e instanceof Error ? e.message : String(e))); } } });

    void loadPrefs();
    trackDock();

    return {
      open, close, isOpen: () => !card.hidden, liveTick, liveStop,
      _debug: () => ({ cost: { ...cost, avgMs: cost.n ? cost.totalMs / cost.n : 0 }, prefs: { ...prefs }, lastLive, liveTarget: liveTarget ? { distM: liveTarget.distM, name: liveTarget.name, pct: liveTarget.pct } : null, session: session ? { kind: session.src.kind, idx: session.idx, n: session.res.ok ? session.res.data.items.length : -1 } : null }),
    };
  } catch (e) {
    console.error('compass-ui | initialisation impossible', e);
    return noop;
  }
}
