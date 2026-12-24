// @ts-check
/**
 * ui2/ecran.js — la feuille unique de la nouvelle interface (#n2-ecran) : poignée, retour, titre, croix, contenu défilant
 * (docs/PLAN_NOUVELLE_INTERFACE.md §3). Elle ne sait rien des écrans : ui2/routeur.js la remplit. Aucune exception ne sort.
 * Ce module fournit aussi les états communs (chargement, vide, erreur, hors ligne) et l'ébauche d'un écran pas encore écrit.
 */
import { setupSnapSheet } from '../sheet-snap.js';

/** Hauteurs du gabarit et position correspondante de sheet-snap.js. */
const SNAP = /** @type {const} */ ({ contenu: 'peek', moitie: 'half', pleine: 'full' });
/** Hauteur réduite (px) d'un écran dont la hauteur de départ n'est pas « contenu ». */
const REDUITE = 150;
/** Plancher (px) d'un écran à la hauteur de son contenu. */
const MINI = 96;
/** Carte laissée visible au-dessus de la feuille pleine quand l'appareil n'a pas de zone sûre (px). */
const HAUT_MINI = 12;

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));

/** @param {string} tag @param {{id?:string, classe?:string, texte?:string}} [o] */
export function creer(tag, o = {}) {
  const e = document.createElement(tag);
  if (o.id) e.id = o.id;
  if (o.classe) e.className = o.classe;
  if (o.texte) e.textContent = o.texte;
  if (tag === 'button') /** @type {HTMLButtonElement} */ (e).type = 'button';
  return e;
}

/**
 * Remplace le contenu d'un hôte par un des états communs.
 * @param {HTMLElement} hote
 * @param {'chargement'|'vide'|'erreur'|'horsligne'} type
 * @param {string} [texte] phrase à la place de la phrase par défaut
 * @param {()=>void} [reessayer] ajoute le bouton « Réessayer »
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function etat(hote, type, texte, reessayer) {
  try {
    const phrases = { chargement: 'Chargement…', vide: 'Rien à afficher.', erreur: 'Cet écran a rencontré un problème.', horsligne: 'Pas de réseau.' };
    const bloc = creer('div', { classe: 'n2-etat' });
    bloc.setAttribute('role', type === 'erreur' ? 'alert' : 'status');
    bloc.append(creer('p', { texte: texte || phrases[type] }));
    if (reessayer) {
      const b = creer('button', { classe: 'n2-btn', texte: 'Réessayer' });
      b.addEventListener('click', () => { try { reessayer(); } catch (e) { console.error('ui2/ecran | nouvel essai impossible | type=%s', type, e); } });
      bloc.append(b);
    }
    hote.replaceChildren(bloc);
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('ui2/ecran | état non affiché | type=%s', type, e);
    return { ok: false, error: msg(e), data: null };
  }
}

/**
 * Écran déclaré mais pas encore écrit : `pret` faux, le routeur ne l'ouvre pas et ne touche à aucun ancien panneau.
 * @param {string} id @param {string} titre
 * @param {{retour?:string, hauteur?:'contenu'|'moitie'|'pleine', remplace?:string[], panneaux?:string[]}} [o]
 *   remplace : anciens panneaux dont cet écran prend la place ; panneaux : anciens panneaux qu'il tolère ouverts en plus
 */
export function ebauche(id, titre, o = {}) {
  return {
    id, titre, retour: o.retour || null, hauteur: o.hauteur || 'moitie', pret: false,
    remplace: o.remplace || [], panneaux: o.panneaux || [],
    /** @param {HTMLElement} hote */
    monter(hote) { etat(hote, 'vide', 'Écran à venir.'); },
    actualiser() {},
    demonter() {},
  };
}

/**
 * Construit la feuille (cachée) et la pose dans <body>.
 * @param {{surFermer:()=>void, surRetour:()=>void}} o
 */
