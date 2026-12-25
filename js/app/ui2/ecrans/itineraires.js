// @ts-check
/**
 * ui2/ecrans/itineraires.js — liste des itinéraires (maquette 9) : ceux de la zone affichée d'abord, puis « Ailleurs » ; commencés
 * d'abord dans chaque partie. La carte ne dessine que ceux de la zone. Avant le téléchargement, sa taille et un seul bouton. Les tracés
 * ne sont sur la carte que tant que l'écran est affiché.
 */
import { creer, etat } from '../ecran.js';
import { agir, ligne, majuscule, onglets, pastille } from './commun.js';
import { fermerZones, modeTraces } from './l4.js';
import { bandeau, copieLocale, famille, pct, surveiller } from './itineraires-etat.js';
import { routeKm, routeRows } from '../../routes-view.js';
import { routesInBounds } from '../../routes-layer.js';
import { empriseVisible } from '../centre.js';

/** Attente (ms) après la fin d'un geste ou d'un mouvement de la feuille avant de recalculer la zone. */
const POSE = 250;

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {(()=>void)|null} */ let arret = null;
  const copie = copieLocale(app, () => { situer(); dessiner(); });
  /** identifiants des itinéraires de la zone affichée ; null : zone pas (encore) connue */
  /** @type {string[]|null} */ let zone = null;
  /** dernier rectangle mesuré, gardé quand la feuille couvre la carte */
  /** @type {number[]|null} */ let boite = null;
  /** @type {any} */ let attente = 0;
  /** @type {(()=>void)|null} */ let lacher = null;
  /** @type {(()=>void)|null} */ let suivi = null;

  /** Recalcule la zone et le filtre de la carte. Feuille en plein écran : la dernière zone vue est gardée. @returns {boolean} changée */
  function situer() {
    const avant = String(zone);
    boite = empriseVisible(app.map) ?? boite;
    if (!copie.data) return false;
    // Rectangle inconnu ou calcul en échec : tout montrer plutôt que rien.
    const r = boite ? routesInBounds(copie.data, boite) : null;
    zone = r?.ok ? r.data : null;
    agir('tracés de la zone', () => app.routesLayer?.only?.(zone));
    return String(zone) !== avant;
  }

  /** Après le geste (jamais pendant, pour ne pas saccader) : nouvelle zone, liste redessinée seulement si elle change. */
  function plusTard() {
    clearTimeout(attente);
    attente = setTimeout(() => agir('zone des itinéraires', () => { if (hote && situer()) dessiner(); }), POSE);
  }

  /** Suit la carte et la hauteur de la feuille. @returns {()=>void} arrêt */
  function observer() {
    /** @type {MutationObserver|null} */ let feuille = null;
    try {
      app.map.on?.('moveend', plusTard);
      const el = document.getElementById('n2-ecran');
      if (el && typeof MutationObserver === 'function') {
        feuille = new MutationObserver(plusTard);
        feuille.observe(el, { attributes: true, attributeFilter: ['hidden', 'style'] });
      }
    } catch (e) { console.error('ui2/itineraires | suivi de la zone impossible', e); }
    return () => {
      clearTimeout(attente);
      feuille?.disconnect();
      agir('fin du suivi de la zone', () => app.map.off?.('moveend', plusTard));
    };
  }

  /** @param {HTMLElement} h @param {any} rang */
  function rangee(h, { route, res }) {
    const n = route.portions.length, ratio = res ? res.ratio : 0;
    h.append(pastille(app, route.id, ligne({ titre: route.name, valeur: `${pct(ratio)} %`, part: ratio, ouvrir: () => n2.go('itineraire', { id: route.id }),
      sous: `${route.ref} · ${majuscule(famille(route.families))} · ${routeKm(route.lenM)} · ${res ? res.portionsDone : 0} / ${n} portion${n > 1 ? 's' : ''}${res?.done ? ' · terminé' : ''}` })));
  }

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
      if (!zone) for (const r of rangs) rangee(h, r);
      else {
        const ici = new Set(zone), ailleurs = rangs.filter((/** @type {any} */ r) => !ici.has(r.route.id));
        h.append(creer('h3', { texte: 'Dans cette zone' }));
        if (ailleurs.length === rangs.length) h.append(creer('p', { classe: 'n2-sous', texte: 'Aucun itinéraire ici. Déplace la carte, ou choisis-en un ci-dessous.' }));
        for (const r of rangs) if (ici.has(r.route.id)) rangee(h, r);
        if (ailleurs.length) h.append(creer('h3', { texte: 'Ailleurs' }));
        for (const r of ailleurs) rangee(h, r);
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
      zone = boite = null;
      // Rien n'est dessiné avant de connaître la zone, pour ne pas montrer tous les tracés un instant.
      if (typeof app.map?.unproject === 'function') agir('tracés en attente de la zone', () => app.routesLayer?.only?.([]));
      agir('tracés des itinéraires', () => app.routesLayer?.show({ routeId: null }));
      dessiner();
      arret = surveiller(app, dessiner);
      lacher = observer();
      suivi = app.recompenses?.abonner?.(() => agir('pastilles des itinéraires', dessiner)) ?? null;
      plusTard(); // la feuille n'est en place qu'après le montage
    },
    actualiser() { dessiner(); },
    demonter() {
      arret?.(); arret = null;
      lacher?.(); lacher = null;
      suivi?.(); suivi = null;
      modeTraces(app, false);
      hote = null;
      agir('retrait des tracés', () => app.routesLayer?.hide());
    },
  };
}
