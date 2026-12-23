// @ts-check
/**
 * route-follow.js — « suis-je sur l'itinéraire choisi ? » pendant une sortie en direct. Cœur pur : aucun DOM, aucune horloge (le
 * temps est celui des positions), aucun réseau. Ne lève jamais.
 *
 * Règle : on ARRIVE sur l'itinéraire dès qu'une position est à `enterM` m ou moins du tracé (la tolérance des itinéraires, 45 m) ;
 * on ne le QUITTE qu'après être resté à plus de `exitM` m (90 m) pendant `exitS` secondes (20 s) d'affilée. Entre les deux, rien ne
 * change : un GPS qui hésite au bord du tracé ne répète pas l'annonce.
 */

/** Distance de sortie (m). */
export const EXIT_M = 90;
/** Durée continue hors du tracé avant de le considérer quitté (s). */
export const EXIT_S = 20;
/** Mètres par degré de latitude. */
const M_PER_DEG = 111320;

/**
 * Distance (m) d'un point au tracé d'un itinéraire : point-à-segment sur chaque portion (les portions ne sont pas reliées entre
 * elles), en projection plane locale centrée sur le point (exacte à l'échelle des distances utiles).
 * @param {{portions:{pts:number[][]}[]}} route `pts` : [lat, lon]
 * @param {number} lat @param {number} lon
 * @returns {number} distance en mètres, ou Infinity si l'entrée est inexploitable
 */
export function distanceToRoute(route, lat, lon) {
  try {
    if (!route || !Array.isArray(route.portions) || !Number.isFinite(lat) || !Number.isFinite(lon)) return Infinity;
    const kx = M_PER_DEG * Math.cos((lat * Math.PI) / 180);
    let best = Infinity; // carré de la distance
    for (const p of route.portions) {
      let ax = 0, ay = 0, first = true;
      for (const q of p.pts) {
        const bx = (q[1] - lon) * kx, by = (q[0] - lat) * M_PER_DEG;
        if (!first) {
          const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
          const t = l > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / l)) : 0;
          const x = ax + t * dx, y = ay + t * dy, d = x * x + y * y;
          if (d < best) best = d;
        }
        ax = bx; ay = by; first = false;
      }
    }
    return Math.sqrt(best);
  } catch (e) {
    console.error('route-follow | distance impossible', e);
    return Infinity;
  }
}

/**
 * Suivi de l'état « sur l'itinéraire » avec hystérésis.
 * @param {{enterM:number, exitM?:number, exitS?:number}} o
 * @returns {{update:(distM:number, t:number)=>{on:boolean, event:'enter'|'exit'|null}, reset:()=>void}}
 */
export function createFollowTracker(o) {
  const enterM = o.enterM, exitM = o.exitM ?? EXIT_M, exitS = o.exitS ?? EXIT_S;
  let on = false;
  /** @type {number|null} début (s) de l'éloignement en cours */ let farSince = null;
  return {
    /** @param {number} distM @param {number} t instant de la position (s) */
    update(distM, t) {
      if (!Number.isFinite(distM) || !Number.isFinite(t)) return { on, event: null };
      if (!on) {
        if (distM <= enterM) { on = true; farSince = null; return { on, event: 'enter' }; }
        return { on, event: null };
      }
      if (distM <= exitM) { farSince = null; return { on, event: null }; }
      if (farSince === null) farSince = t;
      if (t - farSince >= exitS) { on = false; farSince = null; return { on, event: 'exit' }; }
      return { on, event: null };
    },
    reset() { on = false; farSince = null; },
  };
}
