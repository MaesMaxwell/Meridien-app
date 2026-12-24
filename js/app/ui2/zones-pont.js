// @ts-check
/**
 * ui2/zones-pont.js — le « présentateur » de zones-view.js pour les écrans neufs : garde la dernière description (liste, fiche) et le
 * dernier message, et prévient les écrans abonnés. zones-view.js garde l'état et les actions ; rien n'est dessiné ici.
 * Un seul pont par application. Aucune exception ne sort.
 */

/** @typedef {'liste'|'fiche'|'message'} Quoi */

const ponts = new WeakMap();

/** @param {{[k:string]:any}} app */
export function pontZones(app) {
  let p = ponts.get(app);
  if (p) return p;
  /** @type {Set<(q:Quoi)=>void>} */ const abonnes = new Set();
  let installe = false;
  /** @param {Quoi} q */
  const dire = (q) => {
    for (const fn of [...abonnes]) { try { fn(q); } catch (e) { console.error('ui2/zones-pont | abonné en échec | quoi=%s', q, e); } }
  };
  p = {
    /** @type {any} dernière liste (lignes gardées quand la suivante n'en apporte pas) */ liste: null,
    /** @type {any} */ fiche: null,
    /** @type {{texte:string, erreur:boolean}|null} message hors rendu, effacé à chaque liste */ message: null,
    /** Branche le présentateur (une fois). Lève si la vue des zones manque : l'écran appelant reste alors absent. */
    installer() {
      if (installe) return;
      if (!app.zonesView?.presenter) throw new Error('vue des zones indisponible');
      const r = app.zonesView.presenter({
        /** @param {any} l */
        liste(l) {
          const avant = p.liste;
          p.message = null;
          p.liste = l.lignes || !avant ? l : { ...avant, etat: l.etat, message: l.message, erreur: l.erreur };
          if (l.fil === undefined && avant) p.liste = { ...p.liste, fil: avant.fil };
          dire('liste');
        },
        /** @param {any} f */
        fiche(f) { p.fiche = f; dire('fiche'); },
        /** @param {string} texte @param {boolean} erreur */
        message(texte, erreur) { p.message = texte ? { texte, erreur } : null; dire('message'); },
      });
      if (r && r.ok === false) throw new Error(String(r.error));
      installe = true;
    },
    /** Rend le dessin à zones-view.js (échec de la coquille). */
    retirer() {
      try { if (installe) app.zonesView.presenter(null); } catch (e) { console.error('ui2/zones-pont | retrait impossible', e); }
      installe = false; abonnes.clear(); p.liste = p.fiche = p.message = null;
    },
    /** @param {(q:Quoi)=>void} fn @returns {()=>void} désabonnement */
    abonner(fn) { abonnes.add(fn); return () => { abonnes.delete(fn); }; },
  };
  ponts.set(app, p);
  return p;
}
