// @ts-check
/**
 * ui2/shell.js — coquille de la nouvelle interface (docs/PLAN_NOUVELLE_INTERFACE.md §2) : la barre « Carnet | Partir | Chercher »,
 * la feuille des écrans (routeur.js) et l'accueil (home.js). Aucune règle métier : chaque entrée ouvre son écran.
 * La barre est ajoutée dans #dock après l'ancienne (masquée par CSS) ; tout nouvel identifiant commence par « n2- ».
 */
import { showToast } from '../toast.js';
import { fitText } from './fit.js';
import { setupHome } from './home.js';
import { creerRouteur } from './routeur.js';
import { ECRANS } from './ecrans/index.js';
import { centreVisible } from './centre.js';
import { setupRecompense } from './recompense.js';

/** @param {string} id */
const $ = (id) => document.getElementById(id);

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

/** Entrées sans lesquelles la nouvelle interface est inutilisable : absentes, on revient à l'ancienne. */
const ESSENTIELS = ['carnet', 'partir', 'chercher', 'reglages'];

/**
 * Installe la barre, les écrans et l'accueil.
 * @param {{app:{[k:string]:any}, busyReason:()=>(string|null)}} ctx
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function setupShell(ctx) {
  /** Routeur des écrans neufs, retiré si l'installation échoue. @type {any} */
  let n2 = null;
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
    for (const b of [carnetBtn, findBtn]) { b.setAttribute('aria-controls', 'n2-ecran'); b.setAttribute('aria-expanded', 'false'); }
    row.append(carnetBtn, goBtn, findBtn);
    bar.append(credit, row);

    /** Entrée de la barre : ouvre son écran, un second toucher le referme. @param {string} nom */
    function entree(nom) {
      try {
        if (!n2) return;
        if (n2.courant() === nom) n2.fermer(); else n2.ouvrir(nom);
      } catch (e) {
        console.error('ui2/shell | barre | nom=%s', nom, e);
        showToast('Cet écran est indisponible pour l\'instant.', { ms: 5000 });
      }
    }
    carnetBtn.addEventListener('click', () => entree('carnet'));
    findBtn.addEventListener('click', () => entree('chercher'));
    // Pendant un enregistrement, « Partir » ramène à la sortie.
    goBtn.addEventListener('click', () => entree($('btn-live')?.classList.contains('rec') && n2?.a('sortie') ? 'sortie' : 'partir'));

    // Pendant un enregistrement, « Partir » le dit : c'est par lui qu'on revient à l'arrêt.
    const live = /** @type {HTMLElement} */ ($('btn-live'));
    const syncLive = () => {
      try { goBtn.textContent = live.classList.contains('rec') ? '● En direct' : 'Partir'; } catch (e) { console.error('ui2/shell | état du direct', e); }
    };
    new MutationObserver(syncLive).observe(live, { attributes: true, attributeFilter: ['class'] });
    syncLive();

    dock.appendChild(bar);
    // Feuille et écrans neufs : créés avant l'accueil, qui s'efface quand la feuille est là. Un échec ramène à l'ancienne interface.
    const routeur = creerRouteur({ toutFermer: () => { $('btn-map')?.click(); } });
    if (!routeur.ok || !routeur.data) throw new Error('écrans indisponibles : ' + routeur.error);
    n2 = ctx.app.n2 = routeur.data;
    for (const fabrique of ECRANS) {
      // Un écran en échec ne prive pas des autres : il reste absent (sauf les entrées essentielles, vérifiées ensuite).
      try { n2.enregistrer(fabrique({ app: ctx.app, n2, busyReason: ctx.busyReason })); } catch (e) { console.error('ui2/shell | écran non créé | %s', fabrique.name, e); }
    }
    const absents = ESSENTIELS.filter((nom) => !n2.a(nom));
    if (absents.length) throw new Error('écrans essentiels indisponibles : ' + absents.join(', '));
    // L'entrée de la barre dont l'écran est ouvert est marquée.
    n2.surChangement((/** @type {string|null} */ _nom, /** @type {string|null} */ racine) => {
      carnetBtn.setAttribute('aria-expanded', String(racine === 'carnet'));
      findBtn.setAttribute('aria-expanded', String(racine === 'chercher'));
    });
    // Centre de la carte visible au-dessus de la feuille : lu par la pastille et « près de moi » (main.js), relu quand la feuille bouge.
    ctx.app.n2Centre = () => centreVisible(ctx.app.map);
    try {
      const feuille = $('n2-ecran');
      if (feuille) new MutationObserver(() => ctx.app.zoneChip?.refresh()).observe(feuille, { attributes: true, attributeFilter: ['hidden', 'style'] });
    } catch (e) { console.error('ui2/shell | suivi de la feuille impossible', e); }
    addCompassLegend();
    document.documentElement.classList.add('n2-pret'); // les anciens boutons ne sont masqués qu'à partir d'ici
    // Les trois entrées gardent la même taille, réduite d'un cran si l'une d'elles serait coupée (police condensée absente, petit écran).
    // Écran très étroit, au plus petit cran : les colonnes s'ajustent au mot, et les mentions de la carte (licence) passent sur deux lignes.
    const fit = () => {
      try {
        const buttons = [carnetBtn, goBtn, findBtn], rootEl = document.documentElement;
        row.classList.remove('n2-serre');
        rootEl.classList.remove('n2-deux-lignes');
        fitText(buttons, ['--n2-t5']); // 15 px : petits boutons, polices discrètes
        if (buttons.some((b) => b.scrollWidth > b.clientWidth)) row.classList.add('n2-serre');
        if (credit.scrollWidth > credit.clientWidth) rootEl.classList.add('n2-deux-lignes');
      } catch (e) { console.error('ui2/shell | ajustement de la barre', e); }
    };
    window.addEventListener('resize', fit);
    fit();
    // Accueil : facultatif, la barre reste utilisable sans lui. `app.n2Home` est rappelé par main.js quand la découverte change.
    const home = setupHome({ app: ctx.app, dock, before: bar, openChercher: () => entree('chercher') });
    if (home.ok) ctx.app.n2Home = home.data; else console.error('ui2/shell | accueil indisponible | %s', home.error);
    // Pastille orange sur « Chercher » tant qu'une récompense d'itinéraire n'est pas dévoilée.
    try {
      const rec = ctx.app.recompenses;
      const marquer = () => {
        const attend = !!rec?.itinerairesAFeter?.().size;
        findBtn.classList.toggle('n2-recompense', attend);
        if (attend) findBtn.setAttribute('aria-label', 'Chercher : une récompense à dévoiler'); else findBtn.removeAttribute('aria-label');
      };
      rec?.abonner(marquer);
      marquer();
    } catch (e) { console.error('ui2/shell | pastille de récompense indisponible', e); }
    // Fête des récompenses d'itinéraire : facultative, sans elle les communes déjà ouvertes restent dévoilées.
    try {
      const fete = setupRecompense({ app: ctx.app, n2, busyReason: ctx.busyReason });
      if (fete.ok) ctx.app.n2Fete = fete.data; else console.error('ui2/shell | fête des récompenses indisponible | %s', fete.error);
    } catch (e) { console.error('ui2/shell | fête des récompenses indisponible', e); }
    n2.demarrer(); // en dernier : un panneau déjà ouvert (sortie interrompue) passe tout de suite sur son écran neuf, s'il existe
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('ui2/shell | installation impossible', e);
    n2?.retirer();
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
