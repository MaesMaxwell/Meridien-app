// @ts-check
/**
 * config.js — validation de config.json (cœur pur : aucun DOM, aucun réseau, aucun fichier).
 *
 * Le chargement du fichier (fetch / fs) est fait par l'appelant ; ce module reçoit l'objet JSON déjà parsé.
 * Politique : "fail fast" au démarrage. `validateConfig` ne lève jamais et renvoie un résultat structuré ;
 * `loadConfig` lève une `ConfigError` avec TOUS les problèmes listés (config invalide = on n'avance pas).
 *
 * Format (voir public/config.json) — sections et unités :
 *  grid      : kind ('bands' = grille mondiale par bandes de 1° (grid-bands.js, défaut) | 'local' = grille locale IDF à bornes
 *              fixes (grid.js, historique)), cellM (m), chunk (cellules par côté de bloc, puissance de 2), mPerDeg (m/°),
 *              lat0/lon0 (coin sud-ouest, °), latMax/lonMax (coin nord-est, °), latRef (° pour cos).
 *              kind 'local' : lat0..lonMax et latRef DÉFINISSENT la grille (et la clé de grille).
 *              kind 'bands' : la grille ne dépend que de cellM / chunk / mPerDeg ; lat0, lon0, latMax, lonMax sont l'EMPRISE DES
 *              DONNÉES embarquées (outils de build : zones.bin, accessible) et latRef est ignoré ; aucun des trois n'entre dans la
 *              clé de grille. `gridFromConfig` (grid.js) renvoie toujours la grille locale ; `gridForConfig` (grid-bands.js)
 *              respecte `kind`.
 *  discovery : radiusM (rayon de découverte, m), glimpseHalfWidthM (demi-largeur bande "aperçu", m),
 *              maxInterpM (m, au-delà : segment = trou), maxGapS (s) + gapMinDistM (m) (trou temporel),
 *              maxAccuracyM (précision GPS max acceptée, m), simplifyToleranceM (m)
 *  vehicle   : smoothWindowS, vehicleKmh, sustainS, peakKmh, peakS, lowVarKmh, lowVarCv, lowVarWindowS,
 *              mergeStopS, extendS, footVehicleKmh, vehicleShare (0..1)
 *  dedup     : startToleranceS, durationTolerance, distanceTolerance (ratios), geoRoundM, geoDistanceTolerance
 *  zones     : nearKm, poiRadiusM, poiPerZone, masteryMinPoi (nb mini de lieux pour qu'une zone soit maîtrisable)
 *  xp        : (docs/SPEC_NIVEAUX_MAITRISE.md §2-3) perNewCell (XP/cellule neuve), perHumanKm (XP/km humain),
 *              dayFullKm / dayReducedFactor / dayCapKm (plafonnement journalier de l'effort : plein tarif jusqu'à
 *              dayFullKm, puis tarif réduit jusqu'à dayCapKm, puis 0), poiFirst, zoneFirst, zoneEnterMinCells,
 *              masteryBase, masteryPerPoi, revealMinSorties (UI : seuil de l'écran de révélation après import),
 *              levelBase / levelExp / levelMax (courbe T(n)=round(levelBase*(n-1)^levelExp)).
 *              La section xp ne fait PAS partie de configGridKey : l'XP est dérivée, jamais stockée en plans.
 *  areas     : hiérarchie des zones (docs/SPEC_EVOLUTIONS_POC2.md §A) : maxChildren (nb max de communes d'un groupe
 *              intercommunal ; au-delà, ses communes sont rattachées au département : règle appliquée par tools/build-areas.mjs),
 *              zoomGroupMin / zoomCommuneMin (zoom carte : en dessous de zoomGroupMin on affiche les départements, de
 *              zoomGroupMin à zoomCommuneMin les groupes, au-dessus les communes). Hors configGridKey et clé de cache de progression.
 *  ui        : réglages d'AFFICHAGE seulement (ni configGridKey ni clé de cache de progression) :
 *              masteredFogOpacity (0..1 : opacité du voile de brouillard dans une zone MAÎTRISÉE ; 0 = voile retiré, 1 = comme ailleurs),
 *              poiHintRadiusM (m : un lieu non découvert à moins de cette distance d'une cellule explorée s'affiche en repère « ? »).
 *  souvenirs : points sans trace GPS (docs/SPEC_SOUVENIRS.md §3) : radiusM (m : rayon du disque autour de chaque point, 50..1000),
 *              readBytes (octets lus au début de chaque photo, <= 65 536), batchFiles (photos par lot dans le Worker d'import),
 *              clusterRadiusM (m) + clusterMinCount : un groupe d'au moins clusterMinCount photos dans un cercle de clusterRadiusM est
 *              PROPOSÉ à l'exclusion (jamais exclu d'office). HORS configGridKey et hors clé de cache de progression : le plan
 *              « souvenir » est dérivé à part (cache meta.souvenirPlane, clé propre) ; le rejeu ne lit que `photoRadiusM` (via core/photo-trace.js, Lot 3) ; le reste de la section ne sert qu'au lavis, au Carnet et aux %.
 *            Lot 3 (photos) : photoRadiusM (m, 15..200, défaut 50) = rayon dévoilé autour d'une photo géolocalisée, appliqué UNIQUEMENT à la
 *              « sortie photo » dérivée (photo-trace.js) : le rayon de 30 m des vraies traces (discovery.radiusM) et configGridKey ne changent pas.
 *              Les photos comptent désormais dans le jeu (brouillard, %, lieux, XP), les épingles « déclarées » restent isolées.
 *  live      : sortie en direct, annonces de lieux (Lot 3 B, docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md §B) : approachM (m : signalement d'un lieu à
 *              découvrir, distance + direction), announceMinGapS (s : écart minimal entre deux bannières), fastKmh (km/h : au-dessus, annonces
 *              suspendues), slowKmh + slowS (« à l'arrêt » : sous slowKmh pendant slowS secondes), economyEveryS (s : mode économie), bannerS (s).
 *              AFFICHAGE seulement : hors configGridKey et hors clé de cache de progression. La validation d'un lieu en direct réutilise zones.poiRadiusM (42 m).
 *  compass   : « boussole d'exploration » (Lot 3 C, étape G0, docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md §C) : radiusM (m : rayon de recherche
 *              par défaut de la zone non explorée la plus proche ; réglable 2 / 5 / 10 km dans l'appli), minCells (cellules accessibles NON explorées
 *              minimales dans un bloc de 16x16 cellules, soit 400 m, pour qu'il compte comme « zone à découvrir »), maxPatches (nombre de blocs
 *              proposés), refreshS + minMoveM (en direct : recalcul au plus toutes les refreshS secondes, et seulement si la position a bougé
 *              d'au moins minMoveM mètres). AFFICHAGE seulement : hors configGridKey et hors clé de cache de progression.
 *  titles    : titres du profil (docs/SPEC_EVOLUTIONS_POC2.md §C.1), calculés par le rejeu sur le TEMPS passé par activité :
 *              principalShare (part de temps minimale d'une activité pour être « principale », sinon « Polyvalent »),
 *              walkMaxKmh / runMaxKmh (vitesse médiane en mouvement : marche < walkMaxKmh <= course < runMaxKmh <= vélo, quand le
 *              type d'activité importé est absent), movingMinKmh (vitesse au-dessous de laquelle un segment est un arrêt),
 *              hikeMinKm (une marche de plus de hikeMinKm km hors départements de `hikeExcludeDepts` est une randonnée),
 *              noveltyCellsPerKm (cellules neuves attendues par km de rue neuve : 96), noveltyHigh / noveltyLow (seuils des
 *              qualificatifs « explorateur » / « fidèle »), noveltyMinKm (km humains minimaux pour qualifier), noveltyWindowDays
 *              (fenêtre glissante, 365). Champs STRUCTURÉS : `hikeExcludeDepts` (liste de codes de département), `names`
 *              (polyvalent, novice, explorer, faithful, regular : libellés), `ranks` (par activité marche / course / velo /
 *              randonnee / ski : {unit:'km'|'h', steps:[{name, min}] croissants} ; le ski se compte en HEURES).
 *              Entre dans la clé de cache de progression (le résultat `data.titles` en dépend), PAS dans configGridKey.
 *  streak    : série hebdomadaire (§C.2 B1) : une semaine (lundi-dimanche, Europe/Paris) est ACTIVE avec au moins activeMinSorties
 *              sorties humaines d'au moins activeMinMinutes minutes ; chaque semaine active consécutive qui PRÉCÈDE une semaine
 *              donne bonusPerWeekPct % d'XP (nouveauté + effort) à cette semaine, plafonné à maxBonusPct (0 = série désactivée :
 *              l'XP est alors exactement celle d'avant). regularMinWeeks sur regularWindowWeeks semaines => qualificatif « Régulier ».
 *              Entre dans la clé de cache de progression, PAS dans configGridKey.
 *  domains   : domaines skiables par les traces (docs/SPEC_DOMAINE_SKI.md §3-5), D4 : enabled (booléen), sampleM (m : pas des stations des
 *              pistes), pisteToleranceM (m : tolérance unique « objet <-> trace », 45), pisteTieM (m : une piste voisine à moins de
 *              pisteTieM de la plus proche est créditée aussi), pisteNetRatio (une passe crédite son tronçon si sa progression nette est
 *              >= ce ratio de son étendue : le sens de la descente), pisteDoneRatio (piste validée à ce ratio de stations couvertes),
 *              liftStationM (m : gares), liftCorridorM (m : couloir de la remontée), liftMinKmh / liftMaxKmh (vitesse moyenne d'une
 *              remontée prise), medalLiftM (m : médaille créditée par l'arrivée d'une remontée prise), habitualPct (% : état « habitué »),
 *              liaisonMaxM (m : CONSTRUCTION seulement, liaisons exclues du %), families (liste : familles d'activité qui valident ; seule
 *              'ski' pour l'instant). HORS configGridKey ; la section entre dans la clé de cache de domains-service.js.
 *  badges    : moteur de badges et d'XP de domaine (docs/SPEC_DOMAINE_SKI.md §13). enabled (booléen) : DOIT rester false tant que D9b
 *              n'existe pas (true est refusé par la validation) : aucune XP ni badge de domaine.
 *  routes    : itinéraires GPX (GR, EuroVelo) validés par portions (docs/CONCEPTION_ITINERAIRES_GPX.md §4) : enabled (booléen : arrêt
 *              complet), sampleM (m : un repère tous les sampleM le long d'une portion), toleranceM (m : écart GPS admis),
 *              portionDoneRatio (part des repères couverts qui valide une portion), routeDoneRatio (part des km validés qui termine
 *              l'itinéraire). HORS configGridKey et clé de cache de progression.
 *  recompenses : bonus d'XP des récompenses d'itinéraire (docs/PLAN_RECOMPENSE_ITINERAIRE.md) : xpPortion (par portion de traversée
 *              ouverte), xpParc (par parc ouvert). Ajouté au total affiché, hors rejeu : ni configGridKey ni clé de cache de progression.
 *  explorerView : « vue d'explorateur » (§C.2 B2), AFFICHAGE SEUL : `tiers` (liste {level, pct} : à partir du niveau `level`, le
 *              rayon affiché est agrandi de `pct` %), haloAlpha (0..1 : opacité du brouillard léger de la bande en plus, entre
 *              l'exploré 0 et l'aperçu). Plafond global D11 : streak.maxBonusPct + plus grand `pct` <= BONUS_CAP_PCT (25), vérifié ici.
 *              N'entre ni dans configGridKey ni dans la clé de cache de progression (le halo a sa propre clé, meta.halo).
 *              BONUS DE REPÉRAGE (décision Yanis 2026-12-15, docs/SPEC_LOT4_RETOURS_TERRAIN.md §B.5) : `hintTiers` (liste {level, hintM} : à partir du
 *              niveau `level`, un lieu NON découvert s'affiche en repère « ? » jusqu'à `hintM` mètres d'une trace, au lieu de ui.poiHintRadiusM ;
 *              croissant avec le niveau ; la portée effective est max(ui.poiHintRadiusM, palier)) ; `flairLevel` + `flairM` (à partir de flairLevel, la boussole signale aussi
 *              le lieu inconnu le plus proche dans flairM mètres : distance et direction, jamais le nom ; flairM 0 = pas de flair) ;
 *              `hintMaxShown` (plafond de « ? » affichés en même temps à l'écran : anti-saturation). AFFICHAGE et ANNONCE seulement : ni l'XP,
 *              ni les %, ni la validation d'un lieu (centre à zones.poiRadiusM) ne les lisent ; hors BONUS_CAP_PCT (ce n'est ni de l'XP ni un rayon de découverte).
 */

