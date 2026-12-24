// @ts-check
/** ui2/ecrans/legende.js — légende de la carte : les lieux (mêmes icônes que la carte), puis les fonds. Remplace #poi-legend. */
import { creer } from '../ecran.js';
import { agir } from './commun.js';
import { POI_CATS, HINT_CAT, HINT_LABEL, makePoiCanvas } from '../../poi-icons.js';

/** Fonds de la carte ardoise (map-style.js) : classe du dessin dans css/n2/chercher.css. */
const FONDS = [['rocher', 'Rocher'], ['eboulis', 'Éboulis'], ['glacier', 'Glacier'], ['bois', 'Bois'], ['eau', 'Eau'], ['inconnu', 'Pas encore exploré']];

export default function ecran() {
  /** @param {HTMLElement} h @param {HTMLElement} dessin @param {string} texte */
  const entree = (h, dessin, texte) => {
    const d = creer('div', { classe: 'n2-entree' });
    dessin.setAttribute('aria-hidden', 'true');
    d.append(dessin, creer('span', { texte }));
    h.append(d);
  };
  return {
    id: 'legende', titre: 'Légende', retour: 'chercher', hauteur: /** @type {const} */ ('moitie'), pret: true, remplace: ['poi-legend'], panneaux: [],
    /** @param {HTMLElement} hote */
    monter(hote) {
      const h = creer('div');
      h.append(creer('p', { classe: 'n2-kicker', texte: 'Carte' }));
      for (const [cle, nom] of FONDS) entree(h, creer('i', { classe: 'n2-fond-' + cle }), nom);
      h.append(creer('p', { classe: 'n2-kicker', texte: 'Lieux' }));
      for (const c of [...POI_CATS, { cat: HINT_CAT, label: HINT_LABEL }]) {
        entree(h, makePoiCanvas(c.cat, 64) || creer('i'), c.label);
      }
      // Notes de l'ancienne légende : repère « ? », vue d'explorateur et souvenirs quand ils sont affichés.
      for (const id of ['poi-legend-note', 'halo-legend', 'souv-legend']) {
        const e = document.getElementById(id);
        if (e && !e.hidden && e.textContent?.trim()) h.append(creer('p', { classe: 'n2-sous', texte: e.textContent.trim() }));
      }
      hote.append(h);
    },
    actualiser() {},
    demonter() { agir('fermeture de la légende', () => { if (document.getElementById('poi-legend')?.hidden === false) document.getElementById('poi-legend-close')?.click(); }); },
  };
}
