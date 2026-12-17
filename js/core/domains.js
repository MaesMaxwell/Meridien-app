// @ts-check
/**
 * domains.js — maîtrise des DOMAINES SKIABLES par les traces (docs/SPEC_DOMAINE_SKI.md §3, §4, §5 ; étapes D4 et D5).
 * Cœur pur : aucun DOM, aucun réseau, aucune base. Contrat : `matchSortie` et `replayDomains` renvoient {ok, error, data}, ne lèvent
 * jamais, et ne modifient NI les sorties NI les données de domaines (hors le cache d'index paresseux de `domainIndex`).
 *
 * Ce module n'écrit ni plans, ni XP, ni % de communes, ni titres, ni série, ni halo : il ne lit que des sorties de SKI
 * (`activityFamily` = 'ski', famille listée dans `cfg.domains.families`). Les souvenirs et les photos ne sont jamais lus.
 *
 * ---- matchSortie : ce qu'UNE sortie crédite --------------------------------------------------------------------------------
 *  Points admis : segments de classe 0 de la piste EFFECTIVE (`effectiveClasses` : correction du joueur prioritaire, règle ski sinon ;
 *  les trous (2) et les segments d'aperçu/véhicule (1) ne créditent jamais). Une sortie dont le mode a été corrigé en « véhicule »
 *  ne crédite rien. Les segments dont la vitesse instantanée dépasse 3 x `cfg.ski.maxKmh` (sauts GPS) sont écartés.
 *  REMONTÉE PRISE (indépendante de la classe de `ski.js`, §3.2) : un point à <= liftStationM de la gare basse, PUIS un point à
 *  <= liftStationM de la gare haute, tous les points intermédiaires à <= liftCorridorM du câble (les segments sont aussi échantillonnés :
 *  un trou GPS sur un câble rectiligne reste dans le couloir), vitesse moyenne entre liftMinKmh et liftMaxKmh. La vitesse est mesurée sur
 *  les segments en mouvement (>= 1 km/h) : l'attente aux gares ne la fait pas chuter. Sans horodatage, aucune remontée n'est reconnue.
 *  Le même test dans le sens gare haute -> gare basse reconnaît une DESCENTE EN CABINE (non comptée comme remontée prise).
 *  Les segments d'une passe reconnue (montée ou descente en cabine) ne créditent AUCUNE piste ni médaille (§3.1, cas n° 10 et 17).
 *  Risque documenté (non corrigé, testé en cas limite) : une descente à ski qui longe une remontée de la gare haute à la gare basse, à
 *  moins de liftMaxKmh, est exclue comme une descente en cabine.
 *  PISTE (§3.1) : la trace admise est densifiée tous les `sampleM` m ; chaque point cherche les pistes à <= pisteToleranceM (distance au
 *  segment) ; toutes les pistes à <= (plus petite distance + pisteTieM) sont créditées (pistes parallèles / superposées). Une PASSE =
 *  points consécutifs rattachés à la même piste ; elle crédite [station min, station max] si sa progression nette (dernière - première
 *  station) est >= pisteNetRatio x son étendue : seule la descente, dans le sens OSM, compte (montée à pied ou en peaux => rien). Une
 *  passe d'un seul point ne crédite rien.
 *  MÉDAILLE (§3.4) : segment admis à <= pisteToleranceM du point de la médaille (l'arrivée d'une remontée prise à <= medalLiftM est
 *  créditée par replayDomains, qui connaît les remontées déjà prises).
 *
 * ---- replayDomains : cumul chronologique -----------------------------------------------------------------------------------
 *  Sorties triées par (startTime, id) comme replayProgress (datées d'abord, puis sans date par id) : résultat indépendant de l'ordre
 *  d'insertion. Piste validée à pisteDoneRatio des stations couvertes (union d'intervalles cumulée sur toutes les sorties) ; remontée
 *  prise = une passe ; pourcentage du domaine = (pistes validées + remontées prises) / (pistes + remontées) (§4.1, chaque élément
 *  compte pareil) ; médailles SÉPARÉES, hors pourcentage ; paliers 25 / 50 / 75 / 100 % datés à la sortie qui les franchit ; secteurs
 *  (Chamonix) avec leur propre pourcentage.
 */
import { effectiveClasses } from './vehicle.js';
import { activityFamily } from './parse/activity-types.js';
import { domainIndex } from './domains-data.js';
import { queryLines, forEachNear, distToSegment, distToPolyline, stationCount, unionIntervals, intervalsCount } from './lines-data.js';
import { dayKey } from './progress.js';

/** @template T @typedef {{ok:true,error:null,data:T}|{ok:false,error:string,data:null}} Result */
const fail = (/** @type {string} */ error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
const okr = (/** @type {any} */ data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });
/** @param {unknown} e */
const emsg = (e) => (e instanceof Error ? e.message : String(e));