import { makeBandGrid } from './grid-bands.js';

/**
 * @typedef {Object} Config
 * @property {number} version
 * @property {{kind:'local'|'bands',cellM:number,chunk:number,mPerDeg:number,lat0:number,lon0:number,latRef:number,latMax:number,lonMax:number}} grid
 * @property {{radiusM:number,glimpseHalfWidthM:number,maxInterpM:number,maxGapS:number,gapMinDistM:number,maxAccuracyM:number,simplifyToleranceM:number}} discovery
 * @property {{smoothWindowS:number,vehicleKmh:number,sustainS:number,peakKmh:number,peakS:number,lowVarKmh:number,lowVarCv:number,lowVarWindowS:number,mergeStopS:number,extendS:number,footVehicleKmh:number,vehicleShare:number}} vehicle
 * @property {{startToleranceS:number,durationTolerance:number,distanceTolerance:number,geoRoundM:number,geoDistanceTolerance:number}} dedup
 * @property {{nearKm:number,poiRadiusM:number,poiPerZone:number,masteryMinPoi:number}} zones
 * @property {{perNewCell:number,perHumanKm:number,dayFullKm:number,dayReducedFactor:number,dayCapKm:number,poiFirst:number,zoneFirst:number,zoneEnterMinCells:number,masteryBase:number,masteryPerPoi:number,levelBase:number,levelExp:number,levelMax:number,revealMinSorties:number}} xp
 * @property {{maxChildren:number,zoomGroupMin:number,zoomCommuneMin:number}} areas
 * @property {{masteredFogOpacity:number,poiHintRadiusM:number}} ui
 * @property {{minZoom:number,settleMs:number}} zoneChip
 * @property {Record<string, number|boolean>} atlas DZ2 : encre d'atlas (voir SCHEMA / BOOLS `atlas` : zooms de fondu, largeurs, opacités, corps des noms, `enabled`, `names`)
 * @property {Record<string, number|boolean>} contours P2-3a : limites de groupes en tirets sur le brouillard (voir SCHEMA / BOOLS `contours`)
 * @property {{radiusM:number,readBytes:number,batchFiles:number,clusterRadiusM:number,clusterMinCount:number,photoRadiusM:number}} souvenirs
 * @property {{approachM:number,announceMinGapS:number,fastKmh:number,slowKmh:number,slowS:number,economyEveryS:number,bannerS:number}} live
 * @property {{radiusM:number,minCells:number,maxPatches:number,refreshS:number,minMoveM:number}} compass
 * @property {TitlesConfig} titles
 * @property {{activeMinSorties:number,activeMinMinutes:number,bonusPerWeekPct:number,maxBonusPct:number,regularWindowWeeks:number,regularMinWeeks:number}} streak
 * @property {{haloAlpha:number,tiers:{level:number,pct:number}[],hintTiers:{level:number,hintM:number}[],flairLevel:number,flairM:number,hintMaxShown:number}} explorerView
 * @property {{maxKmh:number,liftMinKmh:number,liftMaxKmh:number,liftMinS:number,liftStraightM:number,liftMaxCv:number,smoothWindowS:number}} ski
 * @property {DomainsConfig} domains
 * @property {{enabled:boolean, sampleM:number, toleranceM:number, portionDoneRatio:number, routeDoneRatio:number}} routes
 * @property {{xpPortion:number, xpParc:number}} recompenses
 * @property {{enabled:boolean}} badges
 */

/**
 * @typedef {Object} DomainsConfig
 * @property {boolean} enabled @property {number} sampleM @property {number} pisteToleranceM @property {number} pisteTieM
 * @property {number} pisteNetRatio @property {number} pisteDoneRatio @property {number} liftStationM @property {number} liftCorridorM
 * @property {number} liftMinKmh @property {number} liftMaxKmh @property {number} medalLiftM @property {number} habitualPct
 * @property {number} liaisonMaxM @property {string[]} families
 */

