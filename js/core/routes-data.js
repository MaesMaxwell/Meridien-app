// @ts-check
/**
 * routes-data.js — données publiques des itinéraires (GR, EuroVelo) découpés en portions
 * (docs/CONCEPTION_ITINERAIRES_GPX.md §3.3 et §5, étape T2). Cœur pur : aucun DOM, aucun réseau, aucun fichier.
 *
 * `loadRoutes` valide strictement le fichier `itineraires-<sha12>.json`, décode les géométries et calcule l'emprise de chaque portion.
 * `portionIndex` pose les repères d'UNE portion et les indexe, à la première demande seulement (mémoïsé dans les données).
 * Contrat : {ok, error, data}, jamais d'exception.
 */
import { decodePolyline } from './polyline.js';
import { makeProjection, projectPoints, sampleStations, buildPointIndex } from './lines-data.js';

/** Version du format du fichier de données. */
export const ROUTES_FORMAT = 1;
/** Types d'itinéraires et familles de sorties admis. */
export const ROUTE_TYPES = Object.freeze(['gr', 'eurovelo']);
export const ROUTE_FAMILIES = Object.freeze(['pied', 'velo']);

/** @template T @typedef {{ok:true,error:null,data:T}|{ok:false,error:string,data:null}} Result */
const fail = (/** @type {string} */ error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
const okr = (/** @type {any} */ data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });
/** Refus constaté ici : journalisé une seule fois, à l'origine (les appelants ne le rejournalisent pas). */
const refuser = (/** @type {string} */ error) => { console.error('routes-data | refus | %s', error); return fail(error); };
/** @param {unknown} e */
const emsg = (e) => (e instanceof Error ? e.message : String(e));

/**
 * @typedef {{id:string, name:string, lenM:number, pts:number[][], ext:number[]}} Portion ext = [lonMin, latMin, lonMax, latMax]
 * @typedef {{id:string, name:string, ref:string, type:string, families:string[], lenM:number,
 *   source:{origine:string, url:string|null, licence:string}, portions:Portion[], ext:number[]}} Route
 * @typedef {{format:1, routes:Route[], _idx:Map<string, PortionIndex>}} RoutesData
 * @typedef {{proj:import('./lines-data.js').Projection, x:number[], y:number[], n:number, index:import('./lines-data.js').BucketIndex}} PortionIndex
 */

/** @param {any} v */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {any} v @param {number} max */
const isText = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
/** Premier champ inconnu d'un objet, ou null. @param {any} o @param {string[]} allowed */
const extraKey = (o, allowed) => Object.keys(o).find((k) => !allowed.includes(k)) ?? null;

/**
 * Valide et décode le fichier public des itinéraires. Une seule erreur refuse TOUT le fichier (jamais de chargement partiel).
 * @param {unknown} json objet déjà parsé
 * @returns {Result<RoutesData>}
 */
