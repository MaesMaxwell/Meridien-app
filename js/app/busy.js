// @ts-check
/**
 * busy.js — écran d'attente modal (recalcul de la découverte, import d'une sauvegarde…).
 * Un seul à la fois. Aucune exception ne sort : erreurs loguées.
 */

/**
 * @typedef {Object} BusyApi
 * @property {(o:{title:string, text?:string, onCancel?:(()=>void)|null}) => void} show  ouvre l'écran (barre indéterminée)
 * @property {(done:number, total:number, text?:string) => void} progress
 * @property {(o:{title:string, text:string, action?:{label:string, run:()=>void}|null}) => void} error  affiche une erreur avec action facultative (ex. Réessayer) + « Fermer »
 * @property {(o:{title:string, text:string, primary:{label:string, run:()=>void}, secondary?:{label:string, run:()=>void}|null}) => void} choice  question à deux boutons, sans barre :
 *           le bouton principal ferme l'écran puis exécute `run` ; le secondaire (ex. « Sauvegarder d'abord ») laisse l'écran ouvert (son `run` peut
 *           mettre le texte à jour avec `progress(0, 0, texte)`)
 * @property {() => void} hide
 * @property {() => boolean} isOpen
 */

/** @returns {BusyApi} */
export function createBusy() {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const root = $('busy'), title = $('busy-title'), text = $('busy-text');
  const bar = /** @type {HTMLProgressElement} */ ($('busy-bar'));
  const action = /** @type {HTMLButtonElement} */ ($('busy-action')), cancel = /** @type {HTMLButtonElement} */ ($('busy-cancel'));
  const alt = /** @type {HTMLButtonElement|null} */ (document.getElementById('busy-alt')); // bouton secondaire (écran de choix), absent = ignoré
  /** @type {(()=>void)|null} */ let onAlt = null;
  if (alt) alt.addEventListener('click', () => { try { if (onAlt) onAlt(); } catch (e) { console.error('busy | action secondaire', e); } });
  /** @type {(()=>void)|null} */ let onCancel = null;
  /** @type {(()=>void)|null} */ let onAction = null;
  cancel.addEventListener('click', () => { try { if (onCancel) onCancel(); } catch (e) { console.error('busy | annulation', e); } });
  action.addEventListener('click', () => { try { const f = onAction; hide(); if (f) f(); } catch (e) { console.error('busy | action', e); } });

  function hide() { root.hidden = true; onCancel = null; onAction = null; onAlt = null; action.hidden = true; cancel.hidden = true; if (alt) alt.hidden = true; }

  return {
    show(o) {
      try {
        title.textContent = o.title; text.textContent = o.text ?? '';
        bar.hidden = false; bar.removeAttribute('value');
        onCancel = o.onCancel ?? null; cancel.hidden = !onCancel; cancel.textContent = 'Interrompre';
        action.hidden = true; onAction = null;
        if (alt) { alt.hidden = true; onAlt = null; }
        root.hidden = false;
      } catch (e) { console.error('busy | affichage', e); }
    },
    choice(o) {
      try {
        title.textContent = o.title; text.textContent = o.text;
        bar.hidden = true;
        onCancel = null; cancel.hidden = true;
        onAction = o.primary.run; action.hidden = false; action.textContent = o.primary.label;
        if (alt) { onAlt = o.secondary ? o.secondary.run : null; alt.hidden = !o.secondary; if (o.secondary) alt.textContent = o.secondary.label; }
        root.hidden = false;
      } catch (e) { console.error('busy | choix', e); }
    },
    progress(done, total, t) {
      try {
        if (total > 0) bar.value = (100 * done) / total; else bar.removeAttribute('value');
        if (t !== undefined) text.textContent = t;
      } catch (e) { console.error('busy | progression', e); }
    },
    error(o) {
      try {
        title.textContent = o.title; text.textContent = o.text;
        bar.hidden = true;
        // Bouton d'action (ex. « Réessayer ») + bouton « Fermer » qui referme l'écran sans rien faire.
        onAction = o.action ? o.action.run : null;
        action.hidden = !o.action; if (o.action) action.textContent = o.action.label;
        if (alt) { alt.hidden = true; onAlt = null; }
        cancel.hidden = false; cancel.textContent = 'Fermer'; onCancel = hide;
        root.hidden = false;
      } catch (e) { console.error('busy | erreur', e); }
    },
    hide() { try { hide(); } catch (e) { console.error('busy | masquage', e); } },
    isOpen: () => !root.hidden,
  };
}