/**
 * @typedef {Object} TitlesConfig
 * @property {number} principalShare @property {number} walkMaxKmh @property {number} runMaxKmh @property {number} movingMinKmh
 * @property {number} hikeMinKm @property {number} noveltyCellsPerKm @property {number} noveltyHigh @property {number} noveltyLow
 * @property {number} noveltyMinKm @property {number} noveltyWindowDays
 * @property {string[]} hikeExcludeDepts
 * @property {{polyvalent:string,novice:string,explorer:string,faithful:string,regular:string}} names
 * @property {Record<'marche'|'course'|'velo'|'randonnee'|'ski',{unit:'km'|'h',steps:{name:string,min:number}[]}>} ranks
 */

/** Plafond global des bonus (D11) : série (% d'XP) + vue d'explorateur (% de rayon) ne dépassent jamais ce total. */
export const BONUS_CAP_PCT = 25;

/** Activités reconnues par les titres (clés de `titles.ranks`). */
export const TITLE_ACTIVITIES = /** @type {const} */ (['marche', 'course', 'velo', 'randonnee', 'ski']);

/** Valeurs par défaut des champs STRUCTURÉS (utilisées si le champ est absent de config.json). */
const DEFAULT_TITLES_STRUCT = {
  hikeExcludeDepts: ['75', '92', '93', '94'],
  names: { polyvalent: 'Polyvalent', novice: 'Débutant', explorer: 'explorateur', faithful: 'fidèle', regular: 'Régulier' },
  ranks: {
    marche: { unit: 'km', steps: [{ name: 'Promeneur', min: 100 }, { name: 'Marcheur', min: 500 }, { name: 'Arpenteur', min: 2000 }, { name: 'Grand arpenteur', min: 5000 }] },
    course: { unit: 'km', steps: [{ name: 'Joggeur', min: 100 }, { name: 'Coureur', min: 500 }, { name: 'Foulée d\'or', min: 2000 }] },
    velo: { unit: 'km', steps: [{ name: 'Cyclotouriste', min: 500 }, { name: 'Cycliste', min: 2500 }, { name: 'Rouleur', min: 10000 }, { name: 'Grand rouleur', min: 25000 }] },
    randonnee: { unit: 'km', steps: [{ name: 'Randonneur', min: 100 }, { name: 'Grand randonneur', min: 500 }, { name: 'Baroudeur', min: 2000 }] },
    ski: { unit: 'h', steps: [{ name: 'Skieur', min: 10 }, { name: 'Skieur confirmé', min: 50 }, { name: 'Montagnard', min: 150 }] },
  },
};
const DEFAULT_TIERS = [{ level: 10, pct: 5 }, { level: 20, pct: 10 }, { level: 30, pct: 15 }];
/** Bonus de repérage : portée des « ? » par palier de niveau (m). Défaut aligné sur public/config.json (175 / 200 / 250 m, retour terrain 2026-12-16 : 600 m révélait trop). */
const DEFAULT_HINT_TIERS = [{ level: 10, hintM: 175 }, { level: 20, hintM: 200 }, { level: 30, hintM: 250 }];

/**
 * Schéma : section -> champ -> [min, max, défaut, entier?]. Le défaut sert si le champ est absent.
 * @type {Record<string, Record<string, [number, number, number, boolean]>>}
 */
