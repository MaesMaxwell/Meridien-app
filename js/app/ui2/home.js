// @ts-check
/**
 * ui2/home.js — accueil de la nouvelle interface : le panneau « À explorer près de toi » (docs/CONCEPTION_INTERFACE_PLAQUE.md §5.1).
 * Il est posé dans #dock, au-dessus de la barre, et s'efface dès qu'un autre écran, une carte ou le direct occupe la place.
 * Le calcul est dans core/blanks.js. La position n'est jamais demandée d'office : seulement si l'autorisation est déjà accordée, ou sur
 * un toucher. La position n'est jamais enregistrée ; seul le choix « suggestion fermée » l'est. Aucune exception ne sort.
 * Le cadrage se fait dans la partie visible de la carte (entre la pastille et le panneau).
 * Le nom de la commune proposée est un bouton : il ouvre la fiche de commune existante (zones-view.js).
 * Sous la commune proposée, les types des lieux qu'il reste à y trouver, jamais leurs noms (poi-types.js).
 * La carte se centre sur la position obtenue (après un toucher ; ou une seule fois à l'ouverture si elle n'a pas bougé). Tant que la
 * position est inconnue et la carte intacte, la pastille de zone est masquée (classe « n2-lieu-inconnu » sur <html>).
 */
import { findBlanks } from '../../core/blanks.js';
import { fmtDistance, HERE_M } from '../../core/compass.js';
import { bearingLabel } from '../../core/live-poi.js';
import { OVERVIEW_ZOOM } from '../../core/recenter.js';
import { fitText } from './fit.js';
import { setupHomeMarks } from './home-marks.js';
import { setupHomeStreets } from './home-streets.js';
import { poiTypesText } from './poi-types.js';
import { showToast, reducedMotion } from '../toast.js';

/** Éléments dont la présence à l'écran efface l'accueil (menu, direct, cartes et feuilles existantes). */
const COVERS = ['n2-ecran', 'live-bar', 'compass-card', 'welcome', 'regions-invite', 'zone-sheet', 'poi-sheet', 'poi-legend', 'pin-bar', 'loading'];
/** Attente entre deux essais tant que les communes ne sont pas chargées (ms). */
const RETRY_MS = 500;
/** Zoom minimal du centrage si la configuration ne donne pas le seuil « commune » (en dessous, la pastille nomme un groupe). */
const COMMUNE_ZOOM = 10.5;
/** Marge (px) entre la destination et le bord de la partie visible. */
const EDGE_PX = 24;
/** Durée (ms) du centrage sur la position. */
const EASE_MS = 600;
/** Hauteur (px) réservée à la pastille de zone quand elle n'est pas affichée au moment du cadrage. */
const CHIP_PX = 48;
/** Clé du choix « suggestion fermée » (seule chose que l'accueil enregistre). */
const FERME_KEY = 'meridien.n2.explorer';

/** La suggestion a-t-elle été fermée ? Stockage illisible : non. */
function lireFerme() {
  try { return window.localStorage?.getItem(FERME_KEY) === 'ferme'; } catch (e) { console.error('ui2/home | choix de la suggestion illisible', e); return false; }
}
/** Mémorise le choix ; un échec laisse le choix valable jusqu'à la fermeture de l'appli. @param {boolean} v */
function ecrireFerme(v) {
  try { if (v) window.localStorage?.setItem(FERME_KEY, 'ferme'); else window.localStorage?.removeItem(FERME_KEY); } catch (e) { console.error('ui2/home | choix de la suggestion non mémorisé | ferme=%s', v, e); }
}

/**
 * Bande de la carte que ni la pastille (en haut) ni le panneau (en bas) ne recouvrent, en pixels depuis le haut de la carte.
 * Mesure impossible ou bande trop mince : la carte entière.
 * @param {HTMLElement} panel @param {any} box conteneur de la carte @param {number} height hauteur de la carte
 * @returns {{top:number, bottom:number}}
 */
function visibleBand(panel, box, height) {
  try {
    const origin = box?.getBoundingClientRect?.().top || 0;
    let top = 0, bottom = height;
    const chip = document.getElementById('zone-chip');
    if (chip) {
      const r = chip.getBoundingClientRect?.();
      if (r && r.height > 0) top = r.bottom - origin;
      else top = (parseFloat(window.getComputedStyle?.(chip).top ?? '') || 0) + CHIP_PX; // masquée pour l'instant : sa place future
    }
    const p = panel.getBoundingClientRect?.();
    if (p && p.height > 0) bottom = Math.min(height, p.top - origin);
    return bottom - top > 2 * EDGE_PX ? { top, bottom } : { top: 0, bottom: height };
  } catch (e) {
    console.error('ui2/home | partie visible de la carte illisible', e);
    return { top: 0, bottom: height };
  }
}