/** Vitesse (km/h) au-dessous de laquelle un segment est une attente (gare, file) : exclu de la vitesse moyenne d'une remontée. */
const WAIT_KMH = 1;
/** Un segment dont la vitesse instantanée dépasse ABERRANT_FACTOR x `ski.maxKmh` est un saut GPS : il ne crédite jamais. */
const ABERRANT_FACTOR = 3;
/** Pas (m) de l'échantillonnage des segments longs pour le test du couloir d'une remontée. */
const CORRIDOR_SAMPLE_M = 25;
/** Paliers de pourcentage d'un domaine (§4.2 et §13.1). */
export const TIER_PCTS = [25, 50, 75, 100];

/**
 * @typedef {Object} MatchResult
 * @property {boolean} counted         vrai si la sortie a été examinée (famille admise, mode non corrigé en véhicule, trace exploitable)
 * @property {string|null} reason      raison du refus quand `counted` est faux
 * @property {{domain:string, piste:string, a:number, b:number}[]} pistePasses  stations crédites [a, b] (entiers, bornes comprises) par passe
 * @property {{domain:string, lift:string, i0:number, i1:number}[]} lifts      remontées prises (montée gare basse -> gare haute) ; i0 / i1 = indices de points de la trace
 * @property {{domain:string, medal:string}[]} medals                            médailles atteintes par un point de la trace
 * @property {{domain:string, lift:string, i0:number, i1:number}[]} cabinDescents descentes en cabine reconnues (non comptées, points exclus)
 * @property {string[]} domains        domaines dont l'emprise croise la trace
 * @property {{domain:string, error:string}[]} errors  domaines ignorés (index impossible) : le reste du résultat reste valide
 */

/** @returns {MatchResult} */
function emptyMatch(/** @type {boolean} */ counted, /** @type {string|null} */ reason) {
  return { counted, reason, pistePasses: [], lifts: [], medals: [], cabinDescents: [], domains: [], errors: [] };
}

/**
 * Cherche les passes « de -> vers » d'une remontée : pour chaque point `a` de la zone de départ qui est le DERNIER point de départ
 * avant le premier point `b` de la zone d'arrivée.
 * @param {number[]} from indices de points croissants @param {number[]} to indices croissants
 * @returns {number[][]} paires [a, b], a < b
 */
function pairPasses(from, to) {
  /** @type {number[][]} */ const out = [];
  let i = 0, j = 0, lastFrom = -1;
  while (i < from.length || j < to.length) {
    // À indice égal, l'arrivée est traitée avant le départ (un point ne peut pas être sa propre arrivée).
    if (j < to.length && (i >= from.length || to[j] <= from[i])) {
      if (lastFrom >= 0 && to[j] > lastFrom) { out.push([lastFrom, to[j]]); lastFrom = -1; }
      j++;
    } else { lastFrom = from[i]; i++; }
  }
  return out;
}

/**
 * Examine UNE sortie : remontées prises, passes de pistes, médailles.
 * @param {{id?:string, track:{lat:Int32Array, lon:Int32Array, t:Int32Array|null, cls:Uint8Array}, modeOverride?:'humain'|'vehicule'|null, activityTypeRaw?:string|null, pseudoPhoto?:boolean}} sortie
 * @param {import('./domains-data.js').DomainsData} data données chargées (`loadDomains`)
 * @param {{domains:import('./config.js').DomainsConfig, ski?:any, vehicle?:any}} cfg config validée (sections `domains` et `ski`)
 * @returns {Result<MatchResult>}
 */
