// @ts-check
/**
 * ui2/ecrans/mentions.js — « Mentions et licences » : les mentions de la carte puis le détail des licences. Les deux blocs de la
 * page (#attribution, #about) sont déplacés puis rendus. Les mentions courtes restent en permanence au-dessus de la barre.
 */
import { creer } from '../ecran.js';
import { deplaceur } from '../destination.js';

/** Fabrique de l'écran. */
export default function ecran() {
  const dep = deplaceur();
  return {
    id: 'mentions', titre: 'Mentions et licences', retour: 'reglages', hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: [], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) {
      const carte = document.getElementById('attribution'), licences = /** @type {any} */ (document.getElementById('about'));
      if (!carte || !licences) return { ok: false, error: 'mentions absentes de la page', data: null };
      licences.open = true;
      const h = creer('div', { classe: 'n2-mentions-detail' });
      for (const n of [carte, licences]) { const x = dep.prendre(n); if (x) h.append(x); }
      el.append(h);
      return undefined;
    },
    actualiser() {},
    demonter() { dep.rendre(); },
  };
}