const SCHEMA = {
  grid: {
    cellM: [1, 1000, 25, false],
    chunk: [8, 1024, 64, true],
    mPerDeg: [100000, 120000, 111320, false],
    lat0: [-90, 90, 48.10, false],
    lon0: [-180, 180, 1.40, false],
    latRef: [-89, 89, 48.68, false],
    latMax: [-90, 90, 49.26, false],
    lonMax: [-180, 180, 3.60, false],
  },
  discovery: {
    radiusM: [1, 500, 30, false],
    glimpseHalfWidthM: [0, 500, 10, false],
    maxInterpM: [10, 100000, 1000, false],
    maxGapS: [1, 86400, 120, false],
    gapMinDistM: [0, 100000, 200, false],
    maxAccuracyM: [1, 10000, 50, false],
    simplifyToleranceM: [0, 100, 5, false],
  },
  vehicle: {
    smoothWindowS: [5, 600, 60, false],
    vehicleKmh: [5, 400, 45, false],
    sustainS: [1, 3600, 60, false],
    peakKmh: [5, 400, 65, false],
    peakS: [1, 3600, 20, false],
    lowVarKmh: [5, 400, 30, false],
    lowVarCv: [0, 5, 0.10, false],
    lowVarWindowS: [10, 3600, 180, false],
    mergeStopS: [0, 3600, 180, false],
    extendS: [0, 600, 30, false],
    footVehicleKmh: [5, 400, 25, false],
    vehicleShare: [0, 1, 0.8, false],
  },
  dedup: {
    startToleranceS: [0, 86400, 120, false],
    durationTolerance: [0, 1, 0.05, false],
    distanceTolerance: [0, 1, 0.05, false],
    geoRoundM: [1, 10000, 50, false],
    geoDistanceTolerance: [0, 1, 0.02, false],
  },
  zones: {
    nearKm: [0.1, 1000, 10, false],
    poiRadiusM: [0, 5000, 42, false], // 42 m = rayon de dégagement du brouillard (discovery.radiusM 30) + une demi-cellule (12,5 m)
    poiPerZone: [1, 1000, 8, true],
    masteryMinPoi: [1, 1000, 1, true],
  },
  xp: {
    perNewCell: [0, 1000, 1, false],
    perHumanKm: [0, 10000, 10, false],
    dayFullKm: [0, 1000, 20, false],
    dayReducedFactor: [0, 1, 0.25, false],
    dayCapKm: [0, 5000, 60, false],
    poiFirst: [0, 1000000, 50, false],
    zoneFirst: [0, 1000000, 100, false],
    zoneEnterMinCells: [1, 1000000, 20, true],
    masteryBase: [0, 1000000, 200, false],
    masteryPerPoi: [0, 1000000, 50, false],
    levelBase: [1, 10000000, 500, false],
    levelExp: [0.5, 5, 2, false],
    levelMax: [2, 999, 99, true],
    revealMinSorties: [1, 100000, 20, true], // interface seulement : nb de sorties ajoutées qui déclenche l'écran de révélation
  },
  areas: {
    maxChildren: [2, 1000, 75, true],      // build seulement : groupe de plus de maxChildren communes => non utilisé
    zoomGroupMin: [0, 24, 9, false],       // affichage : zoom à partir duquel on montre les groupes (en dessous : départements)
    zoomCommuneMin: [0, 24, 10.5, false],  // affichage : zoom à partir duquel on montre les communes
    deptLabelMinZoom: [0, 24, 6.5, false],   // lot B : les noms de départements (vue Zones) commencent à apparaître (opacité 0)...
    deptLabelFadeEndZoom: [0, 24, 7.5, false], // ... et sont pleinement visibles à ce zoom (relais avec les noms de régions)
    deptLabelPx: [11, 24, 11, false],        // lot B : corps des noms de départements au début du fondu (minimum 11 px)...
    deptLabelPxHi: [11, 24, 12, false],      // ... et à zoomGroupMin (jamais plus gros que les régions, 14 px)
  },
  ui: {
    masteredFogOpacity: [0, 1, 0.35, false], // opacité du voile dans une zone maîtrisée (le voile « inconnu » ailleurs vaut ~0,94)
    poiHintRadiusM: [0, 2000, 150, false],   // rayon (m) du repère « ? » autour d'une trace ; 0 = aucun repère
  },
  zoneChip: {
    minZoom: [0, 24, 9, false],              // P2-1 : zoom minimal d'affichage de la puce de zone (en dessous : trop large, rien d'utile à dire)
    settleMs: [0, 2000, 150, false],         // délai d'apaisement (ms) après l'arrêt de la carte avant de relire la zone
  },
  atlas: {
    // DZ2/DZ3 — encre d'atlas dessinée AU-DESSUS du brouillard (docs/SPEC_DEZOOM_ORIENTATION.md §3.4). Valeurs de départ, réglées sur iPhone en DZ4.
    fadeStartZoom: [0, 24, 7, false],        // alpha global 1 jusqu'à ce zoom...
    fadeEndZoom: [0, 24, 9, false],          // ... puis décroissance linéaire jusqu'à 0 ici (au-delà : canvas caché, coût nul)
    nameFadeStartZoom: [0, 24, 6, false],    // les noms commencent à s'effacer plus tôt (avant la carte détaillée)...
    nameFadeEndZoom: [0, 24, 8, false],      // ... et ont disparu à ce zoom
    fogInkAlpha: [0, 1, 0.8, false],         // lot C1 : alpha global de l'encre atteint à fadeEndZoom et tenu jusqu'à fogInkHoldZoom (peinte alors seulement sur le brouillard)
    fogInkHoldZoom: [0, 24, 10.5, false],    // lot C1 : fin du palier
    fogInkEndZoom: [0, 24, 11, false],       // lot C1 : l'encre a totalement disparu ici (canvas libéré au-delà)
    loadZoom: [0, 24, 11, false],            // chargement PARESSEUX d'atlas.json quand le zoom passe sous cette valeur (>= fogInkEndZoom : l'encre sert jusque-là)
    maxDpr: [1, 3, 2, false],                // résolution du canvas plafonnée (mémoire) : traits nets sans canvas géant
    widthZoomLo: [0, 24, 4, false],          // largeurs données à ce zoom (..W4) et à celui-ci (..W7), interpolées entre les deux
    widthZoomHi: [0, 24, 7, false],
    countryW4: [0, 10, 1.6, false], countryW7: [0, 10, 2.2, false], countryAlpha: [0, 1, 0.85, false],
    coastW4: [0, 10, 1.3, false], coastW7: [0, 10, 1.8, false], coastAlpha: [0, 1, 0.8, false],
    regionW4: [0, 10, 1.0, false], regionW7: [0, 10, 1.4, false], regionAlpha: [0, 1, 0.7, false],
    deptW4: [0, 10, 0.5, false], deptW7: [0, 10, 0.8, false],
    deptAlphaLo: [0, 1, 0.35, false],        // opacité des départements à deptAlphaZoomLo...
    deptAlphaHi: [0, 1, 0.5, false],         // ... et à deptAlphaZoomHi (interpolée)
    deptAlphaZoomLo: [0, 24, 4, false], deptAlphaZoomHi: [0, 24, 6, false],
    seaAlpha: [0, 1, 0.55, false],           // teinte de la mer posée sur le voile (uniquement dans les cadres sea_frame)
    haloExtraPx: [0, 8, 2, false],           // liseré clair sous chaque trait : largeur ajoutée (px)
    haloAlpha: [0, 1, 0.7, false],
    seaPx: [11, 24, 13, false], countryPx: [11, 24, 12, false], regionPx: [11, 24, 14, false], // corps des noms (px) — lot B : échelle unique, minimum 11 px
    nameAlpha: [0, 1, 0.65, false],          // opacité des noms de mers / pays (avant fondu)
    regionNameAlpha: [0, 1, 0.8, false],     // lot B : opacité des noms de régions (plus foncés que mers / pays)
    regionFadeStartZoom: [0, 24, 6.5, false], // lot B : les noms de régions s'effacent entre ces deux zooms...
    regionFadeEndZoom: [0, 24, 7.5, false],   // ... pile quand les noms de départements (MapLibre) apparaissent : jamais affichés ensemble
  },
  contours: {
    // P2-3a — limites des groupes de communes en tirets, dessinées dans le canvas d'encre, SUR le brouillard seulement. Valeurs de départ (DZ4 les règle).
    startZoom: [0, 24, 9, false],            // zoom de début (>= atlas.fadeEndZoom : le masque de brouillard ne s'applique qu'au-delà)
    endZoom: [0, 24, 14, false],             // zoom de fin (au-delà : rien dessiné, canvas libéré)
    widthPx: [0.3, 6, 1.3, false],           // épaisseur du trait (px écran)
    alpha: [0, 1, 0.75, false],              // opacité du trait
    dashPx: [1, 60, 10, false],              // tirets longs : longueur du trait (px écran)...
    gapPx: [1, 60, 6, false],                // ... et de l'intervalle
    haloExtraPx: [0, 6, 0, false],           // liseré clair sous le trait : largeur ajoutée (0 = pas de liseré = un seul trait, moitié moins cher)
    haloAlpha: [0, 1, 0.6, false],           // opacité du liseré
    tolPx: [0, 10, 1.2, false],              // décimation : un sommet est gardé s'il est à au moins tolPx (px écran) du précédent
    levelTolMult: [1, 4, 1.8, false],        // levier de coût : la tolérance est multipliée par ce facteur à chaque niveau d'économie (3 niveaux)
    maxVertices: [100, 1000000, 6000, true], // plafond de sommets dessinés par image (au-delà : décimation plus forte, puis troncature)
    budgetMs: [0.2, 100, 3, false],          // coût de tracé visé par image (ms) : au-dessus plusieurs images de suite => niveau d'économie suivant
    overBudgetFrames: [1, 120, 3, true],     // images consécutives au-dessus du budget avant de monter d'un niveau (le dernier niveau = trait plein)
    relaxFrames: [1, 600, 40, true],         // images consécutives sous la moitié du budget avant de redescendre d'un niveau
    marginScreens: [0, 3, 0.75, false],      // chemin construit sur la vue élargie de ce nombre d'écrans de chaque côté (évite une reconstruction à chaque pas)
    rebuildZoomStep: [0.1, 4, 0.5, false],   // le chemin est reconstruit quand le zoom s'écarte de ce pas depuis la construction
    maxCacheLines: [100, 1000000, 16000, true],      // plafond du cache de lignes collectées, groupes + communes (P2-3b : plafond TOTAL)
    maxCacheVertices: [1000, 10000000, 300000, true], // plafond de sommets en cache, groupes + communes (mémoire : 16 octets par sommet)
    // P2-3b — limites des COMMUNES en pointillé fin (même canvas, même peintre, sur le brouillard seulement).
    communeStartZoom: [0, 24, 10.5, false],  // zoom de début des communes (>= startZoom, <= endZoom ; la fin est celle des contours)
    communeWidthPx: [0.3, 6, 0.9, false],    // épaisseur du pointillé (px écran)
    communeAlpha: [0, 1, 0.6, false],        // opacité du pointillé
    communeDotPx: [0.3, 20, 0.8, false],     // pointillé : longueur d'un point (px écran), doit rester < dashPx (motif distinct des groupes)...
    communeGapPx: [1, 60, 3, false],       // ... et intervalle entre deux points
    communeSolidAlpha: [0, 1, 0.4, false],   // repli au dernier niveau d'économie : trait plein PÂLE (opacité)
    communeMaxVertices: [100, 1000000, 8000, true], // plafond de sommets de communes dessinés par image (en plus de maxVertices des groupes)
    buildSliceMs: [0.5, 50, 3, false],       // construction du chemin étalée : durée maximale d'une tranche par image (ms) ; le reste suit à l'image suivante
  },
  souvenirs: {
    radiusM: [50, 1000, 200, false],         // rayon (m) du disque souvenir autour de chaque point (bornes = souvenirs.js RADIUS_MIN_M/MAX_M)
    readBytes: [1024, 65536, 65536, true],   // octets lus au début de chaque photo (jamais plus de 64 Kio)
    batchFiles: [1, 1000, 200, true],        // photos traitées par lot dans le Worker d'import
    clusterRadiusM: [10, 5000, 300, false],  // rayon (m) d'un groupe dense proposé à l'exclusion (domicile, travail)
    clusterMinCount: [2, 100000, 50, true],  // effectif minimal d'un groupe dense
    photoRadiusM: [15, 200, 50, false],      // Lot 3 : rayon (m) dévoilé autour d'une photo géolocalisée comptée comme trace (décision Yanis : 50 m)
  },
  live: {
    approachM: [50, 2000, 300, false],       // Lot 3 B : distance (m) à laquelle un lieu à découvrir est signalé en direct (« ? à 180 m · nord-est »)
    announceMinGapS: [0, 600, 30, false],    // au plus une bannière d'annonce toutes les N secondes (les lieux proches sont regroupés)
    fastKmh: [3, 100, 15, false],            // au-dessus (vitesse lissée), les annonces sont suspendues jusqu'à l'arrêt (vélo, ski, circulation)
    slowKmh: [0.5, 30, 5, false],            // « à l'arrêt » : vitesse lissée sous ce seuil...
    slowS: [0, 120, 5, false],               // ... pendant au moins N secondes
    economyEveryS: [1, 60, 5, false],        // mode économie : contrôle des lieux toutes les N secondes (1 s sinon)
    bannerS: [1, 30, 4, false],              // durée d'affichage d'une bannière d'annonce (s)
  },
  compass: {
    radiusM: [500, 20000, 5000, false],      // Lot 3 C (G0) : rayon (m) de recherche de la zone non explorée la plus proche (boussole)
    minCells: [8, 256, 60, true],            // cellules accessibles non explorées minimales dans un bloc de 400 m (16x16) pour compter
    maxPatches: [1, 10, 5, true],            // nombre de blocs proposés (cercles sur la carte)
    refreshS: [5, 300, 20, false],           // en direct : recalcul au plus toutes les N secondes...
    minMoveM: [0, 1000, 60, false],          // ... et seulement après un déplacement d'au moins N mètres
  },
  titles: {
    principalShare: [0.51, 1, 0.6, false],   // part du temps humain pour qu'une activité soit « principale » (sinon Polyvalent)
    walkMaxKmh: [1, 30, 7, false],           // vitesse médiane en mouvement : en dessous = marche
    runMaxKmh: [2, 60, 13, false],           // en dessous = course, au-dessus = vélo
    movingMinKmh: [0, 10, 1, false],         // un segment plus lent est un arrêt (exclu de la médiane)
    hikeMinKm: [0, 1000, 12, false],         // marche d'au moins ce nombre de km hors Petite Couronne = randonnée
    noveltyCellsPerKm: [1, 1000, 96, false], // ~ cellules d'1 km de rue neuve (r = 30 m, cellule 25 m)
    noveltyHigh: [0, 10, 0.35, false],       // nouveauté >= : « explorateur »
    noveltyLow: [0, 10, 0.08, false],        // nouveauté <= : « fidèle »
    noveltyMinKm: [0, 100000, 10, false],    // km humains minimaux sur la fenêtre pour qualifier
    noveltyWindowDays: [7, 3650, 365, true], // fenêtre glissante du qualificatif
  },
  streak: {
    activeMinSorties: [1, 50, 2, true],      // sorties humaines pour qu'une semaine soit active
    activeMinMinutes: [1, 600, 20, false],   // durée humaine minimale d'une de ces sorties
    bonusPerWeekPct: [0, 100, 5, false],     // % d'XP par semaine active consécutive précédente
    maxBonusPct: [0, 100, 10, false],        // plafond du bonus de série (0 = désactivé)
    regularWindowWeeks: [1, 52, 12, true],   // fenêtre du qualificatif « Régulier »
    regularMinWeeks: [1, 52, 10, true],      // semaines actives minimales dans cette fenêtre
  },
  ski: {
    maxKmh: [20, 400, 100, false],           // vitesse lissée au-delà de laquelle un segment d'une sortie ski est un véhicule
    liftMinKmh: [0.5, 100, 4, false],        // remontée : vitesse lissée minimale
    liftMaxKmh: [1, 100, 25, false],         // remontée : vitesse lissée maximale
    liftMinS: [10, 3600, 90, false],         // remontée : durée minimale d'une plage rectiligne et régulière
    liftStraightM: [1, 200, 15, false],      // remontée : écart maximal des points à la corde de la plage (m)
    liftMaxCv: [0, 2, 0.15, false],          // remontée : coefficient de variation maximal de la vitesse
    smoothWindowS: [5, 300, 30, false],      // fenêtre de lissage de la vitesse (s)
  },
  explorerView: {
    haloAlpha: [0, 1, 0.30, false],          // opacité du brouillard léger du halo (entre exploré 0 et aperçu 0,55)
    flairLevel: [1, 999, 30, true],          // niveau à partir duquel la boussole signale aussi le lieu inconnu le plus proche (flair)
    flairM: [0, 5000, 0, false],             // portée (m) du flair ; 0 = pas de flair
    hintMaxShown: [1, 500, 40, true],        // plafond de repères « ? » affichés en même temps (anti-saturation, les plus proches d'une trace d'abord)
  },
  badges: {},
  domains: {
    sampleM: [5, 100, 20, false],            // pas (m) des stations des pistes et de la densification de la trace
    pisteToleranceM: [1, 200, 45, false],    // tolérance unique « objet <-> trace » (45 m, retour terrain ski 2026-12-15 ; rayon 30 m + demi-cellule 12,5 m auparavant 42)
    pisteTieM: [0, 100, 10, false],          // pistes parallèles : créditées si à <= (plus petite distance + pisteTieM)
    pisteNetRatio: [0.1, 1, 0.5, false],     // sens : progression nette >= ratio x étendue de la passe (montée à pied => rien)
    pisteDoneRatio: [0.1, 1, 0.5, false],    // (0,5 depuis le retour terrain ski 2026-12-15, auparavant 0,8) piste validée à ce ratio de stations couvertes (cumul sur toutes les sorties)
    liftStationM: [1, 500, 60, false],       // remontée : rayon des gares (le GPS décroche souvent dans les gares couvertes)
    liftCorridorM: [1, 200, 35, false],      // remontée : couloir autour du câble
    liftMinKmh: [0.5, 100, 5, false],        // remontée : vitesse moyenne minimale gare à gare
    liftMaxKmh: [1, 200, 60, false],         // remontée : vitesse moyenne maximale gare à gare
    medalLiftM: [0, 1000, 150, false],       // médaille créditée par une remontée prise dont la gare haute est à <= medalLiftM
    habitualPct: [1, 99, 50, false],         // état « habitué » à partir de ce pourcentage
    liaisonMaxM: [0, 5000, 300, false],      // CONSTRUCTION seulement (tools/build-domains.mjs) : sans nom et plus court = liaison, hors %
  },
  recompenses: {
    xpPortion: [0, 100000, 100, true],       // récompense d'itinéraire : bonus fixe par portion de traversée ouverte
    xpParc: [0, 100000, 300, true],          // bonus fixe par parc ouvert (tous ses exploits réussis)
  },
  routes: {
    sampleM: [10, 200, 50, false],           // itinéraires : un repère tous les sampleM mètres le long d'une portion
    toleranceM: [10, 200, 45, false],        // écart GPS admis entre un repère et la trace (comme le ski)
    portionDoneRatio: [0.1, 1, 0.6, false],  // portion validée à cette part des repères couverts (cumul des sorties)
    routeDoneRatio: [0.1, 1, 1, false],      // itinéraire terminé à cette part des km validés
  },
};

