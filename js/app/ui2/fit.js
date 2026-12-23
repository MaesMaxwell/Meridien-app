// @ts-check
/**
 * ui2/fit.js — réduit un texte par paliers jusqu'à ce qu'il tienne dans sa boîte (docs/CONCEPTION_INTERFACE_PLAQUE.md §6).
 * Les polices condensées prévues n'existent pas sur tous les appareils : sans ce repli, un mot serait coupé.
 */

/**
 * Applique la première taille (jetons CSS) à laquelle aucun des éléments ne déborde ; la dernière sinon.
 * @param {HTMLElement[]} els éléments qui doivent rester de la même taille
 * @param {string[]} sizes noms de jetons, du plus grand au plus petit (ex. '--n2-t4')
 * @returns {{ok:boolean, error:string|null, data:string|null}} data = jeton retenu
 */
export function fitText(els, sizes) {
  try {
    let used = null;
    for (const size of sizes) {
      used = size;
      for (const e of els) e.style.fontSize = `var(${size})`;
      if (els.every((e) => e.scrollWidth <= e.clientWidth)) break;
    }
    return { ok: true, error: null, data: used };
  } catch (e) {
    console.error('ui2/fit | ajustement impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
