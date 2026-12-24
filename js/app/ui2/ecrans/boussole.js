// @ts-check
/**
 * ui2/ecrans/boussole.js — « Où explorer ? » : zone suivante, ma position, rayon, flair. compass-ui.js calcule et écrit dans
 * #compass-card (masquée) ; cet écran en reflète les textes et touche ses boutons.
 */
import { creer } from '../ecran.js';
import { agir, bouton } from './commun.js';

/** @param {string} id */
const $ = (id) => document.getElementById(id);

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {any} */ let observateur = null;
  /** @type {ReturnType<typeof setTimeout>|null} */ let minuteur = null;

  /** La zone proposée ne reste pas sous la feuille : la carte remonte après le cadrage de la boussole. */
  function degager() {
    try {
      const cible = document.querySelector('#compass-layer .cp-cur')?.getBoundingClientRect();
      const haut = $('n2-ecran')?.getBoundingClientRect().top;
      if (!cible || !haut) return;
      const y = cible.top + cible.height / 2;
      if (y > haut - 30) app.map.panBy([0, Math.round(y - haut / 2)], { duration: 300 });
    } catch (e) { console.error('ui2/boussole | recadrage impossible', e); }
  }

  function dessiner() {
    if (!hote) return;
    const h = creer('div');
    const fort = $('compass-main')?.textContent || $('compass-summary')?.textContent || 'Recherche…';
    h.append(creer('p', { classe: 'n2-fort', texte: fort }));
    for (const id of ['compass-detail', 'compass-flair', 'compass-source']) {
      const e = $(id);
      if (e && !e.hidden && e.textContent) h.append(creer('p', { classe: 'n2-sous', texte: e.textContent }));
    }
    const liens = creer('div', { classe: 'n2-liens n2-actions' }); // « Zone suivante » reste à l'écran
    const suivante = $('compass-next'), position = $('compass-locate');
    if (suivante && !suivante.hidden) liens.append(bouton('n2-btn n2-plein', 'Zone suivante', () => suivante.click()));
    if (position && !position.hidden) liens.append(bouton('n2-lien', 'Ma position', () => position.click()));
    h.append(liens);
    const ancien = /** @type {HTMLSelectElement|null} */ ($('compass-radius'));
    if (ancien) {
      const champ = creer('label', { classe: 'n2-ligne' });
      const sel = /** @type {HTMLSelectElement} */ (creer('select'));
      for (const o of ancien.options) { const x = /** @type {HTMLOptionElement} */ (creer('option', { texte: o.textContent || o.value })); x.value = o.value; sel.append(x); }
      sel.value = ancien.value;
      sel.addEventListener('change', () => agir('rayon', () => { ancien.value = sel.value; ancien.dispatchEvent(new Event('change')); }));
      champ.append(creer('span', { texte: 'Rayon de recherche' }), sel);
      h.append(champ);
    }
    h.append(creer('p', { classe: 'n2-sous', texte: 'Suggestion, pas un itinéraire : reste sur des voies ouvertes et respecte le code de la route.' }));
    // Légende des ronds posés sur la carte : elle était dans l'ancienne carte de la boussole, masquée ici.
    if (document.querySelector?.('#compass-layer .cp-cur')) h.append(creer('p', { classe: 'n2-sous', texte: 'Rond orange : zone proposée. Pointillés : les autres.' }));
    hote.replaceChildren(h);
    n2.mesurer();
    if (minuteur) clearTimeout(minuteur);
    minuteur = setTimeout(degager, 750);
  }

  return {
    id: 'boussole', titre: 'Où explorer ?', retour: null, hauteur: /** @type {const} */ ('contenu'), pret: true, remplace: ['compass-card'], panneaux: [],
    /** @param {HTMLElement} h */
    monter(h) {
      hote = h;
      const carte = $('compass-card');
      if (carte && typeof MutationObserver === 'function') {
        observateur = new MutationObserver(() => agir('boussole', dessiner));
        observateur.observe(carte, { childList: true, subtree: true, characterData: true });
      }
      dessiner();
    },
    actualiser() { dessiner(); },
    demonter() {
      if (minuteur) clearTimeout(minuteur);
      minuteur = null;
      observateur?.disconnect(); observateur = null;
      hote = null;
      agir('fermeture de la boussole', () => { if ($('compass-card')?.hidden === false) $('compass-close')?.click(); });
    },
  };
}
