// @ts-check
/**
 * plane-commit.js — enregistre de nouvelles sorties (mode direct, étape 24) et applique leur découverte aux plans vivants.
 *
 * Même discipline que l'import (import-ui.js) : les plans en mémoire ne sont modifiés QU'APRÈS l'enregistrement réussi en base
 * (une seule transaction : sortie, empreinte, blocs de découverte fusionnés, et suppression éventuelle du tampon direct),
 * pour que la mémoire et la base ne divergent jamais.
 *
 * Contrat : ne lève jamais ; {ok, error, data}.
 */
import { newPlanes, planeChunks, blockBits, setBlock, validKey } from '../core/world.js';
import { rasterizeTrack, sortieCfg } from '../core/discover.js';
import { effectiveClasses } from '../core/vehicle.js';
import { fingerprint } from '../core/dedup.js';

/**
 * @typedef {{explored:import('../core/world.js').AnyPlane, glimpse:import('../core/world.js').AnyPlane}} Planes
 * @typedef {{ok:true,error:null,data:any}|{ok:false,error:string,data:null}} Result
 */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }

/**
 * Piste effective d'une sortie : classes stockées + correction du joueur éventuelle, puis règle ski pour une sortie de ski si `cfg.ski`
 * est fourni (`effectiveClasses` du cœur ; jamais modifiée en base).
 * @param {any} sortie
 * @param {any} [cfg] config validée (facultative : sans elle, seule la correction du joueur est appliquée)
 * @returns {import('../core/track-codec.js').Track}
 */
export function effectiveTrack(sortie, cfg) {
  const t = sortie.track;
  return { lat: t.lat, lon: t.lon, t: t.t, cls: effectiveClasses(t, sortie, cfg) };
}

/**
 * Rastérise des sorties dans de NOUVEAUX plans (delta) puis renvoie leurs blocs non vides.
 * Plans temporaires denses (grille locale) ou creux (grille par bandes) selon `grid.kind`.
 * @param {import('../core/world.js').AnyGrid} grid
 * @param {any} cfg
 * @param {any[]} sorties
 * @returns {{ok:true,error:null,data:{explored:{key:number,bits:Uint8Array}[], glimpse:{key:number,bits:Uint8Array}[], bounds:number[]|null}}|{ok:false,error:string,data:null}}
 */
export function deltaOf(grid, cfg, sorties) {
  try {
    const tmp = newPlanes(grid);
    if (!tmp.ok) return bad('plans temporaires impossibles à créer');
    const pe = { data: tmp.data.explored }, pg = { data: tmp.data.glimpse };
    let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180, any = false;
    for (const s of sorties) {
      const r = rasterizeTrack(grid, effectiveTrack(s, cfg), sortieCfg(s, cfg), { explored: pe.data, glimpse: pg.data }); // sortie photo dérivée : rayon propre
      if (!r.ok) return bad('rastérisation : ' + r.error);
      for (let i = 0; i < s.track.lat.length; i++) {
        const la = s.track.lat[i] / 1e6, lo = s.track.lon[i] / 1e6;
        any = true;
        if (la < minLat) minLat = la; if (la > maxLat) maxLat = la; if (lo < minLon) minLon = lo; if (lo > maxLon) maxLon = lo;
      }
    }
    return { ok: true, error: null, data: { explored: planeChunks(pe.data), glimpse: planeChunks(pg.data), bounds: any ? [minLon, minLat, maxLon, maxLat] : null } };
  } catch (e) {
    console.error('plane-commit | calcul du delta impossible', e);
    return bad('calcul de la découverte impossible : ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Enregistre des sorties neuves et applique leur découverte aux plans en mémoire.
 * @param {{store:any, planes:Planes, grid:import('../core/world.js').AnyGrid, cfg:any, sorties:any[], clearLive?:boolean}} o
 * @returns {Promise<{ok:true,error:null,data:{bounds:number[]|null}}|{ok:false,error:string,data:null}>}
 */
export async function commitSorties(o) {
  try {
    const { store, planes, grid, cfg, sorties } = o;
    if (!store) return bad('stockage local indisponible');
    const d = deltaOf(grid, cfg, sorties);
    if (!d.ok) return d;
    /** @type {{id:string,fp:any}[]} */
    const fps = [];
    for (const s of sorties) { const fp = fingerprint(s); if (fp.ok) fps.push({ id: s.id, fp: fp.data }); }

    const bpc = planes.explored.bytesPerChunk;
    const keys = new Set([...d.data.explored.map((c) => c.key), ...d.data.glimpse.map((c) => c.key)]);
    const dx = new Map(d.data.explored.map((c) => [c.key, c.bits]));
    const dg = new Map(d.data.glimpse.map((c) => [c.key, c.bits]));
    // Valeurs fusionnées calculées SANS toucher aux plans : ils ne changent qu'après l'enregistrement réussi.
    const merged = [];
    for (const key of keys) {
      if (!validKey(planes.explored, key)) continue; // clé hors plan : ignorée (jamais écrite en base)
      const e = blockBits(planes.explored, key), g = blockBits(planes.glimpse, key);
      const be = dx.get(key), bg = dg.get(key);
      if (be) for (let i = 0; i < bpc; i++) e[i] |= be[i];
      if (bg) for (let i = 0; i < bpc; i++) g[i] |= bg[i];
      merged.push({ key, explored: e, glimpse: g });
    }
    const r = await store.saveBatch({ sorties, fingerprints: fps, chunks: merged, clearLive: !!o.clearLive });
    if (!r.ok) return bad(r.error);
    for (const c of merged) { setBlock(planes.explored, c.key, c.explored); setBlock(planes.glimpse, c.key, c.glimpse); }
    return { ok: true, error: null, data: { bounds: d.data.bounds } };
  } catch (e) {
    console.error('plane-commit | enregistrement impossible', e);
    return bad('enregistrement impossible : ' + (e instanceof Error ? e.message : String(e)));
  }
}
