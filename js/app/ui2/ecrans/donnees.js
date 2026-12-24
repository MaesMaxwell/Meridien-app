// @ts-check
/**
 * ui2/ecrans/donnees.js — un sujet des anciennes « Données » à la fois (sauvegarde, couverture, seuils, souvenirs, iPhone,
 * suppression totale). Champs et boutons sont déplacés de l'ancien panneau : data-ui.js et souvenirs-ui.js les pilotent toujours.
 */
import { creer } from '../ecran.js';
import { deplaceur } from '../destination.js';

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id));
/** @param {string} id */
const rangee = (id) => $(id)?.closest('.btn-row');

/** Titre et nœuds de chaque sujet. Les nœuds sont tous relevés AVANT le premier déplacement (voisins encore en place). */
const SUJETS = /** @type {Record<string, {titre:string, noeuds:()=>any[]}>} */ ({
  sauvegarde: { titre: 'Sauvegarde', noeuds: () => { const r = rangee('data-export'); return [r, $('data-msg'), r?.previousElementSibling, r?.nextElementSibling, $('data-info')]; } },
  couverture: { titre: 'Couverture des données', noeuds: () => [$('cov-line'), rangee('cov-btn'), $('cov-list')] },
  vehicule: { titre: 'Détection du véhicule', noeuds: () => [$('veh-form')?.previousElementSibling, $('veh-form'), $('veh-msg'), rangee('veh-save')] },
  souvenirs: { titre: 'Souvenirs sur la carte', noeuds: () => [$('souv-show')?.closest('.checks'), $('souv-free-note'), $('souv-pref-msg')] },
  iphone: { titre: 'Protéger mes données', noeuds: () => [document.querySelector('#data-panel > p.warn'), $('offline-info'), $('status')] },
  suppression: { titre: 'Suppression totale', noeuds: () => [rangee('data-delete')?.previousElementSibling, rangee('data-delete'), $('del-box'), $('data-msg')] },
});

/** @param {any} p */
const sujet = (p) => (p?.section in SUJETS ? p.section : 'sauvegarde');

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app } = ctx;
  const dep = deplaceur();
  let section = '';
  return {
    id: 'donnees', titre: /** @param {any} p */ (p) => SUJETS[sujet(p)].titre, retour: 'reglages', hauteur: /** @type {const} */ ('pleine'),
    pret: true, remplace: ['data-panel'], panneaux: [],
    /** @param {HTMLElement} el @param {any} [p] */
    monter(el, p) {
      if (!app.dataUi) return { ok: false, error: 'données indisponibles', data: null };
      section = sujet(p);
      if ($('data-panel').hidden) app.dataUi.open();
      const h = creer('div', { classe: 'n2-donnees n2-donnees-' + section });
      for (const n of SUJETS[section].noeuds()) { const x = dep.prendre(n); if (x) h.append(x); }
      el.append(h);
      return undefined;
    },
    actualiser() {},
    demonter() {
      // La confirmation « SUPPRIMER » ne reste pas armée d'une visite à l'autre.
      if (section === 'suppression') $('del-cancel')?.click();
      section = '';
      dep.rendre();
    },
  };
}
