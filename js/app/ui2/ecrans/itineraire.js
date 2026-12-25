// @ts-check
/**
 * ui2/ecrans/itineraire.js — fiche d'un itinéraire (maquette 10) : avancement, « Suivre », source et licence, portions avec leur km.
 * Toucher une portion la montre sur la carte.
 */
import { creer, etat } from '../ecran.js';
import { agir, bouton, ligne, presser } from './commun.js';
import { barre, cadrer, fermerZones, modeTraces } from './l4.js';
import { bandeau, copieLocale, famille, pct, surveiller } from './itineraires-etat.js';
import { routeKm } from '../../routes-view.js';
import { fmtDay } from '../../format.js';
import { showToast } from '../../toast.js';
import { dayKey } from '../../../core/progress.js';
import { missingRegionName } from '../../../core/territories.js';

/** @param {number} t date en secondes */
const jour = (t) => fmtDay(dayKey(t));

/**
 * « Suivre » : l'écran Partir avec cet itinéraire ; sans lui (écran non installé), le panneau du direct avec l'itinéraire choisi.
 * @param {any} app @param {any} n2 @param {string} id
 */
export async function suivreItineraire(app, n2, id) {
  try {
    if (n2.a('partir')) { n2.go('partir', { itineraire: id }, { racine: true }); return; }
    presser(n2, 'btn-live');
    await app.followRoute.refresh(); // la liste du direct se remplit à l'ouverture
    const select = /** @type {HTMLSelectElement} */ (document.getElementById('live-route'));
    select.value = id;
    if (select.value !== id) throw new Error('itinéraire absent de la liste du direct');
    select.dispatchEvent(new Event('change'));
  } catch (e) {
    console.error('ui2/itineraire | suivi impossible | id=%s', id, e);
    showToast('Impossible de choisir cet itinéraire : choisis-le dans la liste de la sortie.', { ms: 6000 });
  }
}

