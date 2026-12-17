// @ts-check
/**
 * titles.js — titres du profil (docs/SPEC_EVOLUTIONS_POC2.md §C.1). Cœur pur : ni DOM ni réseau.
 *
 * Tout est DÉRIVÉ des sorties stockées (rétroactif, déterministe) : fonction pure de (sorties, config, date injectée).
 *  1. Activité d'une sortie (`activityOf`) : type importé (activity-types.js `activityKind`), sinon vitesse médiane en
 *     mouvement des segments humains (< walkMaxKmh marche, < runMaxKmh course, sinon vélo). Une marche d'au moins hikeMinKm km
 *     dont le départ est hors des départements de `hikeExcludeDepts` est une randonnée. Véhicule : exclu (null).
 *  2. Profil (`profileOf`) : parts du TEMPS humain par activité ; principale = part >= principalShare, sinon « Polyvalent ».
 *  3. Rang : km cumulés de l'activité principale (heures pour le ski) comparés aux paliers `titles.ranks`.
 *  4. Qualificatif : nouveauté = cellules neuves / (km humains × noveltyCellsPerKm) sur la fenêtre glissante ; >= noveltyHigh
 *     « explorateur », <= noveltyLow « fidèle ».
 *  5. Secondaire « Régulier » (série.js) et prochain palier (`nextMilestone`).
 * Les souvenirs (photos, points déclarés) n'entrent JAMAIS ici : seuls les traces mesurées comptent.
 *
 * Contrat : `sortieStats`, `activityOf`, `profileOf`, `nextMilestone` sont des fonctions totales (jamais d'exception ; entrée
 * invalide => null ou valeur sûre documentée).
 */

import { isBandGrid, segmentLengthM } from './grid-bands.js';
import { toXY } from './grid.js';
import { isGapSegment } from './discover.js';
import { activityKind } from './parse/activity-types.js';
import { classifyActivityType } from './parse/activity-types.js';
import { dayNumber, weekIndexOfDay, mondayOfWeek, weekCounts, streakStatus } from './streak.js';

/** @typedef {'marche'|'course'|'velo'|'randonnee'|'ski'} Activity */

/**
 * @typedef {Object} SortieStats statistiques de mouvement d'une sortie (segments humains EFFECTIFS : classes + règle de trou)
 * @property {number} humanS temps humain (s) : somme des durées des segments humains horodatés
 * @property {number} humanKm distance humaine (km)
 * @property {number|null} medianKmh vitesse médiane en mouvement pondérée par la durée (null si aucun segment horodaté en mouvement)
 */

/**
 * Calcule le temps humain, la distance humaine et la vitesse médiane d'une sortie. Reprend la règle de classe effective de
 * discover.js (classe stockée + corrigée, durcie par `isGapSegment`) pour que les km soient ceux du rejeu.
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid
 * @param {{lat:Int32Array, lon:Int32Array, t:Int32Array|null, cls:Uint8Array}} track classes EFFECTIVES (modeOverride appliqué)
 * @param {{discovery:{maxInterpM:number,maxGapS:number,gapMinDistM:number}, titles:{movingMinKmh:number}}} cfg
 * @returns {SortieStats|null} null si la trace est inutilisable (jamais d'exception)
 */
export function sortieStats(grid, track, cfg) {
  try {
    const n = track.lat.length;
    if (track.lon.length !== n || (track.t && track.t.length !== n)) return null;
    const bands = isBandGrid(grid);
    let humanS = 0, humanM = 0;
    /** @type {number[]} */ const speeds = [];
    /** @type {number[]} */ const weights = [];
    for (let i = 0; i + 1 < n; i++) {
      const la = track.lat[i] / 1e6, oa = track.lon[i] / 1e6, lb = track.lat[i + 1] / 1e6, ob = track.lon[i + 1] / 1e6;
      let dist;
      if (bands) dist = segmentLengthM(/** @type {any} */ (grid), la, oa, lb, ob);
      else { const a = toXY(/** @type {any} */ (grid), la, oa), b = toXY(/** @type {any} */ (grid), lb, ob); dist = Math.hypot(b.x - a.x, b.y - a.y); }
      const dt = track.t ? track.t[i + 1] - track.t[i] : null;
      const c = i < track.cls.length ? track.cls[i] : 0;
      if (c === 2 || c === 1 || isGapSegment(dist, dt, cfg.discovery)) continue; // trou ou véhicule : pas humain
      humanM += dist;
      if (dt !== null && dt > 0) {
        humanS += dt;
        const kmh = (dist / dt) * 3.6;
        if (kmh >= cfg.titles.movingMinKmh) { speeds.push(kmh); weights.push(dt); }
      }
    }
    return { humanS, humanKm: humanM / 1000, medianKmh: weightedMedian(speeds, weights) };
  } catch (e) {
    console.error('titles | sortieStats impossible', e);
    return null;
  }
}

