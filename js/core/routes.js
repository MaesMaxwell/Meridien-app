// @ts-check
/**
 * routes.js — validation des portions d'itinéraires par les traces (docs/CONCEPTION_ITINERAIRES_GPX.md §4, étape T3).
 * Cœur pur : aucun DOM, aucun réseau, aucune base, jamais d'exception ; les sorties et les données ne sont pas modifiées
 * (hors le cache d'index paresseux de `portionIndex`). Aucun effet sur l'XP, les plans ni le ski.
 *
 * Règle : des repères sont posés tous les `routes.sampleM` mètres le long d'une portion ; un repère est couvert si un segment admis
 * (classe effective 0) d'une sortie passe à `routes.toleranceM` ou moins. Le sens est libre et rien n'est interpolé entre deux
 * repères couverts (contrairement au ski : un tracé en lacets ou en boucle ne doit rien créditer d'office).
 */
import { effectiveClasses } from './vehicle.js';
import { activityFamily, classifyActivityType } from './parse/activity-types.js';
import { portionIndex } from './routes-data.js';
import { forEachNear, distToSegment, unionIntervals, intervalsCount } from './lines-data.js';

/** @template T @typedef {{ok:true,error:null,data:T}|{ok:false,error:string,data:null}} Result */
const fail = (/** @type {string} */ error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
const okr = (/** @type {any} */ data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });
/** Refus constaté ici : journalisé une seule fois, à l'origine. */
const refuser = (/** @type {string} */ error) => { console.error('routes | refus | %s', error); return fail(error); };
/** @param {unknown} e */
const emsg = (e) => (e instanceof Error ? e.message : String(e));

/** Mètres par degré de latitude (même constante que lines-data.js). */
const M_PER_DEG = 111320;
/** Au-delà de ce rayon de recherche (m), on teste tous les repères plutôt que de parcourir des milliers de seaux. */
const MAX_BUCKET_RADIUS_M = 2000;

/**
 * @typedef {Object} RouteMatch ce qu'UNE sortie couvre (sérialisable : c'est ce qui sera gardé en cache)
 * @property {boolean} counted @property {string|null} reason raison du refus quand `counted` est faux
 * @property {string} sortieId @property {number|null} startTime
 * @property {'pied'|'velo'|null} family
 * @property {{route:string, portion:string, n:number, iv:number[][]}[]} hits n = nombre de repères ; iv = intervalles de repères couverts
 * @property {{route:string, portion:string, error:string}[]} errors portions ignorées (le reste du résultat reste valide)
 */

/**
 * Famille d'une sortie sans type reconnu : vitesse médiane en mouvement (pondérée par la durée) sur les segments admis.
 * @returns {'pied'|'velo'|null} null sans horaires ou sans aucun segment en mouvement
 */
function familyBySpeed(/** @type {any} */ tr, /** @type {Uint8Array} */ cls, /** @type {any} */ titles) {
  const t = tr.t;
  if (!t || t.length !== tr.lat.length) return null;
  /** @type {[number, number][]} */ const v = []; // [vitesse km/h, durée s]
  let total = 0;
  for (let i = 0; i < cls.length; i++) {
    if (cls[i] !== 0) continue;
    const dt = t[i + 1] - t[i];
    if (!(dt > 0)) continue;
    const la = tr.lat[i] / 1e6, lb = tr.lat[i + 1] / 1e6;
    const dx = ((tr.lon[i + 1] - tr.lon[i]) / 1e6) * M_PER_DEG * Math.cos((((la + lb) / 2) * Math.PI) / 180);
    const kmh = (Math.hypot(dx, (lb - la) * M_PER_DEG) / dt) * 3.6;
    if (kmh < titles.movingMinKmh) continue; // arrêt
    v.push([kmh, dt]); total += dt;
  }
  if (v.length === 0) return null;
  v.sort((a, b) => a[0] - b[0]);
  let acc = 0;
  for (const [kmh, dt] of v) { acc += dt; if (acc * 2 >= total) return kmh < titles.runMaxKmh ? 'pied' : 'velo'; }
  return null;
}

