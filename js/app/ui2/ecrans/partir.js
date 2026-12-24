// @ts-check
/**
 * ui2/ecrans/partir.js — « Partir » (maquette 11) : trois choix de départ, « Démarrer », options sur leur vue, sortie interrompue.
 * Démarrer, Réessayer, les choix de reprise, la liste des itinéraires et les options sont les commandes de l'ancien panneau, déplacées ;
 * live-ui.js reste seul à les piloter.
 */
import { creer } from '../ecran.js';
import { agir, bouton } from './commun.js';
import { cadrerDestination, choisirItineraire, deplaceur, ecart, memoire, montrerTrace, observerDirect, prochaine, repere, reprendre, retenir, suivre } from '../destination.js';

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id));

/** Hauteur d'un écran de sortie : pleine sur un écran court, où « contenu » couperait les choix. */
const court = () => typeof window !== 'undefined' && window.innerHeight < 600;

/**
 * Vue « Options » : écran, suivi, annonces, sons, boussole, économie ; en sortie, l'itinéraire aussi.
 * @param {HTMLElement} h @param {{prendre:(n:any)=>any}} dep @param {boolean} avecItineraire
 */
export function vueOptions(h, dep, avecItineraire) {
  const bloc = creer('div', { classe: 'n2-options' });
  const ajouter = (/** @type {any} */ n) => { const x = dep.prendre(n); if (x) bloc.append(x); };
  if (avecItineraire) ajouter($('live-route-box'));
  for (const id of ['live-wake', 'live-follow']) ajouter($(id)?.closest('label'));
  ajouter($('live-wake-state'));
  ajouter($('live-announce')?.closest('.field-row'));
  for (const id of ['live-vibrate', 'live-sound', 'live-compass-on', 'live-economy']) ajouter($(id)?.closest('label'));
  ajouter(document.querySelector('#live-panel > p.note'));
  h.append(bloc);
}

