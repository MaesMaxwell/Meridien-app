// @ts-check
/**
 * parse/activity-types.js — table de correspondance « type d'activité brut » -> mode.
 *
 * Utilisée par strava-csv (colonne Type d'activité), les GPX/TCX (Sport / <type>) et Apple Santé
 * (HKWorkoutActivityType...). Entrée normalisée : minuscules, sans accents, sans ponctuation/espaces
 * ("Course à pied" -> "courseapied") ; le préfixe "hkworkoutactivitytype" est retiré.
 *
 * Sortie `classifyActivityType(raw)` :
 *   mode : 'humain'   la sortie est propulsée par le corps (course, marche, vélo, ski, natation...) ;
 *          'vehicule' la sortie est motorisée/transport (voiture, train, bus, avion...) : toute la trace est « aperçu » ;
 *          'inconnu'  type non reconnu ou ambigu : seules les vitesses décident (vehicle.js).
 *   foot : true pour course / marche / randonnée : seuil de vitesse véhicule abaissé (cfg.vehicle.footVehicleKmh),
 *          car un piéton à 25 km/h est forcément en véhicule.
 * Choix assumés : ski alpin => 'inconnu' (remontées mécaniques + descentes rapides : les vitesses décident) ;
 * vélo électrique => 'humain' ; vélo virtuel/tapis => 'humain' (pas de GPS en général).
 * Pour ajouter un type : ajouter sa forme normalisée dans l'une des listes ci-dessous.
 */

/** Types à pied (mode humain + seuil abaissé). */
const FOOT = [
  // français
  'courseapied', 'course', 'coursevirtuelle', 'trail', 'courseentrail', 'coursesurtapis', 'tapisdecourse', 'marche', 'marchenordique', 'randonnee', 'randonnees', 'marcheapied',
  // anglais
  'run', 'trailrun', 'virtualrun', 'walk', 'hike', 'running', 'walking', 'hiking', 'treadmill', 'nordicwalk', // Apple Santé : mêmes mots après retrait du préfixe HK
];

/** Autres types propulsés par le corps (mode humain, profil par défaut). */
const HUMAN = [
  // français
  'velo', 'velovirtuel', 'veloelectrique', 'vtt', 'velodegravel', 'gravel', 'velocouche', 'natation', 'skidefond', 'snowboard', 'raquettes', 'aviron', 'kayak', 'canoe',
  'standuppaddle', 'paddle', 'patinaroulettes', 'patinage', 'patinagesurglace', 'skateboard', 'trottinette', 'fauteuilroulant', 'escalade', 'surf', 'planchearvoile', 'kitesurf',
  'voile', 'randonneeapatins', 'skiderandonnee', 'handbike', 'rollerski', 'skiroues',
  // anglais
  'ride', 'virtualride', 'ebikeride', 'emountainbikeride', 'mountainbikeride', 'gravelride', 'handcycle', 'velomobile', 'swim', 'rowing', 'kayaking', 'canoeing',
  'standuppaddling', 'sail', 'windsurf', 'kitesurfing', 'surfing', 'nordicski', 'backcountryski', 'snowshoe', 'iceskate', 'inlineskate', 'rollerskiing', 'wheelchair',
  'rockclimbing', 'cycling', 'biking', 'bike', 'swimming', 'skating',
];

/** Types motorisés / transport (mode véhicule). */
const VEHICLE = [
  // français
  'trajetenvoiture', 'voiture', 'auto', 'conduite', 'train', 'bus', 'autobus', 'car', 'metro', 'tram', 'tramway', 'rer', 'taxi', 'moto', 'motoscooter', 'scooter', 'avion', 'vol', 'bateau', 'ferry',
  'transportencommun', 'transport', 'trajetentrain', 'trajetenbus', 'covoiturage',
  // anglais
  'drive', 'driving', 'car', 'subway', 'plane', 'flight', 'boat', 'motorcycle', 'transit', 'publictransport', 'rail',
];

