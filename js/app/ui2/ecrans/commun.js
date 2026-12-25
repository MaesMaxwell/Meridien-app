// @ts-check
/** ui2/ecrans/commun.js — pièces partagées des écrans Chercher, communes et lieux (lot L3). Aucune règle métier. */
import { creer } from '../ecran.js';

/** Libellé sans accent ni casse, pour la recherche. @param {string} s */
export const norm = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Première lettre en capitale (les catégories de lieux sont en minuscules). @param {string} s */
export const majuscule = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** Exécute une action d'un toucher ; un échec est journalisé. @param {string} quoi @param {()=>void} fn */
export function agir(quoi, fn) {
  try { fn(); } catch (e) { console.error('ui2/ecrans | action impossible | quoi=%s', quoi, e); }
}

/** @param {string} classe @param {string} texte @param {()=>void} run */
export function bouton(classe, texte, run) {
  const b = creer('button', { classe, texte });
  b.addEventListener('click', () => agir(texte, run));
  return b;
}

/**
 * Ligne de 48 px : titre, ligne secondaire, valeur à droite, « › » si elle se touche, barre de progression.
 * @param {{titre:string, sous?:string, valeur?:string, part?:number, ouvrir?:()=>void, marque?:string}} o
 */
export function ligne(o) {
  const l = creer(o.ouvrir ? 'button' : 'div', { classe: 'n2-rang' });
  const t = creer('span', { classe: 'n2-rang-t' });
  t.append(creer('b', { texte: o.titre }));
  if (o.sous) t.append(creer('small', { texte: o.sous }));
  if (o.part !== undefined) {
    const barre = creer('span', { classe: 'n2-barre' }), i = creer('i');
    i.style.width = Math.max(o.part > 0 ? 1 : 0, Math.min(100, o.part * 100)).toFixed(1) + '%';
    barre.append(i); t.append(barre);
  }
  l.append(t);
  if (o.valeur) l.append(creer('span', { classe: 'n2-rang-n', texte: o.valeur }));
  if (o.ouvrir) {
    const c = creer('span', { classe: 'n2-rang-c', texte: o.marque || '›' });
    c.setAttribute('aria-hidden', 'true');
    l.append(c);
    const ouvrir = o.ouvrir;
    l.addEventListener('click', () => agir(o.titre, ouvrir));
  }
  return l;
}

/**
 * Pastille orange d'un itinéraire dont la récompense n'est pas encore dévoilée : ajoutée à sa ligne, avant la valeur et le chevron.
 * @param {any} app @param {string} routeId @param {HTMLElement} rang ligne construite par `ligne` @returns {HTMLElement} la ligne
 */
export function pastille(app, routeId, rang) {
  try {
    if (!app.recompenses?.itinerairesAFeter?.().has(routeId)) return rang;
    const p = creer('span', { classe: 'n2-pastille' });
    p.setAttribute('role', 'img');
    p.setAttribute('aria-label', 'Récompense à dévoiler');
    const avant = rang.querySelector?.('.n2-rang-n') ?? rang.querySelector?.('.n2-rang-c');
    if (avant) rang.insertBefore(p, avant); else rang.append(p);
  } catch (e) { console.error('ui2/ecrans | pastille de récompense illisible | id=%s', routeId, e); }
  return rang;
}

/**
 * Les cinq onglets de Chercher. Ski et Itinéraires gardent leurs conditions d'apparition.
 * Un onglet dont l'écran existe l'ouvre ; sinon `local` montre le contenu dans l'écran courant.
 * @param {any} app @param {any} n2 @param {string} actif @param {(id:string)=>void} [local]
 */
export function onglets(app, n2, actif, local) {
  const barre = creer('div', { classe: 'n2-onglets' });
  barre.setAttribute('role', 'tablist');
  const liste = [['chercher', 'Près de toi'], ['communes', 'Communes']];
  try { if (app.domains?.hasSki()) liste.push(['ski', 'Ski']); } catch (e) { console.error('ui2/ecrans | état du ski illisible', e); }
  try { if (app.routes?.visible()) liste.push(['itineraires', 'Itinéraires']); } catch (e) { console.error('ui2/ecrans | état des itinéraires illisible', e); }
  liste.push(['lieux', 'Lieux']);
  for (const [id, nom] of liste) {
    const b = bouton('n2-onglet', nom, () => {
      if (id === actif) return;
      if (n2.a(id)) n2.go(id, {}, { racine: true });
      else local?.(id);
    });
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(id === actif));
    b.dataset.onglet = id;
    barre.append(b);
  }
  return barre;
}

/**
 * Ouvre un ancien panneau ou déclenche un ancien bouton, après avoir tout fermé. Lève si le bouton manque.
 * @param {any} n2 @param {string} id
 */
export function presser(n2, id) {
  const b = document.getElementById(id);
  if (!b || b.hidden) throw new Error('bouton indisponible : ' + id);
  n2.cacher();
  document.getElementById('btn-map')?.click();
  b.click();
}

/**
 * « Réessayer » des zones : relance leur chargement puis redessine. Un échec de l'un ou de l'autre est journalisé, jamais rejeté.
 * @param {any} app @param {string} quoi écran appelant @param {()=>void} apres
 */
export function relancerZones(app, quoi, apres) {
  void Promise.resolve().then(() => app.relancerZones?.()).then((r) => {
    if (r && r.ok === false) console.error('ui2/ecrans | zones toujours indisponibles | quoi=%s | %s', quoi, r.error);
    apres();
  }).catch((e) => console.error('ui2/ecrans | nouvel essai impossible | quoi=%s', quoi, e));
}
