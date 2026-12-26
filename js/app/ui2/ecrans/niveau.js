// @ts-check
/**
 * ui2/ecrans/niveau.js — « Niveau et records » : résumé, puis un détail à la fois (XP et records, temps forts, villes, bonus). Le calcul
 * et les contenus viennent de progress-ui.js (présentateur et `remplir`). Remplace #profile-panel.
 */
import { creer, etat } from '../ecran.js';
import { bouton, ligne } from './commun.js';
import { fmtInt } from '../../format.js';

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id));

const DETAILS = /** @type {Record<string,string>} */ ({ niveau: 'XP et records', temps: 'Temps forts', villes: 'Communes maîtrisées', bonus: 'Bonus actifs' });

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {import('../../progress-ui.js').ResumeProfil|null} */ let resume = null;
  /** Détail affiché (clé de DETAILS), ou ''. */ let vue = '';

  /** @type {import('../../progress-ui.js').PresentateurProfil} */
  const presentateur = {
    // Un détail ouvert est tenu à jour par progress-ui lui-même : on ne remplace pas son hôte.
    profil(r) { resume = r; if (!vue) dessiner(); },
  };

  /** Nom d'un département d'après la hiérarchie des zones. @param {string} code */
  const departement = (code) => {
    for (const n of app.zones?.tree?.nodes.values() || []) if (n.kind === 'dept' && n.code === code) return n.name;
    return null;
  };

  /** @param {string} nom */
  function detail(nom) {
    if (!hote) return;
    vue = nom;
    n2.entete({ titre: DETAILS[nom], retour: { libelle: 'Niveau', aller: () => { vue = ''; app.progress.remplir(nom, null); dessiner(); } } });
    const h = creer('div', { classe: 'n2-detail' });
    hote.replaceChildren(h);
    const r = app.progress.remplir(nom, h);
    if (!r.ok) etat(h, 'erreur', undefined, () => detail(nom));
    const c = $('n2-ecran-corps');
    if (c) c.scrollTop = 0;
    n2.mesurer();
  }

  function dessiner() {
    if (!hote) return;
    n2.entete({ titre: 'Niveau et records', retour: { libelle: 'Carnet', aller: () => n2.go('carnet', {}, { racine: true }) } });
    const h = creer('div', { classe: 'n2-niveau' });
    const r = resume;
    if (r?.statut) h.append(creer('p', { classe: r.erreur ? 'n2-message err' : 'n2-sous', texte: r.statut }));
    if (r?.vide) h.append(creer('p', { classe: 'n2-sous', texte: r.vide }));
    if (r?.niveau) {
      const lv = r.niveau;
      h.append(creer('p', { classe: 'n2-grand', texte: `Niveau ${lv.niveau}` }));
      const barre = creer('span', { classe: 'n2-barre' }), i = creer('i');
      i.style.width = (lv.progres * 100).toFixed(1) + '%';
      barre.append(i);
      h.append(barre, creer('p', { classe: 'n2-sous', texte: lv.max || lv.prochainXp === null ? `${fmtInt(lv.xp)} XP : niveau maximal atteint.`
        : `${fmtInt(lv.xp)} XP · niveau ${lv.niveau + 1} à ${fmtInt(lv.prochainXp)} XP` }));
      if (r.titre) h.append(creer('p', { classe: 'n2-fort', texte: r.titre }));
      h.append(ligne({ titre: DETAILS.niveau, sous: 'D\'où vient ton XP, prochains niveaux', ouvrir: () => detail('niveau') }));
      if (r.tempsForts) h.append(ligne({ titre: DETAILS.temps, sous: r.tempsForts.dernier, valeur: fmtInt(r.tempsForts.nombre), ouvrir: () => detail('temps') }));
      if (r.villes) h.append(ligne({ titre: DETAILS.villes, valeur: r.villes.total === null ? fmtInt(r.villes.maitrisees) : `${fmtInt(r.villes.maitrisees)} / ${fmtInt(r.villes.total)}`, ouvrir: () => detail('villes') }));
      h.append(ligne({ titre: DETAILS.bonus, sous: 'Titre, série, vue d\'explorateur, repérage', ouvrir: () => detail('bonus') }));
      h.append(ligne({ titre: 'Lieux découverts', valeur: fmtInt(r.lieux), ouvrir: () => n2.go('lieux') }));
      if (r.souvenirs && app.souvenirsUi) h.append(ligne({ titre: 'Souvenirs', sous: r.souvenirs.replace(/^Souvenirs : /, ''), ouvrir: () => n2.go('souvenirs') }));
      if (r.rejouer) {
        const actions = creer('div', { classe: 'n2-actions' });
        actions.append(bouton('n2-btn n2-plein', 'Rejouer ma progression', r.rejouer));
        h.append(actions);
      }
    }
    hote.replaceChildren(h);
    n2.mesurer();
  }

  return {
    id: 'niveau', titre: 'Niveau et records', retour: 'carnet', hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: ['profile-panel'], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) {
      if (!app.progress) return { ok: false, error: 'progression indisponible', data: null };
      hote = el;
      vue = '';
      app.progress.nomDepartement(departement);
      app.progress.presenter(presentateur);
      if ($('profile-panel').hidden) app.progress.open();
      dessiner();
      return undefined;
    },
    actualiser() {},
    demonter() {
      if (!hote) return;
      hote = null;
      if (vue) app.progress.remplir(vue, null);
      vue = '';
      app.progress.presenter(null);
    },
  };
}
