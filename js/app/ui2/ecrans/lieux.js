// @ts-check
/** ui2/ecrans/lieux.js — les lieux DÉCOUVERTS, par nom. Un lieu non découvert n'y entre jamais. */
import { creer, etat } from '../ecran.js';
import { agir, bouton, ligne, majuscule, onglets, relancerZones } from './commun.js';
import { CAT_LABELS } from '../../format.js';

/** Lignes ajoutées à chaque « Voir plus ». */
const PAS = 40;

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {ReturnType<typeof setTimeout>|null} */ let minuteur = null;
  let montres = PAS;

  function dessiner() {
    if (!hote) return;
    const h = creer('div');
    h.append(onglets(app, n2, 'lieux'));
    const model = app.zones, ps = model?.getPoi();
    if (!ps?.ok) {
      if (ps) console.error('ui2/lieux | lieux découverts illisibles | %s', ps.error);
      const b = creer('div');
      if (app.zonesError || (ps && !ps.ok)) etat(b, 'erreur', String(app.zonesError || ps.error), () => relancerZones(app, 'lieux', dessiner));
      else { etat(b, 'chargement'); minuteur = setTimeout(() => agir('lieux', dessiner), 600); }
      h.append(b);
    } else {
      const vus = model.pois.filter((/** @type {any} */ p) => ps.data.discovered.has(p.id))
        .sort((/** @type {any} */ a, /** @type {any} */ b) => String(a.name).localeCompare(String(b.name), 'fr'));
      h.append(creer('p', { classe: 'n2-kicker', texte: `Lieux découverts · ${vus.length}` }));
      if (!vus.length) h.append(creer('p', { classe: 'n2-sous', texte: 'Aucun lieu découvert pour l\'instant : ils apparaissent quand tu passes à côté.' }));
      for (const p of vus.slice(0, montres)) {
        h.append(ligne({ titre: p.name, sous: [majuscule(CAT_LABELS[p.cat] || 'lieu'), model.zones[p.zone]?.name].filter(Boolean).join(' · '), ouvrir: () => n2.go('lieu', { id: p.id }) }));
      }
      if (vus.length > montres) h.append(bouton('n2-lien', 'Voir plus', () => { montres += PAS; dessiner(); }));
    }
    hote.replaceChildren(h);
    n2.mesurer();
  }

  return {
    id: 'lieux', titre: 'Lieux', retour: 'chercher', hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: [], panneaux: ['zones-panel'],
    /** @param {HTMLElement} h */
    monter(h) { hote = h; montres = PAS; dessiner(); },
    actualiser() {},
    demonter() { if (minuteur) clearTimeout(minuteur); minuteur = null; hote = null; },
  };
}