export function matchSortie(sortie, data, cfg) {
  try {
    if (!sortie || !sortie.track || !(sortie.track.lat instanceof Int32Array) || !(sortie.track.lon instanceof Int32Array) || !(sortie.track.cls instanceof Uint8Array)) return fail('matchSortie: sortie.track invalide (lat, lon, cls attendus)');
    if (!data || !Array.isArray(data.domains)) return fail('matchSortie: données de domaines absentes');
    const c = cfg && cfg.domains;
    if (!c) return fail('matchSortie: config.domains absente');
    // --- Qui compte : famille admise, pas de sortie photo dérivée, pas de correction « véhicule ».
    if (sortie.pseudoPhoto === true) return okr(emptyMatch(false, 'photo'));
    if (!c.families.includes(activityFamily(sortie.activityTypeRaw ?? null))) return okr(emptyMatch(false, 'famille'));
    if (sortie.modeOverride === 'vehicule') return okr(emptyMatch(false, 'vehicule'));
    const tr = sortie.track;
    const n = tr.lat.length;
    if (n < 2 || tr.lon.length !== n || tr.cls.length !== n - 1) return okr(emptyMatch(false, 'trace'));
    const rel = tr.t && tr.t.length === n ? tr.t : null; // secondes relatives ; null = sans horodatage

    // --- Classes effectives (règle ski recalculée à la volée ; trous et véhicule exclus plus bas).
    const cls = effectiveClasses(tr, sortie, cfg);
    const lat = new Float64Array(n), lon = new Float64Array(n);
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (let i = 0; i < n; i++) {
      lat[i] = tr.lat[i] / 1e6; lon[i] = tr.lon[i] / 1e6;
      if (lat[i] < minLat) minLat = lat[i]; if (lat[i] > maxLat) maxLat = lat[i];
      if (lon[i] < minLon) minLon = lon[i]; if (lon[i] > maxLon) maxLon = lon[i];
    }
    /** @type {MatchResult} */
    const res = emptyMatch(true, null);

    // --- Domaines dont l'emprise (élargie) croise la trace.
    const marginM = Math.max(c.liftStationM, c.pisteToleranceM) + c.sampleM;
    const dLat = marginM / 111320;
    /** @type {{di:number, idx:import('./domains-data.js').DomainIndex}[]} */ const cand = [];
    for (let di = 0; di < data.domains.length; di++) {
      const d = data.domains[di];
      const dLon = marginM / (111320 * Math.cos((((d.ext[1] + d.ext[3]) / 2) * Math.PI) / 180));
      if (maxLon < d.ext[0] - dLon || minLon > d.ext[2] + dLon || maxLat < d.ext[1] - dLat || minLat > d.ext[3] + dLat) continue;
      const ix = domainIndex(data, di, { sampleM: c.sampleM, medalLiftM: c.medalLiftM });
      if (!ix.ok) { console.error('domains | index du domaine impossible, domaine ignoré | domain=%s | %s', d.id, ix.error); res.errors.push({ domain: d.id, error: ix.error }); continue; }
      cand.push({ di, idx: ix.data });
      res.domains.push(d.id);
    }
    if (cand.length === 0) return okr(res);

    // --- Segments admis : classe 0, pas aberrants. Le crédit de remontée les exclut ensuite (liftSeg).
    const nSeg = n - 1;
    // Point aberrant : vitesse instantanée > ABERRANT_FACTOR x ski.maxKmh (un bruit GPS de +-35 m à 1 Hz reste en dessous, un saut de 500 m non).
    const maxKmh = cfg.ski && Number.isFinite(cfg.ski.maxKmh) ? ABERRANT_FACTOR * cfg.ski.maxKmh : Infinity;
    const ok = new Uint8Array(nSeg);
    for (let i = 0; i < nSeg; i++) {
      if (cls[i] !== 0) continue;
      if (rel) {
        const dt = rel[i + 1] - rel[i];
        if (dt > 0) {
          const kx = 111320 * Math.cos(((lat[i] + lat[i + 1]) / 2 * Math.PI) / 180);
          const v = (Math.hypot((lon[i + 1] - lon[i]) * kx, (lat[i + 1] - lat[i]) * 111320) / dt) * 3.6;
          if (v > maxKmh) continue; // point aberrant : jamais crédité
        }
      }
      ok[i] = 1;
    }
    const liftSeg = new Uint8Array(nSeg); // segments d'une passe de remontée reconnue (montée ou descente en cabine)

    /** @type {{x:Float64Array, y:Float64Array}[]} projection des points bruts, par domaine candidat */
    const proj = cand.map(({ idx }) => {
      const x = new Float64Array(n), y = new Float64Array(n);
      for (let i = 0; i < n; i++) { x[i] = (lon[i] - idx.proj.lon0) * idx.proj.kx; y[i] = (lat[i] - idx.proj.lat0) * idx.proj.ky; }
      return { x, y };
    });

    // --- 1. Remontées (si horodatée : la vitesse moyenne l'exige).
    if (rel) {
      for (let ci = 0; ci < cand.length; ci++) {
        const { di, idx } = cand[ci];
        const px = proj[ci].x, py = proj[ci].y;
        const nl = idx.liftIds.length;
        if (nl === 0) continue;
        /** @type {Map<number, {lo:number[], hi:number[]}>} */ const hits = new Map();
        const b = idx.box, mm = c.liftStationM;
        for (let i = 0; i < n; i++) {
          if (px[i] < b.x0 - mm || px[i] > b.x1 + mm || py[i] < b.y0 - mm || py[i] > b.y1 + mm) continue;
          forEachGare(idx, px[i], py[i], c.liftStationM, (g, k) => {
            let h = hits.get(k); if (!h) { h = { lo: [], hi: [] }; hits.set(k, h); }
            (g & 1 ? h.hi : h.lo).push(i);
          });
        }
        for (const [k, h] of [...hits.entries()].sort((p, q) => p[0] - q[0])) {
          if (h.lo.length === 0 || h.hi.length === 0) continue;
          const lift = data.lifts[idx.liftIds[k]];
          const gareDist = Math.hypot(idx.gareX[2 * k] - idx.gareX[2 * k + 1], idx.gareY[2 * k] - idx.gareY[2 * k + 1]);
          for (const dir of /** @type {const} */ (['up', 'down'])) {
            const pairs = dir === 'up' ? pairPasses(h.lo, h.hi) : pairPasses(h.hi, h.lo);
            for (const [a, bIdx] of pairs) {
              if (!liftPassOk(a, bIdx, px, py, rel, idx.liftXY[k], gareDist, c)) continue;
              // Segments exclus du crédit : la passe, prolongée de part et d'autre tant que la trace reste à la fois dans la zone de la
              // gare et dans le couloir du câble (sinon les derniers mètres d'une cabine au-dessus d'une piste créditeraient cette piste).
              const gFrom = dir === 'up' ? 0 : 1, gTo = 1 - gFrom;
              let a2 = a, b2 = bIdx;
              while (a2 > 0 && nearGare(idx, k, gFrom, px[a2 - 1], py[a2 - 1], c.liftStationM) && distToPolyline(idx.liftXY[k].x, idx.liftXY[k].y, px[a2 - 1], py[a2 - 1]) <= c.liftCorridorM) a2--;
              while (b2 < n - 1 && nearGare(idx, k, gTo, px[b2 + 1], py[b2 + 1], c.liftStationM) && distToPolyline(idx.liftXY[k].x, idx.liftXY[k].y, px[b2 + 1], py[b2 + 1]) <= c.liftCorridorM) b2++;
              for (let i = a2; i < b2; i++) liftSeg[i] = 1;
              const rec = { domain: data.domains[di].id, lift: lift.id, i0: a, i1: bIdx };
              if (dir === 'up') res.lifts.push(rec); else res.cabinDescents.push(rec);
            }
          }
        }
      }
    }

    // --- 2. Trace admise, densifiée (hors passes de remontée).
    const adm = new Uint8Array(nSeg);
    for (let i = 0; i < nSeg; i++) adm[i] = ok[i] && !liftSeg[i] ? 1 : 0;
    const dens = densify(lat, lon, adm, c.sampleM);

    // --- 3. Pistes et médailles, domaine par domaine.
    for (let ci = 0; ci < cand.length; ci++) {
      const { di, idx } = cand[ci];
      const domId = data.domains[di].id;
      const P = idx.proj;
      const b = idx.box, mm = c.pisteToleranceM + c.sampleM;
      const ls = idx.pisteSet;
      /** @type {Map<number, {s0:number, s1:number, smin:number, smax:number, n:number, last:number}>} */ const state = new Map();
      /** @param {number} line @param {{s0:number, s1:number, smin:number, smax:number, n:number}} st */
      const flush = (line, st) => {
        if (st.n < 2 || !(st.smax > st.smin)) return; // un seul point : ni sens ni étendue
        if (st.s1 - st.s0 < c.pisteNetRatio * (st.smax - st.smin) - 1e-9) return; // pas dans le sens de la descente
        res.pistePasses.push({ domain: domId, piste: data.pistes[idx.pisteIds[line]].id, a: Math.round(st.smin), b: Math.round(st.smax) });
      };
      for (let q = 0; q < dens.n; q++) {
        const x = (dens.lon[q] - P.lon0) * P.kx, y = (dens.lat[q] - P.lat0) * P.ky;
        if (x < b.x0 - mm || x > b.x1 + mm || y < b.y0 - mm || y > b.y1 + mm) continue;
        const near = queryLines(ls, x, y, c.pisteToleranceM);
        if (near.length === 0) continue;
        let dmin = Infinity;
        for (const h of near) if (h.dist < dmin) dmin = h.dist;
        for (const h of near) {
          if (h.dist > dmin + c.pisteTieM) continue;
          const st = state.get(h.line);
          if (st && st.last === q - 1 && dens.brk[q] === 0) {
            st.s1 = h.pos; if (h.pos < st.smin) st.smin = h.pos; if (h.pos > st.smax) st.smax = h.pos; st.n++; st.last = q;
          } else {
            if (st) flush(h.line, st);
            state.set(h.line, { s0: h.pos, s1: h.pos, smin: h.pos, smax: h.pos, n: 1, last: q });
          }
        }
      }
      for (const [line, st] of state) flush(line, st);

      // Médailles : segment admis (stocké, non densifié) à <= pisteToleranceM du point.
      const px = proj[ci].x, py = proj[ci].y;
      for (let m = 0; m < idx.medalIds.length; m++) {
        const mx = idx.medalX[m], my = idx.medalY[m];
        if (mx < b.x0 - mm || mx > b.x1 + mm || my < b.y0 - mm || my > b.y1 + mm) continue;
        for (let i = 0; i < nSeg; i++) {
          if (!adm[i]) continue;
          if (distToSegment(mx, my, px[i], py[i], px[i + 1], py[i + 1]) <= c.pisteToleranceM) { res.medals.push({ domain: domId, medal: data.medals[idx.medalIds[m]].id }); break; }
        }
      }
    }
    return okr(res);
  } catch (e) {
    console.error('domains | matchSortie | id=%s | %s', sortie && sortie.id, emsg(e), e);
    return fail('matchSortie: ' + emsg(e));
  }
}

