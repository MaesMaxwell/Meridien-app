// @ts-check
/**
 * ui2/ecrans/lieu.js — fiche d'un lieu (maquette 15). Touché sur la carte : reflet de l'ancienne feuille #poi-sheet, remplie par
 * poi-ui.js, qui tient la règle du secret (non découvert : jamais le nom ni le type). Depuis la liste : lieux découverts seulement.
 */
import { creer, etat } from '../ecran.js';
import { agir, bouton, majuscule } from './commun.js';
import { CAT_LABELS, fmtDay, fmtKm, poiDesc } from '../../format.js';
import { fmtClock } from '../../poi-ui.js';

/** @param {string} id */
const lire = (id) => document.getElementById(id)?.textContent || '';

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {any} */ let observateur = null;
  let tour = 0;
  /** Id du lieu choisi dans une liste ; null : reflet de la feuille de la carte. @type {string|null} */ let choisi = null;
  let entier = false;

  /** @param {string} nom @param {string} sous @param {string} quand @param {string} description */
  function fiche(nom, sous, quand, description) {
    if (!hote) return;
    n2.entete({ titre: nom });
    const h = creer('div');
    h.append(creer('p', { classe: 'n2-sous', texte: sous }), creer('p', { classe: 'n2-fort', texte: quand }));
    if (description) {
      const d = creer('p', { classe: 'n2-desc' + (entier ? '' : ' n2-replie'), texte: description });
      h.append(d);
      if (description.length > 140) h.append(bouton('n2-lien', entier ? 'Réduire' : 'Lire la suite', () => { entier = !entier; fiche(nom, sous, quand, description); }));
    }
    hote.replaceChildren(h);
    n2.mesurer();
  }

  /** Reflet de la feuille de la carte : relu à chaque changement (la date arrive après coup). */
  function reflet() {
    const d = document.getElementById('ps-desc');
    fiche(lire('ps-name') || 'Lieu', lire('ps-sub'), lire('ps-state'), d && !d.hidden ? d.textContent || '' : '');
  }

  /** @param {string} id */
  function depuisListe(id) {
    const model = app.zones, ps = model?.getPoi();
    if (!ps?.ok || !hote) {
      console.error('ui2/lieu | lieux découverts illisibles | id=%s | %s', id, ps?.error ?? 'zones non chargées');
      if (hote) etat(hote, 'erreur', 'Lieux indisponibles.');
      return;
    }
    const p = ps.data.discovered.has(id) ? model.pois.find((/** @type {any} */ x) => x.id === id) : null;
    if (!p) { fiche('Lieu à découvrir', '', 'Ce lieu n\'est pas encore découvert.', ''); return; }
    const sous = [majuscule(CAT_LABELS[p.cat] || 'lieu'), model.zones[p.zone]?.name].filter(Boolean).join(' · ');
    const description = poiDesc(p) || '';
    fiche(p.name, sous, 'Découvert. Recherche de la date…', description);
    const mien = tour;
    const fin = (/** @type {any} */ info) => {
      if (mien !== tour) return;
      const clock = info ? fmtClock(info.startTime) : '';
      fiche(p.name, sous, !info ? 'Découvert (date inconnue).' : `Découvert le ${fmtDay(info.date)}`
        + (clock || info.km !== null ? ` par la sortie${clock ? ' de ' + clock : ''}${info.km !== null ? ' (' + fmtKm(info.km * 1000) + ')' : ''}` : '') + '.', description);
    };
    void Promise.resolve(app.progressService?.poiDiscoveries?.()).then((r) => fin(r?.ok ? r.data?.get(id) : null),
      (e) => { console.error('ui2/lieu | date de découverte indisponible | id=%s', id, e); fin(null); });
  }

  /** Ferme la feuille de la carte, si c'est elle qu'on reflète. */
  function fermerFeuille() {
    const s = document.getElementById('poi-sheet');
    if (s && !s.hidden) document.getElementById('ps-close')?.click();
  }

  return {
    id: 'lieu', titre: 'Lieu', retour: null, hauteur: /** @type {const} */ ('contenu'), pret: true, remplace: ['poi-sheet'], panneaux: ['zones-panel'],
    /** @param {HTMLElement} h @param {any} [p] */
    monter(h, p) {
      tour++;
      hote = h;
      entier = false;
      choisi = p?.id ?? null;
      if (choisi) { depuisListe(choisi); return; }
      const s = document.getElementById('poi-sheet');
      if (s && typeof MutationObserver === 'function') {
        observateur = new MutationObserver(() => agir('lieu', reflet));
        observateur.observe(s, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
      }
      reflet();
    },
    actualiser() { if (!choisi) reflet(); },
    demonter() { tour++; observateur?.disconnect(); observateur = null; hote = null; agir('fermeture du lieu', fermerFeuille); },
  };
}
