// @ts-check
/**
 * ui2/ecrans/itineraires.js — liste des itinéraires (maquette 9) : commencés d'abord. Avant le téléchargement, sa taille et un seul
 * bouton. Les tracés ne sont sur la carte que tant que l'écran est affiché.
 */
import { creer, etat } from '../ecran.js';
import { agir, ligne, majuscule, onglets } from './commun.js';
import { fermerZones, modeTraces } from './l4.js';
import { bandeau, copieLocale, famille, pct, surveiller } from './itineraires-etat.js';
import { routeKm, routeRows } from '../../routes-view.js';

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {(()=>void)|null} */ let arret = null;
  const copie = copieLocale(app, () => dessiner());

  function dessiner() {
    if (!hote) return;
    n2.entete({ retour: { libelle: 'Chercher', aller: () => n2.go('chercher', {}, { racine: true }) } });
    const s = app.routes?.get();
    if (!s || s.status === 'off') { etat(hote, 'vide', 'Aucun itinéraire publié pour l\'instant.'); return; }
    copie.lire();
    const h = creer('div', { classe: 'n2-l4' });
    h.append(onglets(app, n2, 'itineraires'));
    bandeau(app, h, copie);
    if (copie.data && s.sha256) {
      const rangs = routeRows(copie.data, s.result);
      const commences = rangs.filter((/** @type {any} */ r) => r.started).length;
      h.append(creer('p', { classe: 'n2-sous', texte: `${rangs.length} itinéraire${rangs.length > 1 ? 's' : ''} · ${commences} commencé${commences > 1 ? 's' : ''}` }));
      for (const { route, res } of rangs) {
        const n = route.portions.length, ratio = res ? res.ratio : 0;
        h.append(ligne({ titre: route.name, valeur: `${pct(ratio)} %`, part: ratio, ouvrir: () => n2.go('itineraire', { id: route.id }),
          sous: `${route.ref} · ${majuscule(famille(route.families))} · ${routeKm(route.lenM)} · ${res ? res.portionsDone : 0} / ${n} portion${n > 1 ? 's' : ''}${res?.done ? ' · terminé' : ''}` }));
      }
      h.append(creer('p', { classe: 'n2-sous', texte: 'Commencés d\'abord. Téléchargés une fois, ils marchent hors ligne.' }));
    }
    hote.replaceChildren(h);
    n2.mesurer();
  }

  return {
    id: 'itineraires', titre: 'Itinéraires', retour: null, hauteur: /** @type {const} */ ('moitie'), pret: true, remplace: [], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) {
      hote = el;
      fermerZones(app);
      modeTraces(app, true);
      agir('tracés des itinéraires', () => app.routesLayer?.show({ routeId: null }));
      dessiner();
      arret = surveiller(app, dessiner);
    },
    actualiser() { dessiner(); },
    demonter() {
      arret?.(); arret = null;
      modeTraces(app, false);
      hote = null;
      agir('retrait des tracés', () => app.routesLayer?.hide());
    },
  };
}