/**
 * Appelle `cb(g, k)` pour chaque gare (point g de l'index : 2k = basse, 2k+1 = haute) à <= r du point.
 * @param {import('./domains-data.js').DomainIndex} idx @param {number} x @param {number} y @param {number} r @param {(g:number,k:number)=>void} cb
 */
function forEachGare(idx, x, y, r, cb) {
  forEachNear(idx.gareIndex, x, y, r, (g) => { if (Math.hypot(idx.gareX[g] - x, idx.gareY[g] - y) <= r) cb(g, g >> 1); });
}

/**
 * Le point (x, y) est-il à <= r de la gare `which` (0 = basse, 1 = haute) de la remontée locale k ?
 * @param {import('./domains-data.js').DomainIndex} idx @param {number} k @param {0|1} which @param {number} x @param {number} y @param {number} r
 * @returns {boolean}
 */
function nearGare(idx, k, which, x, y, r) {
  return Math.hypot(idx.gareX[2 * k + which] - x, idx.gareY[2 * k + which] - y) <= r;
}

/**
 * Une passe candidate [a, b] (a = point de la gare de départ, b = point de la gare d'arrivée) est-elle une remontée ?
 * Points intermédiaires dans le couloir, segments échantillonnés (couloir, ou rayon de gare pour les segments d'extrémité), vitesse
 * moyenne en mouvement entre liftMinKmh et liftMaxKmh, et cheminement d'au moins la moitié de la distance entre les gares.
 * @param {number} a @param {number} b @param {Float64Array} px @param {Float64Array} py @param {Int32Array} t
 * @param {{x:Float64Array, y:Float64Array}} cable @param {number} gareDist @param {import('./config.js').DomainsConfig} c
 * @returns {boolean}
 */
