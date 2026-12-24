// @ts-check
/**
 * ui2/ecrans/regions.js — « Régions » : espace, métropole, outre-mer et frontières, téléchargement, progression, confirmation,
 * allégement, suppression, rechargement. État, réseau et garde-fous restent dans regions-ui.js (présentateur) : cet écran ne fait
 * que dessiner et rappeler ses actions sur un toucher. Remplace #regions-panel.
 */
import { creer } from '../ecran.js';
import { agir, bouton } from './commun.js';
import { PRIVACY_TEXT, fmtSize } from '../../regions-ui.js';

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id));
const ONGLETS = [['metropole', 'Métropole'], ['outre-mer', 'Outre-mer'], ['frontieres', 'Frontières']];

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** Zones redessinées séparément : une progression ne reconstruit pas la liste. @type {Record<string,HTMLElement>|null} */
  let z = null;
  /** Dernières vues reçues de regions-ui.js. */
  /** @type {import('../../regions-ui.js').ListeRegions|null} */ let liste = null;
  /** @type {{cartes:string, stockage:string}|null|undefined} */ let jauge;
  /** @type {{texte:string, valeur:number, max:number, annuler:()=>void}|null} */ let avance = null;
  /** @type {{texte:string, ok:string, confirmer:()=>void, annuler:()=>void}|null} */ let question = null;
  let message = { texte: '', erreur: false };
  /** Régions dépliées. @type {Set<string>} */ const ouvertes = new Set();

  /** @type {import('../../regions-ui.js').PresentateurRegions} */
  const presentateur = {
    liste(l) { liste = l; dessinerListe(); },
    jauge(j) { jauge = j; dessinerTete(); },
    progression(p) { avance = p; dessinerBas(); },
    confirmation(c) { question = c; dessinerBas(); },
    message(texte, erreur) { message = { texte, erreur }; dessinerBas(); },
  };

  /** Espace disque. */
  function dessinerTete() {
    if (!z) return;
    const h = [];
    if (jauge) h.push(creer('p', { classe: 'n2-sous', texte: jauge.cartes }), creer('p', { classe: 'n2-sous', texte: jauge.stockage }));
    else h.push(creer('p', { classe: 'n2-sous', texte: jauge === null ? 'Espace disque : estimation indisponible.' : 'Calcul de l\'espace…' }));
    z.tete.replaceChildren(...h);
    n2.mesurer();
  }

  /** Une région : nom et poids (se déplie), son bouton, puis le détail. @param {import('../../regions-ui.js').LigneRegion} r */
  function region(r) {
    const v = r.vue, ouverte = ouvertes.has(v.id);
    const bloc = creer('div', { classe: 'n2-region' });
    const tete = creer('div', { classe: 'n2-region-tete' });
    const nom = bouton('n2-rang', '', () => { if (ouverte) ouvertes.delete(v.id); else ouvertes.add(v.id); dessinerListe(); });
    nom.setAttribute('aria-expanded', String(ouverte));
    nom.dataset.region = v.id;
    const t = creer('span', { classe: 'n2-rang-t' });
    t.append(creer('b', { texte: v.name }), creer('small', { texte: r.resume }));
    nom.append(t, creer('span', { classe: 'n2-rang-c', texte: ouverte ? '⌃' : '⌄' }));
    tete.append(nom);
    if (r.action === '✓') {
      const ok = creer('span', { classe: 'n2-installee', texte: '✓' });
      ok.setAttribute('role', 'img');
      ok.setAttribute('aria-label', `${v.name} : installée`);
      tete.append(ok);
    } else if (r.action) {
      // Le toucher est le seul déclencheur d'un téléchargement ; « agir » est nul quand l'ancien bouton était désactivé.
      const b = /** @type {HTMLButtonElement} */ (bouton('n2-btn n2-action-region', r.action, () => r.agir?.()));
      b.disabled = !r.agir;
      b.setAttribute('aria-label', `${r.action} ${v.name}, ${fmtSize(v.toFetch)}`);
      tete.append(b);
    }
    bloc.append(tete);
    if (r.voir) {
      const voir = bouton('n2-lien n2-voir', 'Voir sur la carte', r.voir);
      voir.setAttribute('aria-label', `Voir ${v.name} sur la carte`);
      bloc.append(voir);
    }
    if (ouverte) {
      const d = creer('div', { classe: 'n2-region-detail' });
      for (const p of v.pieces) d.append(creer('p', { classe: 'n2-sous', texte: p.line }));
      if (v.state === 'planned') d.append(creer('p', { classe: 'n2-sous', texte: 'Pas encore construite : rien à télécharger pour l\'instant.' }));
      const liens = creer('div', { classe: 'n2-liens' });
      if (r.alleger) liens.append(bouton('n2-lien', 'Alléger', r.alleger));
      if (r.supprimer) liens.append(bouton('n2-lien n2-danger-lien', 'Supprimer', r.supprimer));
      d.append(liens);
      bloc.append(d);
    }
    return bloc;
  }

  function dessinerListe() {
    if (!z || !liste) return;
    const l = liste;
    const onglets = creer('div', { classe: 'n2-onglets n2-onglets-regions' });
    onglets.setAttribute('role', 'tablist');
    for (const [id, titre] of ONGLETS) {
      if (id === 'frontieres' && !l.frontieres) continue;
      const b = bouton('n2-onglet', titre, () => app.regionsUi.groupe(id));
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(id === l.groupe));
      b.dataset.groupe = id;
      onglets.append(b);
    }
    const h = [onglets];
    if (l.groupe === 'frontieres') h.push(creer('p', { classe: 'n2-sous', texte: $('reg-front-note')?.textContent || '' }));
    if (l.recharger) {
      const boite = creer('div', { classe: 'n2-recharger' });
      boite.setAttribute('role', 'status');
      boite.append(creer('p', { texte: 'Relance Méridien pour activer ce changement de régions.' }), bouton('n2-btn n2-plein', 'Recharger', l.recharger));
      h.push(boite);
    }
    if (l.vide) h.push(creer('p', { classe: 'n2-sous', texte: l.vide }));
    for (const r of l.regions) h.push(region(r));
    z.liste.replaceChildren(...h);
    n2.mesurer();
  }

  /** Bas collé : message, confirmation, progression. Toujours à l'écran, où qu'on soit dans la liste. */
  function dessinerBas() {
    if (!z) return;
    const h = [];
    if (message.texte) {
      const p = creer('p', { classe: message.erreur ? 'n2-message err' : 'n2-message', texte: message.texte });
      p.setAttribute('role', message.erreur ? 'alert' : 'status');
      h.push(p);
    }
    if (question) {
      const q = question;
      const boite = creer('div', { classe: 'n2-question' });
      boite.setAttribute('role', 'alertdialog');
      const actions = creer('div', { classe: 'n2-liens' });
      // Une suppression est rouge et au contour ; les autres confirmations sont le bouton plein.
      actions.append(bouton(q.ok === 'Supprimer' ? 'n2-btn n2-danger-btn' : 'n2-btn n2-plein', q.ok, q.confirmer), bouton('n2-lien', 'Plus tard', q.annuler));
      boite.append(creer('p', { texte: q.texte }), actions);
      h.push(boite);
    } else if (avance) {
      const a = avance;
      const boite = creer('div', { classe: 'n2-avance' });
      const barre = /** @type {HTMLProgressElement} */ (creer('progress'));
      barre.max = a.max; barre.value = a.valeur;
      barre.setAttribute('aria-label', 'Avancement du téléchargement');
      const ligne = creer('p', { classe: 'n2-sous', texte: a.texte });
      ligne.setAttribute('role', 'status');
      boite.append(ligne, barre, bouton('n2-lien n2-danger-lien', 'Annuler', a.annuler));
      h.push(boite);
    }
    z.bas.replaceChildren(...h);
    n2.mesurer();
  }

  return {
    id: 'regions', titre: 'Régions', retour: 'chercher', hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: ['regions-panel'], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) {
      if (!app.regionsUi) return { ok: false, error: 'écran des régions indisponible', data: null };
      z = { tete: creer('div'), liste: creer('div'), bas: creer('div', { classe: 'n2-regions-bas n2-actions' }) };
      const prive = creer('details', { classe: 'n2-prive' });
      prive.append(creer('summary', { texte: 'Confidentialité' }), creer('p', { classe: 'n2-sous', texte: PRIVACY_TEXT }));
      const h = creer('div', { classe: 'n2-regions' });
      // Le rappel « écran d'accueil » (long) passe sous la liste : elle commence plus haut sur petit écran.
      h.append(z.tete, z.liste);
      const rappel = $('reg-home');
      const aRappeler = creer('p', { classe: 'n2-sous', texte: rappel?.textContent || '' });
      h.append(aRappeler, prive, z.bas);
      el.append(h);
      liste = null; jauge = undefined; avance = null; question = null;
      // Message déjà posé avant le branchement (le présentateur ne le redonne pas).
      const msg = $('reg-msg');
      message = msg && !msg.hidden ? { texte: msg.textContent || '', erreur: msg.className === 'err' } : { texte: '', erreur: false };
      const r = app.regionsUi.presenter(presentateur);
      if (!r.ok) return r;
      if ($('regions-panel').hidden) void app.regionsUi.open();
      aRappeler.hidden = !rappel || rappel.hidden; // posé par regions-ui.js à l'ouverture (hors appli installée)
      dessinerTete();
      dessinerBas();
      return undefined;
    },
    actualiser() {},
    demonter() {
      if (!z) return;
      z = null;
      app.regionsUi.presenter(null);
      // Quitter l'écran (retour compris) le ferme comme avant : un téléchargement en cours est annulé, jamais poursuivi en cachette.
      agir('fermeture des régions', () => { app.regionsUi.close(); });
    },
  };
}
