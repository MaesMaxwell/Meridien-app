// @ts-check
/**
 * ui2/shell.js — coquille de la nouvelle interface (docs/CONCEPTION_INTERFACE_PLAQUE.md §3) : la barre « Carnet | Partir | Chercher »,
 * ses menus et l'accueil (home.js). Aucune règle métier : chaque entrée déclenche le bouton existant, et l'ancien panneau fait le travail.
 * La barre est ajoutée dans #dock après l'ancienne (masquée par CSS) ; tout nouvel identifiant commence par « n2- ».
 */
import { showToast } from '../toast.js';
import { switchUi } from '../ui-switch.js';
import { fitText } from './fit.js';
import { setupHome } from './home.js';
import { backupAge } from '../backup.js';

/** @param {string} id */
const $ = (id) => document.getElementById(id);

/**
 * Déclenche un bouton existant. Lève si le bouton manque ou si son module n'a pas démarré (bouton masqué par main.js).
 * @param {string} id
 */
function press(id) {
  const b = $(id);
  if (!b || b.hidden) throw new Error('bouton indisponible : ' + id);
  b.click();
}

/** Ouvre la vue Zones sur une de ses trois bascules ; la bascule masquée (pas de ski, pas d'itinéraire) est expliquée. */
function openZones(/** @type {'communes'|'domains'|'routes'} */ mode) {
  press('btn-zones');
  const btn = $('zones-mode-' + mode), bar = $('zones-mode');
  if (!btn || !bar) throw new Error('bascule des zones absente');
  if (mode === 'communes') { btn.click(); return; }
  if (bar.hidden || btn.hidden) {
    showToast(mode === 'domains' ? 'Les domaines skiables apparaissent après une sortie de ski.' : 'Aucun itinéraire publié pour l\'instant.', { ms: 6000 });
    return;
  }
  btn.click();
}

/** Ouvre le Profil avec « À propos / Licences » déplié. */
function openAbout() {
  press('btn-profile');
  const d = /** @type {HTMLDetailsElement|null} */ ($('about'));
  if (!d) throw new Error('bloc « À propos » absent');
  d.open = true;
  d.scrollIntoView({ block: 'start' });
}

/**
 * Ajoute sous la ligne de la boussole la légende de ses ronds (visible sans déplier). La feuille de style ne l'affiche que si une zone
 * est proposée. Facultative : la carte de la boussole absente est journalisée, sans effet sur le reste. Ne lève jamais.
 */
function addCompassLegend() {
  try {
    const head = $('compass-head');
    if (!head?.parentNode) { console.error('ui2/shell | légende de la boussole : carte absente'); return; }
    const p = document.createElement('p');
    p.id = 'n2-compass-legend';
    p.textContent = 'Rond orange : zone proposée. Pointillés : les autres.';
    head.parentNode.insertBefore(p, head.nextSibling);
  } catch (e) { console.error('ui2/shell | légende de la boussole impossible', e); }
}

/**
 * @typedef {{id:string, label:string, run:()=>void, keep?:boolean}} Entry  keep : ne ferme pas les panneaux (sous-menu, bascule)
 * @typedef {{title:string, entries:Entry[]}} Menu
 */

