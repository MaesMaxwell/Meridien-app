// @ts-check
/** ui2/ecrans/reglages.js — « Réglages » (maquette 14) : un sujet par ligne ; « À propos et licences » déplié sur sa propre vue. */
import { creer } from '../ecran.js';
import { deplaceur } from '../destination.js';
import { switchUi } from '../../ui-switch.js';
import { showToast } from '../../toast.js';
import { ligne, presser } from './commun.js';

/** @param {{app:{[k:string]:any}, n2:any, busyReason:()=>(string|null)}} ctx */
export default function ecran(ctx) {
  const { app, n2, busyReason } = ctx;
  const dep = deplaceur();
  /** @type {HTMLElement|null} */ let hote = null;
  let apropos = false;

  const donnees = (/** @type {string} */ section) => () => n2.go('donnees', { section });
  /** Options de la sortie, en cours ou à venir. */
  const options = () => {
    const s = app.liveUi?.state();
    n2.go(s === 'recording' || s === 'starting' ? 'sortie' : 'partir', { options: true });
  };

  function dessiner() {
    if (!hote) return;
    dep.rendre();
    const h = creer('div', { classe: 'n2-reglages' });
    if (apropos) {
      n2.entete({ titre: 'À propos et licences', retour: { libelle: 'Réglages', aller: () => { apropos = false; dessiner(); } } });
      const bloc = dep.prendre(document.getElementById('about'));
      if (bloc) { /** @type {any} */ (bloc).open = true; h.append(bloc); }
    } else {
      n2.entete({ titre: 'Réglages', retour: { libelle: 'Carnet', aller: () => n2.go('carnet', {}, { racine: true }) } });
      const groupe = (/** @type {string} */ titre, /** @type {[string, ()=>void][]} */ lignes) => {
        h.append(creer('p', { classe: 'n2-kicker', texte: titre }));
        for (const [nom, ouvrir] of lignes) h.append(ligne({ titre: nom, ouvrir }));
      };
      groupe('Sauvegarde', [['Exporter ou réimporter', donnees('sauvegarde')], ['Couverture des données', donnees('couverture')]]);
      groupe('Carte et sorties', [['Options du direct', options], ['Seuils du véhicule', donnees('vehicule')],
        ['Souvenirs sur la carte', donnees('souvenirs')], ['Régions et outre-mer', () => presser(n2, 'btn-regions')]]);
      groupe('Application', [['Protéger mes données (iPhone)', donnees('iphone')], ['Mentions de la carte', () => (n2.a('mentions') ? n2.go('mentions') : presser(n2, 'info-btn'))],
        ['À propos et licences', () => { apropos = true; dessiner(); }], ['Mesures d\'écran', () => n2.go('mesures')],
        ['Revenir à l\'ancienne interface', () => { const r = switchUi('ancienne', busyReason); if (!r.ok) showToast(String(r.error), { ms: 6000 }); }]]);
      const fin = ligne({ titre: 'Tout supprimer…', ouvrir: donnees('suppression') });
      fin.classList.add('n2-danger');
      h.append(fin);
    }
    hote.replaceChildren(h);
    n2.mesurer();
  }

  return {
    id: 'reglages', titre: 'Réglages', retour: 'carnet', hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: [], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) { hote = el; apropos = false; dessiner(); },
    actualiser() {},
    demonter() { hote = null; dep.rendre(); },
  };
}
