// @ts-check
/**
 * toast.js — bandeaux discrets et temporaires (gain d'XP, passage de niveau, ville maîtrisée). Aucun son.
 * Tout texte passe par `textContent`. Aucune exception ne sort.
 */

/**
 * Affiche un bandeau qui disparaît seul.
 * @param {string} text
 * @param {{kind?:'xp'|'level'|'mastery'|'info', ms?:number}} [o]
 * @returns {void}
 */
export function showToast(text, o = {}) {
  try {
    const host = document.getElementById('toasts');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast ' + (o.kind ?? 'info');
    el.textContent = text;
    host.appendChild(el);
    while (host.children.length > 3) host.firstElementChild?.remove(); // jamais plus de 3 à la fois
    setTimeout(() => { try { el.remove(); } catch (e) { console.debug('toast | retrait du toast impossible (déjà retiré) | ' + (e instanceof Error ? e.message : String(e))); } }, o.ms ?? 4500);
  } catch (e) { console.error('toast | affichage impossible', e); }
}

/** Drapeau anti-bruit : un seul log par session pour reducedMotion(). */
let motionLogged = false;

/** @returns {boolean} l'utilisateur demande-t-il de réduire les animations ? */
export function reducedMotion() {
  try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {
    if (!motionLogged) { motionLogged = true; console.error('toast | lecture de prefers-reduced-motion en échec | ' + (e instanceof Error ? e.message : String(e))); }
    return false;
  }
}
