// @ts-check
/**
 * ui2/poi-types.js — « 8 lieux à trouver : 3 parcs, 2 musées, 1 château et 2 autres » (docs/CORRECTION_ACCUEIL_DEPART.md, étape 5).
 * Texte pur : ni page, ni carte, ni réseau. La fonction ne reçoit QUE des catégories, jamais des lieux : elle ne peut donc pas laisser
 * passer le nom d'un lieu non découvert, et aucune valeur reçue n'est recopiée dans la phrase. Ne lève jamais.
 */

/**
 * Catégories, dans l'ordre de la légende (poi-icons.js, POI_CATS) : [catégorie, un, plusieurs].
 * @type {ReadonlyArray<readonly [string, string, string]>}
 */
export const POI_TYPE_FORMS = Object.freeze([
  ['monument', 'monument', 'monuments'],
  ['castle', 'château', 'châteaux'],
  ['museum', 'musée', 'musées'],
  ['attraction', 'site touristique', 'sites touristiques'],
  ['culture', 'lieu culturel', 'lieux culturels'],
  ['religion', 'lieu de culte', 'lieux de culte'],
  ['memorial', 'mémorial', 'mémoriaux'],
  ['square', 'place', 'places'],
  ['station', 'gare', 'gares'],
  ['park', 'parc', 'parcs'],
  ['forest', 'forêt', 'forêts'],
  ['viewpoint', 'point de vue', 'points de vue'],
  ['water', "plan d'eau", "plans d'eau"],
  ['peak', 'sommet', 'sommets'],
  ['refuge', 'refuge', 'refuges'],
]);

/** Nombre de types nommés au plus ; le reste devient « et N autres ». */
const MAX_TYPES = 3;

/**
 * Phrase des lieux à trouver d'une commune.
 * @param {string[]} cats une catégorie par lieu non découvert (une catégorie inconnue compte dans « autres »)
 * @returns {{ok:true, error:null, data:string}|{ok:false, error:string, data:null}} data vide : aucun lieu à trouver
 */
export function poiTypesText(cats) {
  try {
    if (!Array.isArray(cats)) return { ok: false, error: 'liste de catégories attendue', data: null };
    const total = cats.length;
    if (total === 0) return { ok: true, error: null, data: '' };
    const top = POI_TYPE_FORMS.map(([cat, one, many]) => ({ n: cats.filter((c) => c === cat).length, one, many }))
      .filter((t) => t.n > 0)
      .sort((a, b) => b.n - a.n) // tri stable : à égalité, l'ordre de la légende
      .slice(0, MAX_TYPES);
    const head = `${total} ${total > 1 ? 'lieux' : 'lieu'} à trouver`;
    if (top.length === 0) return { ok: true, error: null, data: head };
    const parts = top.map((t) => `${t.n} ${t.n > 1 ? t.many : t.one}`);
    const rest = total - top.reduce((s, t) => s + t.n, 0);
    if (rest > 0) parts.push(`${rest} ${rest > 1 ? 'autres' : 'autre'}`);
    const last = parts.pop();
    return { ok: true, error: null, data: `${head} : ${parts.length ? `${parts.join(', ')} et ${last}` : last}` };
  } catch (e) {
    console.error('ui2/poi-types | phrase impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
