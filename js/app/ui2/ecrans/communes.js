// @ts-check
/**
 * ui2/ecrans/communes.js — la liste des zones (maquettes 4 et 5) : retour écrit, tri écrit, lignes de 48 px ; « Trier et filtrer » sur sa
 * propre vue. La description vient de zones-view.js (ui2/zones-pont.js), qui garde état et actions. Remplace l'ancien #zones-panel.
 */
import { creer, etat } from '../ecran.js';
import { pontZones } from '../zones-pont.js';
import { agir, bouton, ligne, relancerZones } from './commun.js';
import { centreVu } from '../centre.js';

const TRIS = [['pctDesc', 'Plus découvertes d\'abord'], ['pctAsc', 'Moins découvertes d\'abord'], ['remainingDesc', 'Reste le plus à découvrir'],
  ['poiRemaining', 'Proches de la maîtrise (lieux restants)'], ['name', 'Nom, de A à Z'], ['near', 'Près de moi (ou du centre de la carte)']];
const FILTRES = [['all', 'Toutes les communes'], ['mastered', 'Maîtrisées'], ['almost', 'Presque (1 lieu restant)'], ['none', 'Sans lieu']];

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  const pont = pontZones(app);
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {(()=>void)|null} */ let desabonner = null;
  let tri = false;
  /** La liste reste à placer sur la zone locale (données pas encore prêtes au montage). */
  let aLocaliser = false;

  /**
   * Ouvre la liste sur la métropole (ou le département) de la position, sinon du centre de la carte. Une commune déjà choisie
   * garde sa place ; sans commune connue à cet endroit, le niveau courant reste.
   */
  function localiser() {
    const model = app.zones;
    if (!aLocaliser || !model) return;
    aLocaliser = false;
    if (pont.fiche || !model.tree) return;
    for (const pos of [app.n2Home?.position?.(), centreVu(app)]) {
      const z = pos ? model.zoneAt(pos.lat, pos.lon) : -1;
      const id = z >= 0 ? model.tree.parentOfZone[z] : null;
      if (id) { app.zonesView.aller(id); return; }
    }
  }

  /** Choix unique parmi plusieurs. @param {HTMLElement} h @param {string[][]} choix @param {string} actif @param {(cle:string)=>void} run */
  function radios(h, choix, actif, run) {
    for (const [cle, nom] of choix) {
      const b = bouton('n2-choix', nom, () => run(cle));
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(cle === actif));
      h.append(b);
    }
  }

  /** Vue « Trier et filtrer ». @param {HTMLElement} h @param {any} l */
  function vueTri(h, l) {
    const z = app.zonesView;
    n2.entete({ titre: 'Trier et filtrer', retour: { libelle: 'Communes', aller: () => { tri = false; dessiner(); } } });
    radios(h, TRIS, l.tri, (c) => { z.trier(c); dessinerBientot(); });
    if (l.tri === 'near') {
      if (l.proche?.reference) h.append(creer('p', { classe: 'n2-sous', texte: l.proche.reference }));
      const d = creer('div', { classe: 'n2-liens' });
      d.append(bouton('n2-lien', 'Utiliser ma position', () => z.localiser()), bouton('n2-lien', 'Centre de la carte', () => z.centrer()));
      h.append(d);
    }
    h.append(creer('p', { classe: 'n2-kicker', texte: 'Afficher' }));
    radios(h, FILTRES, l.filtre, (c) => { z.filtrer(c); dessinerBientot(); });
    const bascule = (/** @type {string} */ nom, /** @type {boolean} */ on, /** @type {(v:boolean)=>void} */ run) => {
      const b = bouton('n2-choix n2-bascule', nom, () => { run(!on); dessinerBientot(); });
      b.setAttribute('role', 'switch');
      b.setAttribute('aria-checked', String(on));
      h.append(b);
    };
    bascule('Voir le brouillard sur la carte', !!l.brouillard, (v) => { z.brouillard(v); if (l) l.brouillard = v; });
    if (!l.hierarchie) bascule('Regrouper par département', !!document.querySelector?.('#zones-group:checked'), (v) => z.grouper(v));
  }

  /** La bascule du brouillard ne redessine pas la liste : la vue se redessine elle-même. */
  function dessinerBientot() { queueMicrotask(() => agir('tri', dessiner)); }

  /** @param {any} l une ligne de la description */
  function rang(l) {
    if (l.type === 'titre' || l.type === 'section') return creer('p', { classe: 'n2-kicker', texte: l.texte });
    if (l.type === 'departement') return creer('p', { classe: 'n2-kicker', texte: `${l.nom} · ${l.pct}` });
    const km = /à [\d,]+ km/.exec(l.detail || '');
    const sous = [l.maitrisee ? 'Maîtrisée' : '', l.villes || '', l.lieux ? `lieux ${l.lieux.trouves} / ${l.lieux.total}` : '', km ? km[0] : '', l.souvenirs ? `souvenirs ${l.souvenirs}` : ''].filter(Boolean).join(' · ');
    return ligne({ titre: l.nom, sous, valeur: l.pct, part: l.valeur, ouvrir: l.ouvrir });
  }

  function dessiner() {
    if (!hote) return;
    const l = pont.liste;
    const corps = hote;
    if (!l) { etat(corps, 'chargement', pont.message?.texte); return; }
    const h = creer('div');
    if (tri) { vueTri(h, l); corps.replaceChildren(h); n2.mesurer(); return; }
    const courant = l.fil?.find((/** @type {any} */ c) => c.courant)?.libelle || 'Communes';
    n2.entete({ titre: courant, retour: l.retour ? { libelle: l.retour.libelle, aller: l.retour.aller }
      : { libelle: 'Chercher', aller: () => n2.go('chercher', {}, { racine: true }) } });
    // La synthèse commence par le nom du niveau, déjà en titre.
    if (l.synthese) h.append(creer('p', { classe: 'n2-sous', texte: String(l.synthese.texte).replace(/^.*? : /, '') }));
    const outil = creer('div', { classe: 'n2-outil' });
    outil.append(bouton('n2-lien', (TRIS.find((t) => t[0] === l.tri)?.[1] || 'Trier') + (l.filtre !== 'all' ? ' · filtré' : '') + ' ⌄', () => { tri = true; dessiner(); }));
    h.append(outil);
    const msg = pont.message?.texte || l.message;
    if (msg) {
      const p = creer('p', { classe: 'n2-sous', texte: msg });
      p.setAttribute('role', (pont.message?.erreur ?? l.erreur) ? 'alert' : 'status');
      h.append(p);
      if (l.etat === 'erreur' && !app.zones) h.append(bouton('n2-btn', 'Réessayer', () => relancerZones(app, 'communes', () => app.zonesView.refresh())));
    }
    for (const x of l.lignes || []) h.append(rang(x));
    if (l.page) {
      const pg = l.page, nav = creer('div', { classe: 'n2-pages' });
      // num commence à 1, aller() attend un indice à partir de 0.
      const avant = /** @type {HTMLButtonElement} */ (bouton('n2-lien', 'Précédent', () => pg.aller(pg.num - 2)));
      const apres = /** @type {HTMLButtonElement} */ (bouton('n2-lien', 'Suivant', () => pg.aller(pg.num)));
      avant.disabled = pg.num <= 1; apres.disabled = pg.num >= pg.total;
      nav.append(avant, creer('span', { classe: 'n2-sous', texte: `Page ${pg.num} / ${pg.total}` }), apres);
      h.append(nav);
    }
    corps.replaceChildren(h);
    n2.mesurer();
  }

  /** Une commune choisie (ligne ou toucher de la carte) : sa fiche prend la place. */
  function versFiche() { if (pont.fiche && n2.courant() === 'communes') n2.go('commune', { zone: pont.fiche.zone }); }

  return {
    id: 'communes', titre: 'Communes', retour: null, hauteur: /** @type {const} */ ('moitie'), pret: true, remplace: ['zones-panel'], panneaux: [],
    installer() { pont.installer(); },
    retirer() { pont.retirer(); },
    /** @param {HTMLElement} h */
    monter(h) {
      hote = h;
      tri = false;
      aLocaliser = true;
      desabonner = pont.abonner((q) => agir('liste des zones', () => { if (q === 'fiche') { versFiche(); return; } if (q === 'liste') localiser(); dessiner(); }));
      const z = app.zonesView;
      z.affichage('communes');
      if (!z.isOpen()) z.open(); else z.refresh();
      agir('zone locale', localiser);
      dessiner();
      // La puce de la carte ouvre la vue puis choisit la commune avant ce montage.
      if (pont.fiche) queueMicrotask(() => agir('fiche', versFiche));
    },
    actualiser() { dessiner(); },
    demonter() { desabonner?.(); desabonner = null; hote = null; },
    /** Croix : la commune n'est plus choisie, puis la carte seule. */
    fermer() { app.zonesView.deselectionner(); document.getElementById('btn-map')?.click(); },
  };
}