/**
 * Types de SKI (docs/SPEC_ZONE_SKI.md §3) : la règle ski (ski.js) s'applique à la place des vitesses véhicule. Strava : AlpineSki,
 * BackcountrySki, NordicSki, Snowboard ; Apple Santé : DownhillSkiing, CrossCountrySkiing, Snowboarding, SnowSports ; libellés FR
 * probables du CSV (à confirmer sur l'export réel). Forme normalisée (voir normalizeType). Le ski à roulettes n'en fait PAS partie.
 */
const SKI = [
  'alpineski', 'backcountryski', 'nordicski', 'snowboard', 'downhillski', 'skiing', 'ski',
  'downhillskiing', 'crosscountryskiing', 'snowboarding', 'snowsports',
  'skialpin', 'skiderandonnee', 'skinordique', 'skidefond',
];
const SKI_SET = new Set(SKI);

/** Drapeau anti-bruit : un seul log (appelé pour chaque activité). */
let skiTypeLogged = false;

/**
 * Vrai si le type brut est une activité de ski / snowboard (règle ski). Fonction totale (ne lève jamais).
 * `classifyActivityType` n'est pas modifiée : ces types y gardent leur classement historique.
 * @param {string|null|undefined} raw
 * @returns {boolean}
 */
export function isSkiType(raw) {
  if (raw === null || raw === undefined) return false;
  try { const k = normalizeType(raw); return k !== '' && SKI_SET.has(k); } catch (e) {
    if (!skiTypeLogged) { skiTypeLogged = true; console.error('activity-types | normalisation du type en échec | ' + (e instanceof Error ? e.message : String(e))); }
    return false;
  }
}

/** @type {Map<string, 'foot'|'human'|'vehicle'>} */
const TABLE = new Map();
for (const k of HUMAN) TABLE.set(k, 'human');
for (const k of FOOT) TABLE.set(k, 'foot');
for (const k of VEHICLE) TABLE.set(k, 'vehicle');
// 'car' existe en français (autocar) et en anglais (voiture) : dans les deux cas c'est un véhicule.
// Ski alpin : volontairement absent => 'inconnu'.

/**
 * Normalise un libellé de type pour la recherche dans la table.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeType(raw) {
  return String(raw)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/^hkworkoutactivitytype/, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Classe un type d'activité brut.
 * @param {string|null|undefined} raw
 * @returns {{mode:'humain'|'vehicule'|'inconnu', foot:boolean}}
 */