function liftPassOk(a, b, px, py, t, cable, gareDist, c) {
  for (let i = a + 1; i < b; i++) if (distToPolyline(cable.x, cable.y, px[i], py[i]) > c.liftCorridorM) return false;
  let path = 0, movingM = 0, movingS = 0;
  for (let i = a; i < b; i++) {
    const L = Math.hypot(px[i + 1] - px[i], py[i + 1] - py[i]);
    path += L;
    const dt = t[i + 1] - t[i];
    if (dt > 0 && (L / dt) * 3.6 >= WAIT_KMH) { movingM += L; movingS += dt; }
    if (L > 2 * CORRIDOR_SAMPLE_M) {
      const tol = i === a || i === b - 1 ? c.liftStationM : c.liftCorridorM;
      const ns = Math.floor(L / CORRIDOR_SAMPLE_M);
      for (let s = 1; s < ns; s++) {
        const u = s / ns;
        if (distToPolyline(cable.x, cable.y, px[i] + u * (px[i + 1] - px[i]), py[i] + u * (py[i + 1] - py[i])) > tol) return false;
      }
    }
  }
  if (!(movingS > 0)) return false;
  const kmh = (movingM / movingS) * 3.6;
  if (kmh < c.liftMinKmh || kmh > c.liftMaxKmh) return false;
  return path >= 0.5 * gareDist;
}

/**
 * Densifie les segments admis tous les `stepM` m (interpolation linéaire en latitude / longitude).
 * `brk[q] = 1` : le point q ne continue pas le point q-1 (début d'un tronçon admis).
 * @param {Float64Array} lat @param {Float64Array} lon @param {Uint8Array} adm segments admis @param {number} stepM
 * @returns {{n:number, lat:Float64Array, lon:Float64Array, brk:Uint8Array}}
 */
