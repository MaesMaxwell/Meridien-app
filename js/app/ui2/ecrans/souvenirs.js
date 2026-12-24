// @ts-check
/**
 * ui2/ecrans/souvenirs.js — « Souvenirs » : photos, revue, lieu à la main, placement sur la carte, carnet, zones ignorées. La vue de
 * l'ancien panneau (#souvenirs-view) est déplacée telle quelle : souvenirs-ui.js la pilote toujours. Mise en page dans carnet.css.
 */
import { creer } from '../ecran.js';
import { deplaceur } from '../destination.js';
import { agir } from './commun.js';
import { ongletsCarnet } from './carnet.js';

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id));

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  const dep = deplaceur();
  /** @type {any} */ let observateur = null;

  return {
    id: 'souvenirs', titre: 'Souvenirs', retour: 'carnet', hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: ['sorties-panel'], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) {
      if (!app.souvenirsUi) return { ok: false, error: 'souvenirs indisponibles', data: null };
      if ($('sorties-panel').hidden) app.souvenirsUi.open();
      else if (app.souvenirsUi.view() !== 'souvenirs') $('seg-souvenirs').click();
      const h = creer('div', { classe: 'n2-souvenirs' });
      h.append(ongletsCarnet(n2, 'souvenirs'));
      const vue = dep.prendre($('souvenirs-view'));
      if (vue) h.append(vue);
      el.append(h);
      // La revue et l'ajout à la main remplacent l'accueil : on repart du haut.
      observateur = new MutationObserver(() => agir('haut de la feuille', () => { const c = $('n2-ecran-corps'); if (c) c.scrollTop = 0; }));
      for (const id of ['souv-review', 'souv-add']) { const x = $(id); if (x) observateur.observe(x, { attributes: true, attributeFilter: ['hidden'] }); }
      return undefined;
    },
    actualiser() {},
    demonter() {
      observateur?.disconnect(); observateur = null;
      dep.rendre();
      // Le panneau revient sur « Sorties » : sans quoi le Carnet rouvrirait les souvenirs.
      $('seg-sorties')?.click();
    },
  };
}