/**
 * Champs BOOLÉENS par section : champ -> défaut. `badges.enabled` n'accepte QUE false tant que le moteur de badges (D9b) n'existe pas.
 * @type {Record<string, Record<string, boolean>>}
 */
const BOOLS = {
  domains: { enabled: true },
  atlas: { enabled: true, names: true },  // enabled : encre d'atlas ; names : noms de mers / pays / régions (DZ3)
  contours: { enabled: true },            // P2-3a : limites de groupes en tirets sur le brouillard
  badges: { enabled: false },
  routes: { enabled: true },
};

/** Familles d'activité acceptées dans `domains.families` (V1 / N1 ajouteront 'vtt' et le fond le moment venu). */
export const DOMAIN_FAMILIES = /** @type {const} */ (['ski']);

/**
 * Champs STRUCTURÉS (non numériques) connus par section : validés par `validateStruct`, valeur par défaut si absents.
 * @type {Record<string, string[]>}
 */
const STRUCT_FIELDS = {
  titles: ['hikeExcludeDepts', 'names', 'ranks'],
  explorerView: ['tiers', 'hintTiers'],
  domains: ['families'],
};

/**
 * Champs TEXTE (énumérations) par section : champ -> [valeurs permises, défaut].
 * @type {Record<string, Record<string, [string[], string]>>}
 */
const ENUMS = {
  grid: { kind: [['local', 'bands'], 'bands'] },
};

/** Erreur de configuration invalide (démarrage). `.problems` liste chaque problème. */
export class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super('config.json invalide :\n - ' + problems.join('\n - '));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * Valide un objet de config et applique les valeurs par défaut aux champs absents.
 * Ne lève jamais.
 * @param {unknown} json objet déjà parsé
 * @returns {{ok:true, error:null, data:Config} | {ok:false, error:string, data:null, problems:string[]}}
 */