/** Choix de départ : puce ronde, titre et précision. @param {string} titre @param {string} sous @param {boolean} coche @param {()=>void} run */
function choix(titre, sous, coche, run) {
  const b = bouton('n2-choix', '', run);
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-checked', String(coche));
  const t = creer('span', { classe: 'n2-rang-t' });
  t.append(creer('b', { texte: titre }));
  if (sous) t.append(creer('small', { texte: sous }));
  b.append(t);
  return b;
}

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  const dep = deplaceur();
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {(()=>void)|null} */ let arret = null;
  let options = false, liste = false;

  /** @returns {{lat:number, lon:number, nom:string}|null} */
  const destination = () => memoire(app).dest || prochaine(app);

  const signature = () => [app.liveUi?.state(), $('live-resume')?.hidden, $('live-retry')?.hidden, $('live-start')?.disabled,
    $('live-route-box')?.hidden, $('live-route-get')?.hidden, $('live-route')?.disabled, $('live-route')?.length, $('live-route')?.value, $('live-msg')?.classList.contains('err')];

  /** La sortie démarre (ou tournait déjà) : son écran prend la place. */
  function versSortie() {
    const s = app.liveUi?.state();
    if (s !== 'recording' && s !== 'starting') return false;
    queueMicrotask(() => agir('passage à la sortie', () => { if (n2.courant() === 'partir') n2.go('sortie', {}, { racine: true }); }));
    return true;
  }

  /** Les trois choix, puis la liste des itinéraires s'ils sont le choix. @param {HTMLElement} h */
  function departs(h) {
    const m = memoire(app), select = $('live-route'), boite = $('live-route-box');
    const d = destination();
    const iti = !!boite && !boite.hidden;
    const sorte = iti && (liste || select.value || m.itineraire) ? 'itineraire' : d && !m.sans ? 'destination' : 'aucune';
    const groupe = creer('div', { classe: 'n2-departs' });
    groupe.setAttribute('role', 'radiogroup');
    groupe.setAttribute('aria-label', 'Départ');
    const autre = (/** @type {boolean} */ sans) => { m.sans = sans; m.itineraire = null; liste = false; choisirItineraire(''); dessiner(); };
    if (d) {
      const e = ecart(app, d);
      groupe.append(choix(`Vers ${d.nom}`, e ? `${e}, à vol d'oiseau` : 'Position pas encore connue', sorte === 'destination', () => { autre(false); cadrerDestination(app, d); }));
    } else groupe.append(bouton('n2-lien', 'Choisir une destination ›', () => n2.go('chercher', {})));
    if (iti) {
      const n = Math.max(0, select.length - 1);
      groupe.append(choix('Suivre un itinéraire', select.disabled ? 'À télécharger' : `${n} disponible${n > 1 ? 's' : ''}`, sorte === 'itineraire', () => { liste = true; dessiner(); }));
    }
    groupe.append(choix('Sans destination', '', sorte === 'aucune', () => autre(true)));
    h.append(groupe);
    if (sorte === 'itineraire') { const x = dep.prendre(boite); if (x) h.append(x); }
    repere(app, sorte === 'destination' ? d : null, true);
  }

  function dessiner() {
    if (!hote) return;
    dep.rendre(); // les commandes retrouvent leur place avant d'être reprises
    if (versSortie()) return;
    const h = creer('div', { classe: 'n2-direct' });
    const poser = (/** @type {HTMLElement} */ dans, /** @type {string} */ id) => { const x = dep.prendre($(id)); if (x) dans.append(x); };
    if (options) {
      n2.entete({ titre: 'Options de la sortie', retour: { libelle: 'Partir', aller: () => { options = false; dessiner(); } } });
      vueOptions(h, dep, false);
    } else {
      n2.entete({ titre: 'Partir', retour: null });
      const reprise = $('live-resume'), reprend = !!reprise && !reprise.hidden;
      const echec = $('live-retry')?.hidden === false; // sortie pas encore enregistrée : « Démarrer » est désactivé
      const erreur = !!$('live-msg')?.classList.contains('err');
      if (erreur) poser(h, 'live-msg'); // en tête : lu sans défiler
      if (reprend) poser(h, 'live-resume'); else if (!echec) departs(h); else repere(app, null);
      // L'action principale, collée au bas de la zone visible, donc toujours à l'écran.
      const actions = creer('div', { classe: 'n2-actions' });
      if (echec) poser(actions, 'live-retry'); else if (!reprend) poser(actions, 'live-start');
      h.append(actions);
      if (!erreur) poser(h, 'live-msg');
      poser(h, 'live-warn');
      h.append(bouton('n2-rang n2-vers-options', 'Options : écran, annonces, sons  ›', () => { options = true; dessiner(); }));
    }
    hote.replaceChildren(h);
    n2.mesurer();
  }

  return {
    id: 'partir', titre: 'Partir', retour: null, get hauteur() { return /** @type {'contenu'|'pleine'} */ (court() ? 'pleine' : 'contenu'); },
    pret: true, remplace: ['live-panel'], panneaux: [],
    /** @param {HTMLElement} el @param {any} [p] */
    monter(el, p) {
      if (!app.liveUi) return { ok: false, error: 'sortie en direct indisponible', data: null };
      hote = el;
      liste = false;
      options = !!p?.options; // « Options du direct » des réglages
      try {
        if (p?.destination) retenir(app, p.destination);
        // Le panneau (masqué) s'ouvre comme avant : il ferme les autres, remplit la liste et dit pourquoi le départ est impossible.
        app.liveUi.open();
        if (p?.itineraire) { liste = true; void suivre(app, String(p.itineraire)).then(dessiner).catch((e) => console.error('ui2/partir | écran non mis à jour après « Suivre » | id=%s', p.itineraire, e)); delete p.itineraire; }
        arret = observerDirect(signature, () => { reprendre(app); dessiner(); });
        $('live-route')?.addEventListener('change', surChoix);
        dessiner();
        const d = memoire(app).dest;
        if (p?.destination && d) setTimeout(() => { if (hote) cadrerDestination(app, d); }, 60); // une fois, feuille en place
      } catch (e) { dep.rendre(); throw e; }
      return undefined;
    },
    actualiser() { dessiner(); },
    demonter() {
      arret?.(); arret = null;
      $('live-route')?.removeEventListener('change', surChoix);
      hote = null;
      dep.rendre();
      if (app.liveUi?.state() === 'idle') repere(app, null); // en sortie, l'écran de la sortie reprend le repère
    },
  };

  /** Itinéraire choisi dans la liste : la précision des choix suit, et le tracé se cadre au-dessus de la feuille. */
  function surChoix() {
    if (!hote) return;
    montrerTrace(app);
    queueMicrotask(() => agir('choix d\'itinéraire', dessiner));
  }
}