/**
 * Médiane pondérée.
 * @param {number[]} v valeurs @param {number[]} w poids (>0) @returns {number|null} null si vide
 */
function weightedMedian(v, w) {
  if (v.length === 0) return null;
  const idx = v.map((_, i) => i).sort((a, b) => v[a] - v[b]);
  let tot = 0;
  for (const x of w) tot += x;
  let acc = 0;
  for (const i of idx) { acc += w[i]; if (acc * 2 >= tot) return v[i]; }
  return v[idx[idx.length - 1]];
}

/**
 * Activité d'une sortie, ou null (véhicule, sortie sans mouvement humain, inconnue).
 * @param {{activityTypeRaw:string|null|undefined, humanKm:number, medianKmh:number|null, humanS:number, startDept?:string|null}} s
 *   `startDept` : département du point de départ ('' = hors de la zone cartographiée, null = inconnu : jamais randonnée par la règle de distance)
 * @param {import('./config.js').TitlesConfig} tcfg
 * @returns {Activity|null}
 */
export function activityOf(s, tcfg) {
  try {
    if (!s) return null;
    const raw = s.activityTypeRaw ?? null;
    if (raw !== null && classifyActivityType(raw).mode === 'vehicule') return null; // véhicule : jamais dans un titre
    /** @type {Activity|null} */
    let base = activityKind(raw);
    if (base === null) {
      if (!(s.humanKm > 0) || !(s.humanS > 0)) return null;
      const kmh = s.medianKmh ?? (s.humanKm / (s.humanS / 3600));
      base = kmh < tcfg.walkMaxKmh ? 'marche' : kmh < tcfg.runMaxKmh ? 'course' : 'velo';
    }
    if (base === 'marche' && s.humanKm >= tcfg.hikeMinKm && typeof s.startDept === 'string' && !tcfg.hikeExcludeDepts.includes(s.startDept)) return 'randonnee';
    return base;
  } catch (e) {
    console.error('titles | activityOf impossible', e);
    return null;
  }
}

/**
 * @typedef {Object} TitleSortie entrée de `profileOf` (une par sortie rejouée)
 * @property {Activity|null} activity @property {number} timeS temps retenu pour l'activité (ski : durée de la sortie) @property {number} km km humains
 * @property {string|null} day jour civil ou null @property {number} newCells cellules explorées neuves
 * @property {number} humanS temps humain (pour la série)
 */

/**
 * Valeur d'une activité à comparer aux paliers : km, ou heures si l'unité du rang est 'h'.
 * @param {{timeS:number, km:number}} a @param {'km'|'h'} unit @returns {number}
 */
function valueOf(a, unit) { return unit === 'h' ? a.timeS / 3600 : a.km; }

/**
 * Rang atteint pour une valeur : dernier palier dont min <= valeur.
 * @param {number} value @param {{unit:'km'|'h', steps:{name:string,min:number}[]}} rk
 * @returns {{index:number, name:string, min:number}|null} null si aucun palier atteint
 */
function rankFor(value, rk) {
  let r = null;
  for (let i = 0; i < rk.steps.length; i++) if (value >= rk.steps[i].min) r = { index: i, name: rk.steps[i].name, min: rk.steps[i].min };
  return r;
}

/**
 * Prochain palier d'une activité : {name, target, remaining, fraction} où fraction = reste / écart entre le palier précédent
 * (0 au début) et le suivant ; null si le dernier palier est atteint.
 * @param {number} value @param {{unit:'km'|'h', steps:{name:string,min:number}[]}} rk
 */
function nextStepOf(value, rk) {
  let prevMin = 0;
  for (const s of rk.steps) {
    if (value < s.min) return { name: s.name, target: s.min, remaining: s.min - value, fraction: (s.min - value) / (s.min - prevMin) };
    prevMin = s.min;
  }
  return null;
}

/**
 * Profil et titres du joueur (voir l'en-tête du module).
 * @param {TitleSortie[]} list une entrée par sortie rejouée
 * @param {{titles:import('./config.js').TitlesConfig, streak:import('./config.js').Config['streak']}} cfg
 * @param {string|null} today jour civil 'AAAA-MM-JJ' (INJECTÉ : jamais l'horloge) ; null => pas de série ni de fenêtre
 * @returns {any} voir le journal : {principal, share, label, rank, qualifier, novelty, regular, secondary, byActivity, nextMilestone, streak, asOfWeek, hasData}
 */