export function validateConfig(json) {
  /** @type {string[]} */
  const problems = [];
  try {
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
      problems.push('la racine doit être un objet JSON');
      return fail(problems);
    }
    const src = /** @type {Record<string, any>} */ (json);
    /** @type {Record<string, any>} */
    const out = { version: 1 };
    if (src.version !== undefined && src.version !== 1) {
      problems.push(`version: 1 attendu, reçu ${JSON.stringify(src.version)}`);
    }
    for (const [section, fields] of Object.entries(SCHEMA)) {
      const raw = src[section];
      if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
        problems.push(`${section}: doit être un objet`);
        continue;
      }
      const sec = raw ?? {};
      out[section] = {};
      for (const [name, [min, max, def, isInt]] of Object.entries(fields)) {
        const v = sec[name];
        const path = `${section}.${name}`;
        if (v === undefined) { out[section][name] = def; continue; }
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          problems.push(`${path}: nombre fini attendu, reçu ${JSON.stringify(v)}`);
        } else if (v < min || v > max) {
          problems.push(`${path}: ${v} hors de l'intervalle [${min}, ${max}]`);
        } else if (isInt && !Number.isInteger(v)) {
          problems.push(`${path}: entier attendu, reçu ${v}`);
        } else {
          out[section][name] = v;
        }
      }
      // Champs texte (énumérations).
      const enums = ENUMS[section] ?? {};
      for (const [name, [allowed, def]] of Object.entries(enums)) {
        const v = sec[name];
        if (v === undefined) { out[section][name] = def; continue; }
        if (typeof v !== 'string' || !allowed.includes(v)) problems.push(`${section}.${name}: valeur parmi ${allowed.map((a) => JSON.stringify(a)).join(', ')} attendue, reçu ${JSON.stringify(v)}`);
        else out[section][name] = v;
      }
      // Champs booléens.
      const bools = BOOLS[section] ?? {};
      for (const [name, def] of Object.entries(bools)) {
        const v = sec[name];
        if (v === undefined) { out[section][name] = def; continue; }
        if (typeof v !== 'boolean') problems.push(`${section}.${name}: booléen attendu, reçu ${JSON.stringify(v)}`);
        else if (section === 'badges' && name === 'enabled' && v === true) problems.push('badges.enabled: true refusé tant que le moteur de badges (D9b) n\'existe pas');
        else out[section][name] = v;
      }
      // Champs structurés (listes / objets) de la section, s'il y en a.
      const structs = STRUCT_FIELDS[section] ?? [];
      if (structs.length) validateStruct(section, sec, out[section], problems);
      // Champs inconnus : signalés (faute de frappe probable) car une valeur ignorée change le comportement en silence.
      for (const k of Object.keys(sec)) {
        if (!(k in fields) && !(k in enums) && !(k in bools) && !structs.includes(k)) problems.push(`${section}.${k}: champ inconnu`);
      }
    }
    for (const k of Object.keys(src)) {
      if (k !== 'version' && !(k in SCHEMA)) problems.push(`${k}: section inconnue`);
    }
    if (problems.length === 0) crossChecks(/** @type {Config} */ (out), problems);
    if (problems.length > 0) return fail(problems);
    return { ok: true, error: null, data: /** @type {Config} */ (out) };
  } catch (e) {
    problems.push('exception inattendue: ' + (e instanceof Error ? e.message : String(e)));
    return fail(problems);
  }
}

/** @param {unknown} v @param {number} max @returns {boolean} chaîne non vide de longueur <= max */
function okStr(v, max) { return typeof v === 'string' && v.trim().length > 0 && v.length <= max; }

/**
 * Valide les champs STRUCTURÉS d'une section (titles, explorerView) et les range dans `dst` (valeur par défaut si absent).
 * N'écrit dans `dst` que des valeurs valides ; tout défaut est ajouté à `problems`. Ne lève jamais.
 * @param {string} section @param {Record<string, any>} sec objet brut de la section @param {Record<string, any>} dst @param {string[]} problems
 */
function validateStruct(section, sec, dst, problems) {
  if (section === 'explorerView') {
    validateHintTiers(sec, dst, problems);
    const v = sec.tiers;
    if (v === undefined) { dst.tiers = DEFAULT_TIERS.map((x) => ({ ...x })); return; }
    if (!Array.isArray(v) || v.length > 20) { problems.push('explorerView.tiers: liste de 0 à 20 paliers {level, pct} attendue'); return; }
    let ok = true, prevLevel = 0, prevPct = -1;
    for (let i = 0; i < v.length; i++) {
      const t = v[i], path = `explorerView.tiers[${i}]`;
      if (!t || typeof t !== 'object' || !Number.isInteger(t.level) || t.level < 1 || t.level > 999 || typeof t.pct !== 'number' || !Number.isFinite(t.pct) || t.pct < 0 || t.pct > 100) {
        problems.push(`${path}: {level entier 1..999, pct 0..100} attendu`); ok = false; continue;
      }
      for (const k of Object.keys(t)) if (k !== 'level' && k !== 'pct') { problems.push(`${path}.${k}: champ inconnu`); ok = false; }
      if (t.level <= prevLevel) { problems.push(`${path}: les niveaux doivent être strictement croissants`); ok = false; }
      if (t.pct < prevPct) { problems.push(`${path}: les pourcentages ne doivent pas décroître`); ok = false; }
      prevLevel = t.level; prevPct = t.pct;
    }
    if (ok) dst.tiers = v.map((t) => ({ level: t.level, pct: t.pct }));
    return;
  }
  if (section === 'domains') {
    const v = sec.families;
    if (v === undefined) { dst.families = ['ski']; return; }
    if (!Array.isArray(v) || v.length < 1 || v.length > DOMAIN_FAMILIES.length || !v.every((x) => typeof x === 'string' && DOMAIN_FAMILIES.includes(/** @type {any} */ (x))) || new Set(v).size !== v.length) {
      problems.push(`domains.families: liste non vide, sans doublon, parmi ${DOMAIN_FAMILIES.map((a) => JSON.stringify(a)).join(', ')} attendue`);
      return;
    }
    dst.families = [...v];
    return;
  }
  if (section !== 'titles') return;
  // hikeExcludeDepts : codes de département (2 à 3 caractères).
  const d = sec.hikeExcludeDepts;
  if (d === undefined) dst.hikeExcludeDepts = [...DEFAULT_TITLES_STRUCT.hikeExcludeDepts];
  else if (!Array.isArray(d) || d.length > 120 || !d.every((x) => typeof x === 'string' && /^[0-9AB]{2,3}$/.test(x))) problems.push('titles.hikeExcludeDepts: liste de codes de département (ex. "75") attendue');
  else dst.hikeExcludeDepts = [...d];
  // names : cinq libellés.
  const nm = sec.names;
  const nmKeys = Object.keys(DEFAULT_TITLES_STRUCT.names);
  if (nm === undefined) dst.names = { ...DEFAULT_TITLES_STRUCT.names };
  else if (!nm || typeof nm !== 'object' || Array.isArray(nm)) problems.push('titles.names: objet attendu');
  else {
    const out = { ...DEFAULT_TITLES_STRUCT.names };
    let ok = true;
    for (const k of Object.keys(nm)) if (!nmKeys.includes(k)) { problems.push(`titles.names.${k}: champ inconnu`); ok = false; }
    for (const k of nmKeys) if (nm[k] !== undefined) { if (okStr(nm[k], 40)) /** @type {any} */ (out)[k] = nm[k]; else { problems.push(`titles.names.${k}: texte de 1 à 40 caractères attendu`); ok = false; } }
    if (ok) dst.names = out;
  }
  // ranks : par activité, unité + paliers croissants.
  const rk = sec.ranks;
  if (rk === undefined) { dst.ranks = JSON.parse(JSON.stringify(DEFAULT_TITLES_STRUCT.ranks)); return; }
  if (!rk || typeof rk !== 'object' || Array.isArray(rk)) { problems.push('titles.ranks: objet attendu'); return; }
  const out = JSON.parse(JSON.stringify(DEFAULT_TITLES_STRUCT.ranks));
  let ok = true;
  for (const k of Object.keys(rk)) if (!TITLE_ACTIVITIES.includes(/** @type {any} */ (k))) { problems.push(`titles.ranks.${k}: activité inconnue (parmi ${TITLE_ACTIVITIES.join(', ')})`); ok = false; }
  for (const act of TITLE_ACTIVITIES) {
    const r = rk[act];
    if (r === undefined) continue;
    const path = `titles.ranks.${act}`;
    if (!r || typeof r !== 'object' || (r.unit !== 'km' && r.unit !== 'h') || !Array.isArray(r.steps) || r.steps.length < 1 || r.steps.length > 12) { problems.push(`${path}: {unit:'km'|'h', steps:[1 à 12 paliers]} attendu`); ok = false; continue; }
    for (const k of Object.keys(r)) if (k !== 'unit' && k !== 'steps') { problems.push(`${path}.${k}: champ inconnu`); ok = false; }
    let prev = 0, stepsOk = true;
    for (let i = 0; i < r.steps.length; i++) {
      const s = r.steps[i];
      if (!s || typeof s !== 'object' || !okStr(s.name, 40) || typeof s.min !== 'number' || !Number.isFinite(s.min) || s.min <= 0 || s.min > 1e6) { problems.push(`${path}.steps[${i}]: {name texte 1..40, min nombre > 0 et <= 1000000} attendu`); stepsOk = false; continue; }
      for (const k of Object.keys(s)) if (k !== 'name' && k !== 'min') { problems.push(`${path}.steps[${i}].${k}: champ inconnu`); stepsOk = false; }
      if (s.min <= prev) { problems.push(`${path}.steps[${i}]: les seuils doivent être strictement croissants`); stepsOk = false; }
      prev = s.min;
    }
    if (stepsOk) out[act] = { unit: r.unit, steps: r.steps.map((/** @type {any} */ s) => ({ name: s.name, min: s.min })) };
    else ok = false;
  }
  if (ok) dst.ranks = out;
}

