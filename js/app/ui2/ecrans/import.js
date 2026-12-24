// @ts-check
/**
 * ui2/ecrans/import.js — « Ajouter des sorties » : choix, progression, interruption, bilan. Les commandes de l'ancien panneau sont
 * déplacées, import-ui.js les pilote toujours ; fermer l'écran n'arrête pas un import en cours.
 */
import { creer } from '../ecran.js';
import { deplaceur } from '../destination.js';

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id));

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app } = ctx;
  const dep = deplaceur();
  return {
    id: 'import', titre: 'Ajouter des sorties', retour: 'carnet', hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: ['import-panel'], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) {
      if (!app.importUi) return { ok: false, error: 'import indisponible', data: null };
      if ($('import-panel').hidden) app.importUi.open();
      // Relevés avant tout déplacement. Le choix de fichiers d'abord : visible sans défiler.
      const noeuds = [$('import-unavailable'), $('pick-files')?.closest('.btn-row'), $('file-input'), $('dir-input'), $('import-progress'), $('import-result'),
        document.querySelector('#import-panel > p:not([id]):not(.note)'), $('drop'), document.querySelector('#import-panel > p.note'), $('storage-line')];
      const h = creer('div', { classe: 'n2-import' });
      for (const n of noeuds) { const x = dep.prendre(n); if (x) h.append(x); }
      el.append(h);
      return undefined;
    },
    actualiser() {},
    demonter() { dep.rendre(); },
  };
}
