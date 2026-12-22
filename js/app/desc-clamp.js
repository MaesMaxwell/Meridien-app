// @ts-check
/**
 * desc-clamp.js — description longue d'un lieu repliée à 3 lignes (fiche de commune, feuille du lieu). Un toucher sur
 * « Lire la suite » (ou sur le texte) affiche le reste. Le texte n'est jamais modifié : seul l'attribut `data-replie` est
 * posé ou retiré (CSS). Contrat : ne lève jamais ; au pire la description reste affichée en entier.
 */

/** Caractères par ligne sur un écran de 390 px, estimation prudente (sert seulement si l'élément n'est pas mesurable). */
const CAR_PAR_LIGNE = 40;

/**
 * Le texte dépasse-t-il 3 lignes ? Mesure de l'élément replié quand il est affiché, sinon estimation sur la longueur.
 * @param {any} p paragraphe de la description, déjà replié
 * @returns {boolean}
 */
function depasse(p) {
  if (p.clientHeight > 0) return p.scrollHeight > p.clientHeight + 1;
  return String(p.textContent).split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / CAR_PAR_LIGNE)), 0) > 3;
}

/**
 * Replie la description et branche son bouton ; bouton masqué si le texte tient en 3 lignes. Rappelable sur les mêmes
 * éléments (la feuille du lieu les réutilise) : chaque appel repart de l'état replié.
 * @param {any} p paragraphe de la description (texte déjà posé) @param {any} bouton bouton de dépliage
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function replierDescription(p, bouton) {
  try {
    let ouvert = false;
    const poser = () => {
      if (ouvert) p.removeAttribute('data-replie'); else p.setAttribute('data-replie', '');
      bouton.textContent = ouvert ? 'Réduire' : 'Lire la suite';
      bouton.setAttribute('aria-expanded', ouvert ? 'true' : 'false');
    };
    const basculer = () => {
      try { ouvert = !ouvert; poser(); if (!ouvert) p.scrollTop = 0; }
      catch (e) { console.error('desc-clamp | dépliage impossible | reason=%s', e instanceof Error ? e.message : String(e), e); }
    };
    poser();
    bouton.hidden = true;
    bouton.onclick = null; p.onclick = null;
    if (!p.textContent) return { ok: true, error: null, data: null };
    const mesurer = () => {
      try {
        if (ouvert || !depasse(p)) return;
        bouton.hidden = false;
        bouton.onclick = basculer; p.onclick = basculer;
      } catch (e) { console.error('desc-clamp | mesure impossible | reason=%s', e instanceof Error ? e.message : String(e), e); }
    };
    // La fiche n'est pas encore à l'écran au moment de sa construction : mesurer à l'image suivante.
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(mesurer); else mesurer();
    return { ok: true, error: null, data: null };
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    console.error('desc-clamp | repli impossible | reason=%s', m, e);
    return { ok: false, error: m, data: null };
  }
}
