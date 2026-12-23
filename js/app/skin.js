// @ts-check
/**
 * skin.js — dit si l'habillage Surimpression est actif (design/SURIMPRESSION.md §8). Une seule source pour les couleurs de la carte.
 *
 * L'attribut data-skin est posé par ui-mode.js avant le chargement des modules ; les modules de la carte lisent cette réponse UNE fois, à
 * leur chargement (changer d'interface recharge la page). Sans page (tests, workers) ou en cas d'erreur : non, donc couleurs d'origine.
 */

/**
 * @returns {boolean} vrai si <html> porte data-skin="surimpression" ; ne lève jamais
 */
export function isSurimpression() {
  try {
    const root = typeof document === 'undefined' ? null : document.documentElement;
    if (!root || typeof root.getAttribute !== 'function') return false;
    return root.getAttribute('data-skin') === 'surimpression';
  } catch (e) {
    console.error('skin | habillage illisible, couleurs d\'origine', e);
    return false;
  }
}