/** @param {{app:{[k:string]:any}, n2:any}} ctx */
export default function ecran(ctx) {
  const { app, n2 } = ctx;
  /** @type {HTMLElement|null} */ let hote = null;
  /** @type {(()=>void)|null} */ let arret = null;
  let id = '', source = false, cadre = false;
  /** @type {(()=>void)|null} */ let suivi = null;
  const copie = copieLocale(app, () => dessiner());

  /**
   * Récompense de l'itinéraire : « Dévoiler » tant qu'elle attend (pendant une sortie, elle attend l'arrêt), la région à installer, les exploits restants, « Revoir » ensuite.
   * @param {HTMLElement} h
   */
  function recompense(h) {
    const fete = app.n2Fete;
    if (!fete) return;
    const e = fete.etatDe(id);
    for (const g of e.groupes) {
      if (g.pretes.length && e.sortie) {
        h.append(creer('p', { classe: 'n2-fort', texte: 'Réussi : ta récompense attend l\'arrêt de la sortie.' }));
      } else if (g.pretes.length) {
        const b = bouton('n2-btn', g.communes.length || g.contours.length ? 'Dévoiler la récompense' : `Recevoir +${g.xp} XP`, () => fete.proposer(g.id));
        h.append(creer('p', { classe: 'n2-fort', texte: 'Réussi : ta récompense t\'attend.' }), b);
      } else if (g.attente.length) {
        h.append(creer('p', { classe: 'n2-sous', texte: 'Réussi : installe la région pour lever le voile.' }), bouton('n2-lien', 'Voir les régions', () => presser(n2, 'btn-regions')));
      }
    }
    if (e.restants > 0) h.append(creer('p', { classe: 'n2-sous', texte: `Encore ${e.restants} tracé${e.restants > 1 ? 's' : ''} à réussir pour ouvrir la zone.` }));
    if ((e.revoir.length || e.zoneOuverte) && !e.sortie) h.append(bouton('n2-lien', 'Revoir le voile se lever', () => { void fete.revoir(id); }));
  }

  /** Portions dans l'ordre, chacune avec son point kilométrique. @param {HTMLElement} h @param {any} route @param {any} res */
  function portions(h, route, res) {
    let debut = 0;
    route.portions.forEach((/** @type {any} */ p, /** @type {number} */ i) => {
      const r = res?.portions[i];
      const [marque, mot] = r?.done ? ['●', `Validée${r.doneAt === null ? '' : ' le ' + jour(r.doneAt)}`]
        : r && r.ratio > 0 ? ['◐', `Commencée : ${pct(r.ratio)} % sur ${pct(app.cfg.routes.portionDoneRatio)} % requis`] : ['○', 'À faire'];
      // Le nom publié répète les kilomètres, déjà écrits à gauche.
      const l = ligne({ titre: String(p.name).replace(/\s*·\s*km\s.*$/, ''), sous: `${marque} ${mot} · ${routeKm(p.lenM)}`, ouvrir: () => cadrer(app, p.ext) });
      l.prepend(creer('span', { classe: 'n2-km', texte: `km ${Math.round(debut / 1000)}` }));
      h.append(l);
      debut += p.lenM;
    });
  }

  function dessiner() {
    if (!hote) return;
    const s = app.routes?.get();
    if (!s || s.status === 'off') { etat(hote, 'vide', 'Aucun itinéraire publié pour l\'instant.'); return; }
    copie.lire();
    const h = creer('div', { classe: 'n2-l4' });
    bandeau(app, h, copie);
    const route = copie.data?.routes.find((/** @type {any} */ r) => r.id === id);
    if (!route) {
      if (copie.data) h.append(creer('p', { classe: 'n2-sous', texte: 'Cet itinéraire n\'est plus publié.' }));
      hote.replaceChildren(h);
      return;
    }
    const res = s.result?.routes.find((/** @type {any} */ r) => r.id === id) ?? null;
    const ratio = res ? res.ratio : 0, n = route.portions.length;
    n2.entete({ titre: route.name });
    const resume = creer('p', { classe: 'n2-sous' });
    resume.append(creer('b', { classe: 'n2-pct', texte: `${pct(ratio)} %` }), creer('span', { texte: ` · ${routeKm(res ? res.doneM : 0)} validés sur ${routeKm(route.lenM)} · ${famille(route.families)}` }));
    h.append(resume, barre(ratio), creer('p', { classe: 'n2-sous', texte: `${route.ref} · ${res ? res.portionsDone : 0} / ${n} portion${n > 1 ? 's' : ''}` }));
    if (res?.done) h.append(creer('p', { classe: 'n2-fort', texte: res.doneAt === null ? 'Terminé' : `Terminé le ${jour(res.doneAt)}` }));
    recompense(h);
    const manque = missingRegionName(app.catalog, app.territories, route.ext);
    if (manque) {
      h.append(creer('p', { classe: 'n2-sous', texte: `Pas de fond de carte ici : installe la région ${manque}.` }), bouton('n2-lien', 'Voir les régions', () => presser(n2, 'btn-regions')));
    }
    const actions = creer('div', { classe: 'n2-liens n2-actions' }); // « Suivre » reste à l'écran (petit téléphone)
    const lien = bouton('n2-lien', 'Source et licence', () => { source = !source; dessiner(); });
    lien.setAttribute('aria-expanded', String(source));
    actions.append(bouton('n2-btn n2-plein', 'Suivre', () => { void suivreItineraire(app, n2, id); }), lien);
    h.append(actions);
    if (source) {
      h.append(creer('p', { classe: 'n2-sous', texte: `Origine : ${route.source.origine} · Licence : ${route.source.licence}` }));
      // Adresse limitée à http(s) par loadRoutes ; ouverte seulement sur un toucher.
      if (route.source.url) {
        const a = /** @type {HTMLAnchorElement} */ (creer('a', { classe: 'n2-lien', texte: 'Voir la source' }));
        a.href = route.source.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        h.append(a);
      }
    }
    portions(h, route, res);
    hote.replaceChildren(h);
    n2.mesurer();
    if (!cadre) { cadre = true; setTimeout(() => { if (hote) cadrer(app, route.ext); }, 60); } // une fois, feuille en place
  }

  return {
    id: 'itineraire', titre: 'Itinéraire', retour: 'itineraires', hauteur: /** @type {const} */ ('moitie'), pret: true, remplace: [], panneaux: [],
    /** @param {HTMLElement} el @param {any} [p] */
    monter(el, p) {
      hote = el;
      id = String(p?.id ?? '');
      source = cadre = false;
      fermerZones(app);
      modeTraces(app, true);
      agir('tracé de l\'itinéraire', () => app.routesLayer?.show({ routeId: id }));
      dessiner();
      arret = surveiller(app, dessiner);
      suivi = app.recompenses?.abonner(() => agir('récompense de l\'itinéraire', dessiner)) ?? null;
    },
    actualiser() { dessiner(); },
    demonter() {
      arret?.(); arret = null;
      suivi?.(); suivi = null;
      modeTraces(app, false);
      hote = null;
      agir('retrait des tracés', () => app.routesLayer?.hide());
    },
  };
}
