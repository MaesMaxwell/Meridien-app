// @ts-check
/**
 * ui2/mesures.js — écran « Mesures d'écran » (Réglages) : les hauteurs que seul l'appareil connaît, pour diagnostiquer la bande
 * blanche sous la barre (docs/PLAN_NOUVELLE_INTERFACE.md §5). Lecture seule ; rien n'est enregistré ni envoyé.
 */
import { creer } from './ecran.js';

/** Zones sûres lues sur un élément témoin : les variables CSS valent env(...), illisibles telles quelles. */
function zonesSures() {
  const t = creer('div', { id: 'n2-temoin' });
  document.body.appendChild(t);
  try {
    const s = getComputedStyle(t);
    return { haut: parseFloat(s.paddingTop) || 0, bas: parseFloat(s.paddingBottom) || 0 };
  } finally { t.remove(); }
}

/**
 * Relève les mesures. Une mesure impossible donne « illisible » sans empêcher les autres.
 * @returns {{ok:boolean, error:string|null, data:[string,string][]}}
 */
export function mesurer() {
  /** @type {[string, () => (string|number)][]} */
  const lignes = [
    ['Hauteur de la fenêtre', () => window.innerHeight],
    ['Hauteur de l\'écran', () => window.screen.height],
    ['Hauteur visible', () => Math.round(/** @type {any} */ (window.visualViewport).height)],
    ['Bas de la page', () => Math.round(document.body.getBoundingClientRect().bottom)],
    ['Bas de la barre', () => Math.round(/** @type {HTMLElement} */ (document.getElementById('n2-bar')).getBoundingClientRect().bottom)],
    ['Zone sûre en haut', () => zonesSures().haut],
    ['Zone sûre en bas', () => zonesSures().bas],
    ['Appli installée', () => (window.matchMedia('(display-mode: standalone)').matches || /** @type {any} */ (navigator).standalone === true ? 'oui' : 'non')],
  ];
  /** @type {string[]} */ const erreurs = [];
  const data = lignes.map(([nom, lire]) => {
    try { return /** @type {[string,string]} */ ([nom, String(lire())]); } catch (e) {
      console.error('ui2/mesures | mesure illisible | nom=%s', nom, e);
      erreurs.push(nom);
      return /** @type {[string,string]} */ ([nom, 'illisible']);
    }
  });
  return { ok: erreurs.length === 0, error: erreurs.length ? 'illisible : ' + erreurs.join(', ') : null, data };
}

/** L'écran : une ligne par mesure, relevée à nouveau quand la taille change. */
export default function ecranMesures() {
  /** @type {HTMLElement|null} */ let zone = null;
  const actualiser = () => {
    if (!zone) return;
    zone.replaceChildren(...mesurer().data.map(([nom, valeur]) => {
      const l = creer('div', { classe: 'n2-ligne' });
      l.append(creer('span', { texte: nom }), creer('b', { texte: valeur }));
      return l;
    }));
  };
  const surTaille = () => { try { actualiser(); } catch (e) { console.error('ui2/mesures | mise à jour impossible', e); } };
  return {
    id: 'mesures', titre: 'Mesures d\'écran', retour: null, hauteur: /** @type {const} */ ('contenu'),
    /** @param {HTMLElement} hote */
    monter(hote) { zone = hote; actualiser(); window.addEventListener('resize', surTaille); },
    actualiser,
    demonter() { zone = null; window.removeEventListener('resize', surTaille); },
  };
}
