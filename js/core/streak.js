// @ts-check
/**
 * streak.js — semaines civiles et série hebdomadaire (docs/SPEC_EVOLUTIONS_POC2.md §C.1 point 5 et §C.2 B1). Cœur pur.
 *
 * Semaine = lundi-dimanche, calendrier civil Europe/Paris (le « jour » vient de `dayKey` de progress.js, donc les changements
 * d'heure sont gérés par le calendrier). Les fonctions ici travaillent sur des JOURS 'AAAA-MM-JJ' déjà calculés (pas de
 * dépendance à progress.js : pas de cycle d'import) ; `weekKey(startTime)` vit dans progress.js à côté de `dayKey`.
 *
 * Une semaine est ACTIVE si elle compte au moins `streak.activeMinSorties` sorties humaines d'au moins `activeMinMinutes`
 * minutes (durée de segments humains). Bonus d'XP de la semaine W = min(maxBonusPct, bonusPerWeekPct × k) où k = nombre de
 * semaines actives CONSÉCUTIVES qui précèdent immédiatement W (jamais W elle-même : le bonus ne dépend donc pas de l'ordre des
 * sorties dans la semaine, et reste causal). maxBonusPct = 0 désactive la série : le bonus est toujours 0.
 *
 * Contrat : fonctions totales (ne lèvent jamais) ; entrées invalides ramenées à une valeur sûre documentée.
 */

/** @typedef {{activeMinSorties:number,activeMinMinutes:number,bonusPerWeekPct:number,maxBonusPct:number,regularWindowWeeks:number,regularMinWeeks:number}} StreakConfig */

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Nombre de jours depuis 1970-01-01 d'un jour civil 'AAAA-MM-JJ'.
 * @param {string|null|undefined} day
 * @returns {number|null} null si invalide
 */
export function dayNumber(day) {
  const m = typeof day === 'string' ? DAY_RE.exec(day) : null;
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? Math.round(t / 86400000) : null;
}

/**
 * Indice entier de la semaine (lundi-dimanche) d'un jour civil : deux jours de la même semaine ont le même indice, deux
 * semaines voisines ont des indices consécutifs (y compris au changement d'année). 1970-01-01 est un jeudi : le décalage +3
 * place le début de semaine au lundi.
 * @param {string|null|undefined} day 'AAAA-MM-JJ'
 * @returns {number|null} null si le jour est invalide
 */
export function weekIndexOfDay(day) {
  const n = dayNumber(day);
  return n === null ? null : Math.floor((n + 3) / 7);
}

/**
 * Jour civil ('AAAA-MM-JJ') du lundi de la semaine d'indice `idx`.
 * @param {number} idx @returns {string}
 */
export function mondayOfWeek(idx) {
  return new Date((idx * 7 - 3) * 86400000).toISOString().slice(0, 10);
}

/**
 * Clé de semaine ISO 8601 'AAAA-Www' d'un jour civil (semaine du jeudi : l'année ISO peut différer de l'année civile).
 * @param {string|null|undefined} day @returns {string|null}
 */
export function isoWeekKeyOfDay(day) {
  const idx = weekIndexOfDay(day);
  if (idx === null) return null;
  const thursday = new Date((idx * 7 - 3 + 3) * 86400000); // lundi + 3 jours
  const y = thursday.getUTCFullYear();
  const jan1 = Date.UTC(y, 0, 1);
  const week = Math.floor((Math.round((thursday.getTime() - jan1) / 86400000)) / 7) + 1;
  return `${y}-W${String(week).padStart(2, '0')}`;
}

/**
 * Compte, par semaine, les sorties humaines qualifiantes (durée humaine >= activeMinMinutes).
 * @param {{day:string|null, humanS:number}[]} entries une entrée par sortie (day null = sortie sans date : ignorée)
 * @param {StreakConfig} scfg
 * @returns {Map<number, number>} indice de semaine -> nombre de sorties qualifiantes
 */
export function weekCounts(entries, scfg) {
  /** @type {Map<number, number>} */
  const out = new Map();
  const minS = scfg.activeMinMinutes * 60;
  for (const e of entries) {
    if (!e || !(e.humanS >= minS)) continue;
    const w = weekIndexOfDay(e.day);
    if (w === null) continue;
    out.set(w, (out.get(w) ?? 0) + 1);
  }
  return out;
}

/**
 * Semaines actives (>= activeMinSorties sorties qualifiantes).
 * @param {Map<number, number>} counts @param {StreakConfig} scfg @returns {Set<number>}
 */
export function activeWeeks(counts, scfg) {
  const s = new Set();
  for (const [w, n] of counts) if (n >= scfg.activeMinSorties) s.add(w);
  return s;
}

/**
 * Bonus d'XP (en %) de la semaine `week` : min(maxBonusPct, bonusPerWeekPct × semaines actives consécutives précédentes).
 * @param {Set<number>} active @param {number} week @param {StreakConfig} scfg @returns {number} 0 si série désactivée
 */
export function weekBonusPct(active, week, scfg) {
  if (!(scfg.maxBonusPct > 0) || !(scfg.bonusPerWeekPct > 0)) return 0;
  let k = 0;
  while (active.has(week - 1 - k) && k < 1000) k++;
  return Math.min(scfg.maxBonusPct, scfg.bonusPerWeekPct * k);
}

/**
 * État de la série à une date donnée.
 *  - `length` : semaines actives consécutives se terminant à la semaine courante (si elle est active) ou à la précédente ;
 *    0 si la série est rompue ;
 *  - `bonusPct` : bonus d'XP valable pendant la semaine courante (jusqu'à dimanche) ;
 *  - `currentActive` / `currentCount` : la semaine courante est-elle déjà active, et combien de sorties qualifiantes ;
 *  - `needThisWeek` : sorties qualifiantes qui manquent pour que la semaine courante soit active (0 si déjà active) ;
 *  - `best` : plus longue série de semaines actives consécutives de tout l'historique ;
 *  - `regularWeeks` / `regular` : semaines actives parmi les `regularWindowWeeks` dernières (semaine courante comprise) et
 *    atteinte du seuil `regularMinWeeks`.
 * @param {Map<number, number>} counts @param {number} currentWeek indice de la semaine courante @param {StreakConfig} scfg
 * @returns {{length:number, bonusPct:number, currentActive:boolean, currentCount:number, needThisWeek:number, best:number, regularWeeks:number, regular:boolean}}
 */
export function streakStatus(counts, currentWeek, scfg) {
  const active = activeWeeks(counts, scfg);
  const currentActive = active.has(currentWeek);
  const currentCount = counts.get(currentWeek) ?? 0;
  let length = 0;
  for (let w = currentActive ? currentWeek : currentWeek - 1; active.has(w) && length < 100000; w--) length++;
  // Plus longue série : parcours des semaines actives triées.
  const sorted = [...active].sort((a, b) => a - b);
  let best = 0, run = 0;
  for (let i = 0; i < sorted.length; i++) {
    run = i > 0 && sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
    if (run > best) best = run;
  }
  let regularWeeks = 0;
  for (let w = currentWeek - scfg.regularWindowWeeks + 1; w <= currentWeek; w++) if (active.has(w)) regularWeeks++;
  return {
    length, bonusPct: weekBonusPct(active, currentWeek, scfg), currentActive, currentCount,
    needThisWeek: currentActive ? 0 : Math.max(0, scfg.activeMinSorties - currentCount),
    best, regularWeeks, regular: regularWeeks >= scfg.regularMinWeeks,
  };
}
