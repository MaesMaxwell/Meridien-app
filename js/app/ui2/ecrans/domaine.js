// @ts-check
/**
 * ui2/ecrans/domaine.js — fiche d'un domaine skiable (maquette 8) : une ligne par couleur de piste (forme et mot en plus de la couleur),
 * puis pistes, remontées et médailles sur leur vue. Le nom d'une médaille n'apparaît qu'après sa validation, comme dans l'ancienne fiche.
 */
import { creer, etat } from '../ecran.js';
import { agir, bouton, ligne } from './commun.js';
import { barre, cadrer, fermerZones, modeTraces, suivre } from './l4.js';
import { fmtDay, fmtKm, fmtPct } from '../../format.js';
import { DIFF_GROUPS, groupPistes, stateLabel } from '../../domains-model.js';
import { PISTE_COLORS } from '../../map-style.js';

const COULEURS = /** @type {Record<string,string>} */ ({ green: 'Vertes', blue: 'Bleues', red: 'Rouges', black: 'Noires', other: 'Autres' });
const REMONTEES = /** @type {Record<string,string>} */ ({ cable_car: 'téléphérique', gondola: 'télécabine', mixed_lift: 'télésiège-télécabine', chair_lift: 'télésiège',
  drag_lift: 'téléski', 't-bar': 'téléski à ancre', 'j-bar': 'téléski', platter: 'téléski à assiette', funicular: 'funiculaire' });
/** Lignes ajoutées à chaque « Voir plus ». */
const PAS = 30;

/** @param {{done:number,total:number}} c */
const sur = (c) => `${c.done} / ${c.total}`;