/**
 * Zoom du centrage sur `pos` : la vue d'ensemble, dézoomée si `dest` sortirait de la partie visible, sans descendre sous `minZoom`.
 * La position est au centre de cette partie : la destination doit tenir dans une demi-largeur et une demi-hauteur.
 * @param {{lat:number, lon:number}} pos @param {{lat:number, lon:number}|null} dest
 * @param {{width:number, height:number}} size taille de la partie visible en pixels @param {number} minZoom
 */
function frameZoom(pos, dest, size, minZoom) {
  if (!dest) return OVERVIEW_ZOOM;
  // Coordonnées Web Mercator ramenées à un monde de côté 1 ; au zoom z le monde mesure 512 * 2^z pixels.
  const y = (/** @type {number} */ lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI);
  const fit = (/** @type {number} */ span, /** @type {number} */ px) => (span > 0 && px > 2 * EDGE_PX ? Math.log2((px / 2 - EDGE_PX) / (span * 512)) : Infinity);
  const z = Math.min(OVERVIEW_ZOOM, fit(Math.abs(dest.lon - pos.lon) / 360, size.width), fit(Math.abs(y(dest.lat) - y(pos.lat)), size.height));
  return Number.isFinite(z) ? Math.max(minZoom, z) : OVERVIEW_ZOOM;
}

/**
 * @param {{app:{[k:string]:any}, dock:HTMLElement, before:HTMLElement, openChercher:()=>void}} ctx
 * @returns {{ok:boolean, error:string|null, data:{refresh:()=>void, anchor:()=>({lat:number, lon:number}|null), position:()=>({lat:number, lon:number}|null)}|null}}
 */
