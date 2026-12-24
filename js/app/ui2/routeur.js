// @ts-check
/**
 * ui2/routeur.js — un écran à la fois dans la feuille #n2-ecran, avec une pile de retour (docs/PLAN_NOUVELLE_INTERFACE.md §2).
 *
 * Contrat d'un écran : { id, titre, retour, hauteur, monter(hote, params), actualiser(), demonter() } ; en plus, facultatifs :
 *   pret      faux : ébauche, jamais ouverte, aucun ancien panneau touché ;
 *   remplace  anciens panneaux dont il prend la place (leur attribut `hidden` reste le signal d'ouverture) ;
 *   panneaux  autres anciens panneaux qu'il tolère ouverts (il les pilote) ;
 *   installer() / retirer()  préparation au démarrage (présentateurs) et annulation si la coquille échoue ;
 *   fermer()  effet de la croix ; par défaut « tout fermer » comme le bouton Carte.
 * Aucune exception ne sort, ni d'ici ni d'un écran : un écran en panne montre une erreur avec « Réessayer ».
 */
import { creerEcran, etat } from './ecran.js';

/** Anciens panneaux dont l'ouverture ferme un écran neuf qui ne les gère pas (jamais deux écrans superposés). */
const PANNEAUX = ['zones-panel', 'import-panel', 'live-panel', 'sorties-panel', 'data-panel', 'regions-panel', 'profile-panel', 'zone-sheet', 'poi-sheet', 'poi-legend', 'compass-card'];
/** Classe qui masque pour de bon un ancien panneau remplacé (gabarit.css). */
const REMPLACE = 'n2-remplace';

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));
const fail = (/** @type {string} */ error) => ({ ok: false, error, data: null });
const ok = () => ({ ok: true, error: null, data: null });

/**
 * @param {{toutFermer:()=>void}} o toutFermer : effet « bouton Carte » (ferme les anciens panneaux)
 */
