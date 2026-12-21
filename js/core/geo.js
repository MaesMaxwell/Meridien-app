// @ts-check
/**
 * geo.js — petites fonctions géométriques partagées (dedup, vehicle, import). Pures, sans effet de bord.
 * (Module ajouté au plan pour éviter de dupliquer haversine.)
 */

const R = 6371008.8; // rayon moyen de la Terre (m)

/**
 * Distance grand-cercle en mètres entre deux points (degrés).
 * @param {number} lat1 @param {number} lon1 @param {number} lat2 @param {number} lon2
 * @returns {number} NaN si une entrée n'est pas finie
 */
export function haversineM(lat1, lon1, lat2, lon2) {
  const p = Math.PI / 180;
  const dLat = (lat2 - lat1) * p, dLon = (lon2 - lon1) * p;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Longueur d'une polyligne en mètres (points {lat,lon}).
 * @param {{lat:number,lon:number}[]} points
 * @returns {number} 0 pour moins de 2 points
 */
export function pathLengthM(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) {
    const s = haversineM(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon);
    if (Number.isFinite(s)) d += s;
  }
  return d;
}