/**
 * Famille d'une sortie (conception §4) : type connu pied/vélo, type connu autre => refus, sinon vitesse.
 * @returns {{family:'pied'|'velo'|null, reason:string|null}}
 */
function familyOf(/** @type {any} */ sortie, /** @type {Uint8Array} */ cls, /** @type {any} */ titles) {
  const raw = sortie.activityTypeRaw ?? null;
  const f = activityFamily(raw);
  if (f === 'pied' || f === 'raquettes') return { family: 'pied', reason: null };
  if (f === 'velo' || f === 'vtt') return { family: 'velo', reason: null };
  if (f === 'ski' || classifyActivityType(raw).mode !== 'inconnu') return { family: null, reason: 'famille' };
  const bySpeed = familyBySpeed(sortie.track, cls, titles);
  return bySpeed ? { family: bySpeed, reason: null } : { family: null, reason: 'horaires' };
}

/**
 * Repères des portions couverts par UNE sortie.
 * @param {{id?:string, startTime?:number|null, track:{lat:Int32Array, lon:Int32Array, t:Int32Array|null, cls:Uint8Array}, modeOverride?:'humain'|'vehicule'|null, activityTypeRaw?:string|null, pseudoPhoto?:boolean}} sortie
 * @param {import('./routes-data.js').RoutesData} data données chargées (`loadRoutes`)
 * @param {any} cfg config validée (sections `routes`, `titles`, et `ski` / `vehicle` pour les classes effectives)
 * @returns {Result<RouteMatch>}
 */