/**
 * Valide `explorerView.hintTiers` (liste {level entier 1..999, hintM 0..2000}, niveaux strictement croissants, portées non décroissantes)
 * et la range dans `dst` ; valeur par défaut si absente. Ne lève jamais.
 * @param {Record<string, any>} sec @param {Record<string, any>} dst @param {string[]} problems
 */
function validateHintTiers(sec, dst, problems) {
  const v = sec.hintTiers;
  if (v === undefined) { dst.hintTiers = DEFAULT_HINT_TIERS.map((x) => ({ ...x })); return; }
  if (!Array.isArray(v) || v.length > 20) { problems.push('explorerView.hintTiers: liste de 0 à 20 paliers {level, hintM} attendue'); return; }
  let ok = true, prevLevel = 0, prevM = -1;
  for (let i = 0; i < v.length; i++) {
    const t = v[i], path = `explorerView.hintTiers[${i}]`;
    if (!t || typeof t !== 'object' || !Number.isInteger(t.level) || t.level < 1 || t.level > 999 || typeof t.hintM !== 'number' || !Number.isFinite(t.hintM) || t.hintM < 0 || t.hintM > 2000) {
      problems.push(`${path}: {level entier 1..999, hintM 0..2000} attendu`); ok = false; continue;
    }
    for (const k of Object.keys(t)) if (k !== 'level' && k !== 'hintM') { problems.push(`${path}.${k}: champ inconnu`); ok = false; }
    if (t.level <= prevLevel) { problems.push(`${path}: les niveaux doivent être strictement croissants`); ok = false; }
    if (t.hintM < prevM) { problems.push(`${path}: les portées ne doivent pas décroître`); ok = false; }
    prevLevel = t.level; prevM = t.hintM;
  }
  if (ok) dst.hintTiers = v.map((t) => ({ level: t.level, hintM: t.hintM }));
}

/**
 * Cohérences entre champs (appelé seulement si chaque champ est valide).
 * @param {Config} c
 * @param {string[]} p liste de problèmes à compléter
 */