function densify(lat, lon, adm, stepM) {
  /** @type {number[]} */ const ol = [], on = [], ob = [];
  let lastEnd = -1; // indice de point de la trace dont le point densifié vient d'être posé
  for (let i = 0; i < adm.length; i++) {
    if (!adm[i]) continue;
    const kx = 111320 * Math.cos(((lat[i] + lat[i + 1]) / 2 * Math.PI) / 180);
    const L = Math.hypot((lon[i + 1] - lon[i]) * kx, (lat[i + 1] - lat[i]) * 111320);
    const steps = Math.max(1, Math.ceil(L / stepM));
    if (lastEnd !== i) { ol.push(lat[i]); on.push(lon[i]); ob.push(1); }
    for (let s = 1; s <= steps; s++) { const u = s / steps; ol.push(lat[i] + u * (lat[i + 1] - lat[i])); on.push(lon[i] + u * (lon[i + 1] - lon[i])); ob.push(0); }
    lastEnd = i + 1;
  }
  return { n: ol.length, lat: Float64Array.from(ol), lon: Float64Array.from(on), brk: Uint8Array.from(ob) };
}

// ---------------------------------------------------------------------------------------------------------------------
// D5 : rejeu chronologique
// ---------------------------------------------------------------------------------------------------------------------

/**
 * @typedef {{t:number|null, date:string|null, sortieId:string}} At
 * @typedef {{done:number, total:number}} Count
 * @typedef {Object} DomainResult
 * @property {string} id @property {string} name @property {number} pct pourcentage (pistes validées + remontées prises) / (pistes + remontées), 0..100
 * @property {Count} pistes @property {Count} lifts @property {Count} medals
 * @property {{id:string, name:string, pct:number, pistes:Count, lifts:Count, medals:Count, doneAt:At|null}[]} sectors
 * @property {Record<string, Count>} byDiff pistes validées / total par difficulté
 * @property {'inconnu'|'entame'|'habitue'|'maitrise'} state
 * @property {At|null} masteredAt @property {At|null} allMedalsAt
 * @property {({pct:number}&At)[]} tiers paliers franchis (25, 50, 75, 100), datés à la sortie qui les franchit
 * @property {boolean} partial
 * @property {{pistes:{id:string, cov:number, doneAt:At|null}[], lifts:{id:string, at:At}[], medals:{id:string, at:At, via:'trace'|'remontee'}[]}} touched éléments touchés seulement
 */

/**
 * Rejeu chronologique des sorties de ski sur les domaines.
 * @param {{id:string, startTime?:number|null, track:any, modeOverride?:'humain'|'vehicule'|null, activityTypeRaw?:string|null, pseudoPhoto?:boolean}[]} sorties
 * @param {import('./domains-data.js').DomainsData} data
 * @param {{domains:import('./config.js').DomainsConfig, ski?:any, vehicle?:any}} cfg
 * @returns {Result<{enabled:boolean, domains:DomainResult[], events:any[], stats:{nSorties:number, nCounted:number, nSkipped:number, errors:{id:string, error:string}[]}}>}
 */
