// @ts-check
/**
 * ui2/ecrans/commune.js — fiche d'une commune, seule dans la feuille (maquette 6) : « Y aller », « Recadrer », « Détails ». Remplace
 * l'ancienne feuille du bas (#zone-sheet). Aucun nom de lieu non découvert : la fiche n'en contient pas, les types seuls sont comptés.
 */
import { creer, etat } from '../ecran.js';
import { pontZones } from '../zones-pont.js';
import { agir, bouton, ligne, presser } from './commun.js';
import { poiTypesText } from '../poi-types.js';
import { montrerContour } from '../contour.js';
import { findBlanks } from '../../../core/blanks.js';

/** Marge (px) autour de la commune au recadrage. */
const MARGE = 24;
/**
 * Nom du département lu dans la hiérarchie des zones (tout le pays, pas seulement la liste d'Île-de-France).
 * @param {any} model @param {number} z @returns {string|null}
 */
export function nomDepartement(model, z) {
  try {
    const tree = model?.tree;
    for (let id = tree?.parentOfZone[z]; id; id = tree.nodes.get(id)?.parent ?? null) {
      const n = tree.nodes.get(id);
      if (n?.kind === 'dept') return n.name;
    }
    return null;
  } catch (e) { console.error('ui2/commune | département illisible | zone=%s', z, e); return null; }
}

/**
 * Destination dans la commune : le blanc jamais vu le plus proche du point de départ, sinon le centre de la commune.
 * @param {any} app @param {number} z @returns {{lat:number, lon:number, nom:string}}
 */