/** Emprise des pistes et remontées d'un secteur. @param {any} data @param {any} d domaine @param {string} sid */
function empriseSecteur(data, d, sid) {
  let a = Infinity, b = Infinity, c = -Infinity, e = -Infinity;
  const grandir = (/** @type {number[][]} */ pts) => { for (const p of pts) { a = Math.min(a, p[1]); c = Math.max(c, p[1]); b = Math.min(b, p[0]); e = Math.max(e, p[0]); } };
  for (const i of d.pistes) if (data.pistes[i].sector === sid) data.pistes[i].parts.forEach(grandir);
  for (const i of d.lifts) if (data.lifts[i].sector === sid) grandir(data.lifts[i].pts);
  return Number.isFinite(a) ? [a, b, c, e] : d.ext;
}

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {(()=>void)|null} */ let arret = null;
  let id = '', tour = 0, montres = PAS;
  /** @type {string|null} */ let secteur = null;
  /** Vue : null (fiche), une couleur, 'remontees' ou 'medailles'. @type {string|null} */ let vue = null;
  /** @type {any} */ let data = null;
  let erreur = '';

  const tracer = () => agir('tracés du domaine', () => app.domainsLayer?.show({ domainId: id, sectorId: secteur }));

  /** Charge le détail puis recadre sur le domaine. */
  function charger() {
    const mien = tour;
    erreur = '';
    void Promise.resolve().then(() => app.domains.getData()).then((r) => {
      if (mien !== tour) return;
      if (!r.ok) { erreur = r.error; console.error('ui2/domaine | détail illisible | id=%s | %s', id, r.error); dessiner(); return; }
      data = r.data;
      dessiner();
      recadrer();
    }).catch((e) => {
      console.error('ui2/domaine | détail illisible | id=%s', id, e);
      if (mien === tour) { erreur = 'chargement impossible'; agir('fiche domaine', dessiner); }
    });
  }

  function recadrer() {
    const i = data?.domainById.get(id);
    if (i !== undefined) cadrer(app, secteur ? empriseSecteur(data, data.domains[i], secteur) : data.domains[i].ext);
  }

  /** Change de vue, en haut de la feuille. @param {string|null} v */
  function aller(v) {
    vue = v; montres = PAS;
    dessiner();
    if (hote?.parentElement) hote.parentElement.scrollTop = 0;
  }

  /** Titre de groupe et lignes, plafonnées. @param {HTMLElement} h @param {string} titre @param {{titre:string, sous?:string}[]} items */
  function groupe(h, titre, items) {
    if (!items.length) return;
    h.append(creer('p', { classe: 'n2-kicker', texte: `${titre} : ${items.length}` }));
    for (const it of items.slice(0, montres)) h.append(ligne(it));
    if (items.length > montres) h.append(bouton('n2-lien', 'Voir plus', () => { montres += PAS; dessiner(); }));
  }

  /** Remontées du domaine (ou du secteur), prises ou non. @param {any} res */
  function remontees(res) {
    const prises = new Map(res.touched.lifts.map((/** @type {any} */ x) => [x.id, x.at]));
    const faites = [], aFaire = [];
    for (const i of data.domains[data.domainById.get(id)].lifts) {
      const l = data.lifts[i];
      if (secteur && l.sector !== secteur) continue;
      const genre = REMONTEES[l.kind] ?? 'remontée', at = /** @type {any} */ (prises.get(l.id));
      const x = { titre: l.name || 'Remontée sans nom', sous: at?.date ? `${genre} · le ${fmtDay(at.date)}` : genre };
      (at ? faites : aFaire).push(x);
    }
    const parNom = (/** @type {{titre:string}} */ a, /** @type {{titre:string}} */ b) => a.titre.localeCompare(b.titre, 'fr');
    return { faites: faites.sort(parNom), aFaire: aFaire.sort(parNom) };
  }

  /** Médailles validées (avec leur nom) et nombre restant à découvrir. @param {any} res */
  function medailles(res) {
    const eues = new Map(res.touched.medals.map((/** @type {any} */ x) => [x.id, x]));
    const faites = [];
    let reste = 0;
    for (const i of data.domains[data.domainById.get(id)].medals) {
      const m = data.medals[i];
      if (secteur && m.sector !== secteur) continue;
      const x = /** @type {any} */ (eues.get(m.id));
      if (!x) { reste++; continue; }
      faites.push({ titre: m.name || (m.cat === 'peak' ? 'Sommet sans nom' : 'Point de vue sans nom'),
        sous: (m.cat === 'peak' ? 'sommet' : 'point de vue') + (x.via === 'remontee' ? ' · atteint à l\'arrivée d\'une remontée' : ' · sur ta trace') + (x.at?.date ? ' · le ' + fmtDay(x.at.date) : '') });
    }
    return { faites, reste };
  }

  /** Vue d'une couleur, des remontées ou des médailles. @param {HTMLElement} h @param {any} res */
  function detail(h, res) {
    const titre = vue === 'remontees' ? 'Remontées' : vue === 'medailles' ? 'Médailles' : `Pistes ${COULEURS[/** @type {string} */ (vue)].toLowerCase()}`;
    n2.entete({ titre, retour: { libelle: res.name, aller: () => aller(null) } });
    if (vue === 'remontees') {
      const r = remontees(res);
      groupe(h, 'À prendre', r.aFaire); groupe(h, 'Prises', r.faites);
    } else if (vue === 'medailles') {
      const m = medailles(res);
      groupe(h, 'Obtenues', m.faites);
      if (m.reste) h.append(creer('p', { classe: 'n2-sous', texte: `${m.reste} médaille${m.reste > 1 ? 's' : ''} à découvrir : le nom n'apparaît qu'après ton passage.` }));
    } else {
      const g = groupPistes(data, res, secteur ?? undefined).find((x) => x.group.key === vue);
      if (!g) { h.append(creer('p', { classe: 'n2-sous', texte: 'Aucune piste de cette couleur ici.' })); return; }
      groupe(h, 'À faire', g.todo.map((p) => ({ titre: p.name || 'Piste sans nom', sous: [p.cov > 0 ? `commencée ${Math.round(p.cov * 100)} %` : '', p.lenM ? fmtKm(p.lenM) : ''].filter(Boolean).join(' · ') })));
      groupe(h, 'Faites', g.done.map((p) => ({ titre: p.name || 'Piste sans nom', sous: p.date ? 'le ' + fmtDay(p.date) : '' })));
    }
  }

  /** Secteurs en ligne ; toucher filtre les listes et recadre, retoucher revient à tout le domaine. @param {HTMLElement} h @param {any} res */
  function secteurs(h, res) {
    if (!res.sectors.length) return;
    const rang = creer('div', { classe: 'n2-onglets' });
    rang.setAttribute('role', 'group');
    rang.setAttribute('aria-label', 'Secteurs du domaine');
    for (const s of res.sectors) {
      const b = bouton('n2-onglet', `${s.name} ${fmtPct(s.pct / 100)}`, () => { secteur = secteur === s.id ? null : s.id; tracer(); dessiner(); recadrer(); });
      b.setAttribute('aria-pressed', String(secteur === s.id));
      rang.append(b);
    }
    h.append(rang);
    const s = res.sectors.find((/** @type {any} */ x) => x.id === secteur);
    if (!s) return;
    const total = s.pistes.total + s.lifts.total, faits = s.pistes.done + s.lifts.done;
    const ou = total > 0 && faits >= total ? 'Terminé' : faits > 0 ? 'En cours' : 'Pas commencé';
    h.append(creer('p', { classe: 'n2-sous', texte: `Secteur ${s.name} : ${ou} · pistes ${sur(s.pistes)} · remontées ${sur(s.lifts)}${s.doneAt?.date ? ' · terminé le ' + fmtDay(s.doneAt.date) : ''}` }));
  }

  /** La fiche elle-même. @param {HTMLElement} h @param {any} res */
  function fiche(h, res) {
    n2.entete({ titre: res.name, retour: { libelle: 'Domaines skiables', aller: () => n2.go('ski', {}, { racine: true }) } });
    const resume = creer('p', { classe: 'n2-sous' });
    resume.append(creer('b', { classe: 'n2-pct', texte: `${fmtPct(res.pct / 100)} · ${stateLabel(res.state)}` }),
      creer('span', { texte: ` · pistes ${sur(res.pistes)} · remontées ${sur(res.lifts)} · médailles ${sur(res.medals)}` }));
    h.append(resume, barre(res.pct / 100));
    if (res.partial) h.append(creer('p', { classe: 'n2-sous', texte: 'Partie française seulement : 100 % porte sur les pistes et remontées françaises.' }));
    if (res.masteredAt?.date) h.append(creer('p', { classe: 'n2-fort', texte: `Maîtrisé le ${fmtDay(res.masteredAt.date)}` }));
    if (res.tiers?.length) h.append(creer('p', { classe: 'n2-sous', texte: 'Étapes franchies : ' + res.tiers.map((/** @type {any} */ x) => `${x.pct} %${x.date ? ' (' + fmtDay(x.date) + ')' : ''}`).join(' · ') }));
    if (!data) {
      const b = creer('div');
      if (erreur) etat(b, 'erreur', 'Détail des pistes indisponible : ' + erreur, charger); else etat(b, 'chargement', 'Chargement du détail des pistes…');
      h.append(b);
      return;
    }
    if (data.domainById.get(id) === undefined) { h.append(creer('p', { classe: 'n2-sous', texte: 'Ce domaine est absent des données chargées.' })); return; }
    secteurs(h, res);
    const groupes = groupPistes(data, res, secteur ?? undefined);
    for (const d of DIFF_GROUPS) {
      const g = groupes.find((x) => x.group.key === d.key);
      if (!g && d.key === 'other') continue;
      const faites = g?.done.length ?? 0, total = faites + (g?.todo.length ?? 0);
      const l = ligne({ titre: COULEURS[d.key], valeur: `${faites} / ${total}`, ouvrir: g ? () => aller(d.key) : undefined });
      const marque = creer('i', { classe: 'dg dg-' + d.shape });
      marque.style.setProperty('--dgc', PISTE_COLORS[/** @type {keyof typeof PISTE_COLORS} */ (d.key)]);
      marque.setAttribute('aria-hidden', 'true');
      l.prepend(marque);
      l.classList.add('n2-couleur');
      h.append(l);
    }
    const r = remontees(res), m = medailles(res);
    const liens = creer('div', { classe: 'n2-liens' });
    liens.append(bouton('n2-lien', `Remontées ${r.faites.length} / ${r.faites.length + r.aFaire.length}`, () => aller('remontees')),
      bouton('n2-lien', `Médailles ${m.faites.length} / ${m.faites.length + m.reste}`, () => aller('medailles')), bouton('n2-lien', 'Recadrer', recadrer));
    h.append(liens, creer('p', { classe: 'n2-sous', texte: 'D\'après OpenStreetMap. Seuils (42 m, 80 % d\'une piste, remontée de gare à gare) pas encore calibrés sur de vraies sorties.' }));
  }

  function dessiner() {
    if (!hote) return;
    const res = app.domains?.get()?.result?.domains.find((/** @type {any} */ d) => d.id === id);
    if (!res) { etat(hote, 'vide', 'Ce domaine n\'est plus disponible.'); return; }
    const h = creer('div', { classe: 'n2-l4' });
    if (vue && data) detail(h, res); else fiche(h, res);
    hote.replaceChildren(h);
    n2.mesurer();
  }

  return {
    id: 'domaine', titre: 'Domaine skiable', retour: 'ski', get hauteur() { return /** @type {'moitie'|'pleine'} */ (typeof window !== 'undefined' && window.innerHeight < 600 ? 'pleine' : 'moitie'); }, // écran court : les quatre couleurs
    pret: true, remplace: [], panneaux: [],
    /** @param {HTMLElement} el @param {any} [p] */
    monter(el, p) {
      tour++;
      hote = el;
      id = String(p?.id ?? '');
      secteur = vue = null; data = null; erreur = '';
      fermerZones(app);
      modeTraces(app, true);
      tracer();
      dessiner();
      charger();
      arret = suivre(() => [app.domains?.get()?.result], dessiner);
    },
    actualiser() { dessiner(); },
    demonter() {
      tour++;
      arret?.(); arret = null;
      modeTraces(app, false);
      hote = null;
      agir('retrait des tracés', () => app.domainsLayer?.hide());
    },
  };
}