export function replayDomains(sorties, data, cfg) {
  try {
    if (!Array.isArray(sorties)) return fail('replayDomains: sorties doit être un tableau');
    if (!data || !Array.isArray(data.domains)) return fail('replayDomains: données de domaines absentes');
    const c = cfg && cfg.domains;
    if (!c) return fail('replayDomains: config.domains absente');
    /** @type {{id:string, error:string}[]} */ const errors = [];
    const stats = { nSorties: sorties.length, nCounted: 0, nSkipped: 0, errors };
    if (!c.enabled) return okr({ enabled: false, domains: [], events: [], stats });

    const nD = data.domains.length;
    // Numéros locaux (dans l'index du domaine) des pistes et remontées : nécessaires pour les nombres de stations.
    const pisteLocal = new Int32Array(data.pistes.length), liftLocal = new Int32Array(data.lifts.length), medalLocal = new Int32Array(data.medals.length);
    for (const d of data.domains) {
      d.pistes.forEach((g, k) => { pisteLocal[g] = k; });
      d.lifts.forEach((g, k) => { liftLocal[g] = k; });
      d.medals.forEach((g, k) => { medalLocal[g] = k; });
    }

    /** @type {Map<number, number[][]>} */ const pisteIv = new Map();
    /** @type {Map<number, At>} */ const pisteDone = new Map();
    /** @type {Map<number, At>} */ const liftTaken = new Map();
    /** @type {Map<number, {at:At, via:'trace'|'remontee'}>} */ const medalDone = new Map();
    const nPisteDone = new Int32Array(nD), nLiftTaken = new Int32Array(nD), nMedalDone = new Int32Array(nD);
    /** @type {Map<string, number>} compteurs par secteur ('<domaine>|<secteur>' : pistes + remontées faites) */ const secDone = new Map();
    /** @type {Map<string, At>} */ const secDoneAt = new Map();
    /** @type {Map<number, ({pct:number}&At)[]>} */ const tiers = new Map();
    /** @type {Map<number, At>} */ const masteredAt = new Map();
    /** @type {Map<number, At>} */ const medalsAllAt = new Map();
    /** @type {any[]} */ const events = [];

    // Totaux (par domaine et par secteur) : figés par les données.
    const secTotal = new Map();
    for (const d of data.domains) {
      for (const g of d.pistes) { const s = data.pistes[g].sector; if (s) secTotal.set(d.id + '|' + s, (secTotal.get(d.id + '|' + s) ?? 0) + 1); }
      for (const g of d.lifts) { const s = data.lifts[g].sector; if (s) secTotal.set(d.id + '|' + s, (secTotal.get(d.id + '|' + s) ?? 0) + 1); }
    }

    // Ordre : sorties datées d'abord (startTime, id), puis sans date (id) — comme replayProgress.
    const prep = sorties.map((s, k) => {
      const dated = s && typeof s.startTime === 'number' && Number.isFinite(s.startTime);
      return { s, k, dated, id: String(s && s.id !== undefined ? s.id : ''), t: dated ? /** @type {number} */ (s.startTime) : 0 };
    });
    prep.sort((a, b) => {
      if (a.dated !== b.dated) return a.dated ? -1 : 1;
      if (a.t !== b.t) return a.t - b.t;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : a.k - b.k;
    });

    for (const it of prep) {
      const m = matchSortie(it.s, data, cfg);
      if (!m.ok) { errors.push({ id: it.id, error: m.error }); console.error('domains | sortie ignorée par le rejeu | id=%s | %s', it.id, m.error); continue; }
      if (!m.data.counted) { stats.nSkipped++; continue; }
      stats.nCounted++;
      /** @type {At} */
      const at = { t: it.dated ? it.t : null, date: it.dated ? dayKey(it.t) : null, sortieId: it.id };
      const touchedD = new Set();
      const touchedP = new Set();

      // Passes de piste : union cumulée.
      for (const p of m.data.pistePasses) {
        const gp = data.pisteById.get(p.piste);
        if (gp === undefined) continue; // jamais : matchSortie ne renvoie que des ids connus
        const u = unionIntervals([...(pisteIv.get(gp) ?? []), [p.a, p.b]]);
        if (!u.ok) { errors.push({ id: it.id, error: u.error }); continue; }
        pisteIv.set(gp, u.data);
        touchedP.add(gp);
      }
      for (const gp of [...touchedP].sort((x, y) => x - y)) {
        if (pisteDone.has(gp)) continue;
        const di = data.pistes[gp].domain;
        const ix = domainIndex(data, di, { sampleM: c.sampleM, medalLiftM: c.medalLiftM });
        if (!ix.ok) { errors.push({ id: it.id, error: ix.error }); continue; }
        const nSt = stationCount(ix.data.pisteSet, pisteLocal[gp]);
        if (intervalsCount(/** @type {number[][]} */ (pisteIv.get(gp))) >= c.pisteDoneRatio * nSt - 1e-9) {
          pisteDone.set(gp, at); nPisteDone[di]++; touchedD.add(di);
          const s = data.pistes[gp].sector; if (s) secDone.set(data.domains[di].id + '|' + s, (secDone.get(data.domains[di].id + '|' + s) ?? 0) + 1);
        }
      }
      // Remontées prises (+ médailles dont la gare haute est à <= medalLiftM).
      for (const l of m.data.lifts) {
        const gl = data.liftById.get(l.lift);
        if (gl === undefined) continue;
        const di = data.lifts[gl].domain;
        if (!liftTaken.has(gl)) {
          liftTaken.set(gl, at); nLiftTaken[di]++; touchedD.add(di);
          const s = data.lifts[gl].sector; if (s) secDone.set(data.domains[di].id + '|' + s, (secDone.get(data.domains[di].id + '|' + s) ?? 0) + 1);
          const ix = domainIndex(data, di, { sampleM: c.sampleM, medalLiftM: c.medalLiftM });
          if (ix.ok) {
            for (let mi = 0; mi < ix.data.medalIds.length; mi++) {
              const gm = ix.data.medalIds[mi];
              if (!medalDone.has(gm) && ix.data.medalLifts[mi].includes(liftLocal[gl])) { medalDone.set(gm, { at, via: 'remontee' }); nMedalDone[di]++; touchedD.add(di); }
            }
          }
        }
      }
      for (const md of m.data.medals) {
        const gm = data.medalById.get(md.medal);
        if (gm === undefined || medalDone.has(gm)) continue;
        const di = data.medals[gm].domain;
        medalDone.set(gm, { at, via: 'trace' }); nMedalDone[di]++; touchedD.add(di);
      }

      // Paliers, maîtrise, secteurs, médailles complètes : chronologie des événements.
      for (const di of [...touchedD].sort((x, y) => x - y)) {
        const d = data.domains[di];
        const total = d.pistes.length + d.lifts.length;
        const done = nPisteDone[di] + nLiftTaken[di];
        let tl = tiers.get(di); if (!tl) { tl = []; tiers.set(di, tl); }
        for (const tp of TIER_PCTS) {
          if (total > 0 && done * 100 >= tp * total && !tl.some((x) => x.pct === tp)) {
            tl.push({ pct: tp, ...at });
            events.push({ type: 'tier', domain: d.id, pct: tp, ...at });
            if (tp === 100) masteredAt.set(di, at);
          }
        }
        for (const s of d.sectors) {
          const key = d.id + '|' + s.id, tot = secTotal.get(key) ?? 0;
          if (tot > 0 && (secDone.get(key) ?? 0) >= tot && !secDoneAt.has(key)) { secDoneAt.set(key, at); events.push({ type: 'sector', domain: d.id, sector: s.id, ...at }); }
        }
        if (d.medals.length > 0 && nMedalDone[di] >= d.medals.length && !medalsAllAt.has(di)) { medalsAllAt.set(di, at); events.push({ type: 'medals', domain: d.id, ...at }); }
      }
    }

    // --- Résultat par domaine (ordre du fichier).
    /** @type {DomainResult[]} */ const out = [];
    for (let di = 0; di < nD; di++) {
      const d = data.domains[di];
      const total = d.pistes.length + d.lifts.length;
      const done = nPisteDone[di] + nLiftTaken[di];
      const pct = total > 0 ? (done * 100) / total : 0;
      /** @type {Record<string, Count>} */ const byDiff = {};
      for (const g of d.pistes) { const k = data.pistes[g].diff; const e = byDiff[k] ?? (byDiff[k] = { done: 0, total: 0 }); e.total++; if (pisteDone.has(g)) e.done++; }
      const sectors = d.sectors.map((s) => {
        const key = d.id + '|' + s.id;
        const cnt = (/** @type {number[]} */ list, /** @type {any[]} */ arr, /** @type {(g:number)=>boolean} */ isDone) => ({ done: list.filter((g) => arr[g].sector === s.id && isDone(g)).length, total: list.filter((g) => arr[g].sector === s.id).length });
        const pc = cnt(d.pistes, data.pistes, (g) => pisteDone.has(g)), lc = cnt(d.lifts, data.lifts, (g) => liftTaken.has(g)), mc = cnt(d.medals, data.medals, (g) => medalDone.has(g));
        const tot = pc.total + lc.total;
        return { id: s.id, name: s.name, pct: tot > 0 ? ((pc.done + lc.done) * 100) / tot : 0, pistes: pc, lifts: lc, medals: mc, doneAt: secDoneAt.get(key) ?? null };
      });
      /** @type {DomainResult['touched']} */ const touched = { pistes: [], lifts: [], medals: [] };
      for (const g of d.pistes) {
        const iv = pisteIv.get(g);
        if (!iv) continue;
        const ix = domainIndex(data, di, { sampleM: c.sampleM, medalLiftM: c.medalLiftM });
        const nSt = ix.ok ? stationCount(ix.data.pisteSet, pisteLocal[g]) : 0;
        touched.pistes.push({ id: data.pistes[g].id, cov: nSt > 0 ? Math.min(1, Math.round((intervalsCount(iv) / nSt) * 1000) / 1000) : 0, doneAt: pisteDone.get(g) ?? null });
      }
      for (const g of d.lifts) { const a = liftTaken.get(g); if (a) touched.lifts.push({ id: data.lifts[g].id, at: a }); }
      for (const g of d.medals) { const a = medalDone.get(g); if (a) touched.medals.push({ id: data.medals[g].id, at: a.at, via: a.via }); }
      const state = pct >= 100 ? 'maitrise' : pct >= c.habitualPct ? 'habitue' : pct > 0 ? 'entame' : 'inconnu';
      out.push({
        id: d.id, name: d.name, pct, pistes: { done: nPisteDone[di], total: d.pistes.length }, lifts: { done: nLiftTaken[di], total: d.lifts.length },
        medals: { done: nMedalDone[di], total: d.medals.length }, sectors, byDiff, state, masteredAt: masteredAt.get(di) ?? null, allMedalsAt: medalsAllAt.get(di) ?? null,
        tiers: tiers.get(di) ?? [], partial: d.partial, touched,
      });
    }
    return okr({ enabled: true, domains: out, events, stats });
  } catch (e) {
    console.error('domains | replayDomains | %s', emsg(e), e);
    return fail('replayDomains: ' + emsg(e));
  }
}