export function setupHome(ctx) {
  try {
    const app = ctx.app;
    const root = document.createElement('section');
    root.id = 'n2-home';
    root.hidden = true;
    root.setAttribute('aria-live', 'polite');
    ctx.dock.insertBefore(root, ctx.before);

    /** Repères sur la carte (position, destination) ; absents si la couche n'a pas pu être créée. */
    const marks = setupHomeMarks({ map: app.map }).data;
    /** Grandes rues et eau en gris autour de la destination ; absentes si la carte ne peut pas les fournir. Vivent avec les repères. */
    const streets = setupHomeStreets({ map: app.map }).data;

    /** Dernière position obtenue, en mémoire seulement. @type {{lat:number, lon:number, at:number}|null} */
    let lastFix = null;
    /** Point de départ choisi à la main : le centre de la carte. */
    let fromCenter = false;
    /** Suggestion fermée par la croix : une petite étiquette seulement, sans calcul ni repère. */
    let ferme = lireFerme();
    /** Numéro du calcul en cours : un résultat d'un numéro dépassé est jeté. */
    let seq = 0;
    /** @type {ReturnType<typeof setTimeout>|null} */ let timer = null;
    /** La position a déjà été obtenue une fois : plus de centrage sans toucher. */
    let autoDone = false;
    /** La carte a-t-elle quitté sa vue d'ouverture (geste ou déplacement par l'appli) ? Un simple redimensionnement ne compte pas. */
    let moved = false;
    /** Position en cours de cadrage hors du centre de l'écran, en attente de la fin du déplacement. @type {{lat:number, lon:number}|null} */
    let framing = null;
    /** Vue obtenue par ce cadrage et position cadrée. @type {{pos:{lat:number, lon:number}, lat:number, lng:number, zoom:number}|null} */
    let framed = null;

    /**
     * Point que la pastille de zone doit nommer : la position, tant que la carte montre la vue qui la cadre (le centre de l'écran
     * peut alors être dans la commune voisine). Sinon null : la pastille décrit le centre de l'écran.
     * @returns {{lat:number, lon:number}|null}
     */
    function anchor() {
      try {
        if (!framed) return null;
        const c = app.map.getCenter();
        const same = Math.abs(c.lat - framed.lat) < 1e-7 && Math.abs(c.lng - framed.lng) < 1e-7 && Math.abs(app.map.getZoom() - framed.zoom) < 1e-6;
        return same ? framed.pos : null;
      } catch (e) { console.error('ui2/home | repère de la pastille illisible', e); return null; }
    }

    /** Fin de déplacement : mémorise la vue du cadrage, puis rend la pastille. */
    function onMoveEnd() {
      try {
        if (framing) {
          const c = app.map.getCenter();
          framed = { pos: framing, lat: c.lat, lng: c.lng, zoom: app.map.getZoom() };
          framing = null;
        }
      } catch (e) { console.error('ui2/home | vue du cadrage illisible', e); }
      syncChip();
    }

    /** Masque la pastille tant que la position est inconnue et la carte intacte ; la recalcule quand elle revient. */
    function syncChip() {
      try {
        const list = document.documentElement.classList;
        const hide = !moved && !lastFix && !ferme;
        if (hide === list.contains('n2-lieu-inconnu')) return;
        list.toggle('n2-lieu-inconnu', hide);
        if (!hide) app.zoneChip?.flush(); // sinon l'ancien nom réapparaîtrait le temps de l'apaisement de la pastille
      } catch (e) { console.error('ui2/home | pastille de zone non mise à jour', e); }
    }

    /** Suit la carte. Sans carte utilisable, la pastille n'est pas masquée. */
    function watchMap() {
      try {
        const c0 = app.map.getCenter(), z0 = app.map.getZoom();
        const start = { lat: c0.lat, lng: c0.lng, zoom: z0 };
        app.map.on('move', () => {
          try {
            const c = app.map.getCenter();
            if (Math.abs(c.lat - start.lat) > 1e-7 || Math.abs(c.lng - start.lng) > 1e-7 || Math.abs(app.map.getZoom() - start.zoom) > 1e-6) moved = true;
          } catch (e) { console.error('ui2/home | déplacement de la carte illisible', e); }
        });
        // À la fin du déplacement seulement : la pastille ne montre pas la commune de départ pendant l'animation.
        app.map.on('moveend', onMoveEnd);
        syncChip();
      } catch (e) { console.error('ui2/home | suivi de la carte impossible', e); }
    }

    /**
     * Centre la position dans la partie visible de la carte, en y gardant la destination si possible. À appeler après l'affichage
     * du résultat : la hauteur du panneau en dépend.
     * @param {{lat:number, lon:number}} pos @param {{lat:number, lon:number}|null} dest
     */
    function centerOn(pos, dest) {
      try {
        const box = app.map.getContainer?.();
        const width = box?.clientWidth || window.innerWidth, height = box?.clientHeight || window.innerHeight;
        const band = visibleBand(root, box, height);
        const shift = Math.round((band.top + band.bottom - height) / 2); // écart entre le milieu de la partie visible et celui de la carte
        const min = app.cfg?.areas?.zoomCommuneMin;
        const zoom = frameZoom(pos, dest, { width, height: band.bottom - band.top }, Number.isFinite(min) ? min : COMMUNE_ZOOM);
        framed = null;
        framing = shift ? { lat: pos.lat, lon: pos.lon } : null;
        app.map.easeTo({ center: [pos.lon, pos.lat], zoom, duration: reducedMotion() ? 0 : EASE_MS, ...(shift ? { offset: [0, shift] } : {}) });
      } catch (e) {
        console.error('ui2/home | centrage sur la position impossible', e);
        framing = null;
        syncChip();
      }
    }

    /**
     * Remplace le contenu du panneau.
     * @param {{kicker?:string, name?:string, open?:()=>void, line?:string, places?:string, note?:string, actions?:{id:string, label:string, run:()=>void}[]}} v
     *   open : le nom devient un bouton (sinon simple titre)
     */
    function render(v) {
      marks?.clear(); // tout nouveau contenu périme les repères ; un résultat les repose ensuite
      streets?.clear();
      root.classList?.remove('n2-etiquette');
      /** @param {string} tag @param {string} id @param {string|undefined} text */
      const make = (tag, id, text) => { const e = document.createElement(tag); e.id = id; e.textContent = text || ''; return e; };
      /** @type {HTMLElement[]} */ const nodes = [];
      if (v.kicker) nodes.push(make('p', 'n2-home-kicker', v.kicker));
      const name = v.name ? make('h2', 'n2-home-name', v.name) : null;
      if (name) {
        nodes.push(name);
        const open = v.open;
        if (open) {
          const b = /** @type {HTMLButtonElement} */ (make('button', 'n2-home-ville', v.name));
          b.type = 'button';
          b.setAttribute('aria-label', `${v.name} : voir la commune`);
          b.addEventListener('click', () => { try { open(); } catch (e) { console.error('ui2/home | action impossible | id=n2-home-ville', e); } });
          name.textContent = '';
          name.appendChild(b);
        }
      }
      if (v.line) nodes.push(make('p', 'n2-home-line', v.line));
      if (v.places) nodes.push(make('p', 'n2-home-places', v.places));
      if (v.note) nodes.push(make('p', 'n2-home-note', v.note));
      for (const a of v.actions || []) {
        const b = /** @type {HTMLButtonElement} */ (make('button', a.id, a.label));
        b.type = 'button';
        b.addEventListener('click', () => { try { a.run(); } catch (e) { console.error('ui2/home | action impossible | id=%s', a.id, e); } });
        nodes.push(b);
      }
      const croix = /** @type {HTMLButtonElement} */ (make('button', 'n2-home-fermer', '×'));
      croix.type = 'button';
      croix.setAttribute('aria-label', 'Fermer la suggestion');
      croix.addEventListener('click', () => { try { fermerSuggestion(true); } catch (e) { console.error('ui2/home | action impossible | id=n2-home-fermer', e); } });
      nodes.push(croix);
      root.replaceChildren(...nodes);
      if (name) fit(name);
    }

    /** Ferme (étiquette seule) ou rouvre la suggestion, et mémorise le choix. @param {boolean} v */
    function fermerSuggestion(v) {
      ferme = v;
      ecrireFerme(v);
      refresh();
      syncChip();
    }

    /** Contenu de la suggestion fermée : l'étiquette qui la rouvre. */
    function etiquette() {
      const b = document.createElement('button');
      b.id = 'n2-home-rouvrir'; b.type = 'button'; b.textContent = 'À explorer';
      b.addEventListener('click', () => { try { fermerSuggestion(false); } catch (e) { console.error('ui2/home | action impossible | id=n2-home-rouvrir', e); } });
      root.classList?.add('n2-etiquette');
      root.replaceChildren(b);
    }

    /**
     * « Réessayer » : après un échec des zones, leur chargement est vraiment relancé (main.js), puis le calcul repart.
     */
    async function reessayer() {
      try {
        if (!app.zones && typeof app.relancerZones === 'function') {
          render({ name: 'Recherche' });
          const r = await app.relancerZones();
          if (!r.ok) console.error('ui2/home | zones toujours indisponibles | %s', r.error);
        }
        refresh();
      } catch (e) { console.error('ui2/home | nouvel essai impossible', e); refresh(); }
    }

    /**
     * Affiche le n-ième blanc du dernier calcul (« Une autre zone » : le suivant, sans recalculer).
     * @param {{blanks:any[], pos:{lat:number, lon:number}, from:string, model:any}} res @param {number} i
     */
    function montrer(res, i) {
      const b = res.blanks[i];
      const where = b.distM < HERE_M ? 'Juste ici' : `${fmtDistance(b.distM)}, ${bearingLabel(b.bearingDeg)}`;
      const actions = [];
      if (res.blanks.length > 1) {
        actions.push({ id: 'n2-home-autre', label: 'Une autre zone', run: () => {
          const next = (i + 1) % res.blanks.length;
          montrer(res, next);
          if (!fromCenter) centerOn(res.pos, res.blanks[next]);
        } });
      }
      actions.push(elsewhere);
      render({ kicker: fromCenter ? 'À explorer près du centre de la carte' : 'À explorer près de toi', name: b.name, open: () => openTown(b.zone), line: where, places: placesText(res.model, b.zone), note: ['à vol d\'oiseau', res.from].filter(Boolean).join(', '), actions });
      // Depuis le centre de la carte, la position n'est pas connue : pas de point « moi ».
      marks?.show({ me: fromCenter ? null : res.pos, dest: b });
      streets?.show(b);
    }

    /** Nom : 84, puis 48, puis 28 px ; au dernier cran il passe à la ligne plutôt que d'être coupé. @param {HTMLElement} name */
    function fit(name) {
      name.classList.remove('n2-long');
      const r = fitText([name], ['--n2-t2', '--n2-t3', '--n2-t4']);
      if (r.data === '--n2-t4') name.classList.add('n2-long');
    }

    /**
     * Déclenche un bouton existant ; absent ou masqué (module non démarré) : journalisé et dit à l'écran.
     * @param {string} id
     */
    function press(id) {
      const b = document.getElementById(id);
      if (!b || b.hidden) {
        console.error('ui2/home | bouton indisponible | id=%s', id);
        showToast('Cet écran est indisponible pour l\'instant.', { ms: 5000 });
        return;
      }
      b.click();
    }

    /**
     * Ouvre la fiche de la commune et cadre la carte dessus. L'accueil se masque AVANT l'appel, sinon le cadrage compte sa hauteur en
     * trop ; « Fermer » sur la fiche le fait revenir (voir sync). Fiche non affichée : l'accueil revient avec un message.
     * @param {number} zone indice de la commune
     */
    function openTown(zone) {
      try {
        const view = app.zonesView;
        if (!view || !app.zones?.zones?.[zone]) throw new Error('vue des zones ou commune indisponible');
        root.hidden = true;
        refresh(); // masqué : périme le calcul en cours et retire les repères
        view.select(zone);
        // select() ne lève pas et ne rend rien : seule la fiche à l'écran prouve qu'elle s'est ouverte.
        const sheet = document.getElementById('zone-sheet');
        if (!sheet || sheet.hidden) throw new Error('fiche non affichée');
      } catch (e) {
        console.error('ui2/home | fiche de commune impossible | zone=%s', zone, e);
        showToast('La fiche de cette commune est indisponible pour l\'instant.', { ms: 5000 });
        if (root.hidden) { root.hidden = false; refresh(); }
      }
    }

    /**
     * Phrase des lieux à trouver dans la commune ; vide si elle n'en a pas, si tout est trouvé ou si les données manquent.
     * Seules les CATÉGORIES sortent d'ici : un nom de lieu non découvert n'atteint jamais la page ni le journal.
     * @param {any} model @param {number} zone
     */
    function placesText(model, zone) {
      try {
        if (!Array.isArray(model.pois) || typeof model.getPoi !== 'function') { console.warn('ui2/home | lieux indisponibles'); return ''; }
        const state = model.getPoi();
        if (!state.ok) { console.error('ui2/home | lieux découverts illisibles | %s', state.error); return ''; }
        const r = poiTypesText(model.pois.filter((p) => p.zone === zone && !state.data.discovered.has(p.id)).map((p) => p.cat));
        if (!r.ok) console.error('ui2/home | phrase des lieux impossible | %s', r.error);
        return r.data || '';
      } catch (e) { console.error('ui2/home | lieux à trouver illisibles | zone=%s', zone, e); return ''; }
    }

    /** Un lien commun aux états calculés : la boussole actuelle, pour partir d'un autre point. */
    const elsewhere = { id: 'n2-home-ailleurs', label: 'Autour d\'un autre point', run: () => press('compass-btn') };
    const atCenter = { id: 'n2-home-centre', label: 'Partir du centre de la carte', run: () => { fromCenter = true; refresh(); } };

    /** @param {string} [note] */
    function renderWhere(note) {
      render({ name: 'Où es-tu ?', note, actions: [{ id: 'n2-home-localiser', label: 'Me localiser', run: () => { fromCenter = false; void compute(true); } }, atCenter, elsewhere] });
    }

    /**
     * Position de l'appareil. `asked` faux : seulement si l'autorisation est DÉJÀ accordée (aucune fenêtre d'autorisation).
     * @param {boolean} asked
     * @returns {Promise<{lat:number, lon:number, at:number}|null>}
     */
    async function deviceFix(asked) {
      try {
        if (!navigator.geolocation || !window.isSecureContext) return null;
        if (!asked) {
          const perm = /** @type {any} */ (navigator).permissions;
          if (!perm || !perm.query) return null;
          if ((await perm.query({ name: 'geolocation' })).state !== 'granted') return null;
        }
        return await new Promise((resolve) => {
          navigator.geolocation.getCurrentPosition(
            (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, at: Date.now() }),
            (err) => { console.info('ui2/home | position indisponible | code=%s', err && err.code); resolve(null); },
            { enableHighAccuracy: false, maximumAge: asked ? 0 : 60000, timeout: 8000 });
        });
      } catch (e) { console.error('ui2/home | localisation', e); return null; }
    }

    /**
     * Cherche le point de départ, calcule et affiche. « Recherche » est posé tout de suite : jamais un ancien résultat présenté comme neuf.
     * @param {boolean} asked l'utilisateur vient de demander sa position
     */
    async function compute(asked) {
      const mine = ++seq;
      const stale = () => mine !== seq || root.hidden;
      /** Position obtenue et centrage à faire : lus aussi quand le calcul échoue. */
      let pos = null, center = false;
      try {
        render({ name: 'Recherche' });
        const model = app.zones;
        if (!model) {
          if (app.zonesError) { render({ name: 'Zones indisponibles', note: String(app.zonesError), actions: [{ id: 'n2-home-reessayer', label: 'Réessayer', run: () => { void reessayer(); } }] }); return; }
          timer = setTimeout(() => { if (!stale()) void compute(asked); }, RETRY_MS);
          return;
        }
        let from = '';
        if (fromCenter) {
          const c = app.map.getCenter();
          pos = { lat: c.lat, lon: c.lng }; from = 'depuis le centre de la carte';
        } else {
          const fix = await deviceFix(asked);
          if (stale()) return;
          if (fix) {
            lastFix = fix; pos = fix;
            // Après un toucher : toujours. Sans toucher : une seule fois, et seulement sur une carte intacte.
            center = asked || (!autoDone && !moved);
            autoDone = true;
          }
          else if (lastFix) { pos = lastFix; from = 'depuis ta dernière position'; }
        }
        if (!pos) { renderWhere(asked ? 'Position indisponible : autorisation refusée ou pas de signal.' : undefined); return; }
        const t0 = performance.now();
        // Les communes offertes par une récompense ne sont pas suggérées.
        const r = findBlanks({ grid: model.grid, accessible: model.accessible, explored: model.planOffert ? [model.planes.explored, model.planOffert] : model.planes.explored, pos,
          zoneAt: (lat, lon) => model.zoneAt(lat, lon), zoneName: (z) => model.zones[z]?.name ?? null, minCells: app.cfg.compass.minCells });
        if (!r.ok) throw new Error(r.error);
        const d = r.data;
        console.info('perf | blancs durée=%sms rayon=%s n=%s', String(Math.round(performance.now() - t0)), String(d.radiusM), String(d.blanks.length));
        const first = d.blanks[0];
        if (first) {
          montrer({ blanks: d.blanks, pos, from, model }, 0);
        } else if (d.accessibleSeen === 0 || d.unnamed > 0) {
          render({ name: 'Pas de carte ici', note: from || undefined, actions: [{ id: 'n2-home-regions', label: 'Régions', run: () => press('btn-regions') }, elsewhere] });
        } else {
          render({ name: 'Tout est vu à 10 km', note: from || undefined, actions: [{ id: 'n2-home-chercher', label: 'Chercher', run: ctx.openChercher }, elsewhere] });
        }
        if (center) centerOn(pos, first || null); else syncChip();
      } catch (e) {
        console.error('ui2/home | calcul du blanc impossible', e);
        if (stale()) return;
        render({ name: 'Calcul impossible', actions: [{ id: 'n2-home-reessayer', label: 'Réessayer', run: () => refresh() }, elsewhere] });
        // La position, elle, est connue : la carte s'y centre et la pastille revient.
        if (center && pos) centerOn(pos, null); else syncChip();
      }
    }

    /** Recalcule si l'accueil est visible (après un changement des zones découvertes, ou un geste). */
    function refresh() {
      try {
        if (timer) { clearTimeout(timer); timer = null; }
        seq++; // le calcul en cours devient périmé
        marks?.clear(); // l'accueil masqué (menu, direct, boussole, fiche) emporte ses repères
        streets?.clear();
        if (root.hidden) return;
        if (ferme) { etiquette(); return; }
        render({ name: 'Recherche' });
        timer = setTimeout(() => void compute(false), 50); // laisse la carte et « Recherche » s'afficher d'abord
      } catch (e) { console.error('ui2/home | rafraîchissement impossible', e); }
    }

    /** Montre ou efface le panneau selon ce qui occupe l'écran ; à chaque réapparition, le résultat est recalculé. */
    function sync() {
      try {
        const covered = document.body.classList.contains('panel-open') || COVERS.some((id) => { const e = document.getElementById(id); return !!e && !e.hidden; });
        if (covered === root.hidden) return;
        root.hidden = covered;
        refresh();
      } catch (e) { console.error('ui2/home | affichage impossible', e); }
    }

    watchMap();
    const mo = new MutationObserver(sync);
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    for (const id of COVERS) { const e = document.getElementById(id); if (e) mo.observe(e, { attributes: true, attributeFilter: ['hidden'] }); }
    window.addEventListener('resize', () => { const n = document.getElementById('n2-home-name'); if (n && !root.hidden) fit(n); });
    sync();
    return { ok: true, error: null, data: { refresh, anchor, position: () => (lastFix ? { lat: lastFix.lat, lon: lastFix.lon } : null) } };
  } catch (e) {
    console.error('ui2/home | accueil indisponible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