export function classifyActivityType(raw) {
  if (raw === null || raw === undefined) return { mode: 'inconnu', foot: false };
  const k = normalizeType(raw);
  if (!k) return { mode: 'inconnu', foot: false };
  switch (TABLE.get(k)) {
    case 'foot': return { mode: 'humain', foot: true };
    case 'human': return { mode: 'humain', foot: false };
    case 'vehicle': return { mode: 'vehicule', foot: false };
    default: return { mode: 'inconnu', foot: false };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Familles d'activité pour les TITRES (docs/SPEC_EVOLUTIONS_POC2.md §C.1). Table séparée : elle ne modifie pas
// `classifyActivityType` (mode humain / véhicule, seuil piéton). Formes normalisées (voir normalizeType).
// ---------------------------------------------------------------------------------------------------------------------

/** @type {Record<'marche'|'course'|'randonnee'|'velo'|'ski', string[]>} */
const KINDS = {
  marche: ['marche', 'marcheapied', 'marchenordique', 'walk', 'walking', 'nordicwalk'],
  randonnee: ['randonnee', 'randonnees', 'hike', 'hiking'],
  course: ['courseapied', 'course', 'coursevirtuelle', 'trail', 'courseentrail', 'coursesurtapis', 'tapisdecourse', 'run', 'trailrun', 'virtualrun', 'running', 'treadmill'],
  velo: ['velo', 'velovirtuel', 'veloelectrique', 'vtt', 'velodegravel', 'gravel', 'ride', 'virtualride', 'ebikeride', 'emountainbikeride', 'mountainbikeride', 'gravelride', 'cycling', 'biking', 'bike'],
  ski: ['ski', 'skialpin', 'skidefond', 'skiderandonnee', 'skinordique', 'alpineski', 'downhillski', 'nordicski', 'backcountryski', 'skiing', 'snowboard',
    'downhillskiing', 'crosscountryskiing', 'snowboarding', 'snowsports'],
};

/** @type {Map<string, 'marche'|'course'|'randonnee'|'velo'|'ski'>} */
const KIND_TABLE = new Map();
for (const [kind, list] of Object.entries(KINDS)) for (const k of list) KIND_TABLE.set(k, /** @type {any} */ (kind));

/**
 * Famille d'activité d'un type brut pour les titres : 'marche' | 'course' | 'randonnee' | 'velo' | 'ski', ou null si le type
 * est absent, non reconnu ou motorisé (un véhicule ne compte jamais dans un titre). Fonction totale (ne lève jamais).
 * @param {string|null|undefined} raw
 * @returns {'marche'|'course'|'randonnee'|'velo'|'ski'|null}
 */
export function activityKind(raw) {
  if (raw === null || raw === undefined) return null;
  const k = normalizeType(raw);
  return k ? (KIND_TABLE.get(k) ?? null) : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Famille d'activité pour les DOMAINES et ITINÉRAIRES (docs/SPEC_DOMAINE_SKI.md §3.5). Table de lecture SEPARÉE : elle ne modifie
// ni `classifyActivityType`, ni `activityKind`, ni `isSkiType`, ni les familles des titres (le VTT reste « velo » pour les titres,
// `snowshoe` reste sans famille de titres).
// ---------------------------------------------------------------------------------------------------------------------

/** Formes normalisées du VTT (famille « vtt » ici, « velo » pour les titres). */
const VTT_SET = new Set(['vtt', 'mountainbikeride', 'emountainbikeride']);
/** Formes normalisées des raquettes (humain sans famille de titres). */
const SNOWSHOE_SET = new Set(['snowshoe', 'raquettes']);

/**
 * Famille d'une sortie pour les domaines / itinéraires : 'ski' | 'vtt' | 'velo' | 'pied' | 'raquettes' | 'autre'.
 *   ski       = `isSkiType` (ski alpin, fond, rando à ski, snowboard...) ;
 *   vtt       = vtt, MountainBikeRide, EMountainBikeRide ;
 *   velo      = le reste de la famille vélo des titres (ride, ebikeride, gravelride, cycling...) ;
 *   pied      = familles marche, randonnée, course (marche, rando, course, trail) ;
 *   raquettes = snowshoe, raquettes ;
 *   autre     = absent, non reconnu, motorisé, natation...
 * Fonction totale (ne lève jamais). Priorité : ski, puis vtt, raquettes, puis les familles des titres.
 * @param {string|null|undefined} raw type d'activité brut
 * @returns {'ski'|'vtt'|'velo'|'pied'|'raquettes'|'autre'}
 */
export function activityFamily(raw) {
  try {
    if (raw === null || raw === undefined) return 'autre';
    if (isSkiType(raw)) return 'ski';
    const k = normalizeType(raw);
    if (!k) return 'autre';
    if (VTT_SET.has(k)) return 'vtt';
    if (SNOWSHOE_SET.has(k)) return 'raquettes';
    const kind = KIND_TABLE.get(k) ?? null;
    if (kind === 'velo') return 'velo';
    if (kind === 'marche' || kind === 'randonnee' || kind === 'course') return 'pied';
    return 'autre';
  } catch (e) {
    console.error('activity-types | activityFamily en échec | raw=%s', String(raw), e);
    return 'autre';
  }
}
