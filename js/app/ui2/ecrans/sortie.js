// @ts-check
/**
 * ui2/ecrans/sortie.js — « Sortie en cours » (maquette 12) : durée, distance, vitesse et « Arrêter » ; options sur leur vue.
 * Les chiffres, les boutons et les messages sont les nœuds de l'ancien direct, déplacés puis rendus : live-ui.js les écrit toujours.
 * Tant que les chiffres sont ici, le bandeau du haut se réduit à l'état (classe n2-sortie) ; ailleurs, il les reprend en entier.
 */
import { creer } from '../ecran.js';
import { agir, bouton } from './commun.js';
import { deplaceur, ecart, memoire, observerDirect, repere, reprendre, retenir, suivre } from '../destination.js';
import { vueOptions } from './partir.js';

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id));

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  const dep = deplaceur();
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {HTMLElement|null} */ let vers = null;
  /** @type {(()=>void)|null} */ let arret = null;
  /** @type {(()=>void)|null} */ let finPositions = null;
  /** @type {any} */ let observateur = null;
  let options = false, marge = 0;
  /** « Détails » déplié : gardé d'un redessin à l'autre. */
  let details = false;
  /** Une alerte est affichée sur un écran court : la feuille est montée en grand pour garder « Arrêter » visible. */
  let agrandie = false;
  const court = () => typeof window !== 'undefined' && window.innerHeight < 600;

  const signature = () => [app.liveUi?.state(), $('live-retry')?.hidden, $('live-route-box')?.hidden, erreur()];
  /** Message d'alerte du direct (GPS perdu, délai dépassé, retour dans l'appli). */
  const erreur = () => !!$('live-msg')?.classList.contains('err');

  /** La sortie est terminée (ou n'a jamais démarré) : « Partir » reprend, avec le message du direct. */
  function versPartir() {
    if (app.liveUi?.state() !== 'idle') return false;
    queueMicrotask(() => agir('retour à Partir', () => { if (n2.courant() === 'sortie') n2.go('partir', {}, { racine: true }); }));
    return true;
  }

  /**
   * Publie la hauteur de la feuille (récompense et recentrage se posent au-dessus) et recentre la carte dans la partie visible,
   * pour que la position suivie ne passe pas dessous. @param {boolean} actif
   */
  function degager(actif) {
    try {
      const racine = document.documentElement;
      racine.classList.toggle('n2-sortie', actif && !options);
      racine.classList.toggle('n2-court', actif && !options && court()); // annonce et récompense compactes (sortie.css)
      racine.classList.toggle('n2-alerte', actif && agrandie);
      const f = $('n2-ecran');
      const h = actif && f && !f.hidden ? Math.round(f.getBoundingClientRect().height) : 0;
      racine.style.setProperty('--n2-feuille', h + 'px');
      const bas = actif && f && !f.hidden ? Math.max(0, Math.round(window.innerHeight - f.getBoundingClientRect().top)) : 0;
      if (bas !== marge) app.map.setPadding?.({ top: 0, left: 0, right: 0, bottom: marge = bas });
    } catch (e) { console.error('ui2/sortie | place de la feuille non publiée', e); }
  }

  /** « À 190 m, nord : Nom. » sous les boutons. */
  function majVers() {
    if (!vers) return;
    const d = memoire(app).sans ? null : memoire(app).dest;
    const e = d ? ecart(app, d) : '';
    vers.textContent = d ? (e ? `À ${e} : ${d.nom}.` : `Vers ${d.nom}.`) : '';
  }

  /** Une case de chiffre : libellé puis le nœud du direct. @param {HTMLElement} h @param {string} libelle @param {string[]} ids */
  function chiffre(h, libelle, ids) {
    const c = creer('div', { classe: 'n2-chiffre' });
    c.append(creer('span', { classe: 'n2-sous', texte: libelle }));
    for (const id of ids) { const x = dep.prendre($(id)); if (x) c.append(x); }
    h.append(c);
  }

  /**
   * « Détails » replié : positions retenues (et ignorées) et coordonnées, écrites par live-ui.js dans les nœuds déplacés.
   * @param {HTMLElement} h
   */
  function detailsSortie(h) {
    const bloc = /** @type {HTMLDetailsElement} */ (creer('details', { classe: 'n2-details' }));
    bloc.open = details;
    bloc.addEventListener('toggle', () => agir('détails de la sortie', () => { details = bloc.open; n2.mesurer(); }));
    bloc.append(creer('summary', { texte: 'Détails : positions et coordonnées' }));
    const dl = creer('dl');
    for (const [libelle, id] of [['Positions retenues', 'live-st-pts'], ['Position', 'live-st-pos']]) {
      const x = dep.prendre($(id));
      if (x) dl.append(creer('dt', { texte: libelle }), x);
    }
    bloc.append(dl);
    h.append(bloc);
  }

  function dessiner() {
    if (!hote) return;
    dep.rendre();
    vers = null;
    if (versPartir()) return;
    const h = creer('div', { classe: 'n2-direct' });
    const poser = (/** @type {HTMLElement} */ dans, /** @type {string} */ id) => { const x = dep.prendre($(id)); if (x) dans.append(x); };
    if (options) {
      n2.entete({ titre: 'Options de la sortie', retour: { libelle: 'Sortie en cours', aller: () => { options = false; dessiner(); degager(true); } } });
      vueOptions(h, dep, !$('live-route-box')?.hidden);
    } else {
      n2.entete({ titre: 'Sortie en cours', retour: null });
      const chiffres = creer('div', { classe: 'n2-chiffres' });
      chiffre(chiffres, 'Durée', ['live-st-time']);
      chiffre(chiffres, 'Distance', ['live-st-dist']);
      chiffre(chiffres, 'km/h', ['live-speed-val', 'live-mode']);
      const actions = creer('div', { classe: 'n2-arret' });
      poser(actions, 'live-stop');
      poser(actions, 'live-retry');
      actions.append(bouton('n2-lien', 'Options', () => { options = true; dessiner(); degager(true); }));
      // Une alerte passe en tête : sur un écran court, sous « Arrêter », elle serait coupée.
      const alerte = erreur();
      if (alerte) poser(h, 'live-msg');
      h.append(chiffres, actions);
      if (!alerte) poser(h, 'live-msg');
      vers = creer('p', { classe: 'n2-sous n2-vers' });
      h.append(vers);
      poser(h, 'live-wake-state');
      poser(h, 'live-warn');
      detailsSortie(h);
      majVers();
    }
    hote.replaceChildren(h);
    // Écran court : l'alerte prend de la place, la feuille monte ; elle redescend quand l'alerte disparaît (seulement aux changements).
    const grande = !options && erreur() && court();
    if (grande !== agrandie) { agrandie = grande; n2.hauteur?.(grande ? 'pleine' : 'moitie'); }
    n2.mesurer();
  }

  return {
    id: 'sortie', titre: 'Sortie en cours', retour: null,
    // Écran court : « contenu » est plafonné trop bas sous le bandeau (ui2/ecran.js), « Arrêter » serait sous le pli.
    get hauteur() { return /** @type {'contenu'|'moitie'} */ (typeof window !== 'undefined' && window.innerHeight < 600 ? 'moitie' : 'contenu'); },
    pret: true, remplace: [], panneaux: ['live-panel'],
    /** @param {HTMLElement} el @param {any} [p] */
    monter(el, p) {
      if (!app.liveUi) return { ok: false, error: 'sortie en direct indisponible', data: null };
      hote = el;
      details = agrandie = false;
      options = !!p?.options;
      try {
        if (p?.destination) retenir(app, p.destination);
        if (p?.itineraire) void suivre(app, String(p.itineraire));
        void app.followRoute?.refresh();
        arret = observerDirect(signature, () => { reprendre(app); dessiner(); });
        finPositions = app.surPosition?.(() => agir('écart à la destination', () => { majVers(); degager(true); })) || null;
        dessiner();
        // L'alerte était déjà là au montage : le routeur ouvre ensuite à la hauteur de départ, on la remonte après.
        if (agrandie) setTimeout(() => { if (hote && agrandie) n2.hauteur?.('pleine'); }, 0);
        const m = memoire(app);
        repere(app, m.sans ? null : m.dest);
        // Après l'ouverture de la feuille, puis à chaque changement de sa hauteur.
        setTimeout(() => { if (hote) degager(true); }, 30);
        // La hauteur de la feuille est posée dans son style (sheet-snap.js). Pas de ResizeObserver sur elle : avec celui du
        // bandeau (live-ui.js), il bouclerait.
        const f = $('n2-ecran');
        if (f) { observateur = new MutationObserver(() => { requestAnimationFrame(() => { if (hote) degager(true); }); }); observateur.observe(f, { attributes: true, attributeFilter: ['style'] }); }
      } catch (e) { dep.rendre(); throw e; }
      return undefined;
    },
    actualiser() {},
    demonter() {
      arret?.(); arret = null;
      finPositions?.(); finPositions = null;
      observateur?.disconnect(); observateur = null;
      hote = vers = null;
      dep.rendre();
      degager(false);
      repere(app, null);
    },
  };
}
