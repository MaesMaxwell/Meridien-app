// @ts-check
/**
 * recenter.js — calcul pur du recentrage de la carte sur la position de l'utilisateur (aucun DOM, aucun réseau).
 * Retour toujours structuré : { ok, error, data }.
 */

/** Zoom en dessous duquel un recentrage rezoome (carte « dézoomée à fond »). */
export const RECENTER_MIN_ZOOM = 14;
/** Zoom appliqué quand la carte est plus dézoomée que RECENTER_MIN_ZOOM. */
export const RECENTER_TARGET_ZOOM = 15;
/** Zoom « vue d'ensemble » de la nouvelle interface : les limites de communes restent à l'écran (absentes aux zooms serrés). */
export const OVERVIEW_ZOOM = 12.5;

/**
 * Cible d'un recentrage : centre = position, zoom = 15 si la carte est plus dézoomée que 14, sinon zoom actuel conservé.
 * Avec `overviewZoom` : zoom = `overviewZoom` si la carte est plus dézoomée que lui, sinon zoom actuel conservé.
 * @param {{lat:number, lon:number}|null|undefined} pos dernière position connue
 * @param {number} currentZoom zoom actuel de la carte
 * @param {number} [overviewZoom] zoom de vue d'ensemble, facultatif (absent ou non numérique : règle 14 / 15)
 * @returns {{ok:boolean, error:string|null, data:{center:[number, number], zoom:number}|null}}
 */
export function recenterTarget(pos, currentZoom, overviewZoom) {
  try {
    if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon) || Math.abs(pos.lat) > 90 || Math.abs(pos.lon) > 180) {
      return { ok: false, error: 'Position inconnue pour l\'instant', data: null };
    }
    const z = Number.isFinite(currentZoom) ? currentZoom : 0;
    // La vue d'ensemble remplace à la fois le seuil et le zoom visé.
    const overview = typeof overviewZoom === 'number' && Number.isFinite(overviewZoom);
    const min = overview ? overviewZoom : RECENTER_MIN_ZOOM;
    const target = overview ? overviewZoom : RECENTER_TARGET_ZOOM;
    return { ok: true, error: null, data: { center: [pos.lon, pos.lat], zoom: z < min ? target : z } };
  } catch (e) {
    console.error('recenter | calcul de la cible impossible', e);
    return { ok: false, error: 'Position inconnue pour l\'instant', data: null };
  }
}
