// @ts-check
/**
 * ui2/home.js — accueil de la nouvelle interface : le panneau « blanc le plus proche » (docs/CONCEPTION_INTERFACE_PLAQUE.md §5.1).
 * Il est posé dans #dock, au-dessus de la barre, et s'efface dès qu'un autre écran, une carte ou le direct occupe la place.
 * Le calcul est dans core/blanks.js. La position n'est jamais demandée d'office : seulement si l'autorisation est déjà accordée, ou sur
 * un toucher. Rien n'est enregistré. Aucune exception ne sort.
 */
import { findBlanks } from '../../core/blanks.js';
import { fmtDistance, HERE_M } from '../../core/compass.js';
import { bearingLabel } from '../../core/live-poi.js';
import { fitText } from './fit.js';
import { showToast } from '../toast.js';

/** Éléments dont la présence à l'écran efface l'accueil (menu, direct, cartes et feuilles existantes). */
const COVERS = ['n2-menu', 'live-bar', 'compass-card', 'welcome', 'regions-invite', 'zone-sheet', 'poi-sheet', 'poi-legend', 'pin-bar', 'loading'];
/** Attente entre deux essais tant que les communes ne sont pas chargées (ms). */
const RETRY_MS = 500;

/**
 * @param {{app:{[k:string]:any}, dock:HTMLElement, before:HTMLElement, openChercher:()=>void}} ctx
 * @returns {{ok:boolean, error:string|null, data:{refresh:()=>void}|null}}
 */
export function setupHome(ctx) {
  try {
    const app = ctx.app;
    const root = document.createElement('section');
    root.id = 'n2-home';
    root.hidden = true;
    root.setAttribute('aria-live', 'polite');
    ctx.dock.insertBefore(root, ctx.before);

    /** Dernière position obtenue, en mémoire seulement. @type {{lat:number, lon:number, at:number}|null} */
    let lastFix = null;
    /** Point de départ choisi à la main : le centre de la carte. */
    let fromCenter = false;
    /** Numéro du calcul en cours : un résultat d'un numéro dépassé est jeté. */
    let seq = 0;
    /** @type {ReturnType<typeof setTimeout>|null} */ let timer = null;

    /**
     * Remplace le contenu du panneau.
     * @param {{kicker?:string, name?:string, line?:string, note?:string, actions?:{id:string, label:string, run:()=>void}[]}} v
     */
    function render(v) {
      /** @param {string} tag @param {string} id @param {string|undefined} text */
      const make = (tag, id, text) => { const e = document.createElement(tag); e.id = id; e.textContent = text || ''; return e; };
      /** @type {HTMLElement[]} */ const nodes = [];
      if (v.kicker) nodes.push(make('p', 'n2-home-kicker', v.kicker));
      const name = v.name ? make('h2', 'n2-home-name', v.name) : null;
      if (name) nodes.push(name);
      if (v.line) nodes.push(make('p', 'n2-home-line', v.line));
      if (v.note) nodes.push(make('p', 'n2-home-note', v.note));
      for (const a of v.actions || []) {
        const b = /** @type {HTMLButtonElement} */ (make('button', a.id, a.label));
        b.type = 'button';
        b.addEventListener('click', () => { try { a.run(); } catch (e) { console.error('ui2/home | action impossible | id=%s', a.id, e); } });
        nodes.push(b);
      }
      root.replaceChildren(...nodes);
      if (name) fit(name);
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
      try {
        render({ name: 'Recherche' });
        const model = app.zones;
        if (!model) {
          if (app.zonesError) { render({ name: 'Zones indisponibles', note: String(app.zonesError), actions: [{ id: 'n2-home-reessayer', label: 'Réessayer', run: () => refresh() }] }); return; }
          timer = setTimeout(() => { if (!stale()) void compute(asked); }, RETRY_MS);
          return;
        }
        let pos = null, from = '';
        if (fromCenter) {
          const c = app.map.getCenter();
          pos = { lat: c.lat, lon: c.lng }; from = 'depuis le centre de la carte';
        } else {
          const fix = await deviceFix(asked);
          if (stale()) return;
          if (fix) { lastFix = fix; pos = fix; }
          else if (lastFix) { pos = lastFix; from = 'depuis ta dernière position'; }
        }
        if (!pos) { renderWhere(asked ? 'Position indisponible : autorisation refusée ou pas de signal.' : undefined); return; }
        const t0 = performance.now();
        const r = findBlanks({ grid: model.grid, accessible: model.accessible, explored: model.planes.explored, pos,
          zoneAt: (lat, lon) => model.zoneAt(lat, lon), zoneName: (z) => model.zones[z]?.name ?? null, minCells: app.cfg.compass.minCells });
        if (!r.ok) throw new Error(r.error);
        const d = r.data;
        console.info('perf | blancs durée=%sms rayon=%s n=%s', String(Math.round(performance.now() - t0)), String(d.radiusM), String(d.blanks.length));
        const first = d.blanks[0];
        if (first) {
          const where = first.distM < HERE_M ? 'Juste ici' : `${fmtDistance(first.distM)}, ${bearingLabel(first.bearingDeg)}`;
          render({ kicker: 'Blanc le plus proche', name: first.name, line: where, note: ['à vol d\'oiseau', from].filter(Boolean).join(', '), actions: [elsewhere] });
        } else if (d.accessibleSeen === 0 || d.unnamed > 0) {
          render({ name: 'Pas de carte ici', note: from || undefined, actions: [{ id: 'n2-home-regions', label: 'Régions', run: () => press('btn-regions') }, elsewhere] });
        } else {
          render({ name: 'Tout est vu à 10 km', note: from || undefined, actions: [{ id: 'n2-home-chercher', label: 'Chercher', run: ctx.openChercher }, elsewhere] });
        }
      } catch (e) {
        console.error('ui2/home | calcul du blanc impossible', e);
        if (!stale()) render({ name: 'Calcul impossible', actions: [{ id: 'n2-home-reessayer', label: 'Réessayer', run: () => refresh() }, elsewhere] });
      }
    }

    /** Recalcule si l'accueil est visible (après un changement des zones découvertes, ou un geste). */
    function refresh() {
      try {
        if (timer) { clearTimeout(timer); timer = null; }
        seq++; // le calcul en cours devient périmé
        if (root.hidden) return;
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

    const mo = new MutationObserver(sync);
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    for (const id of COVERS) { const e = document.getElementById(id); if (e) mo.observe(e, { attributes: true, attributeFilter: ['hidden'] }); }
    window.addEventListener('resize', () => { const n = document.getElementById('n2-home-name'); if (n && !root.hidden) fit(n); });
    sync();
    return { ok: true, error: null, data: { refresh } };
  } catch (e) {
    console.error('ui2/home | accueil indisponible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
