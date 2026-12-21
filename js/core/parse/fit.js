// @ts-check
/**
 * parse/fit.js — POINT D'EXTENSION pour le format FIT (Garmin). NON IMPLÉMENTÉ (décision utilisateur du 2026-12-10 : reporté).
 *
 * Contrat à respecter le jour où le parseur sera écrit (identique à parseGpx / parseTcx) :
 *   parseFit(bytes: Uint8Array) -> {ok:true, error:null, data:{points, segmentStarts, activityTypeRaw, name, skipped, warnings}}
 * Pour l'activer : passer FIT_SUPPORTED à true et remplacer le corps de parseFit ; import.js le dispatche déjà.
 * Tant que FIT_SUPPORTED est false, import.js ne lit même pas les fichiers .fit / .fit.gz : il les compte comme
 * « non supportés » (message clair pour l'utilisateur, sans erreur).
 */

/** Le format FIT est-il pris en charge ? */
export const FIT_SUPPORTED = false;

/** Message affiché à l'utilisateur pour les fichiers FIT. */
export const FIT_UNSUPPORTED_MESSAGE = 'format FIT non supporté pour le moment (utiliser un export GPX ou TCX)';

/**
 * @param {Uint8Array} _bytes
 * @returns {{ok:false, error:string, data:null, code:'unsupported'}}
 */
export function parseFit(_bytes) {
  return { ok: false, error: FIT_UNSUPPORTED_MESSAGE, data: null, code: 'unsupported' };
}