export function creerRouteur(o) {
  /** @type {Map<string, any>} */ const ecrans = new Map();
  /** Pile des écrans ouverts ; le dernier est affiché. @type {{nom:string, params:any}[]} */ let pile = [];
  /** @type {Set<(nom:string|null, racine:string|null)=>void>} */ const abonnes = new Set();
  /** @type {Map<string, any>} observateur par ancien panneau */ const observes = new Map();
  /** Écran monté (son objet). @type {any} */ let monte = null;
  /**
   * Panneaux de l'écran monté qu'on a VUS ouverts depuis son montage : seule leur fermeture le referme. La notification (différée)
   * d'un panneau fermé juste avant l'ouverture de l'écran, par ouvrir(), ne le concerne pas. @type {Set<string>}
   */
  const vus = new Set();
  /** Numéro du montage : une erreur tardive d'un écran démonté est seulement journalisée. */ let tour = 0;

  const vue = creerEcran({ surFermer: () => { fermer(); }, surRetour: () => { retour(); } });
  if (!vue.ok || !vue.data) return fail(String(vue.error));
  const feuille = vue.data;

  const courant = () => (pile.length ? pile[pile.length - 1].nom : null);

  function prevenir() {
    for (const fn of abonnes) { try { fn(courant(), pile.length ? pile[0].nom : null); } catch (e) { console.error('ui2/routeur | abonné en échec', e); } }
  }

  /** Démonte l'écran affiché. */
  function demonter() {
    const s = monte;
    monte = null; tour++;
    vus.clear();
    if (!s) return;
    try { s.demonter(); } catch (e) { console.error('ui2/routeur | démontage impossible | ecran=%s', s.id, e); }
  }

  /** Titre : chaîne ou fonction des paramètres ; illisible : l'identifiant. @param {any} s @param {any} params */
  function titreDe(s, params) {
    try { return String(typeof s.titre === 'function' ? s.titre(params) : s.titre); } catch (e) { console.error('ui2/routeur | titre illisible | ecran=%s', s.id, e); return s.id; }
  }

  /** Affiche le haut de la pile. */
  function afficher() {
    const haut = pile[pile.length - 1];
    if (!haut) return;
    const s = ecrans.get(haut.nom);
    demonter();
    // Lien de retour : l'écran précédent de la pile, sinon le parent déclaré s'il est prêt.
    const dessous = pile[pile.length - 2];
    const parent = dessous ? ecrans.get(dessous.nom) : (s.retour ? ecrans.get(s.retour) : null);
    const libelle = parent && parent.pret !== false ? titreDe(parent, dessous?.params) : null;
    const hote = feuille.montrer({ titre: titreDe(s, haut.params), hauteur: s.hauteur, retour: libelle });
    const mien = ++tour;
    /** @param {unknown} e */
    const panne = (e) => {
      console.error('ui2/routeur | écran en panne | ecran=%s', s.id, e);
      if (mien !== tour) return;
      etat(hote, 'erreur', undefined, () => afficher());
      feuille.mesurer();
    };
    monte = s;
    try {
      const r = s.monter(hote, haut.params);
      if (r && typeof r.then === 'function') r.then((v) => { if (v && v.ok === false) panne(v.error); else if (mien === tour) feuille.mesurer(); }, panne);
      else if (r && r.ok === false) panne(r.error);
    } catch (e) { panne(e); }
    for (const id of [...s.remplace, ...s.panneaux]) if (document.getElementById(id)?.hidden === false) vus.add(id);
    feuille.ouvrir(s.hauteur);
    prevenir();
  }

  /**
   * Ouvre un écran par-dessus le courant (ou, avec `racine`, à la place de toute la pile).
   * @param {string} nom @param {any} [params] @param {{racine?:boolean}} [opt]
   */
  function go(nom, params, opt = {}) {
    try {
      const s = ecrans.get(nom);
      if (!s || s.pret === false) { console.error('ui2/routeur | écran indisponible | nom=%s', nom); return fail('écran indisponible : ' + nom); }
      if (opt.racine) pile = [];
      if (courant() === nom) pile.pop(); // même écran : nouveaux paramètres, pas un étage de plus
      pile.push({ nom, params: params ?? {} });
      afficher();
      return ok();
    } catch (e) { console.error('ui2/routeur | ouverture impossible | nom=%s', nom, e); return fail(msg(e)); }
  }

  /** Cache la feuille sans toucher aux anciens panneaux. */
  function cacher() {
    demonter();
    pile = [];
    feuille.cacher();
    prevenir();
  }

  /** Croix ou Échap : ferme la feuille avec l'effet de l'écran (par défaut, celui du bouton Carte). */
  function fermer() {
    const s = monte;
    try { cacher(); } catch (e) { console.error('ui2/routeur | fermeture impossible', e); }
    try { if (s && typeof s.fermer === 'function') s.fermer(); else o.toutFermer(); } catch (e) { console.error('ui2/routeur | effet de fermeture impossible | ecran=%s', s?.id, e); }
    return ok();
  }

  /** Lien « ‹ » : écran précédent, sinon le parent déclaré, sinon fermeture. */
  function retour() {
    try {
      const s = monte;
      if (pile.length > 1) { pile.pop(); afficher(); return ok(); }
      if (s?.retour && ecrans.get(s.retour)?.pret !== false) return go(s.retour, {}, { racine: true });
      return fermer();
    } catch (e) { console.error('ui2/routeur | retour impossible', e); return fail(msg(e)); }
  }

  /** @param {any} s @param {string} id */
  const gere = (s, id) => !!s && (s.remplace.includes(id) || s.panneaux.includes(id));

  /** Un ancien panneau vient de changer d'état. L'état est relu ici : il a pu rechanger depuis la notification. @param {string} id */
  function panneauChange(id) {
    try {
      const el = document.getElementById(id);
      if (!el) return;
      const s = monte;
      if (!el.hidden) {
        if (gere(s, id)) { vus.add(id); s.actualiser(); feuille.mesurer(); return; }
        const cible = [...ecrans.values()].find((e) => e.pret !== false && e.remplace.includes(id));
        if (cible) go(cible.id, {}, { racine: true });
        else if (s) cacher(); // ancien écran sans remplaçant : il prend la place
        return;
      }
      // Panneau refermé par l'appli : l'écran qui le représentait se referme avec lui.
      if (s && s.remplace.includes(id) && vus.has(id) && ![...s.remplace, ...s.panneaux].some((p) => document.getElementById(p)?.hidden === false)) cacher();
    } catch (e) { console.error('ui2/routeur | suivi du panneau impossible | id=%s', id, e); }
  }

  /** @param {string} id */
  function observer(id) {
    if (observes.has(id)) return;
    const el = document.getElementById(id);
    if (!el) { console.error('ui2/routeur | ancien panneau absent | id=%s', id); return; }
    const mo = new MutationObserver(() => panneauChange(id));
    mo.observe(el, { attributes: true, attributeFilter: ['hidden'] });
    observes.set(id, mo);
  }

  /**
   * Déclare un écran. Prêt : il est installé, et les anciens panneaux qu'il remplace ne s'affichent plus.
   * @param {any} s
   */
  function enregistrer(s) {
    try {
      if (!s || typeof s.id !== 'string' || !['monter', 'actualiser', 'demonter'].every((m) => typeof s[m] === 'function')) {
        console.error('ui2/routeur | écran refusé, contrat incomplet | id=%s', s?.id);
        return fail('écran invalide');
      }
      const e = Object.assign(s, { remplace: s.remplace || [], panneaux: s.panneaux || [] });
      if (e.pret === false) { ecrans.set(e.id, e); return ok(); }
      e.installer?.(); // avant de le retenir : un écran dont l'installation lève reste absent, l'ancien panneau sert seul
      ecrans.set(e.id, e);
      for (const id of e.remplace) {
        observer(id);
        document.getElementById(id)?.classList.add(REMPLACE);
      }
      return ok();
    } catch (err) { console.error('ui2/routeur | écran non installé | id=%s', s?.id, err); return fail(msg(err)); }
  }

  return {
    ok: true, error: null,
    data: {
      enregistrer, go, retour, fermer, cacher, courant,
      /** Entrée de la barre : repart de zéro, anciens panneaux fermés. @param {string} nom @param {any} [params] */
      ouvrir(nom, params) {
        try { o.toutFermer(); } catch (e) { console.error('ui2/routeur | fermeture des panneaux impossible', e); }
        return go(nom, params, { racine: true });
      },
      /** L'écran existe-t-il et est-il écrit ? @param {string} nom */
      a: (nom) => !!ecrans.get(nom) && ecrans.get(nom).pret !== false,
      actualiser() {
        try { if (monte) { monte.actualiser(); feuille.mesurer(); } } catch (e) { console.error('ui2/routeur | actualisation impossible | ecran=%s', monte?.id, e); }
      },
      mesurer: () => feuille.mesurer(),
      /** Change la hauteur de la feuille ouverte (voir ecran.js). @param {'contenu'|'moitie'|'pleine'} h */
      hauteur: (h) => feuille.hauteur(h),
      /** Titre et lien de retour de l'écran affiché (voir ecran.js). @param {{titre?:string, retour?:{libelle:string, aller:()=>void}|null}} v */
      entete: (v) => feuille.entete(v),
      /** @param {(nom:string|null, racine:string|null)=>void} fn @returns {()=>void} désabonnement */
      surChangement(fn) { abonnes.add(fn); return () => { abonnes.delete(fn); }; },
      /** Après l'installation : surveille les anciens panneaux et reprend ceux déjà ouverts (sortie interrompue). */
      demarrer() {
        try {
          for (const id of PANNEAUX) observer(id);
          for (const e of ecrans.values()) if (e.pret !== false) for (const id of e.remplace) if (document.getElementById(id)?.hidden === false) panneauChange(id);
        } catch (e) { console.error('ui2/routeur | démarrage impossible', e); }
      },
      /** Échec de la coquille : présentateurs retirés, anciens panneaux rendus, feuille enlevée. */
      retirer() {
        try {
          demonter(); pile = [];
          for (const mo of observes.values()) mo.disconnect?.();
          observes.clear();
          for (const e of ecrans.values()) {
            if (e.pret === false) continue;
            try { e.retirer?.(); } catch (err) { console.error('ui2/routeur | retrait en échec | ecran=%s', e.id, err); }
            for (const id of e.remplace) document.getElementById(id)?.classList.remove(REMPLACE);
          }
          ecrans.clear(); abonnes.clear();
          feuille.retirer();
        } catch (e) { console.error('ui2/routeur | retrait impossible', e); }
      },
    },
  };
}
