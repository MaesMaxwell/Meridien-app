// @ts-check
/**
 * ui2/ecrans/carnet.js — « Carnet » (maquette 13) : niveau, réglages, journal des sorties par mois, correction du mode sur la sortie
 * touchée, « Ajouter des sorties ». Lecture, tri, filtre et recalcul restent dans sorties-ui.js (présentateur). Remplace #sorties-panel.
 */
import { creer, etat } from '../ecran.js';
import { agir, bouton, ligne } from './commun.js';
import { suivre } from './l4.js';
import { backupAge } from '../../backup.js';
import { MONTHS_FR } from '../../format.js';

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id));

const TRIS = [['dateDesc', 'Plus récentes'], ['dateAsc', 'Plus anciennes'], ['distDesc', 'Plus longues'], ['vehDesc', 'Plus en véhicule']];
const FILTRES = [['all', 'Toutes'], ['veh', 'Véhicule ou mixte'], ['forced', 'Corrigées à la main']];
const MODES = /** @type {[string|null, string][]} */ ([[null, 'Auto'], ['humain', 'À pied / vélo'], ['vehicule', 'Véhicule']]);
const JOURS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** Dernière liste donnée par sorties-ui.js. @type {import('../../sorties-ui.js').ListeSorties|null} */ let liste = null;
  let message = { texte: '', erreur: false };
  /** Sortie dépliée. @type {string|null} */ let ouverte = null;
  let tri = false, sauvegarde = '';
  /** @type {(()=>void)|null} */ let arret = null;

  /** @type {import('../../sorties-ui.js').PresentateurSorties} */
  const presentateur = {
    liste(l) { liste = l; message = { texte: l.message, erreur: false }; dessiner(); },
    message(texte, erreur) { message = { texte, erreur }; dessiner(); },
  };

  /** Niveau (s'il est calculé) et lien « Réglages ». @param {HTMLElement} h */
  function entete(h) {
    const lv = app.progress?.getResult?.()?.level;
    const rang = creer('div', { classe: 'n2-carnet-tete' });
    if (app.progress) rang.append(ligne({ titre: lv ? `Niveau ${lv.level}` : 'Niveau et records', sous: 'Temps forts, records, communes', part: lv ? (lv.isMax ? 1 : lv.progress) : undefined, ouvrir: () => n2.go('niveau') }));
    rang.append(bouton('n2-lien', 'Réglages', () => n2.go('reglages')));
    h.append(rang);
    if (sauvegarde) h.append(bouton('n2-lien n2-sauvegarde', sauvegarde, () => n2.go('donnees', { section: 'sauvegarde' })));
  }

  /** Message de sorties-ui (chargement, liste vide, résultat d'un recalcul). @param {HTMLElement} h */
  function dire(h) {
    if (!message.texte) return;
    const p = creer('p', { classe: message.erreur ? 'n2-message err' : 'n2-message', texte: message.texte });
    p.setAttribute('role', message.erreur ? 'alert' : 'status');
    h.append(p);
  }

  /** Une sortie, et ses trois boutons de mode quand elle est dépliée. @param {HTMLElement} h @param {any} r */
  function sortie(h, r) {
    const d = r.debut ? new Date(r.debut * 1000) : null;
    const b = bouton('n2-rang n2-journal', '', () => { ouverte = ouverte === r.id ? null : r.id; dessiner(); montrerOuverte(); });
    b.setAttribute('aria-expanded', String(ouverte === r.id));
    b.dataset.id = r.id;
    const jour = creer('span', { classe: 'n2-jour' });
    jour.append(creer('span', { texte: d ? JOURS[d.getDay()] : '?' }), creer('b', { texte: d ? String(d.getDate()) : '' }));
    const t = creer('span', { classe: 'n2-rang-t' });
    t.append(creer('b', { texte: r.resume }), creer('small', { texte: `${r.source} · ${r.mode}${r.force ? ' · corrigé à la main' : ''}` }));
    b.append(jour, t, creer('span', { classe: 'n2-rang-c', texte: ouverte === r.id ? '⌃' : '›' }));
    h.append(b);
    if (ouverte !== r.id) return;
    const bloc = creer('div', { classe: 'n2-detail-sortie' });
    for (const x of [r.date, r.detection, r.fichier]) bloc.append(creer('p', { classe: 'n2-sous', texte: x }));
    const seg = creer('div', { classe: 'n2-modes' });
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Mode de la sortie');
    for (const [val, nom] of MODES) {
      const m = bouton('n2-btn' + (r.force === val ? ' n2-actif' : ''), nom, () => { void app.sortiesUi.changerMode(r.id, val); });
      m.setAttribute('aria-pressed', String(r.force === val));
      seg.append(m);
    }
    bloc.append(seg);
    dire(bloc); // le résultat du recalcul reste à côté du bouton touché
    h.append(bloc);
  }

  /** La sortie qu'on vient de déplier remonte si ses boutons sont sous « Ajouter des sorties ». */
  function montrerOuverte() {
    agir('défilement vers la sortie', () => { /** @type {any} */ (hote?.querySelector?.('.n2-detail-sortie'))?.scrollIntoView?.({ block: 'nearest' }); });
  }

  /** Vue « Trier et filtrer ». @param {HTMLElement} h */
  function vueTri(h) {
    n2.entete({ titre: 'Trier et filtrer', retour: { libelle: 'Carnet', aller: () => { tri = false; dessiner(); } } });
    for (const [titre, choix, actif, run] of /** @type {[string, string[][], string, (c:string)=>void][]} */ ([
      ['Trier', TRIS, liste?.tri || 'dateDesc', (c) => app.sortiesUi.trier(c)],
      ['Afficher', FILTRES, liste?.filtre || 'all', (c) => app.sortiesUi.filtrer(c)]])) {
      h.append(creer('p', { classe: 'n2-kicker', texte: titre }));
      for (const [cle, nom] of choix) {
        const b = bouton('n2-choix', nom, () => run(cle));
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(cle === actif));
        h.append(b);
      }
    }
    const aide = document.querySelector?.('#sorties-view details p')?.textContent;
    if (aide) h.append(creer('p', { classe: 'n2-kicker', texte: 'À quoi sert le mode d\'une sortie ?' }), creer('p', { classe: 'n2-sous', texte: aide }));
  }

  /** @param {HTMLElement} h */
  function journal(h) {
    n2.entete({ titre: 'Carnet', retour: null });
    entete(h);
    // Les deux vues à gauche, le tri à droite sur la même ligne : la liste commence plus haut.
    const outil = creer('div', { classe: 'n2-journal-outil' });
    if (app.souvenirsUi) outil.append(ongletsCarnet(n2, 'sorties'));
    if (liste) {
      const l = liste;
      const nom = (/** @type {string[][]} */ t, /** @type {string} */ cle) => t.find((x) => x[0] === cle)?.[1] || '';
      const choix = l.tri === 'dateDesc' && l.filtre === 'all' ? 'Trier' : `${nom(TRIS, l.tri)} · ${nom(FILTRES, l.filtre)}`;
      outil.append(bouton('n2-lien n2-trier', `${choix} ⌄`, () => { tri = true; dessiner(); }));
    }
    h.append(outil);
    if (liste) h.append(creer('p', { classe: 'n2-sous n2-resume', texte: liste.resume }));
    if (!ouverte || !liste?.lignes.some((r) => r.id === ouverte)) dire(h);
    let mois = '';
    const parMois = !liste || liste.tri === 'dateDesc' || liste.tri === 'dateAsc';
    for (const r of liste?.lignes || []) {
      if (parMois) {
        const d = r.debut ? new Date(r.debut * 1000) : null;
        const m = d ? `${MONTHS_FR[d.getMonth()]} ${d.getFullYear()}` : 'Date inconnue';
        if (m !== mois) { mois = m; h.append(creer('p', { classe: 'n2-kicker n2-mois', texte: m })); }
      }
      sortie(h, r);
    }
    if (liste && liste.reste > 0) h.append(bouton('n2-lien', 'Afficher la suite', () => app.sortiesUi.plus()));
    const actions = creer('div', { classe: 'n2-actions' });
    actions.append(bouton('n2-btn n2-plein n2-ajouter', 'Ajouter des sorties', () => n2.go('import')));
    h.append(actions);
  }

  function dessiner() {
    if (!hote) return;
    const h = creer('div', { classe: 'n2-carnet' });
    // Sortie en cours sur écran court : le bandeau mange la hauteur, « Ajouter des sorties » ne reste plus collé (sortie.css).
    const bandeau = $('live-bar');
    if (bandeau && !bandeau.hidden && window.innerHeight < 700) h.classList.add('n2-a-l-etroit');
    if (tri) vueTri(h); else journal(h);
    hote.replaceChildren(h);
    n2.mesurer();
  }

  /** Sauvegarde de plus de 14 jours (ou jamais notée) alors que des sorties existent : une ligne de rappel. */
  async function rappel() {
    try {
      if (!app.store || app.demo) return;
      const n = await app.store.countSorties();
      if (!n.ok) { console.error('ui2/carnet | rappel de sauvegarde | %s', n.error); return; }
      const age = backupAge();
      sauvegarde = !age.ok || !age.data.stale || !(n.data > 0) ? '' : age.data.days === null
        ? 'Aucune sauvegarde notée : sauvegarder' : `Dernière sauvegarde il y a ${age.data.days} jours : sauvegarder`;
      if (sauvegarde) dessiner();
    } catch (e) { console.error('ui2/carnet | rappel de sauvegarde impossible', e); }
  }

  return {
    id: 'carnet', titre: 'Carnet', retour: null, hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: ['sorties-panel'], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) {
      if (!app.sortiesUi) return { ok: false, error: 'liste des sorties indisponible', data: null };
      const panneau = $('sorties-panel');
      // « Mes souvenirs » (ou le placement sur la carte) a rouvert le panneau sur sa vue Souvenirs : leur écran prend la place.
      if (!panneau.hidden && app.souvenirsUi?.view() === 'souvenirs') {
        queueMicrotask(() => agir('souvenirs', () => { if (n2.courant() === 'carnet') n2.go('souvenirs', {}, { racine: true }); }));
        return undefined;
      }
      hote = el;
      tri = false;
      ouverte = null;
      app.sortiesUi.presenter(presentateur);
      if (panneau.hidden) { $('seg-sorties')?.click(); app.sortiesUi.open(); } else if (!liste) void app.sortiesUi.reload();
      dessiner();
      arret = suivre(() => [app.progress?.getResult?.()], dessiner);
      void rappel();
      return undefined;
    },
    actualiser() {},
    demonter() {
      arret?.(); arret = null;
      if (!hote) return;
      hote = null;
      app.sortiesUi.presenter(null);
    },
  };
}

/** Les deux vues du Carnet. @param {any} n2 @param {'sorties'|'souvenirs'} actif */
export function ongletsCarnet(n2, actif) {
  const barre = creer('div', { classe: 'n2-onglets n2-onglets-carnet' });
  barre.setAttribute('role', 'tablist');
  for (const [id, nom] of /** @type {const} */ ([['sorties', 'Sorties'], ['souvenirs', 'Souvenirs']])) {
    const b = bouton('n2-onglet', nom, () => {
      if (id === actif) return;
      if (id === 'souvenirs') n2.go('souvenirs'); else n2.go('carnet', {}, { racine: true });
    });
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(id === actif));
    barre.append(b);
  }
  return barre;
}