/**
 * Installe la barre et les menus.
 * @param {{app:{[k:string]:any}, busyReason:()=>(string|null)}} ctx
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function setupShell(ctx) {
  try {
    const dock = $('dock');
    if (!dock || !$('btn-live') || !$('btn-map')) return { ok: false, error: 'éléments de la page manquants', data: null };

    /** @param {string} tag @param {string} id @param {string} [text] */
    const el = (tag, id, text) => {
      const e = document.createElement(tag);
      if (id) e.id = id;
      if (text) e.textContent = text;
      if (tag === 'button') /** @type {HTMLButtonElement} */ (e).type = 'button';
      return e;
    };

    const bar = el('nav', 'n2-bar');
    bar.setAttribute('aria-label', 'Navigation');
    // Mentions de la carte : en clair au bord de la carte (obligation de licence) ; le détail est dans Carnet > Réglages.
    const credit = el('p', 'n2-mentions', '© OpenStreetMap (ODbL) · IGN · MapLibre');
    const row = el('div', 'n2-tabs');
    const carnetBtn = el('button', 'n2-carnet', 'Carnet');
    const goBtn = el('button', 'n2-partir', 'Partir');
    const findBtn = el('button', 'n2-chercher', 'Chercher');
    for (const b of [carnetBtn, findBtn]) { b.setAttribute('aria-controls', 'n2-menu'); b.setAttribute('aria-expanded', 'false'); }
    row.append(carnetBtn, goBtn, findBtn);
    bar.append(credit, row);

    const menu = el('section', 'n2-menu');
    menu.hidden = true;
    menu.setAttribute('aria-labelledby', 'n2-menu-title');
    const title = el('h2', 'n2-menu-title');
    const list = el('div', 'n2-menu-list');
    menu.append(title, list);

    /** Menu affiché : clé de MENUS, ou ''. */
    let shown = '';

    /** @type {Record<string, Menu>} */
    const MENUS = {
      carnet: { title: 'Carnet', entries: [
        { id: 'n2-m-sorties', label: 'Sorties', run: () => { press('btn-sorties'); $('seg-sorties')?.click(); } },
        { id: 'n2-m-souvenirs', label: 'Souvenirs : photos et lieux', run: () => press('btn-souvenirs') },
        { id: 'n2-m-import', label: 'Ajouter des sorties', run: () => press('btn-import') },
        { id: 'n2-m-niveau', label: 'Niveau et records', run: () => press('btn-profile') },
        { id: 'n2-m-donnees', label: 'Sauvegarde et données', run: () => press('btn-data') },
        { id: 'n2-m-reglages', label: 'Réglages', keep: true, run: () => show('reglages') },
      ] },
      reglages: { title: 'Réglages', entries: [
        { id: 'n2-m-direct', label: 'Options du direct', run: () => press('btn-live') },
        { id: 'n2-m-seuils', label: 'Véhicule et suppression', run: () => press('btn-data') },
        { id: 'n2-m-mentions', label: 'Mentions de la carte', run: () => press('info-btn') },
        { id: 'n2-m-apropos', label: 'À propos et licences', run: openAbout },
        { id: 'n2-m-ancienne', label: 'Revenir à l\'ancienne interface', keep: true, run: () => {
          const r = switchUi('ancienne', ctx.busyReason);
          if (!r.ok) showToast(String(r.error), { ms: 6000 });
        } },
        { id: 'n2-m-retour', label: 'Retour au carnet', keep: true, run: () => show('carnet') },
      ] },
      chercher: { title: 'Chercher', entries: [
        { id: 'n2-m-communes', label: 'Communes', run: () => openZones('communes') },
        { id: 'n2-m-domaines', label: 'Domaines skiables', run: () => openZones('domains') },
        { id: 'n2-m-itineraires', label: 'Itinéraires', run: () => openZones('routes') },
        { id: 'n2-m-explorer', label: 'Où explorer ?', run: () => press('compass-btn') },
        { id: 'n2-m-legende', label: 'Légende des lieux', run: () => press('poi-legend-btn') },
        { id: 'n2-m-regions', label: 'Régions et outre-mer', run: () => press('btn-regions') },
      ] },
    };

    /** Ferme le menu. */
    function hide() {
      shown = '';
      menu.hidden = true;
      carnetBtn.setAttribute('aria-expanded', 'false');
      findBtn.setAttribute('aria-expanded', 'false');
    }

    /**
     * Première ligne du Carnet quand des sorties existent et que la sauvegarde a plus de 14 jours (ou n'est notée nulle part).
     */
    async function backupLine() {
      try {
        const store = ctx.app.store;
        if (!store || ctx.app.demo) return;
        const n = await store.countSorties();
        if (!n.ok) { console.error('ui2/shell | rappel de sauvegarde | %s', n.error); return; }
        const age = backupAge();
        if (!age.ok || !age.data.stale || !(n.data > 0)) return;
        if (shown !== 'carnet' || $('n2-m-sauvegarde')) return; // menu refermé ou changé entre-temps
        const days = age.data.days;
        const entry = { id: 'n2-m-sauvegarde', label: days === null ? 'Sauvegarde à faire : aucune notée' : `Sauvegarde à refaire : ${days} jours`, run: () => press('btn-data') };
        const b = el('button', entry.id, entry.label);
        b.addEventListener('click', () => run(entry));
        list.prepend(b);
      } catch (e) { console.error('ui2/shell | rappel de sauvegarde impossible', e); }
    }

    /** Affiche un menu (et lui seul). @param {string} key */
    function show(key) {
      try {
        const m = MENUS[key];
        if (!m) throw new Error('menu inconnu : ' + key);
        shown = key;
        title.textContent = m.title;
        list.replaceChildren(...m.entries.map((entry) => {
          const b = el('button', entry.id, entry.label);
          b.addEventListener('click', () => run(entry));
          return b;
        }));
        menu.hidden = false;
        carnetBtn.setAttribute('aria-expanded', String(key !== 'chercher'));
        findBtn.setAttribute('aria-expanded', String(key === 'chercher'));
        /** @type {HTMLElement|null} */ (list.firstElementChild)?.focus({ preventScroll: true });
        if (key === 'carnet') void backupLine();
      } catch (e) { console.error('ui2/shell | menu impossible | key=%s', key, e); hide(); }
    }

    /** Exécute une entrée : un écran à la fois (menu et panneaux fermés avant d'en ouvrir un). @param {Entry} entry */
    function run(entry) {
      try {
        if (!entry.keep) { hide(); $('btn-map')?.click(); }
        entry.run();
      } catch (e) {
        console.error('ui2/shell | entrée impossible | id=%s', entry.id, e);
        showToast('Cet écran est indisponible pour l\'instant.', { ms: 5000 });
      }
    }

    /** Un toucher sur une entrée de la barre ouvre son menu, un second le referme. @param {string} key */
    function toggle(key) {
      try {
        const same = key === 'chercher' ? shown === 'chercher' : shown === 'carnet' || shown === 'reglages';
        if (same) { hide(); return; }
        $('btn-map')?.click();
        show(key);
      } catch (e) { console.error('ui2/shell | barre | key=%s', key, e); }
    }

    carnetBtn.addEventListener('click', () => toggle('carnet'));
    findBtn.addEventListener('click', () => toggle('chercher'));
    goBtn.addEventListener('click', () => {
      try {
        hide();
        const panel = $('live-panel');
        if (panel && panel.hidden) { $('btn-map')?.click(); press('btn-live'); }
      } catch (e) { console.error('ui2/shell | Partir impossible', e); showToast('La sortie en direct est indisponible pour l\'instant.', { ms: 5000 }); }
    });
    // Toucher ailleurs (la carte) ou Échap : le menu se referme.
    document.addEventListener('pointerdown', (ev) => {
      try {
        const t = /** @type {Node} */ (ev.target);
        if (shown && !menu.contains(t) && !bar.contains(t)) hide();
      } catch (e) { console.error('ui2/shell | toucher hors du menu', e); }
    }, true);
    document.addEventListener('keydown', (ev) => {
      try { if (ev.key === 'Escape' && shown) hide(); } catch (e) { console.error('ui2/shell | touche Échap', e); }
    });

    // Pendant un enregistrement, « Partir » le dit : c'est par lui qu'on revient à l'arrêt.
    const live = /** @type {HTMLElement} */ ($('btn-live'));
    const syncLive = () => {
      try { goBtn.textContent = live.classList.contains('rec') ? '● En direct' : 'Partir'; } catch (e) { console.error('ui2/shell | état du direct', e); }
    };
    new MutationObserver(syncLive).observe(live, { attributes: true, attributeFilter: ['class'] });
    syncLive();

    dock.appendChild(bar);
    document.body.appendChild(menu);
    addCompassLegend();
    document.documentElement.classList.add('n2-pret'); // les anciens boutons ne sont masqués qu'à partir d'ici
    // Les trois entrées gardent la même taille, réduite d'un cran si l'une d'elles serait coupée (police condensée absente, petit écran).
    // Écran très étroit, au plus petit cran : les colonnes s'ajustent au mot, et les mentions de la carte (licence) passent sur deux lignes.
    const fit = () => {
      try {
        const buttons = [carnetBtn, goBtn, findBtn], rootEl = document.documentElement;
        row.classList.remove('n2-serre');
        rootEl.classList.remove('n2-deux-lignes');
        fitText(buttons, ['--n2-t4', '--n2-texte-grand', '--n2-t5']);
        if (buttons.some((b) => b.scrollWidth > b.clientWidth)) row.classList.add('n2-serre');
        if (credit.scrollWidth > credit.clientWidth) rootEl.classList.add('n2-deux-lignes');
      } catch (e) { console.error('ui2/shell | ajustement de la barre', e); }
    };
    window.addEventListener('resize', fit);
    fit();
    // Accueil : facultatif, la barre reste utilisable sans lui. `app.n2Home` est rappelé par main.js quand la découverte change.
    const home = setupHome({ app: ctx.app, dock, before: bar, openChercher: () => toggle('chercher') });
    if (home.ok) ctx.app.n2Home = home.data; else console.error('ui2/shell | accueil indisponible | %s', home.error);
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('ui2/shell | installation impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