export function destinationDe(app, z) {
  const model = app.zones, b = model.zones[z].bbox;
  const centre = { lat: (b[1] + b[3]) / 2, lon: (b[0] + b[2]) / 2 };
  const nom = model.zones[z].name;
  try {
    for (const pos of [app.n2Home?.position?.(), centre]) {
      if (!pos) continue;
      // Une commune offerte par une récompense n'a plus de blanc à viser : la destination est alors son centre.
      const r = findBlanks({ grid: model.grid, accessible: model.accessible, explored: model.planOffert ? [model.planes.explored, model.planOffert] : model.planes.explored, pos,
        zoneAt: (lat, lon) => (model.zoneAt(lat, lon) === z ? z : -1), zoneName: () => nom, minCells: app.cfg.compass.minCells });
      if (!r.ok) console.error('ui2/commune | blancs illisibles | %s', r.error);
      else if (r.data.blanks[0]) return { lat: r.data.blanks[0].lat, lon: r.data.blanks[0].lon, nom };
    }
  } catch (e) { console.error('ui2/commune | destination impossible | zone=%s', z, e); }
  return { ...centre, nom };
}

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  const pont = pontZones(app);
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {(()=>void)|null} */ let desabonner = null;
  /** @type {ReturnType<typeof setTimeout>|null} */ let minuteur = null;
  /** @type {any} paramètres de la pile : la commune y est gardée pour un nouveau montage */ let params = {};
  let details = false;
  /** @type {{retirer:()=>void}|null} */ let contour = null;
  /** Commune tracée. @type {number|null} */ let trace = null;

  /** Cadre la commune entière dans la carte visible au-dessus de la feuille. @param {number} z */
  function cadrer(z) {
    try {
      const b = app.zones.zones[z].bbox;
      const feuille = document.getElementById('n2-ecran')?.getBoundingClientRect();
      const bas = feuille ? Math.max(0, window.innerHeight - feuille.top) : 0;
      app.map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top: 80, bottom: Math.min(bas + 16, Math.round(window.innerHeight * 0.65)), left: MARGE, right: MARGE }, maxZoom: 15, duration: 600 });
    } catch (e) { console.error('ui2/commune | recadrage impossible | zone=%s', z, e); }
  }

  /** Contour de la commune montrée, par-dessus le brouillard. @param {number|null} z null : retiré */
  function tracer(z) {
    if (z === trace) return;
    contour?.retirer(); contour = null; trace = z;
    if (z === null) return;
    const r = montrerContour(app.map, app.zones?.zones[z]?.code);
    if (r.ok) contour = r.data; else console.error('ui2/commune | contour non affiché | zone=%s | %s', z, r.error);
  }

  /** « Y aller » : l'écran Partir avec cette destination ; tant qu'il n'existe pas, la sortie en direct. @param {number} z */
  function yAller(z) {
    const destination = destinationDe(app, z);
    if (n2.a('partir')) n2.go('partir', { destination }, { racine: true });
    else presser(n2, 'btn-live');
  }

  /** Bloc « Détails » : cellules, km², INSEE, maîtrise, lieux découverts. @param {HTMLElement} h @param {any} f */
  function blocDetails(h, f) {
    for (const t of f.lignes) h.append(creer('p', { classe: 'n2-sous', texte: t }));
    if (f.code) h.append(creer('p', { classe: 'n2-sous', texte: 'Code INSEE ' + f.code }));
    const l = f.lieux;
    if (!l || 'aucun' in l) return;
    if (l.maitrise) h.append(creer('p', { classe: 'n2-sous', texte: l.maitrise.texte }));
    if (l.liste.length) h.append(creer('p', { classe: 'n2-kicker', texte: 'Lieux découverts' }));
    for (const p of l.liste) h.append(ligne({ titre: p.nom, sous: p.description || undefined, ouvrir: p.voir }));
    if (l.autres) h.append(creer('p', { classe: 'n2-sous', texte: l.autres }));
  }

  /** Lien « ‹ » : la liste du groupe qui contient la commune. Sans hiérarchie : celui de la pile. @param {number} z */
  function retourZone(z) {
    const tree = app.zones?.tree, id = tree?.parentOfZone[z], n = id ? tree.nodes.get(id) : null;
    if (!n) return undefined;
    return { libelle: n.shortName || n.name, aller: () => agir('retour à la liste', () => { n2.go('communes', {}, { racine: true }); app.zonesView.aller(id); }) };
  }

  function dessiner() {
    if (!hote) return;
    const f = pont.fiche;
    if (!f) { etat(hote, 'vide', 'Aucune commune choisie.'); return; }
    params.zone = f.zone;
    tracer(f.zone);
    // Écran court : la fiche se resserre (sortie.css), sinon « Y aller », collé en bas, couvre la ligne des lieux à trouver.
    const court = window.innerHeight < 600;
    const h = creer('div', { classe: court ? 'n2-fiche-courte' : '' });
    const dept = nomDepartement(app.zones, f.zone) || f.departement.nom;
    n2.entete({ titre: f.nom, retour: retourZone(f.zone) });
    const lieuDit = `${dept} (${f.departement.code})`;
    if (!court) h.append(creer('p', { classe: 'n2-sous', texte: lieuDit }));
    const grand = creer('p', { classe: 'n2-grand', texte: f.pct });
    grand.append(creer('small', { texte: (f.avecSouvenirs ? ' découvert, avec souvenirs' : ' découvert') + (court ? ` · ${lieuDit}` : '') })); // écran court : le département rejoint la ligne du pourcentage
    const barre = creer('div', { classe: 'n2-barre' }), i = creer('i');
    i.style.width = Math.max(f.valeur > 0 ? 1 : 0, Math.min(100, f.valeur * 100)).toFixed(1) + '%';
    barre.append(i);
    h.append(grand, barre);
    if (f.offert) h.append(creer('p', { classe: 'n2-fort', texte: f.offert }));
    const l = f.lieux;
    if (l && 'aucun' in l) h.append(creer('p', { classe: 'n2-sous', texte: l.aucun }));
    else if (l) {
      h.append(creer('p', { classe: 'n2-fort', texte: `Lieux ${l.trouves} / ${l.total}` }));
      const ps = app.zones.getPoi();
      if (!ps.ok) console.error('ui2/commune | lieux découverts illisibles | zone=%s | %s', f.zone, ps.error);
      // Seules les catégories des lieux non découverts sortent du modèle, jamais leurs noms.
      const types = ps.ok ? poiTypesText(app.zones.pois.filter((/** @type {any} */ p) => p.zone === f.zone && !ps.data.discovered.has(p.id)).map((/** @type {any} */ p) => p.cat)) : null;
      if (types?.ok && types.data) h.append(creer('p', { classe: 'n2-sous', texte: `${types.data}. Les noms apparaissent après ton passage.` }));
    }
    const liens = creer('div', { classe: 'n2-liens n2-actions' }); // collées au bas de la zone visible (petit écran)
    const plus = bouton('n2-lien', details ? 'Masquer les détails' : 'Détails', () => { details = !details; dessiner(); });
    plus.setAttribute('aria-expanded', String(details));
    liens.append(bouton('n2-btn n2-plein', 'Y aller', () => yAller(f.zone)), bouton('n2-lien', 'Recadrer', () => cadrer(f.zone)), plus);
    h.append(liens);
    if (details) blocDetails(h, f);
    hote.replaceChildren(h);
    n2.mesurer();
  }

  return {
    id: 'commune', titre: 'Commune', retour: 'communes', hauteur: /** @type {const} */ ('contenu'), pret: true, remplace: ['zone-sheet'], panneaux: ['zones-panel'],
    installer() { pont.installer(); },
    retirer() { pont.retirer(); },
    /** @param {HTMLElement} h @param {any} [p] */
    monter(h, p) {
      hote = h;
      params = p || {};
      details = false;
      // Nouveau montage (« Réessayer ») : la commune quittée est reprise.
      if (!pont.fiche && params.zone !== undefined) app.zonesView.select(params.zone, false);
      desabonner = pont.abonner((q) => { if (q === 'fiche' && pont.fiche) agir('fiche', dessiner); });
      dessiner();
      const z = pont.fiche?.zone;
      // Après l'ouverture de la feuille ; sans liste (toucher de la carte, accueil), on attend la fin d'un déplacement en cours.
      if (z !== undefined) minuteur = setTimeout(() => cadrer(z), app.zonesView.isOpen() ? 60 : 650);
    },
    actualiser() { dessiner(); },
    demonter() {
      if (minuteur) clearTimeout(minuteur);
      minuteur = null;
      desabonner?.(); desabonner = null;
      tracer(null);
      hote = null;
      // La commune quittée n'est plus choisie : sinon l'ancienne feuille, restée « ouverte », rouvrirait la fiche.
      agir('désélection', () => app.zonesView.deselectionner());
    },
    fermer() { app.zonesView.deselectionner(); document.getElementById('btn-map')?.click(); },
  };
}
