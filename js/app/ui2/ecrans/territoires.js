// @ts-check
/**
 * ui2/ecrans/territoires.js — « Carte affichée » : métropole et outre-mer installés. Les puces de territory-ui.js (masquées sur la carte)
 * font le travail ; cet écran les présente en lignes.
 */
import { creer } from '../ecran.js';
import { bouton, ligne, presser } from './commun.js';

/** @param {{n2:any}} ctx */
export default function ecran(ctx) {
  const { n2 } = ctx;
  return {
    id: 'territoires', titre: 'Carte affichée', retour: 'chercher', hauteur: /** @type {const} */ ('contenu'), pret: true, remplace: [], panneaux: [],
    /** @param {HTMLElement} hote */
    monter(hote) {
      const puces = document.getElementById('territory')?.hidden ? [] : [...(document.querySelectorAll?.('#territory-list button') || [])];
      const h = creer('div');
      for (const p of /** @type {HTMLElement[]} */ (puces)) {
        h.append(ligne({ titre: p.textContent || '', marque: p.getAttribute('aria-current') ? '✓' : '›',
          ouvrir: () => { n2.fermer(); p.click(); } }));
      }
      if (!puces.length) h.append(creer('p', { classe: 'n2-sous', texte: 'Une seule carte : la métropole. Installe une région d\'outre-mer pour en changer.' }));
      h.append(bouton('n2-lien', 'Régions à installer', () => presser(n2, 'btn-regions')));
      hote.append(h);
    },
    actualiser() {},
    demonter() {},
  };
}