export function matchRoutes(sortie, data, cfg) {
  try {
    const tr = sortie && sortie.track;
    if (!tr || !(tr.lat instanceof Int32Array) || !(tr.lon instanceof Int32Array) || !(tr.cls instanceof Uint8Array)) return refuser('matchRoutes: sortie.track invalide (lat, lon, cls attendus)');
    if (!data || !Array.isArray(data.routes)) return refuser('matchRoutes: données d\'itinéraires absentes');
    const c = cfg && cfg.routes, titles = cfg && cfg.titles;
    if (!c || !titles) return refuser('matchRoutes: config.routes ou config.titles absente');
    /** @type {RouteMatch} */
    const res = { counted: false, reason: null, sortieId: String(sortie.id ?? ''), startTime: typeof sortie.startTime === 'number' && Number.isFinite(sortie.startTime) ? sortie.startTime : null, family: null, hits: [], errors: [] };
    const refuse = (/** @type {string} */ reason) => { res.reason = reason; return okr(res); };
    if (!c.enabled) return refuse('desactive');
    if (sortie.pseudoPhoto === true) return refuse('photo');
    if (sortie.modeOverride === 'vehicule') return refuse('vehicule');
    const n = tr.lat.length;
    if (n < 2 || tr.lon.length !== n || tr.cls.length !== n - 1) return refuse('trace');
    const cls = effectiveClasses(tr, sortie, cfg);
    const fam = familyOf(sortie, cls, titles);
    if (!fam.family) return refuse(/** @type {string} */ (fam.reason));
    res.counted = true; res.family = fam.family;

    // Emprise des seuls segments admis : une sortie loin de tout ne construit aucun index.
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (let i = 0; i < n - 1; i++) {
      if (cls[i] !== 0) continue;
      for (let k = i; k <= i + 1; k++) {
        const la = tr.lat[k] / 1e6, lo = tr.lon[k] / 1e6;
        if (la < minLat) minLat = la; if (la > maxLat) maxLat = la;
        if (lo < minLon) minLon = lo; if (lo > maxLon) maxLon = lo;
      }
    }
    if (minLat > maxLat) return okr(res);
    const tol = c.toleranceM, dLat = tol / M_PER_DEG;
    const outside = (/** @type {number[]} */ e, /** @type {number} */ dLon, /** @type {number} */ x0, /** @type {number} */ y0, /** @type {number} */ x1, /** @type {number} */ y1) =>
      x1 < e[0] - dLon || x0 > e[2] + dLon || y1 < e[1] - dLat || y0 > e[3] + dLat;
    const lonMargin = (/** @type {number[]} */ e) => tol / (M_PER_DEG * Math.cos((Math.max(Math.abs(e[1]), Math.abs(e[3])) * Math.PI) / 180));

    for (let ri = 0; ri < data.routes.length; ri++) {
      const route = data.routes[ri];
      if (!route.families.includes(fam.family) || outside(route.ext, lonMargin(route.ext), minLon, minLat, maxLon, maxLat)) continue;
      for (let pi = 0; pi < route.portions.length; pi++) {
        const portion = route.portions[pi], e = portion.ext, dLon = lonMargin(e);
        if (outside(e, dLon, minLon, minLat, maxLon, maxLat)) continue;
        /** @type {Uint8Array|null} */ let covered = null;
        /** @type {import('./routes-data.js').PortionIndex|null} */ let idx = null;
        let failed = false;
        for (let i = 0; i < n - 1 && !failed; i++) {
          if (cls[i] !== 0) continue;
          const la = tr.lat[i] / 1e6, lo = tr.lon[i] / 1e6, lb = tr.lat[i + 1] / 1e6, lp = tr.lon[i + 1] / 1e6;
          if (outside(e, dLon, Math.min(lo, lp), Math.min(la, lb), Math.max(lo, lp), Math.max(la, lb))) continue;
          if (!idx) { // index construit seulement si un segment tombe dans l'emprise de la portion
            const r = portionIndex(data, ri, pi, { sampleM: c.sampleM });
            if (!r.ok) { res.errors.push({ route: route.id, portion: portion.id, error: r.error }); failed = true; break; }
            idx = r.data; covered = new Uint8Array(idx.n);
          }
          const P = idx.proj, sx = idx.x, sy = idx.y, cov = /** @type {Uint8Array} */ (covered);
          const ax = (lo - P.lon0) * P.kx, ay = (la - P.lat0) * P.ky, bx = (lp - P.lon0) * P.kx, by = (lb - P.lat0) * P.ky;
          const test = (/** @type {number} */ s) => { if (!cov[s] && distToSegment(sx[s], sy[s], ax, ay, bx, by) <= tol) cov[s] = 1; };
          const radius = Math.hypot(bx - ax, by - ay) / 2 + tol;
          if (radius > MAX_BUCKET_RADIUS_M) for (let s = 0; s < idx.n; s++) test(s);
          else forEachNear(idx.index, (ax + bx) / 2, (ay + by) / 2, radius, test);
        }
        if (!covered || !idx) continue;
        /** @type {number[][]} */ const iv = [];
        for (let s = 0; s < idx.n; s++) {
          if (!covered[s]) continue;
          const last = iv[iv.length - 1];
          if (last && last[1] === s - 1) last[1] = s; else iv.push([s, s]);
        }
        if (iv.length) res.hits.push({ route: route.id, portion: portion.id, n: idx.n, iv });
      }
    }
    return okr(res);
  } catch (e) {
    console.error('routes | matchRoutes | id=%s | %s', sortie && sortie.id, emsg(e), e);
    return fail('matchRoutes: ' + emsg(e));
  }
}

/**
 * Cumule les résultats de `matchRoutes` dans l'ordre chronologique (datées d'abord par (startTime, id), puis sans date par id) :
 * le résultat ne dépend pas de l'ordre d'entrée. Portion validée à `portionDoneRatio`, datée de la sortie qui franchit le seuil ;
 * itinéraire terminé quand les km des portions validées atteignent `routeDoneRatio` du total.
 * @param {RouteMatch[]} resultats
 * @param {import('./routes-data.js').RoutesData} data
 * @param {any} cfg config validée (section `routes`)
 * @returns {Result<{enabled:boolean, routes:{id:string, lenM:number, doneM:number, ratio:number, done:boolean, doneAt:number|null, sortieId:string|null, portionsDone:number,
 *   portions:{id:string, lenM:number, ratio:number, done:boolean, doneAt:number|null, sortieId:string|null}[]}[]}>}
 */
