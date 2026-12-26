// @ts-check
/**
 * ui2/ecrans/chercher.js — « Chercher » (maquette 3) : un champ commun (communes, domaines, itinéraires, lieux DÉCOUVERTS), cinq onglets,
 * « près de toi » et les lignes « Aussi » : carte affichée, où explorer, régions, légende.
 * Un nom de lieu non découvert n'entre jamais ici.
 */
import { creer, etat } from '../ecran.js';
import { agir, bouton, ligne, majuscule, norm, onglets, pastille, presser, relancerZones } from './commun.js';
import { centreVu } from '../centre.js';
import { pct } from './itineraires-etat.js';
import { fmtPct, CAT_LABELS } from '../../format.js';

/** Résultats montrés par famille (le reste se voit dans la liste de la famille). */
const MAX = 8;

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let zone = null;
  /** @type {HTMLInputElement|null} */ let champ = null;
  /** Onglet montré ici faute d'écran propre ('chercher', 'ski', 'itineraires'). */ let onglet = 'chercher';
  /** @type {ReturnType<typeof setTimeout>|null} */ let minuteur = null;
  let tour = 0;
  /** @type {{domaines:any, itineraires:any}} données locales chargées à la demande */ let donnees = { domaines: null, itineraires: null };

  const texte = () => champ?.value.trim() || '';

  /** Domaines et itinéraires : noms de la copie locale, aucun réseau. */
  async function charger() {
    for (const [cle, src] of /** @type {const} */ ([['domaines', app.domains], ['itineraires', app.routes]])) {
      try {
        // Rien à lire sans sortie de ski, ni avant le téléchargement des itinéraires.
        if (!src || donnees[cle] || (cle === 'domaines' ? !src.hasSki() : src.get().status !== 'ready')) continue;
        const r = await src.getData();
        if (r.ok) donnees[cle] = r.data; else console.error('ui2/chercher | %s illisibles | %s', cle, r.error);
      } catch (e) { console.error('ui2/chercher | %s illisibles', cle, e); }
    }
  }

  /** Lignes des domaines (nom, %) ; q vide : tous. @param {string} q */
  function domaines(q) {
    const res = app.domains?.hasSki() ? app.domains.get().result?.domains : null;
    if (!res) return [];
    return res.filter((/** @type {any} */ d) => !q || norm(d.name).includes(q))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => b.pct - a.pct || a.name.localeCompare(b.name, 'fr'))
      .map((/** @type {any} */ d) => ligne({ titre: d.name, sous: 'Domaine skiable', valeur: fmtPct(d.pct / 100), part: d.pct / 100, // domaines : pourcentage sur 100
        ouvrir: n2.a('domaine') ? () => n2.go('domaine', { id: d.id }) : undefined }));
  }

  /** @param {string} q */
  function itineraires(q) {
    const data = app.routes?.visible() ? donnees.itineraires : null;
    if (!data) return [];
    const res = new Map((app.routes.get().result?.routes || []).map((/** @type {any} */ r) => [r.id, r]));
    return data.routes.filter((/** @type {any} */ r) => !q || norm(r.name).includes(q))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => a.name.localeCompare(b.name, 'fr'))
      .map((/** @type {any} */ r) => {
        const x = /** @type {any} */ (res.get(r.id));
        return pastille(app, r.id, ligne({ titre: r.name, sous: 'Itinéraire', valeur: x ? `${pct(x.ratio)} %` : undefined, ouvrir: n2.a('itineraire') ? () => n2.go('itineraire', { id: r.id }) : undefined }));
      });
  }

  /** Lieux découverts dont le nom contient q. @param {string} q */
  function lieux(q) {
    const model = app.zones, ps = model?.getPoi();
    if (!ps?.ok) { if (ps) console.error('ui2/chercher | lieux découverts illisibles | %s', ps.error); return []; }
    return model.pois.filter((/** @type {any} */ p) => ps.data.discovered.has(p.id) && norm(p.name || '').includes(q))
      .map((/** @type {any} */ p) => ligne({ titre: p.name, sous: [majuscule(CAT_LABELS[p.cat] || 'lieu'), model.zones[p.zone]?.name].filter(Boolean).join(' · '),
        ouvrir: () => n2.go('lieu', { id: p.id }) }));
  }

  /** Aller sur une zone : une commune ouvre sa fiche d'elle-même, un groupe ou un département ouvre sa liste. */
  function versCommune(/** @type {number} */ z) { app.zonesView.select(z, true); }
  /** @param {string} id */
  function versNoeud(id) { n2.go('communes', {}, { racine: true }); app.zonesView.aller(id); }

  /**
   * Communes, groupes et départements dont le nom contient q : ceux qui commencent par q d'abord. Recherche propre à cet écran (la liste
   * des zones et son tri ne sont pas touchés).
   * @param {string} q
   */
  function zonesTrouvees(q) {
    const model = app.zones, st = model?.getStats();
    if (!st?.ok) return null;
    const tree = model.tree;
    /** @type {{nom:string, z:number|null, id:string|null}[]} */
    const trouves = [];
    model.zones.forEach((/** @type {any} */ z, /** @type {number} */ i) => {
      // Zone fantôme (morceau non installé) : ni nom ni feuille.
      if (z?.name && (!tree || tree.leafIdOfZone[i] !== null) && norm(z.name).includes(q)) trouves.push({ nom: z.name, z: i, id: null });
    });
    for (const n of tree?.nodes.values() || []) {
      const nom = n.shortName || n.name;
      if (n.parent !== null && n.kind !== 'commune' && norm(nom).includes(q)) trouves.push({ nom, z: null, id: n.id });
    }
    trouves.sort((a, b) => Number(!norm(a.nom).startsWith(q)) - Number(!norm(b.nom).startsWith(q)) || a.nom.localeCompare(b.nom, 'fr'));
    const agg = tree && trouves.some((t) => t.id) ? model.getAreaAgg(null) : null;
    const rangs = trouves.slice(0, MAX).map((t) => {
      if (t.z !== null) { const z = t.z; return ligne({ titre: t.nom, sous: 'Commune', valeur: fmtPct(st.data.stats[z].pct), ouvrir: () => versCommune(z) }); }
      const id = /** @type {string} */ (t.id), a = agg?.ok ? agg.data.get(id) : null;
      return ligne({ titre: t.nom, sous: 'Zone', valeur: a && a.pct !== null ? fmtPct(a.pct) : '—', ouvrir: () => versNoeud(id) });
    });
    return { rangs, total: trouves.length };
  }

  /** @param {HTMLElement} hote @param {string} titre @param {HTMLElement[]} rangs @param {number} [total] */
  function section(hote, titre, rangs, total = rangs.length) {
    if (!rangs.length) return;
    hote.append(creer('p', { classe: 'n2-kicker', texte: titre }), ...rangs.slice(0, MAX));
    if (total > MAX) hote.append(creer('p', { classe: 'n2-sous', texte: `${total - MAX} de plus : précise la recherche.` }));
  }

  function resultats() {
    if (!zone) return;
    const q = norm(texte());
    const boite = creer('div'), z = zonesTrouvees(q);
    if (!z) boite.append(creer('p', { classe: 'n2-sous', texte: app.zonesError || 'Chargement des zones…' }));
    else section(boite, 'Communes et zones', z.rangs, z.total);
    section(boite, 'Domaines skiables', domaines(q));
    section(boite, 'Itinéraires', itineraires(q));
    section(boite, 'Lieux découverts', lieux(q));
    if (z && !boite.querySelector?.('.n2-rang')) boite.append(creer('p', { classe: 'n2-sous', texte: 'Rien ne correspond.' }));
    zone.replaceChildren(boite);
    n2.mesurer();
  }

  /** Commune, groupe et département autour de la dernière position connue (sinon du centre de la carte). @param {HTMLElement} h */
  function presDeToi(h) {
    const model = app.zones;
    if (!model) {
      const boite = creer('div');
      if (app.zonesError) etat(boite, 'erreur', String(app.zonesError), () => relancerZones(app, 'chercher', montrer));
      else { etat(boite, 'chargement', 'Chargement des zones…'); plusTard(montrer, 600); }
      h.append(boite);
      return;
    }
    const pos = app.n2Home?.position?.() ?? null;
    const c = pos ?? centreVu(app);
    const r = model.rankNear(c.lat, c.lon);
    const st = model.getStats();
    if (!r.ok || !st.ok) throw new Error('classement impossible : ' + (r.error || st.error));
    if (!pos) h.append(creer('p', { classe: 'n2-sous', texte: 'Autour du centre de la carte (position inconnue).' }));
    const ps = model.getPoi();
    // Les plus proches d'abord (rankNear classe par surface restant à découvrir).
    const proches = r.data.slice().sort((/** @type {any} */ a, /** @type {any} */ b) => a.distKm - b.distKm);
    for (const it of proches.slice(0, 3)) {
      const n = ps.ok && ps.data.counts[it.zone] ? ps.data.counts[it.zone].total - ps.data.counts[it.zone].found : 0;
      h.append(ligne({ titre: model.zones[it.zone].name, sous: 'Commune' + (n ? ` · ${n} ${n > 1 ? 'lieux' : 'lieu'} à trouver` : ''),
        valeur: fmtPct(st.data.stats[it.zone].pct), ouvrir: () => versCommune(it.zone) }));
    }
    const tree = model.tree, agg = tree ? model.getAreaAgg(null) : null;
    if (tree && agg?.ok && proches[0]) {
      for (let id = tree.parentOfZone[proches[0].zone]; id; id = tree.nodes.get(id)?.parent ?? null) {
        const n = tree.nodes.get(id), a = agg.data.get(id);
        if (!n || !a || n.kind === 'region') continue;
        const cle = id;
        h.append(ligne({ titre: n.shortName || n.name, sous: n.kind === 'dept' ? 'Département' : 'Groupe' + (a.masterable ? ` · ${a.masterable} communes à maîtriser` : ''),
          valeur: a.pct === null ? '—' : fmtPct(a.pct), ouvrir: () => versNoeud(cle) }));
      }
    }
    if (!r.data.length) h.append(creer('p', { classe: 'n2-sous', texte: 'Aucune commune connue près d\'ici.' }));
  }

  /** @param {()=>void} fn @param {number} ms */
  function plusTard(fn, ms) {
    if (minuteur) clearTimeout(minuteur);
    const mien = tour;
    minuteur = setTimeout(() => { minuteur = null; if (mien === tour) agir('rafraîchissement de Chercher', fn); }, ms);
  }

  /** Les lignes « Aussi ». */
  function aussi() {
    const h = creer('div');
    h.append(creer('p', { classe: 'n2-kicker', texte: 'Aussi' }));
    const carte = document.querySelector?.('#territory-btn .tr-label')?.textContent || 'Métropole';
    h.append(ligne({ titre: `Carte affichée : ${carte}`, ouvrir: () => n2.go('territoires'), marque: 'Changer ›' }));
    h.append(ligne({ titre: 'Où explorer ?', ouvrir: () => presser(n2, 'compass-btn') }));
    h.append(ligne({ titre: 'Régions et outre-mer à installer', ouvrir: () => presser(n2, 'btn-regions') }));
    h.append(ligne({ titre: 'Légende de la carte', ouvrir: () => (n2.a('legende') ? n2.go('legende') : presser(n2, 'poi-legend-btn')) }));
    return h;
  }

  /** Contenu sous les onglets selon le champ et l'onglet. */
  function montrer() {
    if (!zone) return;
    if (texte()) { resultats(); return; }
    const h = creer('div');
    if (onglet === 'ski') { const d = domaines(''); h.append(...(d.length ? d : [creer('p', { classe: 'n2-sous', texte: 'Domaines en cours de calcul…' })])); }
    else if (onglet === 'itineraires') {
      const d = itineraires('');
      if (d.length) h.append(...d);
      else {
        // Avant le téléchargement : sa taille et un seul bouton.
        const st = app.routes?.get();
        if (st?.status === 'absent') {
          const mo = st.bytes ? ` (${(st.bytes / 1e6).toFixed(1).replace('.', ',')} Mo)` : '';
          if (st.download) h.append(creer('p', { classe: 'n2-sous', texte: 'Téléchargement en cours…' }));
          else h.append(bouton('n2-btn n2-plein', 'Télécharger les itinéraires' + mo, () => { void app.routes.download(); plusTard(recharger, 1500); }));
          if (st.downloadError) h.append(creer('p', { classe: 'n2-sous', texte: st.downloadError }));
        } else h.append(creer('p', { classe: 'n2-sous', texte: st?.error || 'Itinéraires en cours de lecture…' }));
        if (st?.download || st?.status === 'loading') plusTard(recharger, 1500);
      }
    } else { presDeToi(h); h.append(aussi()); }
    zone.replaceChildren(h);
    n2.mesurer();
  }

  function recharger() { void charger().then(() => { if (zone) agir('données de Chercher', montrer); }); }

  return {
    id: 'chercher', titre: 'Chercher', retour: null, hauteur: /** @type {const} */ ('pleine'), pret: true, remplace: [], panneaux: ['zones-panel'],
    /** @param {HTMLElement} hote */
    monter(hote) {
      tour++;
      onglet = 'chercher';
      donnees = { domaines: null, itineraires: null };
      // La recherche se fait sans la vue « Zones » : son voile est retiré s'il était posé.
      agir('fermeture de la vue Zones', () => { app.zonesView?.deselectionner(); if (app.zonesView?.isOpen()) app.zonesView.close(); });
      champ = /** @type {HTMLInputElement} */ (creer('input', { id: 'n2-chercher-champ' }));
      champ.type = 'search'; champ.placeholder = 'Commune, domaine, itinéraire, lieu'; champ.autocomplete = 'off';
      champ.setAttribute('aria-label', 'Chercher une commune, un domaine, un itinéraire ou un lieu découvert');
      champ.addEventListener('input', () => plusTard(montrer, 200));
      const barre = creer('div');
      const poser = () => barre.replaceChildren(onglets(app, n2, onglet, (id) => { onglet = id; poser(); montrer(); }));
      zone = creer('div');
      hote.append(champ, barre, zone);
      poser();
      etat(zone, 'chargement');
      plusTard(() => { montrer(); recharger(); }, 30);
    },
    actualiser() {},
    demonter() {
      tour++;
      if (minuteur) clearTimeout(minuteur);
      minuteur = null;
      zone = champ = null;
    },
  };
}
