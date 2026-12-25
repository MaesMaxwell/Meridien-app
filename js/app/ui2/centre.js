// @ts-check
/**
 * ui2/centre.js — centre de la partie VISIBLE de la carte quand la feuille neuve en cache le bas. La pastille du haut et le tri
 * « près de moi » nomment ainsi ce que l'on voit, pas le point caché sous la feuille.
 */

/** Bande (px) sous laquelle la feuille couvre presque tout : on garde alors le centre de la carte. */
const BANDE_MINI = 80;

/**
 * @param {any} map
 * @returns {{lat:number, lon:number}|null} null : pas de feuille, feuille presque pleine ou mesure impossible (centre de la carte)
 */
export function centreVisible(map) {
  try {
    const feuille = document.getElementById('n2-ecran');
    if (!feuille || feuille.hidden) return null;
    const boite = map.getContainer().getBoundingClientRect();
    // La pastille borne le haut quand elle est affichée ; sinon le haut de la carte.
    const pastille = document.getElementById('zone-chip')?.getBoundingClientRect();
    const haut = pastille && pastille.height > 0 ? Math.max(0, pastille.bottom - boite.top) : 0;
    const bas = Math.min(boite.height, feuille.getBoundingClientRect().top - boite.top);
    if (!(bas - haut >= BANDE_MINI)) return null;
    const p = map.unproject([boite.width / 2, (haut + bas) / 2]);
    return Number.isFinite(p.lat) && Number.isFinite(p.lng) ? { lat: p.lat, lon: p.lng } : null;
  } catch (e) {
    console.error('ui2/centre | centre visible illisible', e);
    return null;
  }
}

/**
 * Rectangle de la carte visible au-dessus de la feuille (la carte ne tourne pas : deux coins suffisent).
 * @param {any} map
 * @returns {number[]|null} [ouest, sud, est, nord] ; null : pas de feuille, feuille presque pleine ou mesure impossible
 */
export function empriseVisible(map) {
  try {
    const feuille = document.getElementById('n2-ecran');
    if (!feuille || feuille.hidden) return null;
    const boite = map.getContainer().getBoundingClientRect();
    const bas = Math.min(boite.height, feuille.getBoundingClientRect().top - boite.top);
    if (!(bas >= BANDE_MINI)) return null;
    const a = map.unproject([0, bas]), b = map.unproject([boite.width, 0]);
    const r = [a.lng, a.lat, b.lng, b.lat];
    return r.every(Number.isFinite) ? r : null;
  } catch (e) {
    console.error('ui2/centre | zone visible illisible', e);
    return null;
  }
}

/**
 * Centre visible, sinon centre de la carte.
 * @param {{[k:string]:any}} app @returns {{lat:number, lon:number}}
 */
export function centreVu(app) {
  const v = app.n2Centre?.();
  if (v) return v;
  const c = app.map.getCenter();
  return { lat: c.lat, lon: c.lng };
}
