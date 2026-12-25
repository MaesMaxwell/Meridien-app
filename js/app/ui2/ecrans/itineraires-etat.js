// @ts-check
/**
 * ui2/ecrans/itineraires-etat.js — ce que les écrans d'itinéraires partagent : copie locale des noms et tracés, message et bouton selon
 * l'état du contrôleur (mêmes phrases et mêmes cas que routes-view.js), pourcentage.
 */
import { creer } from '../ecran.js';
import { bouton } from './commun.js';
import { suivre } from './l4.js';
import { fmtBytes, fmtInt } from '../../format.js';

/** Pourcentage entier, jamais arrondi vers le haut, comme l'ancienne interface. @param {number} r 0..1 */
export const pct = (r) => Math.floor(Math.max(0, Math.min(1, r)) * 100 + 1e-9);

/** Famille d'un itinéraire en toutes lettres. @param {string[]} f */
export const famille = (f) => (f.length > 1 ? 'à pied et à vélo' : f[0] === 'velo' ? 'à vélo' : 'à pied');

/**
 * Copie locale des itinéraires, relue quand sa version change.
 * @param {any} app @param {()=>void} dessiner appelé à l'arrivée des données
 */
export function copieLocale(app, dessiner) {
  const c = { /** @type {any} */ data: null, erreur: '', sha: '', enCours: false,
    /** Demande la lecture si la version a changé. */
    lire() {
      const sha = app.routes?.get()?.sha256 || '';
      if (!sha) { c.data = null; c.sha = ''; c.erreur = ''; return; }
      if (c.enCours || (c.sha === sha && (c.data || c.erreur))) return;
      c.enCours = true; c.sha = sha; c.erreur = '';
      void Promise.resolve().then(() => app.routes.getData()).then((r) => {
        if (r.ok) c.data = r.data; else { c.data = null; c.erreur = r.error; console.error('ui2/itineraires | copie illisible | %s', r.error); }
      }).catch((e) => { c.data = null; c.erreur = 'lecture impossible'; console.error('ui2/itineraires | copie illisible', e); })
        .then(() => { c.enCours = false; dessiner(); }).catch((e) => console.error('ui2/itineraires | affichage impossible', e));
    },
    oublier() { c.sha = ''; c.erreur = ''; },
  };
  return c;
}

/** Surveille le contrôleur et la connexion. @param {any} app @param {()=>void} dessiner @returns {()=>void} arrêt */
export function surveiller(app, dessiner) {
  return suivre(() => {
    const s = app.routes?.get();
    return [s?.status, s?.result, s?.error, s?.sha256, s?.download?.loaded, s?.downloadError, s?.progress?.done, s?.deferred, s?.updateAvailable, navigator.onLine, app.liveUi?.state()];
  }, dessiner);
}

/**
 * Message, avancement et bouton selon l'état (télécharger, mettre à jour, réessayer).
 * @param {any} app @param {HTMLElement} h @param {ReturnType<typeof copieLocale>} copie
 */
export function bandeau(app, h, copie) {
  const s = app.routes.get();
  const horsLigne = typeof navigator !== 'undefined' && navigator.onLine === false;
  let texte = '', erreur = false, libelle = '', relancer = false;
  /** @type {{v:number,max:number}|null} */ let prog = null;
  if (s.download) {
    texte = `Téléchargement des itinéraires… ${fmtBytes(s.download.loaded)} sur ${fmtBytes(s.download.total)}`;
    prog = { v: s.download.loaded, max: s.download.total || 1 };
  } else if (s.status === 'absent') {
    if (s.downloadError) { texte = 'Téléchargement impossible : ' + s.downloadError; erreur = true; libelle = 'Réessayer'; }
    else { texte = 'Les itinéraires ne sont pas encore sur ce téléphone. Une fois téléchargés, ils marchent hors ligne.'; libelle = `Télécharger les itinéraires (${fmtBytes(s.bytes)})`; }
    if (horsLigne) texte += ' Tu es hors ligne : connecte-toi pour les télécharger.';
  } else {
    if (s.deferred) texte = `${s.result ? 'La progression sera mise à jour' : 'La progression n\'est pas encore calculée : elle le sera'} plus tard (${s.deferred}).`;
    else if (s.status === 'loading') {
      texte = s.progress ? `Calcul… ${fmtInt(s.progress.done)} / ${fmtInt(s.progress.total)} sorties` : 'Calcul en cours…';
      if (s.progress) prog = { v: s.progress.done, max: s.progress.total || 1 };
    } else if (s.status === 'error') { texte = 'Calcul des itinéraires impossible : ' + s.error; erreur = true; libelle = 'Réessayer'; relancer = true; }
    if (s.updateAvailable && s.status !== 'error') {
      if (s.downloadError) { texte = `Mise à jour impossible (${s.downloadError}). La version précédente reste utilisée.`; erreur = true; }
      else texte = (texte ? texte + ' ' : '') + 'Une nouvelle version des itinéraires est disponible.';
      if (horsLigne) texte += ' Tu es hors ligne.';
      libelle = `Mettre à jour (${fmtBytes(s.bytes)})`;
    }
  }
  if (copie.erreur && !erreur) { texte = 'Itinéraires illisibles : ' + copie.erreur; erreur = true; libelle = 'Réessayer'; relancer = true; }
  if (texte) {
    const p = creer('p', { classe: 'n2-sous', texte });
    p.setAttribute('role', erreur ? 'alert' : 'status');
    h.append(p);
  }
  if (prog) {
    const b = /** @type {HTMLProgressElement} */ (creer('progress'));
    b.max = prog.max; b.value = prog.v;
    h.append(b);
  }
  if (libelle) {
    const b = bouton(s.status === 'absent' ? 'n2-btn n2-plein' : 'n2-btn', libelle, () => {
      if (relancer) { copie.oublier(); app.routes.schedule(0); copie.lire(); } else void app.routes.download();
    });
    // Avant le téléchargement, c'est la seule action : elle reste à l'écran même sur un petit téléphone.
    if (s.status !== 'absent') { h.append(b); return; }
    const pied = creer('div', { classe: 'n2-actions' });
    pied.append(b);
    h.append(pied);
  }
}