function crossChecks(c, p) {
  const g = c.grid;
  if (g.chunk & (g.chunk - 1)) p.push(`grid.chunk: puissance de 2 attendue, reçu ${g.chunk}`);
  if (g.latMax <= g.lat0) p.push('grid: latMax doit être > lat0');
  if (g.lonMax <= g.lon0) p.push('grid: lonMax doit être > lon0');
  // kind 'bands' : latRef est ignoré (la largeur de cellule vient de la bande), seul compte le rôle de lat0..lonMax (emprise des données).
  if (g.kind !== 'bands' && (g.latRef < g.lat0 - 1 || g.latRef > g.latMax + 1)) p.push('grid.latRef: doit être proche de la latitude de l\'emprise');
  const d = c.discovery;
  if (d.glimpseHalfWidthM > d.radiusM) p.push('discovery.glimpseHalfWidthM: doit être <= radiusM (l\'aperçu est plus étroit que l\'exploré)');
  if (d.simplifyToleranceM >= d.radiusM) p.push('discovery.simplifyToleranceM: doit être < radiusM');
  if (d.radiusM < g.cellM / 2) p.push('discovery.radiusM: doit être >= cellM/2 (sinon des cellules traversées ne seraient pas marquées)');
  const v = c.vehicle;
  if (v.peakKmh < v.vehicleKmh) p.push('vehicle.peakKmh: doit être >= vehicleKmh');
  if (v.footVehicleKmh > v.vehicleKmh) p.push('vehicle.footVehicleKmh: doit être <= vehicleKmh');
  if (v.lowVarKmh > v.vehicleKmh) p.push('vehicle.lowVarKmh: doit être <= vehicleKmh');
  if (c.ski.liftMinKmh >= c.ski.liftMaxKmh) p.push(`ski.liftMinKmh (${c.ski.liftMinKmh}) doit être < liftMaxKmh (${c.ski.liftMaxKmh})`);
  if (c.ski.liftMaxKmh >= c.ski.maxKmh) p.push(`ski.liftMaxKmh (${c.ski.liftMaxKmh}) doit être < maxKmh (${c.ski.maxKmh})`);
  if (c.domains.liftMinKmh >= c.domains.liftMaxKmh) p.push(`domains.liftMinKmh (${c.domains.liftMinKmh}) doit être < liftMaxKmh (${c.domains.liftMaxKmh})`);
  if (c.domains.sampleM > c.domains.pisteToleranceM) p.push(`domains.sampleM (${c.domains.sampleM}) doit être <= pisteToleranceM (${c.domains.pisteToleranceM}) : la trace densifiée ne doit pas laisser de trou plus large que la tolérance`);
  if (c.live.slowKmh >= c.live.fastKmh) p.push(`live.slowKmh (${c.live.slowKmh}) doit être < fastKmh (${c.live.fastKmh})`);
  if (c.souvenirs.photoRadiusM < g.cellM / 2) p.push('souvenirs.photoRadiusM: doit être >= cellM/2 (sinon une photo ne marquerait pas sa propre cellule)');
  if (c.zones.masteryMinPoi > c.zones.poiPerZone) p.push(`zones.masteryMinPoi: ${c.zones.masteryMinPoi} > poiPerZone (${c.zones.poiPerZone}) : aucune zone ne serait maîtrisable`);
  if (c.xp.dayFullKm > c.xp.dayCapKm) p.push(`xp.dayFullKm: ${c.xp.dayFullKm} doit être <= xp.dayCapKm (${c.xp.dayCapKm})`);
  // Seuils de niveaux strictement croissants (même formule que progress.js `thresholds`) : sinon deux niveaux
  // auraient le même seuil (ex. levelBase=1 avec levelExp=0.5 arrondit T(2)=T(3)... ).
  for (let n = 3; n <= c.xp.levelMax; n++) {
    if (Math.round(c.xp.levelBase * (n - 1) ** c.xp.levelExp) <= Math.round(c.xp.levelBase * (n - 2) ** c.xp.levelExp)) {
      p.push(`xp.levelBase/levelExp: seuils de niveau non strictement croissants au niveau ${n} (augmenter levelBase ou levelExp)`);
      break;
    }
  }
  // Titres / série / vue d'explorateur (Lot 2).
  const t = c.titles;
  if (t.walkMaxKmh >= t.runMaxKmh) p.push(`titles.walkMaxKmh (${t.walkMaxKmh}) doit être < runMaxKmh (${t.runMaxKmh})`);
  if (t.noveltyLow >= t.noveltyHigh) p.push(`titles.noveltyLow (${t.noveltyLow}) doit être < noveltyHigh (${t.noveltyHigh})`);
  if (c.streak.regularMinWeeks > c.streak.regularWindowWeeks) p.push(`streak.regularMinWeeks (${c.streak.regularMinWeeks}) doit être <= regularWindowWeeks (${c.streak.regularWindowWeeks})`);
  if (c.streak.maxBonusPct > 0 && c.streak.maxBonusPct < c.streak.bonusPerWeekPct) p.push(`streak.maxBonusPct (${c.streak.maxBonusPct}) doit être >= bonusPerWeekPct (${c.streak.bonusPerWeekPct}), ou 0 pour désactiver la série`);
  // (un palier au-delà de xp.levelMax n'est simplement jamais atteint : pas une erreur de config.)
  // Plafond D11 : le bonus d'XP maximal de la série PLUS l'élargissement maximal du rayon ne dépassent pas BONUS_CAP_PCT.
  const maxTier = c.explorerView.tiers.reduce((m, tier) => Math.max(m, tier.pct), 0);
  if (c.streak.maxBonusPct + maxTier > BONUS_CAP_PCT) p.push(`streak.maxBonusPct (${c.streak.maxBonusPct}) + plus grand palier explorerView (${maxTier}) = ${c.streak.maxBonusPct + maxTier} dépasse le plafond global de ${BONUS_CAP_PCT} %`);
  // Bonus de repérage : pas de contrôle croisé avec ui.poiHintRadiusM (hintRange prend max(base, palier) : une base relevée ne casse rien).
  if (c.areas.zoomGroupMin >= c.areas.zoomCommuneMin) p.push(`areas.zoomGroupMin (${c.areas.zoomGroupMin}) doit être < zoomCommuneMin (${c.areas.zoomCommuneMin})`);
  // Lot B : fondus croissants, et un département n'est jamais plus gros que le nom de région.
  if (c.atlas.regionFadeStartZoom >= c.atlas.regionFadeEndZoom) p.push(`atlas.regionFadeStartZoom (${c.atlas.regionFadeStartZoom}) doit être < regionFadeEndZoom (${c.atlas.regionFadeEndZoom})`);
  // Le style (buildStyle) ignore le fondu des départements s'il finit après zoomGroupMin : on refuse la config plutôt que de retomber en silence sur 6,5 -> 7,5.
  if (c.areas.deptLabelFadeEndZoom >= c.areas.zoomGroupMin) p.push(`areas.deptLabelFadeEndZoom (${c.areas.deptLabelFadeEndZoom}) doit être < zoomGroupMin (${c.areas.zoomGroupMin})`);
  if (c.areas.deptLabelMinZoom >= c.areas.deptLabelFadeEndZoom) p.push(`areas.deptLabelMinZoom (${c.areas.deptLabelMinZoom}) doit être < deptLabelFadeEndZoom (${c.areas.deptLabelFadeEndZoom})`);
  if (Math.max(c.areas.deptLabelPx, c.areas.deptLabelPxHi) > c.atlas.regionPx) p.push(`areas.deptLabelPx/deptLabelPxHi ne doivent pas dépasser atlas.regionPx (${c.atlas.regionPx})`);
  // Lot C1 (renforcé P2-3a) : palier, extinction et chargement de l'encre doivent s'enchaîner (sinon l'encre ne s'éteint jamais ou se charge trop tard).
  if (c.atlas.fogInkHoldZoom >= c.atlas.fogInkEndZoom) p.push(`atlas.fogInkHoldZoom (${c.atlas.fogInkHoldZoom}) doit être < fogInkEndZoom (${c.atlas.fogInkEndZoom})`);
  if (c.atlas.loadZoom < c.atlas.fogInkEndZoom) p.push(`atlas.loadZoom (${c.atlas.loadZoom}) doit être >= fogInkEndZoom (${c.atlas.fogInkEndZoom}) : l'atlas serait encore utile avant d'être chargé`);
  // P2-3a : plage des contours ; ils ne sont dessinés que dans le régime « sur le brouillard » (au-delà de atlas.fadeEndZoom).
  if (c.contours.startZoom >= c.contours.endZoom) p.push(`contours.startZoom (${c.contours.startZoom}) doit être < endZoom (${c.contours.endZoom})`);
  if (c.contours.startZoom < c.atlas.fadeEndZoom) p.push(`contours.startZoom (${c.contours.startZoom}) doit être >= atlas.fadeEndZoom (${c.atlas.fadeEndZoom}) : les contours ne se dessinent que sur le brouillard`);
  // P2-3b : les communes se dessinent dans la plage des contours, en pointillé distinct des tirets longs des groupes, avec un cache assez grand.
  if (c.contours.communeStartZoom < c.contours.startZoom) p.push(`contours.communeStartZoom (${c.contours.communeStartZoom}) doit être >= startZoom (${c.contours.startZoom})`);
  if (c.contours.communeStartZoom > c.contours.endZoom) p.push(`contours.communeStartZoom (${c.contours.communeStartZoom}) doit être <= endZoom (${c.contours.endZoom}) : les communes s'arrêtent avec les contours`);
  if (c.contours.communeDotPx >= c.contours.dashPx) p.push(`contours.communeDotPx (${c.contours.communeDotPx}) doit être < dashPx (${c.contours.dashPx}) : le pointillé doit rester distinct des tirets longs`);
  if (g.kind === 'bands') {
    // La clé de bloc entière mondiale doit tenir (by < 128, bx < 32 768) : même contrôle que makeBandGrid.
    const bg = makeBandGrid({ cellM: g.cellM, chunk: g.chunk, mPerDeg: g.mPerDeg });
    if (!bg.ok) p.push('grid: ' + bg.error);
    return;
  }
  const nx = Math.ceil(((g.lonMax - g.lon0) * g.mPerDeg * Math.cos(g.latRef * Math.PI / 180)) / g.cellM);
  const ny = Math.ceil(((g.latMax - g.lat0) * g.mPerDeg) / g.cellM);
  // id = cy*nx+cx doit rester un entier < 2^32 (voir ARCHITECTURE §3).
  if (nx * ny >= 2 ** 32) p.push(`grid: ${nx}x${ny} cellules dépasse 2^32 (augmenter cellM)`);
}

/**
 * @param {string[]} problems
 * @returns {{ok:false, error:string, data:null, problems:string[]}}
 */
function fail(problems) {
  return { ok: false, error: 'config invalide: ' + problems.join(' ; '), data: null, problems };
}

/**
 * Valide et renvoie la config, ou LÈVE `ConfigError` (échec bruyant au démarrage).
 * @param {unknown} json objet JSON parsé
 * @returns {Config}
 */
export function loadConfig(json) {
  const r = validateConfig(json);
  if (!r.ok) throw new ConfigError(r.problems);
  return r.data;
}

/**
 * Clé identifiant la géométrie de grille : si elle change, tous les plans doivent être recalculés.
 * Inclut aussi le rayon de découverte et l'aperçu (ils changent le résultat de la rastérisation).
 * Grille locale : clé « g1 » (inchangée, bornes comprises). Grille par bandes : clé « g2 » qui ne contient QUE ce qui
 * change la grille mondiale (kind, cellM, chunk, mPerDeg) et la rastérisation ; l'emprise des données (lat0..lonMax) et
 * latRef n'y figurent pas (ajouter une région ne doit pas refaire tout l'historique).
 * @param {Config} cfg
 * @returns {string}
 */
export function configGridKey(cfg) {
  const g = cfg.grid;
  const d = cfg.discovery;
  if (g.kind === 'bands') {
    return ['g2', 'bands', g.cellM, g.chunk, g.mPerDeg, d.radiusM, d.glimpseHalfWidthM, d.maxInterpM, d.maxGapS, d.gapMinDistM, d.simplifyToleranceM].join('|');
  }
  return [
    'g1', g.cellM, g.chunk, g.mPerDeg, g.lat0, g.lon0, g.latRef, g.latMax, g.lonMax,
    d.radiusM, d.glimpseHalfWidthM, d.maxInterpM, d.maxGapS, d.gapMinDistM, d.simplifyToleranceM,
  ].join('|');
}