export function loadRoutes(json) {
  try {
    const j = /** @type {any} */ (json);
    if (!isObj(j)) return refuser('loadRoutes: objet attendu');
    if (j.format !== ROUTES_FORMAT) return refuser(`loadRoutes: format ${String(j.format)} non pris en charge`);
    if (extraKey(j, ['format', 'routes'])) return refuser('loadRoutes: champ inconnu à la racine');
    if (!Array.isArray(j.routes)) return refuser('loadRoutes: liste routes attendue');
    /** @type {Route[]} */ const routes = [];
    const routeIds = new Set();
    for (let i = 0; i < j.routes.length; i++) {
      const r = j.routes[i], w = `itinéraire ${i}`;
      if (!isObj(r) || extraKey(r, ['id', 'name', 'ref', 'type', 'families', 'lenM', 'source', 'portions'])) return refuser(`loadRoutes: ${w} : objet invalide ou champ inconnu`);
      if (typeof r.id !== 'string' || !/^i[0-9]{1,9}$/.test(r.id) || routeIds.has(r.id)) return refuser(`loadRoutes: ${w} : id invalide ou en double`);
      routeIds.add(r.id);
      if (!isText(r.name, 120) || !isText(r.ref, 60) || !ROUTE_TYPES.includes(r.type)) return refuser(`loadRoutes: ${w} (${r.id}) : name, ref ou type invalide`);
      if (!Array.isArray(r.families) || r.families.length < 1 || !r.families.every((/** @type {any} */ f) => ROUTE_FAMILIES.includes(f)) || new Set(r.families).size !== r.families.length) return refuser(`loadRoutes: ${w} (${r.id}) : families invalide`);
      const s = r.source;
      if (!isObj(s) || extraKey(s, ['origine', 'url', 'licence']) || !isText(s.origine, 1000) || !isText(s.licence, 1000)
        || !(s.url === null || (typeof s.url === 'string' && /^https?:\/\/\S+$/.test(s.url) && s.url.length <= 500))) return refuser(`loadRoutes: ${w} (${r.id}) : source invalide`);
      if (!Array.isArray(r.portions) || r.portions.length === 0) return refuser(`loadRoutes: ${w} (${r.id}) : aucune portion`);
      /** @type {Portion[]} */ const portions = [];
      const ids = new Set();
      const rext = [180, 90, -180, -90];
      let total = 0;
      for (let k = 0; k < r.portions.length; k++) {
        const p = r.portions[k], wp = `${w} (${r.id}), portion ${k}`;
        if (!isObj(p) || extraKey(p, ['id', 'name', 'lenM', 'geom'])) return refuser(`loadRoutes: ${wp} : objet invalide ou champ inconnu`);
        if (typeof p.id !== 'string' || !/^p[0-9]{1,9}$/.test(p.id) || ids.has(p.id)) return refuser(`loadRoutes: ${wp} : id invalide ou en double`);
        ids.add(p.id);
        if (!isText(p.name, 120) || !Number.isInteger(p.lenM) || p.lenM <= 0 || typeof p.geom !== 'string') return refuser(`loadRoutes: ${wp} : name, lenM ou geom invalide`);
        const d = decodePolyline(p.geom);
        if (!d.ok) return refuser(`loadRoutes: ${wp} : ${d.error}`);
        if (d.data.length < 2) return refuser(`loadRoutes: ${wp} : géométrie de moins de 2 points`);
        const ext = [180, 90, -180, -90];
        for (const [la, lo] of d.data) {
          if (Math.abs(la) > 89) return refuser(`loadRoutes: ${wp} : latitude hors limites`);
          if (lo < ext[0]) ext[0] = lo; if (la < ext[1]) ext[1] = la; if (lo > ext[2]) ext[2] = lo; if (la > ext[3]) ext[3] = la;
        }
        if (ext[0] < rext[0]) rext[0] = ext[0]; if (ext[1] < rext[1]) rext[1] = ext[1];
        if (ext[2] > rext[2]) rext[2] = ext[2]; if (ext[3] > rext[3]) rext[3] = ext[3];
        total += p.lenM;
        portions.push({ id: p.id, name: p.name, lenM: p.lenM, pts: d.data, ext });
      }
      // La longueur annoncée de l'itinéraire est la somme de ses portions : un écart fausserait les pourcentages.
      if (r.lenM !== total) return refuser(`loadRoutes: ${w} (${r.id}) : lenM ${String(r.lenM)} différente de la somme des portions (${total})`);
      routes.push({ id: r.id, name: r.name, ref: r.ref, type: r.type, families: [...r.families], lenM: r.lenM, source: { origine: s.origine, url: s.url, licence: s.licence }, portions, ext: rext });
    }
    return okr({ format: /** @type {1} */ (1), routes, _idx: new Map() });
  } catch (e) {
    console.error('routes-data | loadRoutes | %s', emsg(e), e);
    return fail('loadRoutes: ' + emsg(e));
  }
}

/**
 * Repères d'une portion (tous les `sampleM` m) et leur index spatial. La projection est centrée sur la PORTION (une projection
 * unique sur des centaines de km fausserait les distances). Construit au premier appel, puis mémoïsé.
 * @param {RoutesData} data @param {number} ri numéro de l'itinéraire @param {number} pi numéro de la portion
 * @param {{sampleM:number}} params
 * @returns {Result<PortionIndex>}
 */
export function portionIndex(data, ri, pi, params) {
  try {
    const p = data && data.routes && data.routes[ri] && data.routes[ri].portions[pi];
    if (!p) return refuser(`portionIndex: portion ${ri}/${pi} inconnue`);
    if (!params || !(params.sampleM > 0) || !Number.isFinite(params.sampleM)) return refuser('portionIndex: paramètres invalides');
    const ou = `portionIndex: itinéraire ${data.routes[ri].id}, portion ${p.id} : `;
    const key = ri + ':' + pi + ':' + params.sampleM;
    const hit = data._idx.get(key);
    if (hit) return okr(hit);
    const proj = makeProjection((p.ext[1] + p.ext[3]) / 2, (p.ext[0] + p.ext[2]) / 2);
    if (!proj.ok) return refuser(ou + proj.error);
    const xy = projectPoints(p.pts, proj.data);
    const st = sampleStations(xy.x, xy.y, params.sampleM);
    if (!st.ok) return refuser(ou + st.error);
    const ix = buildPointIndex(st.data.x, st.data.y);
    if (!ix.ok) return refuser(ou + ix.error);
    const value = { proj: proj.data, x: st.data.x, y: st.data.y, n: st.data.x.length, index: ix.data };
    data._idx.set(key, value);
    return okr(value);
  } catch (e) {
    console.error('routes-data | portionIndex | %s', emsg(e), e);
    return fail('portionIndex: ' + emsg(e));
  }
}
