// @ts-check
/** ui2/ecrans/l4.js — pièces partagées des écrans ski et itinéraires (lot L4) : cadrage, barre, suivi de l'état, fermeture de Zones. */
import { creer } from '../ecran.js';
import { agir } from './commun.js';

/** Période (ms) de relecture de l'état d'un contrôleur tant qu'un écran est affiché. */
const PERIODE = 700;

/**
 * Cadre la carte sur une emprise, au-dessus de la feuille.
 * @param {any} app @param {number[]} ext [minLon, minLat, maxLon, maxLat]
 */
export function cadrer(app, ext) {
  try {
    const feuille = document.getElementById('n2-ecran')?.getBoundingClientRect();
    const bas = feuille ? Math.max(0, window.innerHeight - feuille.top) : 0;
    app.map.fitBounds([[ext[0], ext[1]], [ext[2], ext[3]]], { padding: { top: 80, bottom: Math.min(bas + 16, Math.round(window.innerHeight * 0.65)), left: 24, right: 24 }, maxZoom: 15, duration: 600 });
  } catch (e) { console.error('ui2/l4 | recadrage impossible', e); }
}

/** Barre de progression prune. @param {number} part 0..1 */
export function barre(part) {
  const b = creer('span', { classe: 'n2-barre' }), i = creer('i');
  i.style.width = Math.max(part > 0 ? 1 : 0, Math.min(100, part * 100)).toFixed(1) + '%';
  b.append(i);
  return b;
}

/**
 * Relit l'état d'un contrôleur et redessine seulement quand il a changé.
 * @param {()=>any[]} lire valeurs qui, comparées une à une, disent qu'il faut redessiner @param {()=>void} dessiner
 * @returns {()=>void} arrêt
 */
export function suivre(lire, dessiner) {
  const sig = () => { try { return lire(); } catch (e) { console.error('ui2/l4 | état illisible', e); return []; } };
  let avant = sig();
  const t = setInterval(() => agir('mise à jour', () => {
    const neuf = sig();
    if (neuf.length === avant.length && neuf.every((v, i) => v === avant[i])) return;
    avant = neuf;
    dessiner();
  }), PERIODE);
  return () => clearInterval(t);
}

/**
 * Carte des tracés : même aspect que sous l'ancienne vue « Zones » (brouillard selon son réglage, contours), sinon les pistes et
 * itinéraires pas encore faits restent cachés. `false` rend la carte normale.
 * @param {any} app @param {boolean} on
 */
export function modeTraces(app, on) {
  // La vue « Zones » ouverte entre-temps (pastille) garde son propre aspect : on ne le lui retire pas.
  agir('mode des tracés', () => { if (on || !app.zonesView?.isOpen()) app.zonesView?.modeCarte(on); });
}

/** La recherche de la vue « Zones » et ses tracés ne doivent pas rester sous l'écran neuf. @param {any} app */
export function fermerZones(app) {
  agir('fermeture de la vue Zones', () => { app.zonesView?.deselectionner(); if (app.zonesView?.isOpen()) app.zonesView.close(); });
}
