// @ts-check
/**
 * ui2/ecrans/ski.js — liste des domaines skiables (maquette 7). État et calculs : domains-state.js et domains-model.js ; tracés : la couche
 * des domaines, visible tant que l'écran l'est. « Trier et filtrer » sur sa propre vue, comme pour les communes.
 */
import { creer } from '../ecran.js';
import { agir, bouton, ligne, onglets, presser } from './commun.js';
import { fermerZones, modeTraces, suivre } from './l4.js';
import { centreVu } from '../centre.js';
import { fmtPct } from '../../format.js';
import { filterDomains, sortDomains, stateLabel } from '../../domains-model.js';

const TRIS = [['pctDesc', 'Plus faits d\'abord'], ['pctAsc', 'Moins faits d\'abord'], ['state', 'État (maîtrisés d\'abord)'], ['remainingDesc', 'Reste à faire'], ['name', 'Nom, de A à Z'], ['near', 'Près du centre']];
const FILTRES = [['all', 'Tous'], ['started', 'Entamés ou plus'], ['entame', 'Entamés'], ['habitue', 'Habitués'], ['maitrise', 'Maîtrisés'], ['inconnu', 'Jamais skiés']];
const NOTE = 'D\'après OpenStreetMap. Seuils pas encore calibrés sur de vraies sorties : les pourcentages peuvent évoluer.';

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {HTMLElement|null} */ let corps = null;
  /** @type {HTMLInputElement|null} */ let champ = null;
  /** @type {(()=>void)|null} */ let arret = null;
  let tri = 'pctDesc', filtre = 'all', q = '', choix = false;
  /** Emprises des domaines (domaines.json), chargées pour le tri « près du centre ». @type {any} */ let data = null;
  let dataErreur = '';

  function charger() {
    void Promise.resolve().then(() => app.domains.getData()).then((r) => {
      if (r.ok) data = r.data; else { dataErreur = r.error; console.error('ui2/ski | domaines illisibles | %s', r.error); }
      dessiner();
    }).catch((e) => { dataErreur = 'chargement impossible'; console.error('ui2/ski | domaines illisibles', e); });
  }

  /** Distance (km) du centre visible au centre d'un domaine. */
  function distance() {
    const c = centreVu(app);
    return (/** @type {any} */ d) => {
      const i = data?.domainById.get(d.id);
      if (i === undefined) return Infinity;
      const e = data.domains[i].ext;
      return Math.hypot(((e[1] + e[3]) / 2 - c.lat) * 111.32, ((e[0] + e[2]) / 2 - c.lon) * 111.32 * Math.cos((c.lat * Math.PI) / 180));
    };
  }

  /** Vue « Trier et filtrer ». @param {HTMLElement} h */
  function vueChoix(h) {
    n2.entete({ titre: 'Trier et filtrer', retour: { libelle: 'Domaines skiables', aller: () => { choix = false; dessiner(); } } });
    const radios = (/** @type {string[][]} */ liste, /** @type {string} */ actif, /** @type {(k:string)=>void} */ run) => {
      for (const [k, nom] of liste) {
        const b = bouton('n2-choix', nom, () => { run(k); dessiner(); });
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(k === actif));
        h.append(b);
      }
    };
    radios(TRIS, tri, (k) => { tri = k; if (k === 'near' && !data) charger(); });
    h.append(creer('p', { classe: 'n2-kicker', texte: 'Afficher' }));
    radios(FILTRES, filtre, (k) => { filtre = k; });
  }

  /** @param {HTMLElement} h @param {string} texte @param {boolean} [erreur] */
  function dire(h, texte, erreur = false) {
    const p = creer('p', { classe: 'n2-sous', texte });
    p.setAttribute('role', erreur ? 'alert' : 'status');
    h.append(p);
  }

  const reessayer = () => bouton('n2-btn', 'Réessayer', () => app.domains.schedule(0));

  /** Liste, ou message d'état tant qu'il n'y a rien à lister. @param {HTMLElement} h */
  function liste(h) {
    const s = app.domains?.get();
    if (!s || s.status === 'none' || s.status === 'off') { dire(h, 'Aucune sortie de ski enregistrée : importe une sortie de ski pour voir les domaines.'); return; }
    if (s.status === 'unavailable') { dire(h, s.error || 'Installe Auvergne-Rhône-Alpes dans Régions.'); h.append(bouton('n2-btn', 'Voir les régions', () => presser(n2, 'btn-regions'))); return; }
    if (!s.result) {
      if (s.status === 'error') { dire(h, 'Calcul des domaines impossible : ' + s.error, true); h.append(reessayer()); } else dire(h, 'Calcul des domaines en cours…');
      return;
    }
    const tous = s.result.domains;
    const nb = (/** @type {string} */ e, /** @type {string} */ mot) => { const n = tous.filter((/** @type {any} */ d) => d.state === e).length; return `${n} ${mot}${n > 1 ? 's' : ''}`; };
    h.append(creer('p', { classe: 'n2-sous', texte: `${tous.length} domaines · ${nb('entame', 'entamé')} · ${nb('habitue', 'habitué')} · ${nb('maitrise', 'maîtrisé')}` }));
    const outil = creer('div', { classe: 'n2-outil' });
    outil.append(bouton('n2-lien', `${TRIS.find((t) => t[0] === tri)?.[1]} · ${FILTRES.find((f) => f[0] === filtre)?.[1]} ⌄`, () => { choix = true; dessiner(); }));
    h.append(outil);
    const items = sortDomains(filterDomains(tous, /** @type {any} */ (filtre), q), /** @type {any} */ (tri === 'near' && !data ? 'pctDesc' : tri), { distKm: distance() });
    if (tri === 'near' && !data) dire(h, dataErreur ? `Tri « près du centre » indisponible (${dataErreur}).` : 'Distances en cours de chargement…', !!dataErreur);
    if (s.status === 'loading') dire(h, 'Mise à jour en cours…');
    if (s.status === 'error') { dire(h, 'Dernière mise à jour impossible : ' + s.error, true); h.append(reessayer()); }
    for (const d of items) {
      h.append(ligne({ titre: d.name, valeur: fmtPct(d.pct / 100), part: d.pct / 100, ouvrir: () => n2.go('domaine', { id: d.id }),
        sous: [stateLabel(d.state), `pistes ${d.pistes.done}/${d.pistes.total}`, `remontées ${d.lifts.done}/${d.lifts.total}`, `médailles ${d.medals.done}/${d.medals.total}`, d.partial ? 'partie française' : ''].filter(Boolean).join(' · ') }));
    }
    if (!items.length) dire(h, q.trim() ? 'Aucun domaine ne correspond à la recherche.' : 'Aucun domaine à ce filtre.');
    h.append(creer('p', { classe: 'n2-sous', texte: NOTE }));
  }

  function dessiner() {
    if (!hote || !corps || !champ) return;
    const h = creer('div', { classe: 'n2-l4' });
    champ.hidden = choix;
    if (choix) vueChoix(h);
    else {
      n2.entete({ titre: 'Domaines skiables', retour: { libelle: 'Chercher', aller: () => n2.go('chercher', {}, { racine: true }) } });
      h.append(onglets(app, n2, 'ski'));
      liste(h);
    }
    corps.replaceChildren(h);
    n2.mesurer();
  }

  return {
    id: 'ski', titre: 'Domaines skiables', retour: null, get hauteur() { return /** @type {'moitie'|'pleine'} */ (typeof window !== 'undefined' && window.innerHeight < 600 ? 'pleine' : 'moitie'); }, // écran court : un domaine au moins
    pret: true, remplace: [], panneaux: [],
    /** @param {HTMLElement} el */
    monter(el) {
      hote = el;
      choix = false;
      q = '';
      fermerZones(app);
      modeTraces(app, true);
      champ = /** @type {HTMLInputElement} */ (creer('input', { id: 'n2-ski-champ' }));
      champ.type = 'search'; champ.placeholder = 'Rechercher un domaine'; champ.autocomplete = 'off';
      champ.setAttribute('aria-label', 'Rechercher un domaine');
      champ.addEventListener('input', () => agir('recherche', () => { q = champ?.value || ''; dessiner(); }));
      corps = creer('div');
      hote.append(champ, corps);
      agir('tracés des domaines', () => app.domainsLayer?.show({ domainId: null, sectorId: null }));
      if (tri === 'near' && !data) charger();
      dessiner();
      arret = suivre(() => { const s = app.domains?.get(); return [s?.status, s?.result, s?.error]; }, dessiner);
    },
    actualiser() { dessiner(); },
    demonter() {
      arret?.(); arret = null;
      modeTraces(app, false);
      hote = corps = champ = null;
      agir('retrait des tracés', () => app.domainsLayer?.hide());
    },
  };
}
