// @ts-check
/**
 * recenter.js — calcul pur du recentrage de la carte sur la position de l'utilisateur (aucun DOM, aucun réseau).
 * Retour toujours structuré : { ok, error, data }.
 */

/** Zoom en dessous duquel un recentrage rezoome (carte « dézoomée à fond »). */
export const RECENTER_MIN_ZOOM = 14;
/** Zoom appliqué quand la carte est plus dézoomée que RECENTER_MIN_ZOOM. */
export const RECENTER_TARGET_ZOOM = 15;

/**
 * Cible d'un recentrage : centre = position, zoom = 15 si la carte est plus dézoomée que 14, sinon zoom actuel conservé.
 * @param {{lat:number, lon:number}|null|undefined} pos dernière position connue
 * @param {number} currentZoom zoom actuel de la carte
 * @returns {{ok:boolean, error:string|null, data:{center:[number, number], zoom:number}|null}}
 */
export function recenterTarget(pos, currentZoom) {
  try {
    if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon) || Math.abs(pos.lat) > 90 || Math.abs(pos.lon) > 180) {
      return { ok: false, error: 'Position inconnue pour l\'instant', data: null };
    }
    const z = Number.isFinite(currentZoom) ? currentZoom : 0;
    return { ok: true, error: null, data: { center: [pos.lon, pos.lat], zoom: z < RECENTER_MIN_ZOOM ? RECENTER_TARGET_ZOOM : z } };
  } catch (e) {
    console.error('recenter | calcul de la cible impossible', e);
    return { ok: false, error: 'Position inconnue pour l\'instant', data: null };
  }
}