export function profileOf(list, cfg, today) {
  const t = cfg.titles;
  /** @type {Record<string, {timeS:number, km:number}>} */
  const acc = {};
  for (const s of list) {
    if (!s.activity) continue;
    const a = (acc[s.activity] ??= { timeS: 0, km: 0 });
    a.timeS += Math.max(0, s.timeS); a.km += Math.max(0, s.km);
  }
  const acts = /** @type {Activity[]} */ (Object.keys(acc));
  let totalS = 0;
  for (const k of acts) totalS += acc[k].timeS;
  /** @type {Record<string, any>} */
  const byActivity = {};
  /** @type {Activity|null} */
  let top = null;
  for (const k of acts) {
    const rk = t.ranks[k];
    const value = valueOf(acc[k], rk.unit);
    byActivity[k] = { timeS: acc[k].timeS, km: acc[k].km, share: totalS > 0 ? acc[k].timeS / totalS : 0, unit: rk.unit, value, rank: rankFor(value, rk) };
    if (top === null || acc[k].timeS > acc[top].timeS) top = k;
  }
  const share = top !== null && totalS > 0 ? acc[top].timeS / totalS : 0;
  const hasData = top !== null && totalS > 0;
  /** @type {Activity|'polyvalent'|null} */
  const principal = !hasData ? null : share >= t.principalShare ? /** @type {Activity} */ (top) : 'polyvalent';
  const rank = principal && principal !== 'polyvalent' ? byActivity[principal].rank : null;

  // Nouveauté sur la fenêtre glissante, ancrée au LUNDI de la semaine courante (stable toute la semaine : le résultat mis en
  // cache sous une clé « semaine » est donc identique au calcul direct).
  const curWeek = today ? weekIndexOfDay(today) : null;
  /** @type {any} */ let novelty = null;
  /** @type {'explorer'|'faithful'|null} */ let qualifier = null;
  if (curWeek !== null) {
    const winStart = (dayNumber(mondayOfWeek(curWeek)) ?? 0) - t.noveltyWindowDays + 1;
    let cells = 0, km = 0;
    for (const s of list) {
      const dn = dayNumber(s.day);
      if (dn === null || dn < winStart) continue;
      cells += s.newCells; km += s.km;
    }
    const ratio = km > 0 ? cells / (km * t.noveltyCellsPerKm) : null;
    novelty = { ratio, cells, km, windowDays: t.noveltyWindowDays, enough: km >= t.noveltyMinKm };
    if (ratio !== null && km >= t.noveltyMinKm) qualifier = ratio >= t.noveltyHigh ? 'explorer' : ratio <= t.noveltyLow ? 'faithful' : null;
  }

  // Série et régularité.
  const counts = weekCounts(list.map((s) => ({ day: s.day, humanS: s.humanS })), cfg.streak);
  const streak = curWeek !== null ? streakStatus(counts, curWeek, cfg.streak) : null;
  const secondary = [];
  if (qualifier) secondary.push(qualifier === 'explorer' ? t.names.explorer : t.names.faithful);
  if (streak && streak.regular) secondary.push(t.names.regular);

  const baseName = principal === 'polyvalent' ? t.names.polyvalent : principal ? (rank ? rank.name : t.names.novice) : null;
  const label = baseName === null ? null : baseName + (qualifier ? ' ' + (qualifier === 'explorer' ? t.names.explorer : t.names.faithful) : '');
  return {
    hasData, principal, share, label, baseName, rank, qualifier, novelty, byActivity, secondary,
    regular: !!(streak && streak.regular), streak,
    nextMilestone: nextMilestone(byActivity, principal, t),
    asOfWeek: curWeek,
  };
}

/**
 * Prochain palier à atteindre. Activité principale : son palier suivant (null si elle est au dernier palier). « Polyvalent » :
 * le palier le plus proche EN PROPORTION parmi toutes les activités pratiquées (`viaPrincipal:false` : atteindre ce palier ne
 * donne pas le titre tant qu'aucune activité n'est principale). Sans activité : null.
 * @param {Record<string, {value:number, unit:'km'|'h'}>} byActivity
 * @param {Activity|'polyvalent'|null} principal
 * @param {import('./config.js').TitlesConfig} t
 * @returns {{activity:Activity, rankName:string, target:number, remaining:number, unit:'km'|'h', viaPrincipal:boolean}|null}
 */
export function nextMilestone(byActivity, principal, t) {
  try {
    if (!principal) return null;
    const cands = principal === 'polyvalent' ? /** @type {Activity[]} */ (Object.keys(byActivity)) : [principal];
    /** @type {any} */ let best = null;
    for (const a of cands) {
      const rk = t.ranks[a];
      const n = nextStepOf(byActivity[a].value, rk);
      if (!n) continue;
      if (best === null || n.fraction < best.fraction) best = { activity: a, rankName: n.name, target: n.target, remaining: n.remaining, unit: rk.unit, viaPrincipal: principal !== 'polyvalent', fraction: n.fraction };
    }
    if (!best) return null;
    const { fraction, ...out } = best;
    void fraction;
    return out;
  } catch (e) {
    console.error('titles | nextMilestone impossible', e);
    return null;
  }
}