export function creerEcran(o) {
  try {
    const racine = creer('section', { id: 'n2-ecran' });
    racine.hidden = true;
    racine.setAttribute('role', 'dialog');
    racine.setAttribute('aria-labelledby', 'n2-ecran-titre');
    const poignee = creer('div', { id: 'n2-ecran-poignee' });
    for (const [k, v] of [['role', 'slider'], ['tabindex', '0'], ['aria-label', 'Hauteur de la feuille : tirer ou appuyer pour la changer'], ['aria-orientation', 'vertical'], ['aria-valuemin', '0'], ['aria-valuemax', '2']]) poignee.setAttribute(k, v);
    const tete = creer('div', { id: 'n2-ecran-tete' });
    const retour = /** @type {HTMLButtonElement} */ (creer('button', { id: 'n2-ecran-retour' }));
    retour.hidden = true;
    const titre = creer('h2', { id: 'n2-ecran-titre' });
    titre.setAttribute('tabindex', '-1');
    const croix = creer('button', { id: 'n2-ecran-croix', texte: '×' });
    croix.setAttribute('aria-label', 'Fermer');
    tete.append(retour, titre, croix);
    const corps = creer('div', { id: 'n2-ecran-corps' });
    racine.append(poignee, tete, corps);
    document.body.appendChild(racine);

    let contenu = false; // l'écran courant s'ouvre-t-il à la hauteur de son contenu ?
    /** @type {HTMLElement|null} */ let hote = null;
    /** Effet du lien de retour posé par l'écran courant (entete) ; null : la pile du routeur. @type {(()=>void)|null} */
    let retourEcran = null;
    /** Élément qui avait le focus avant l'ouverture. @type {any} */ let avant = null;
    /** @type {any} */ let observateur = null;

    /** Marge à laisser en haut : la zone sûre (lue dans scroll-margin-top, voir gabarit.css). */
    const haut = () => {
      try { return Math.max(HAUT_MINI, parseFloat(getComputedStyle(racine).scrollMarginTop) || 0); } catch (e) { console.error('ui2/ecran | zone sûre illisible', e); return HAUT_MINI; }
    };

    /** Hauteur naturelle de la feuille : poignée, tête et contenu, plus ses marges et son filet. */
    const naturelle = () => {
      try {
        const s = getComputedStyle(racine);
        const marges = [s.paddingTop, s.paddingBottom, s.borderTopWidth].reduce((t, v) => t + (parseFloat(v) || 0), 0);
        const h = poignee.offsetHeight + tete.offsetHeight + (hote ? hote.offsetHeight : 0) + marges;
        const dispo = window.innerHeight - (parseFloat(s.bottom) || 0);
        return Math.max(MINI, Math.min(Math.ceil(h), dispo - haut() - 160)); // 160 : écart exigé par snapHeights avec « pleine »
      } catch (e) { console.error('ui2/ecran | hauteur du contenu illisible', e); return REDUITE; }
    };

    // Les deux options sont relues par sheet-snap à chaque calcul : des accesseurs suffisent à suivre l'écran courant.
    const feuille = setupSnapSheet({
      panel: racine, grip: poignee, head: tete, isDesktop: () => false,
      get peek() { return contenu && !racine.hidden ? naturelle() : REDUITE; },
      get topGap() { return haut(); },
    });

    croix.addEventListener('click', () => { try { o.surFermer(); } catch (e) { console.error('ui2/ecran | fermeture impossible', e); } });
    retour.addEventListener('click', () => { try { if (retourEcran) retourEcran(); else o.surRetour(); } catch (e) { console.error('ui2/ecran | retour impossible', e); } });
    /** @param {KeyboardEvent} ev */
    const touche = (ev) => {
      try { if (ev.key === 'Escape' && !racine.hidden && !ev.defaultPrevented) { ev.preventDefault(); o.surFermer(); } } catch (e) { console.error('ui2/ecran | touche Échap', e); }
    };
    document.addEventListener('keydown', touche);

    /** Replace la feuille à sa position (après un changement de contenu). */
    const mesurer = () => { try { if (!racine.hidden) feuille.refresh(); } catch (e) { console.error('ui2/ecran | mesure impossible', e); } };

    return {
      ok: true, error: null,
      data: {
        /**
         * Affiche la feuille avec un titre et un hôte neuf, et donne le focus au titre.
         * L'hôte est neuf à chaque fois : un écran démonté qui finit un travail écrit dans un nœud détaché.
         * @param {{titre:string, hauteur:'contenu'|'moitie'|'pleine', retour:string|null}} v retour : libellé du lien, ou null
         * @returns {HTMLElement}
         */
        montrer(v) {
          if (racine.hidden) avant = document.activeElement;
          titre.textContent = v.titre;
          retourEcran = null;
          retour.hidden = !v.retour;
          retour.textContent = v.retour ? '‹ ' + v.retour : '';
          hote = creer('div', { id: 'n2-ecran-contenu' });
          corps.replaceChildren(hote);
          corps.scrollTop = 0;
          return hote;
        },
        /** Après le montage : ouvre à la hauteur voulue (mesurée sur le contenu présent). @param {'contenu'|'moitie'|'pleine'} h */
        ouvrir(h) {
          try {
            contenu = h === 'contenu';
            racine.hidden = false;
            feuille.set(SNAP[h] || 'half', false);
            titre.focus?.({ preventScroll: true });
            observateur?.disconnect();
            // Contenu qui grandit après coup (chargement) : la feuille « contenu » suit.
            if (typeof ResizeObserver === 'function' && hote) { observateur = new ResizeObserver(() => { if (contenu) mesurer(); }); observateur.observe(hote); }
          } catch (e) { console.error('ui2/ecran | ouverture impossible | hauteur=%s', h, e); }
        },
        /** Cache la feuille ; le focus revient où il était si l'élément est toujours là. */
        cacher() {
          try {
            if (racine.hidden) return;
            const dedans = racine.contains(document.activeElement);
            racine.hidden = true;
            observateur?.disconnect();
            corps.replaceChildren();
            hote = null;
            if (dedans && avant?.isConnected) avant.focus?.({ preventScroll: true });
            avant = null;
          } catch (e) { console.error('ui2/ecran | masquage impossible', e); }
        },
        /**
         * L'écran affiché change son titre ou son lien de retour (liste qui descend d'un niveau). retour : null le cache, absent le laisse.
         * @param {{titre?:string, retour?:{libelle:string, aller:()=>void}|null}} v
         */
        entete(v) {
          try {
            if (typeof v.titre === 'string') titre.textContent = v.titre;
            if (v.retour !== undefined) {
              retourEcran = v.retour ? v.retour.aller : null;
              retour.hidden = !v.retour;
              retour.textContent = v.retour ? '‹ ' + v.retour.libelle : '';
            }
          } catch (e) { console.error('ui2/ecran | en-tête non mis à jour', e); }
        },
        visible: () => !racine.hidden,
        mesurer,
        /** Change la hauteur de la feuille ouverte (alerte à montrer en entier). @param {'contenu'|'moitie'|'pleine'} h */
        hauteur(h) {
          try { if (!racine.hidden) { contenu = h === 'contenu'; feuille.set(SNAP[h] || 'half', false); } } catch (e) { console.error('ui2/ecran | hauteur non changée | hauteur=%s', h, e); }
        },
        /** Retire la feuille et ses écouteurs (échec d'installation de la coquille). */
        retirer() {
          try { observateur?.disconnect(); document.removeEventListener('keydown', touche); racine.remove(); } catch (e) { console.error('ui2/ecran | retrait impossible', e); }
        },
      },
    };
  } catch (e) {
    console.error('ui2/ecran | feuille indisponible', e);
    return { ok: false, error: msg(e), data: null };
  }
}