export function cumulerRoutes(resultats, data, cfg) {
  try {
    if (!Array.isArray(resultats)) return refuser('cumulerRoutes: liste de résultats attendue');
    if (!data || !Array.isArray(data.routes)) return refuser('cumulerRoutes: données d\'itinéraires absentes');
    const c = cfg && cfg.routes;
    if (!c) return refuser('cumulerRoutes: config.routes absente');
    if (!c.enabled) return okr({ enabled: false, routes: [] });

    /** @type {Map<string, {out:any, route:any, ri:number, pi:number, iv:number[][]}>} */ const byKey = new Map();
    const routes = data.routes.map((r, ri) => {
      const out = { id: r.id, lenM: r.lenM, doneM: 0, ratio: 0, done: false, doneAt: /** @type {number|null} */ (null), sortieId: /** @type {string|null} */ (null), portionsDone: 0,
        portions: r.portions.map((p) => ({ id: p.id, lenM: p.lenM, ratio: 0, done: false, doneAt: /** @type {number|null} */ (null), sortieId: /** @type {string|null} */ (null) })) };
      r.portions.forEach((p, pi) => byKey.set(r.id + '|' + p.id, { out: out.portions[pi], route: out, ri, pi, iv: [] }));
      return out;
    });

    // Cache abîmé : l'entrée illisible est sautée (et journalisée), les autres sorties restent comptées.
    const lisibles = resultats.filter((m) => {
      if (m && typeof m === 'object' && Array.isArray(m.hits)) return true;
      console.error('routes | cumul : entrée de cache illisible ignorée | type=%s', m === null ? 'null' : typeof m);
      return false;
    });
    const cle = (/** @type {any} */ m) => (typeof m.sortieId === 'string' ? m.sortieId : '');
    const ordered = lisibles.sort((a, b) => {
      const da = typeof a.startTime === 'number', db = typeof b.startTime === 'number';
      if (da !== db) return da ? -1 : 1;
      if (da && a.startTime !== b.startTime) return /** @type {number} */ (a.startTime) - /** @type {number} */ (b.startTime);
      return cle(a) < cle(b) ? -1 : cle(a) > cle(b) ? 1 : 0;
    });
    for (const m of ordered) {
      for (const h of m.hits) {
        if (!h || typeof h.route !== 'string' || typeof h.portion !== 'string') { console.error('routes | cumul : couverture de cache illisible ignorée | sortie=%s', cle(m)); continue; }
        const st = byKey.get(h.route + '|' + h.portion);
        if (!st) continue; // portion disparue des données (redécoupage) : ignorée
        const idx = portionIndex(data, st.ri, st.pi, { sampleM: c.sampleM });
        if (!idx.ok) continue; // refus déjà journalisé par portionIndex
        // Un résultat calculé sur d'autres repères (cache périmé) ou mal formé n'est jamais additionné.
        if (h.n !== idx.data.n || !Array.isArray(h.iv) || !h.iv.every((v) => Array.isArray(v) && v[0] >= 0 && v[1] < h.n)) { console.error('routes | cumul : résultat périmé ignoré | sortie=%s route=%s portion=%s', m.sortieId, h.route, h.portion); continue; }
        const u = unionIntervals(st.iv.concat(h.iv));
        if (!u.ok) { console.error('routes | cumul : intervalles invalides ignorés | sortie=%s | %s', m.sortieId, u.error); continue; }
        st.iv = u.data;
        st.out.ratio = intervalsCount(st.iv) / idx.data.n;
        if (!st.out.done && st.out.ratio >= c.portionDoneRatio - 1e-9) {
          st.out.done = true; st.out.doneAt = m.startTime; st.out.sortieId = m.sortieId;
          const r = st.route;
          r.doneM += st.out.lenM; r.portionsDone++; r.ratio = r.doneM / r.lenM;
          if (!r.done && r.ratio >= c.routeDoneRatio - 1e-9) { r.done = true; r.doneAt = m.startTime; r.sortieId = m.sortieId; }
        }
      }
    }
    return okr({ enabled: true, routes });
  } catch (e) {
    console.error('routes | cumulerRoutes | %s', emsg(e), e);
    return fail('cumulerRoutes: ' + emsg(e));
  }
}
