// @ts-check
/**
 * format.js — petits formateurs d'affichage (français).
 */

/**
 * Formate un nombre d'octets en Mo / Go (virgule décimale).
 * @param {number} n octets
 * @returns {string}
 */
export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1e9) return (n / 1e9).toFixed(2).replace('.', ',') + ' Go';
  if (n < 1e6) return Math.max(0, Math.round(n / 1e3)) + ' Ko';
  return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace('.', ',') + ' Mo';
}

/**
 * Formate un pourcentage de découverte (valeur 0..1) : « 12,3 % » ; « < 0,1 % » si non nul mais minuscule.
 * @param {number} p
 * @returns {string}
 */
export function fmtPct(p) {
  if (!Number.isFinite(p) || p <= 0) return '0 %';
  const v = p * 100;
  if (v < 0.1) return '< 0,1 %';
  return (v >= 99.95 && v < 100 ? 99.9 : v).toFixed(1).replace('.', ',') + ' %';
}

/**
 * Entier avec séparateur de milliers français (espace insécable).
 * @param {number} n
 * @returns {string}
 */
export function fmtInt(n) {
  if (!Number.isFinite(n)) return '?';
  return Math.round(n).toLocaleString('fr-FR');
}

/**
 * Nombre de cellules -> surface en km² (« 3,2 km² »).
 * @param {number} cells
 * @param {number} cellM côté de cellule en mètres
 * @returns {string}
 */
export function fmtKm2(cells, cellM) {
  const km2 = (cells * cellM * cellM) / 1e6;
  if (!Number.isFinite(km2)) return '?';
  return (km2 >= 10 ? km2.toFixed(0) : km2.toFixed(km2 >= 1 ? 1 : 2)).replace('.', ',') + ' km²';
}

/** Noms des départements de la zone couverte. */
export const DEPT_NAMES = Object.freeze({ '75': 'Paris', '77': 'Seine-et-Marne', '78': 'Yvelines', '91': 'Essonne', '92': 'Hauts-de-Seine', '93': 'Seine-Saint-Denis', '94': 'Val-de-Marne', '95': 'Val-d\'Oise' });

/** Libellés français des catégories de lieux (poi.json `cat`). */
export const CAT_LABELS = Object.freeze({ religion: 'lieu de culte', castle: 'château', culture: 'lieu culturel', park: 'parc', attraction: 'site touristique', monument: 'monument', forest: 'forêt', museum: 'musée', memorial: 'mémorial', square: 'place', water: "plan d'eau", station: 'gare', viewpoint: 'point de vue', peak: 'sommet', refuge: 'refuge' });

/**
 * Description facultative d'un lieu (lot B7), prête à poser en `textContent`. Chaîne vide si absente (anciens paquets) ou illisible.
 * À n'appeler que pour un lieu DÉCOUVERT : rien ne doit entrer dans la page avant.
 * @param {any} poi entrée de poi.json
 * @returns {string}
 */
export function poiDesc(poi) {
  return typeof poi?.desc === 'string' ? poi.desc.trim() : '';
}

/**
 * Distance en km avec virgule (« 3,42 km »).
 * @param {number} m mètres
 * @returns {string}
 */
export function fmtKm(m) {
  if (!Number.isFinite(m)) return '?';
  return (m / 1000).toFixed(2).replace('.', ',') + ' km';
}

/**
 * Jour civil 'AAAA-MM-JJ' -> « 14/03/2023 » ; null / invalide -> « date inconnue ».
 * @param {string|null|undefined} day
 * @returns {string}
 */
export function fmtDay(day) {
  const m = typeof day === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) : null;
  return m ? `${m[3]}/${m[2]}/${m[1]}` : 'date inconnue';
}

/**
 * Nombre de cellules neuves -> hectares (« 12,4 ha »).
 * @param {number} hectares
 * @returns {string}
 */
export function fmtHa(hectares) {
  if (!Number.isFinite(hectares)) return '?';
  return (hectares >= 100 ? hectares.toFixed(0) : hectares.toFixed(1)).replace('.', ',') + ' ha';
}

/**
 * Phrase d'effet estimé (pure, testable).
 * @param {{newCells:number, xp:number, pois:number, zonesEntered:number, zonesTouched:number, masteries?:number, levelFrom:number, levelTo:number, progressFrom:number, progressTo:number}} g
 * @returns {string}
 */
export function gainText(g) {
  const lv = g.levelTo === g.levelFrom
    ? `niveau ${g.levelFrom} → ${g.levelTo} (progression dans le niveau : ${fmtPct(g.progressFrom)} → ${fmtPct(g.progressTo)})`
    : `niveau ${g.levelFrom} → ${g.levelTo}`;
  const bits = [`environ ${fmtInt(g.newCells)} case${g.newCells > 1 ? 's' : ''} dévoilée${g.newCells > 1 ? 's' : ''}`, `+${fmtInt(Math.round(g.xp))} XP environ`, lv];
  if (g.pois > 0) bits.push(`${fmtInt(g.pois)} lieu${g.pois > 1 ? 'x' : ''} de plus`);
  if (g.zonesTouched > 0) bits.push(`${fmtInt(g.zonesTouched)} commune${g.zonesTouched > 1 ? 's' : ''} touchée${g.zonesTouched > 1 ? 's' : ''}`);
  if (g.zonesEntered > 0) bits.push(`dont ${fmtInt(g.zonesEntered)} nouvelle${g.zonesEntered > 1 ? 's' : ''} première${g.zonesEntered > 1 ? 's' : ''} visite${g.zonesEntered > 1 ? 's' : ''}`);
  if ((g.masteries ?? 0) > 0) bits.push(`${fmtInt(/** @type {number} */ (g.masteries))} commune${/** @type {number} */ (g.masteries) > 1 ? 's' : ''} maîtrisée${/** @type {number} */ (g.masteries) > 1 ? 's' : ''}`);
  return bits.join(', ');
}

/** Libellés des mois (frise). */
export const MONTHS_FR = Object.freeze(['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre']);

/** Libellés des sources d'XP. */
export const XP_SOURCE_LABELS = Object.freeze({ cells: 'Découverte de terrain neuf', effort: 'Effort (distance à pied / vélo)', poi: 'Premiers passages aux lieux', zone: 'Premières visites de communes', mastery: 'Communes maîtrisées' });

/**
 * Complément de nom pour un pourcentage calculé sur TOUTES les zones chargées (ex. souvenirs : Σ souvenirs / Σ accessibles de chaque morceau
 * installé). « de l'Île-de-France » n'est exact que si aucun autre morceau n'est chargé ; sinon libellé neutre. Ne lève jamais.
 * @param {{packs?:{ids?:string[]}}|null|undefined} model ZonesModel (null : données pas encore chargées => Île-de-France)
 * @returns {string}
 */
export function scopeOfText(model) {
  try {
    const n = model && model.packs && Array.isArray(model.packs.ids) ? model.packs.ids.length : 0;
    return n > 0 ? 'de tes régions installées' : 'de l\'Île-de-France';
  } catch (e) {
    console.error('format | scopeOfText', e);
    return 'de l\'Île-de-France';
  }
}
