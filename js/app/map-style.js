// @ts-check
/**
 * map-style.js — style MapLibre sobre et lisible, direction artistique A « Carnet d'explorateur » : terre beige, eau vert-de-gris,
 * routes tracées à l'encre claire, libellés brun encre. Aucune police ni image distante.
 *
 * Sources : `idf` (pmtiles://idf, z6-12, toute l'Île-de-France) et `pc` (pmtiles://pc, z10-14, Petite Couronne détaillée).
 * Superposition : le fond `idf` couvre tout ; à partir du zoom 11, les communes de la Petite Couronne sont « recouvertes »
 * par une surface couleur parchemin (couche pc-cover) avant de dessiner le détail `pc`, pour ne pas doubler les routes.
 * Paquet Alpes (K9, docs/SPEC_ZONE_SKI.md) : 3e source `alpes` (pmtiles://alpes, z6-12 + surzoom, Savoie / Haute-Savoie) : eau, glaciers, rochers,
 * forêts, routes, pistes de ski colorées par difficulté (verte / bleue / rouge / noire ; fond en tirets), remontées en traits, sommets
 * avec altitude, contours de communes / groupes / départements. Aucune géométrie ne recouvre l'IDF : pas de couche « cover ». Les noms de
 * sommets sont dessinés SOUS le voile des zones, comme les noms de rues de la Petite Couronne (le brouillard les recouvre aussi).
 * R4c : le style est GÉNÉRIQUE par morceau régional — chaque morceau installé dont la carte est chargée (alpes, rhone…) a sa source
 * `pmtiles://<id>` et ses couches `<id>-*` / `zones-*-<id>` (mêmes dessins que les Alpes) ; les départements de chaque morceau viennent de
 * son manifeste (`setPieceDepts`).
 * Aucun sprite (aucune icône) ; polices = glyphes locaux 0-511 (Noto Sans Regular / Bold).
 *
 * Les noms de couches sont stables : le voile des zones (carte « avant découverte ») lit des feature-states posés sur `code`.
 * Hiérarchie des zones (Lot 1, A7) : les CONTOURS et NOMS affichés dépendent du zoom (seuils config `areas.zoomGroupMin` /
 * `areas.zoomCommuneMin`). Contours (`group_line`) et noms (`group_label`) de groupes, noms de départements : couches masquées hors
 * vue « Zones ». Chaque commune (arrondissement de Paris compris) porte son pourcentage `pct` en feature-state : c'est lui seul qui
 * décide du voile.
 * CARTE « AVANT DÉCOUVERTE » (retour terrain du 2026-12-14, style « carte de Zelda BOTW ») : plus aucun code couleur par pourcentage.
 * En vue « Zones », une zone à 0 % est COUVERTE d'un voile plein couleur parchemin du brouillard (couches `zones-veil-*`, opacité 1) ;
 * une zone > 0 % est dévoilée (aucune teinte : la carte apparaît telle quelle). Contours et noms de zones, liseré doré et contour de
 * sélection sont dessinés AU-DESSUS du voile. Les noms de rues et de quartiers (`pc-road-label`, `pc-place-label`) sont dessinés
 * SOUS le voile : aucun nom de lieu n'apparaît avant découverte.
 * DÉVOILEMENT TOUJOURS À LA COMMUNE (décision du 2026-12-14) : quel que soit le zoom, la mosaïque voilée / dévoilée est celle des communes
 * (arrondissements pour Paris) ; à zoom large, les contours de départements / groupes sont dessinés par-dessus cette mosaïque et ne la
 * modifient pas. Pour que les contours de communes restent cohérents avec la mosaïque, en vue « Zones » les contours et noms de communes
 * sont retenus jusqu'à zoomCommuneMin (`setCommuneDetail`). Ce sont des noms de ZONES administratives (jamais un nom de lieu) ; la règle
 * « aucun nom avant découverte » ne concerne que les lieux. Tant que le feature-state n'est pas posé, la zone reste voilée (défaut sûr).
 * DZ7 : sur la carte d'accueil, un nom de commune n'est lisible que si sa commune est découverte (porte `setNameGate`, feature-state `pct`
 * sur `commune_label`) et les noms de sommets sont masqués ; en vue « Zones » la porte est levée. Le brouillard (0,94) reste inchangé.
 * FONDS FRONTALIERS (docs/CONCEPTION_FRONTIERES.md F3) : un fond installé (`pmtiles://fond-…`) a sa source et les seules couches de
 * surfaces, voies, pistes et remontées, dessinées juste au-dessus du fond « terre », donc SOUS toute la France. Ni commune, ni nom,
 * ni voile ; masqué en vue « Zones » (`setFondsVisible`). Sans fond, le style est inchangé.
 * Le brouillard n'est PAS dans ce style : c'est un canvas superposé (fog-layer.js).
 */

import { isSurimpression } from './skin.js';

/** Couleurs de l'ancienne interface (jetons de la direction artistique A). */
const ORIGINE = Object.freeze({
  land: '#eadfc2',
  water: '#bfd1c8',
  waterLine: '#a3baae',
  park: '#d9dfc0',
  forest: '#c8d3ad',
  cemetery: '#ddd9c0',
  /** Voirie : deux teintes seulement (secondaires / principales), comme sur la planche. */
  roadMinor: '#d5c49b',
  roadMajor: '#b9a06b',
  roadPath: '#dccfae',
  rail: '#a8996f',
  commune: '#b9a06b',
  dept: '#8f7a4a',
  /** Libellés : brun encre secondaire (contraste > 5:1 sur la terre) sur halo crème. */
  text: '#4a3d2c',
  textSoft: '#675742',
  halo: '#fbf5e4',
  ink: '#2a2118',
  vermilion: '#b4452c',
  forestGreen: '#3f5b44',
  gold: '#b8860b',
  goldSoft: '#e6b94f',
  /** Montagne (paquet Alpes) : glaciers, rochers, pistes (code couleur des stations : verte, bleue, rouge, noire). */
  glacier: '#e3ece8',
  glacierLine: '#b9cbc8',
  rock: '#cdbf9f',
  scree: '#d6cba9',
  pisteGreen: '#4f8a4b',
  pisteBlue: '#3c78a8',
  pisteRed: '#b4452c',
  pisteBlack: '#2a2118',
  pisteOther: '#8a7a5a',
  pisteNordic: '#6b5a7a',
  lift: '#4a3d2c',
  /** Brouillard : vieux papier #cbbe9a ; aperçu = papier plus clair. Hachures d'encre à 45 ° (voir fog-layer.js). */
  fog: [203, 190, 154],
  fogGlimpse: [228, 218, 187],
  fogAlpha: 0.94,
  glimpseAlpha: 0.55,
  hatchRgb: [42, 33, 24],
  hatchAlpha: 0.16,
  /** 4e état du brouillard « souvenir » : lavis sépia photographique, sans hachures (SPEC_SOUVENIRS §4). */
  fogSouvenir: [168, 116, 63],
  souvenirAlpha: 0.45,
});

/**
 * Habillage Surimpression, carte « ardoise » (docs/PLAN_NOUVELLE_INTERFACE.md L2, colonne B de design/NOUVELLE_INTERFACE.md) : sol clair,
 * vert réservé aux bois, inconnu en ardoise opaque, sans hachures. Seules les clés reprises ici changent ; les couleurs propres à cet
 * habillage (bordures, neige) sont dans SKIN, plus bas, pour que PALETTE garde les mêmes clés que l'origine.
 */
const SURIMPRESSION = Object.freeze({
  land: '#FBF8EE',
  water: '#9DCBE9',
  waterLine: '#3B7FB2',
  park: '#F1EEE2', // neutre : le vert ne sert qu'aux bois
  forest: '#C6DAAD',
  cemetery: '#F1EEE2',
  roadMinor: '#FFFFFF',
  roadMajor: '#FFFFFF',
  roadPath: '#86708C',
  rail: '#86708C',
  commune: '#42104F',
  dept: '#42104F',
  text: '#42104F',
  textSoft: '#42104F',
  halo: '#FFFFFF',
  ink: '#42104F',
  vermilion: '#FF5A1F',
  forestGreen: '#1F6B4F',
  gold: '#42104F',
  goldSoft: '#FF5A1F',
  glacier: '#EAF6FC', // contour tireté et hachures : se distingue de la neige sans la couleur
  glacierLine: '#4F93BD',
  rock: '#CFC5B4',
  scree: '#E3DCCF',
  lift: '#42104F',
  pisteGreen: '#087A3E',
  pisteBlue: '#1463C0',
  pisteRed: '#D11F26',
  pisteBlack: '#111111',
  fog: [186, 180, 194],
  fogGlimpse: [186, 180, 194],
  fogAlpha: 1, // opaque : rien ne transparaît sous l'inconnu
  hatchAlpha: 0,
});

/** L'habillage est lu une fois, au chargement. */
const SKINNED = isSurimpression();

/** Palette (une seule source de vérité pour le style, le brouillard et les couches de zones). */
export const PALETTE = Object.freeze(SKINNED ? { ...ORIGINE, ...SURIMPRESSION } : ORIGINE);

/** Couleurs qui n'existent que dans l'habillage : bordure des rues, rive, sol et bois sous la neige (ski affiché). */
const SKIN = Object.freeze({ casing: '#9A8EA0', bank: '#3B7FB2', snow: '#F8FAFD', snowForest: '#DCE4D9', pisteCasing: '#FFFFFF', rockLine: '#7D7263' });

/** Encre et liseré (« r,v,b ») des dessins faits sur le brouillard (zone-contours.js ; atlas-ink.js les reçoit de main.js). */
export const INK_RGB = Object.freeze(SKINNED ? { ink: '66,16,79', paper: '255,255,255' } : { ink: '42,33,24', paper: '244,236,216' });

/** Contour foncé de la vue « Zones » : prune en Surimpression, sinon la couleur d'origine donnée. @param {string} origine */
const dark = (origine) => (SKINNED ? '#42104F' : origine);

const FONT = ['Noto Sans Regular'];
const FONT_BOLD = ['Noto Sans Bold'];

/**
 * Interpolation exponentielle d'une largeur de ligne selon le zoom.
 * @param {number} z0 zoom de départ
 * @param {number} w0 largeur à z0
 * @param {number} z1 zoom d'arrivée
 * @param {number} w1 largeur à z1
 * @returns {any}
 */
function lw(z0, w0, z1, w1) {
  return ['interpolate', ['exponential', 1.5], ['zoom'], z0, w0, z1, w1];
}

/** Couleur d'un groupe de difficulté (`DIFF_GROUPS`) sur cette carte ; sans habillage, ce sont les couleurs d'origine du modèle. */
export const PISTE_COLORS = Object.freeze({ green: PALETTE.pisteGreen, blue: PALETTE.pisteBlue, red: PALETTE.pisteRed, black: PALETTE.pisteBlack, other: PALETTE.pisteOther });

/** Zoom à partir duquel les motifs sont dessinés (de loin, le fond seul). */
const PATTERN_ZOOM = 11;

/** Côté (px réels) d'une image de motif ; affichée à moitié (pixelRatio 2). Puissance de 2 : le motif se répète sans couture. */
const PATTERN_SIZE = 32;

/** Disque plein. @param {number} cx @param {number} cy @param {number} r @returns {(x:number,y:number)=>boolean} */
const dot = (cx, cy, r) => (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
/** Petit triangle pointe en haut. @param {number} cx @param {number} cy @param {number} h @returns {(x:number,y:number)=>boolean} */
const triangle = (cx, cy, h) => (x, y) => y >= cy - h / 2 && y <= cy + h / 2 && Math.abs(x - cx) <= (y - (cy - h / 2)) / 2;

/** Chevron (accent circonflexe) de 10 px de large. @param {number} cx @param {number} cy @returns {(x:number,y:number)=>boolean} */
const chevron = (cx, cy) => (x, y) => Math.abs(x - cx) <= 5 && Math.abs(y - (cy - 3 + Math.abs(x - cx))) <= 1;

/**
 * Motifs fabriqués au démarrage (aucun fichier) : couleur et pixels couverts.
 * @type {Readonly<Record<string,{color:string, on:(x:number,y:number)=>boolean}>>}
 */
const PATTERNS = Object.freeze({
  'motif-bois': { color: '#6E9455', on: (x, y) => dot(8, 8, 2.4)(x, y) || dot(24, 24, 2.4)(x, y) },
  'motif-bois-neige': { color: '#7E977C', on: (x, y) => triangle(8, 9, 9)(x, y) || triangle(24, 24, 9)(x, y) },
  // Rocher : chevrons ; éboulis : points irréguliers ; glacier : hachures obliques (la diagonale de 32 px se répète sans couture).
  'motif-rocher': { color: '#7D7263', on: (x, y) => chevron(8, 8)(x, y) || chevron(23, 22)(x, y) },
  'motif-eboulis': { color: '#8C7B62', on: (x, y) => [[5, 6, 1.8], [18, 3, 1.2], [27, 12, 2], [12, 17, 1.3], [4, 26, 1.5], [21, 24, 1.8], [29, 29, 1.1]].some(([cx, cy, r]) => dot(cx, cy, r)(x, y)) },
  'motif-glacier': { color: '#4F93BD', on: (x, y) => (x + y) % 16 < 2 },
});

/**
 * Image RGBA d'un motif (pur : testable sans carte). @param {string} id
 * @returns {{width:number, height:number, data:Uint8Array}|null} null : motif inconnu
 */
export function patternImage(id) {
  if (!Object.hasOwn(PATTERNS, id)) return null;
  const { color, on } = PATTERNS[id];
  const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  const data = new Uint8Array(PATTERN_SIZE * PATTERN_SIZE * 4);
  for (let y = 0; y < PATTERN_SIZE; y++) for (let x = 0; x < PATTERN_SIZE; x++) if (on(x, y)) data.set([...rgb, 255], (y * PATTERN_SIZE + x) * 4);
  return { width: PATTERN_SIZE, height: PATTERN_SIZE, data };
}

/**
 * Fournit à la carte les motifs au moment où le style les réclame. Sans habillage : rien. Un motif qui échoue est journalisé : la couche
 * de motif reste vide, le fond et le contour (couches séparées) restent. Ne lève jamais.
 * @param {any} map carte MapLibre
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function installPatterns(map) {
  if (!SKINNED) return { ok: true, error: null, data: null };
  try {
    // MapLibre attend la réponse avant de dessiner la tuile qui réclame l'image.
    map.setMissingStyleImageResolver((/** @type {string} */ id) => {
      try {
        const img = patternImage(id);
        if (img && !map.hasImage(id)) map.addImage(id, img, { pixelRatio: 2 });
      } catch (err) { console.error('map-style | motif impossible | motif=%s', id, err); }
    });
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('map-style | motifs indisponibles', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}

/** Couche de points d'arbres d'une couche `landuse` (habillage seulement). @param {string} src @param {number} [minzoom] @returns {any[]} */
function woodPatternLayers(src, minzoom = 0) {
  if (!SKINNED) return [];
  return [{ id: `${src}-landuse-motif`, type: 'fill', source: src, 'source-layer': 'landuse', minzoom: Math.max(PATTERN_ZOOM, minzoom),
    filter: ['==', ['get', 'class'], 'forest'], paint: { 'fill-pattern': 'motif-bois' } }];
}

/**
 * Couleur des surfaces `landuse` ; `ski` : sol et bois en neige. @param {boolean} region morceau régional (pas de classe cimetière)
 * @param {boolean} [ski] @returns {any}
 */
function landuseColor(region, ski = false) {
  const forest = ski ? SKIN.snowForest : PALETTE.forest, park = ski ? SKIN.snow : PALETTE.park;
  return region ? ['match', ['get', 'class'], 'forest', forest, park]
    : ['match', ['get', 'class'], 'forest', forest, 'cemetery', ski ? SKIN.snow : PALETTE.cemetery, park];
}

/**
 * Montagne et eau d'un morceau avec l'habillage, dans l'ordre : éboulis et rochers, glaciers, eau (motif et contour séparés du fond : ils
 * restent si le motif échoue). @param {string} S @returns {any[]}
 */
function mountainLayers(S) {
  const rock = { source: S, 'source-layer': 'rock' }, ice = { source: S, 'source-layer': 'glacier' };
  const isScree = ['==', ['get', 'class'], 'scree'], notScree = ['!=', ['get', 'class'], 'scree'];
  return [
    { id: `${S}-rock`, type: 'fill', ...rock, paint: { 'fill-color': ['match', ['get', 'class'], 'scree', PALETTE.scree, PALETTE.rock] } },
    { id: `${S}-rock-motif`, type: 'fill', ...rock, minzoom: PATTERN_ZOOM, filter: notScree, paint: { 'fill-pattern': 'motif-rocher' } },
    { id: `${S}-scree-motif`, type: 'fill', ...rock, minzoom: PATTERN_ZOOM, filter: isScree, paint: { 'fill-pattern': 'motif-eboulis' } },
    { id: `${S}-rock-line`, type: 'line', ...rock, minzoom: 9, filter: notScree, paint: { 'line-color': SKIN.rockLine, 'line-width': 0.8 } },
    { id: `${S}-glacier`, type: 'fill', ...ice, paint: { 'fill-color': PALETTE.glacier } },
    { id: `${S}-glacier-motif`, type: 'fill', ...ice, minzoom: PATTERN_ZOOM, paint: { 'fill-pattern': 'motif-glacier', 'fill-opacity': 0.55 } },
    { id: `${S}-glacier-line`, type: 'line', ...ice, minzoom: 9, paint: { 'line-color': PALETTE.glacierLine, 'line-width': 1.2, 'line-dasharray': [3, 2] } },
    { id: `${S}-water`, type: 'fill', source: S, 'source-layer': 'water', paint: { 'fill-color': PALETTE.water, ...bank() } },
  ];
}

/** Rive pleine des surfaces d'eau (habillage seulement). @returns {Record<string,string>} */
const bank = () => (SKINNED ? { 'fill-outline-color': SKIN.bank } : {});

/**
 * Bordures de rues : mêmes tracés, plus larges, dessinés sous TOUTES les chaussées de la source (habillage seulement).
 * @param {any[]} fills couches de voirie (`line-width` construit par `lw`) @returns {any[]}
 */
function casingLayers(fills) {
  if (!SKINNED) return [];
  return fills.filter((l) => !l.id.endsWith('-road-path')).map((l) => {
    const [, , , z0, w0, z1, w1] = l.paint['line-width'];
    return { ...l, id: l.id + '-casing', paint: { 'line-color': SKIN.casing, 'line-width': lw(z0, w0 + 1.2, z1, w1 + 2.4) } };
  });
}

/**
 * Sol, bois et pc-cover en neige quand le ski est affiché ; `on` faux : valeurs exactes du style. Sans habillage : rien. Ne lève jamais.
 * @param {any} map carte MapLibre @param {boolean} on
 * @returns {string[]} réglages en échec (`id/propriété`), vide si tout va bien
 */
export function setSkiLook(map, on) {
  /** @type {string[]} */
  const failed = [];
  if (!SKINNED) return failed;
  const ground = on ? SKIN.snow : PALETTE.land;
  const regions = [...MAP_PIECES, ...MAP_FONDS];
  /** @type {[string,string,any][]} */
  const sets = [
    ['background', 'background-color', ground], ['pc-cover', 'fill-color', ground],
    ...['idf', 'pc'].map((s) => /** @type {[string,string,any]} */ ([`${s}-landuse`, 'fill-color', landuseColor(false, on)])),
    ...regions.map((s) => /** @type {[string,string,any]} */ ([`${s}-landuse`, 'fill-color', landuseColor(true, on)])),
    ...['idf', 'pc', ...regions].map((s) => /** @type {[string,string,any]} */ ([`${s}-landuse-motif`, 'fill-pattern', on ? 'motif-bois-neige' : 'motif-bois'])),
  ];
  for (const [id, prop, value] of sets) {
    try { if (map.getLayer(id)) map.setPaintProperty(id, prop, value); }
    catch (e) { console.error('map-style | aspect ski impossible | couche=%s', id, e); failed.push(id + '/' + prop); }
  }
  return failed;
}

/**
 * Couches de voirie pour une source (un trait par classe, du moins important au plus important ; pas de liseré).
 * @param {'idf'|'pc'} src
 * @param {number} minzoom
 * @returns {any[]}
 */
function roadLayers(src, minzoom) {
  const base = { source: src, 'source-layer': 'transportation', minzoom };
  
  // [classe, [zoom0, largeur0, zoom1, largeur1], couleur] : routes secondaires en teinte claire, principales en teinte foncée.
  const defs = src === 'pc'
    ? [
      ['path', [14, 0.4, 19, 1.6], PALETTE.roadPath],
      ['service', [14, 0.8, 19, 3], PALETTE.roadMinor],
      ['minor', [13, 0.9, 19, 7], PALETTE.roadMinor],
      ['tertiary', [12, 1, 19, 9], PALETTE.roadMinor],
      ['secondary', [11, 1.2, 19, 11], PALETTE.roadMajor],
      ['primary', [10, 1.4, 19, 13], PALETTE.roadMajor],
      ['trunk', [10, 1.6, 19, 14], PALETTE.roadMajor],
      ['motorway', [10, 1.6, 19, 14], PALETTE.roadMajor],
    ]
    : [
      ['tertiary', [11, 0.7, 14, 1.8], PALETTE.roadMinor],
      ['secondary', [10, 0.8, 14, 2.4], PALETTE.roadMajor],
      ['primary', [8, 0.7, 14, 3.2], PALETTE.roadMajor],
      ['trunk', [6, 0.8, 14, 3.6], PALETTE.roadMajor],
      ['motorway', [6, 0.9, 14, 3.8], PALETTE.roadMajor],
    ];
  /** @type {any[]} */
  const out = [];
  for (const [name, w, color] of defs) {
    const width = lw(w[0], w[1], w[2], w[3]);
    const filter = ['==', ['get', 'class'], name];
    const layout = { 'line-cap': 'round', 'line-join': 'round' };
    out.push({ id: `${src}-road-${name}`, type: 'line', ...base, filter, layout, paint: { 'line-color': color, 'line-width': width } });
  }
  out.unshift(...casingLayers(out));
  out.push({
    id: `${src}-rail`, type: 'line', ...base, filter: ['==', ['get', 'class'], 'rail'],
    paint: { 'line-color': PALETTE.rail, 'line-width': lw(8, 0.6, 16, 1.6), 'line-dasharray': [3, 2] },
  });
  return out;
}

/**
 * Couches « surfaces » (espaces verts, eau) pour une source.
 * @param {'idf'|'pc'} src
 * @param {number} minzoom
 * @returns {any[]}
 */
function areaLayers(src, minzoom) {
  return [
    { id: `${src}-landuse`, type: 'fill', source: src, 'source-layer': 'landuse', minzoom,
      paint: { 'fill-color': landuseColor(false), 'fill-opacity': SKINNED ? 1 : 0.9 } },
    ...woodPatternLayers(src, minzoom),
    { id: `${src}-water`, type: 'fill', source: src, 'source-layer': 'water', minzoom, paint: { 'fill-color': PALETTE.water, ...bank() } },
    { id: `${src}-waterway`, type: 'line', source: src, 'source-layer': 'waterway', minzoom,
      paint: { 'line-color': PALETTE.waterLine, 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 7, ['match', ['get', 'class'], ['river', 'canal'], 0.8, 0.3], 13, ['match', ['get', 'class'], ['river', 'canal'], 2.2, 0.5], 18, ['match', ['get', 'class'], ['river', 'canal'], 8, 2]] } },
  ];
}

/** Départements de la Petite Couronne : leurs communes sont dessinées par la source `pc` à partir du zoom 11. */
const PC_DEPTS = ['75', '92', '93', '94'];

/** Seuils de zoom par défaut des niveaux (identiques aux défauts de config `areas`). */
const DEFAULT_ZOOM_GROUP = 9, DEFAULT_ZOOM_COMMUNE = 10.5;

/** En dessous de ce pourcentage (0..1), une zone est considérée à 0 % : aucune teinte. zones-view.js pose au moins 0,0001 dès qu'une zone a commencé. */
export const PCT_TINT_MIN = 0.00005;

/**
 * Opacité du voile d'une commune, lue dans son feature-state `pct` (0..1 ; 0 tant que l'état n'est pas posé).
 * 0 % (ou état absent) : 1 = commune couverte ; > 0 % : 0 = commune dévoilée. Aucune échelle de couleur.
 * @returns {any}
 */
function veilOpacity() {
  return ['case', ['>', ['coalesce', ['feature-state', 'pct'], 0], PCT_TINT_MIN], 0, 1];
}

/**
 * DZ7 — Porte des noms. Un nom de commune ne doit pas transparaître à travers le brouillard (0,94) tant que sa commune n'est pas
 * découverte. Les couches `commune_label` ont `promoteId` = `code` : chaque nom porte le même feature-state `pct` que sa commune
 * (posé par `setCommuneLabelState`, seulement pour les communes découvertes). État absent = 0 = nom masqué (défaut sûr).
 * @returns {any} expression booléenne MapLibre : la commune du nom est découverte
 */
function nameOpen() {
  return ['>', ['coalesce', ['feature-state', 'pct'], 0], PCT_TINT_MIN];
}

/**
 * `text-opacity` d'une couche de noms de communes, avec ou sans porte.
 * Sans zoom (`stops` null) : 1, ou `case` (découverte -> 1, sinon 0). Avec des paliers de zoom [[zoom, valeur], ...] : `interpolate` dont
 * chaque sortie est « valeur si découverte, 0 sinon » (le zoom doit rester à la racine de l'expression : une expression englobante qui le
 * contiendrait serait refusée par MapLibre).
 * @param {boolean} gated true = porte active (carte d'accueil) ; false = noms de zones visibles (vue « Zones »)
 * @param {[number, number][]|null} stops paliers de zoom d'origine de la couche, ou null
 * @returns {any}
 */
function nameOpacity(gated, stops) {
  if (!stops) return gated ? ['case', nameOpen(), 1, 0] : 1;
  return ['interpolate', ['linear'], ['zoom'], ...stops.flatMap(([z, v]) => [z, gated ? ['case', nameOpen(), v, 0] : v])];
}

/** Paliers de zoom d'origine de `text-opacity` pour `pc-commune-label` (les autres couches de noms de communes sont à 1). */
const PC_LABEL_STOPS = /** @type {[number, number][]} */ ([[14, 1], [16, 0.35]]);

/** Mêmes `promoteId` pour toutes les sources de tuiles : `commune` (voile, états) et `commune_label` (porte des noms), clé `code`. */
const PROMOTE_ID = Object.freeze({ commune: 'code', commune_label: 'code' });

/**
 * Couches du voile « avant découverte », du liseré doré et du contour de sélection. Même découpage que le fond : `idf` seul sous le zoom 11, puis
 * `idf` hors Petite Couronne et `pc` pour la Petite Couronne (sinon les deux géométries se superposeraient).
 * Toutes ont `visibility: none` au départ ; zones-view.js les affiche dans la vue « Zones ».
 * @param {string[]} pieces identifiants des morceaux régionaux DONT la carte est chargée (une source et trois couches par morceau)
 * @returns {any[]}
 */
function zoneLayers(pieces) {
  const hidden = { visibility: 'none' };
  const notPc = ['!', ['in', ['get', 'dept'], ['literal', PC_DEPTS]]];
  const veilPaint = {
    // Couleur parchemin du brouillard (PALETTE.fog), pleine, à la commune quel que soit le zoom.
    // Pas d'anticrénelage : deux communes voisines voilées se jouxtent sans liséré clair (les contours sont dessinés par-dessus).
    'fill-color': `rgb(${PALETTE.fog.join(',')})`,
    'fill-opacity': veilOpacity(),
    'fill-antialias': false,
  };
  // Liseré doré des zones MAÎTRISÉES (feature-state `mastered`) : dessiné au-dessus du voile ;
  // dessiné sous le contour de sélection `sel`. `pulse` = célébration (2 s).
  const goldPaint = {
    'line-color': ['case', ['boolean', ['feature-state', 'pulse'], false], PALETTE.goldSoft, PALETTE.gold],
    'line-width': ['case', ['boolean', ['feature-state', 'pulse'], false], 7, ['boolean', ['feature-state', 'mastered'], false], 3.4, 0],
    'line-opacity': 1,
  };
  const selPaint = {
    'line-color': PALETTE.ink,
    'line-width': ['case', ['boolean', ['feature-state', 'sel'], false], 3.2, 0],
    'line-opacity': 0.95,
  };
  const idfLow = { source: 'idf', 'source-layer': 'commune', maxzoom: 11 };
  const idfHigh = { source: 'idf', 'source-layer': 'commune', minzoom: 11, filter: notPc };
  const pc = { source: 'pc', 'source-layer': 'commune', minzoom: 11 };
  // Morceaux régionaux : une seule source par morceau, communes à tous les zooms (pas de recouvrement avec une autre source).
  const pieceZone = pieces.flatMap((/** @type {string} */ id) => {
    const src = { source: id, 'source-layer': 'commune' };
    return [
      { id: `zones-veil-${id}`, type: 'fill', ...src, layout: hidden, paint: veilPaint },
      { id: `zones-gold-${id}`, type: 'line', ...src, layout: hidden, paint: goldPaint },
      { id: `zones-sel-${id}`, type: 'line', ...src, layout: hidden, paint: selPaint },
    ];
  });
  return [
    { id: 'zones-veil-idf-low', type: 'fill', ...idfLow, layout: hidden, paint: veilPaint },
    { id: 'zones-veil-idf-high', type: 'fill', ...idfHigh, layout: hidden, paint: veilPaint },
    { id: 'zones-veil-pc', type: 'fill', ...pc, layout: hidden, paint: veilPaint },
    { id: 'zones-gold-idf-low', type: 'line', ...idfLow, layout: hidden, paint: goldPaint },
    { id: 'zones-gold-idf-high', type: 'line', ...idfHigh, layout: hidden, paint: goldPaint },
    { id: 'zones-gold-pc', type: 'line', ...pc, layout: hidden, paint: goldPaint },
    { id: 'zones-sel-idf-low', type: 'line', ...idfLow, layout: hidden, paint: selPaint },
    { id: 'zones-sel-idf-high', type: 'line', ...idfHigh, layout: hidden, paint: selPaint },
    { id: 'zones-sel-pc', type: 'line', ...pc, layout: hidden, paint: selPaint },
    ...pieceZone,
  ];
}

/** Identifiants des couches de la vue « Zones » (visibilité pilotée par zones-view.js). */
export const ZONE_LAYER_IDS = Object.freeze(['zones-veil-idf-low', 'zones-veil-idf-high', 'zones-veil-pc', 'zones-veil-alpes', 'zones-sel-idf-low', 'zones-sel-idf-high', 'zones-sel-pc', 'zones-sel-alpes']);

/**
 * Morceaux régionaux dont la carte est chargée (enregistrés par main.js via `setMapPieces`, une fois le style construit). Les listes
 * `*_IDS` ci-dessus décrivent `alpes` (historique, stable) ; les fonctions `zoneVeilIds()` etc. y ajoutent les couches des autres morceaux.
 * @type {string[]}
 */
let MAP_PIECES = [];

/** Identifiant de morceau utilisable dans un nom de source / de couche (jamais `idf` ni `pc`, déjà pris). @param {unknown} id */
const validPieceId = (id) => typeof id === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(id) && id !== 'idf' && id !== 'pc';

/** Morceaux chargés autres qu'`alpes` (dont les couches ne figurent pas dans les listes fixes). @returns {string[]} */
const extraPieces = () => MAP_PIECES.filter((id) => id !== 'alpes');

/**
 * Enregistre les morceaux dont la carte est chargée (ceux de `buildStyle({installed})`). Liste invalide : vide + log (jamais de levée).
 * @param {unknown} ids @returns {boolean} true si la liste a été prise en compte
 */
export function setMapPieces(ids) {
  if (!Array.isArray(ids)) { console.error('map-style | setMapPieces | liste invalide'); MAP_PIECES = []; return false; }
  MAP_PIECES = ids.filter(validPieceId);
  return true;
}

/** Fonds frontaliers dont la carte est chargée (enregistrés par main.js via `setMapFonds`). @type {string[]} */
let MAP_FONDS = [];

/**
 * Enregistre les fonds chargés (ceux de `buildStyle({fonds})`). Liste invalide : vide + log (jamais de levée).
 * @param {unknown} ids @returns {boolean} true si la liste a été prise en compte
 */
export function setMapFonds(ids) {
  if (!Array.isArray(ids)) { console.error('map-style | setMapFonds | liste invalide'); MAP_FONDS = []; return false; }
  MAP_FONDS = ids.filter(validPieceId);
  return true;
}

/**
 * Couches d'un fond frontalier : mêmes dessins qu'un morceau, sans les noms de sommets.
 * @param {string} id @returns {any[]}
 */
function fondLayers(id) { return pieceLayers(id).filter((l) => l.type !== 'symbol'); }

/** Identifiants des couches de tous les fonds chargés. @returns {string[]} */
export function fondLayerIds() { return MAP_FONDS.flatMap((id) => fondLayers(id).map((l) => l.id)); }

/**
 * Affiche ou masque les fonds (masqués en vue « Zones » : sans communes, ils y paraîtraient entièrement découverts).
 * Ne lève jamais.
 * @param {any} map carte MapLibre @param {boolean} visible
 * @returns {string[]} couches en échec (vide si tout va bien)
 */
export function setFondsVisible(map, visible) {
  /** @type {string[]} */
  const failed = [];
  for (const id of fondLayerIds()) {
    try {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
    } catch (e) { console.error('map-style | visibilité d\'un fond impossible | couche=%s', id, e); failed.push(id); }
  }
  return failed;
}

/** Voile des zones à 0 % : visible seulement dans la vue « Zones ». */
export const ZONE_VEIL_IDS = Object.freeze(['zones-veil-idf-low', 'zones-veil-idf-high', 'zones-veil-pc', 'zones-veil-alpes']);

/** Couches du voile, tous morceaux chargés confondus. @returns {string[]} */
export function zoneVeilIds() { return [...ZONE_VEIL_IDS, ...extraPieces().map((id) => `zones-veil-${id}`)]; }

/** Contour de la zone touchée : visible en permanence (la feuille du bas décrit la zone touchée sur la carte d'accueil). */
export const ZONE_SEL_IDS = Object.freeze(['zones-sel-idf-low', 'zones-sel-idf-high', 'zones-sel-pc', 'zones-sel-alpes']);

/** Contours de sélection, tous morceaux chargés confondus. @returns {string[]} */
export function zoneSelIds() { return [...ZONE_SEL_IDS, ...extraPieces().map((id) => `zones-sel-${id}`)]; }

/**
 * Contours et noms des niveaux (départements, groupes) : visibles seulement dans la vue « Zones » (zones-view.js).
 * `idf-group-line` et `idf-group-label` lisent les couches de tuiles `group_line` / `group_label` ; les noms de départements
 * viennent d'une source GeoJSON locale remplie par zones-view.js depuis areas.json.
 */
export const LEVEL_LAYER_IDS = Object.freeze(['idf-group-line', 'idf-group-label', 'alpes-group-line', 'alpes-group-label', 'zones-dept-label']);

/** Contours et noms de groupes, tous morceaux chargés confondus. @returns {string[]} */
export function levelLayerIds() { return [...LEVEL_LAYER_IDS, ...extraPieces().flatMap((id) => [`${id}-group-line`, `${id}-group-label`])]; }

/**
 * Couches de contours / noms de COMMUNES et leur plage de zoom d'origine : en vue « Zones », elles ne s'affichent qu'à partir de
 * zoomCommuneMin (là où la couleur devient communale), pour que contours et couleur aient la même granularité.
 */
const COMMUNE_DETAIL_LAYERS = Object.freeze([
  { id: 'idf-commune-line', min: 9, max: 11 },
  { id: 'idf-commune-label', min: 9, max: 24 },
  { id: 'pc-commune-line', min: 11, max: 24 },
  { id: 'pc-commune-label', min: 11, max: 24 },
  { id: 'alpes-commune-line', min: 9, max: 24 },
  { id: 'alpes-commune-label', min: 10, max: 24 },
]);

/**
 * Identifiants des couches de limites de COMMUNES (`*-commune-line`), tous morceaux chargés confondus. Sert à zone-contours.js (P2-3b) pour
 * retrouver les sources de tuiles qui portent la couche `commune_line` (dont `pc`, qui n'a pas de groupes). @returns {string[]}
 */
export function communeLineLayerIds() {
  return [...COMMUNE_DETAIL_LAYERS.filter((l) => l.id.endsWith('-commune-line')).map((l) => l.id), ...extraPieces().map((id) => `${id}-commune-line`)];
}

/**
 * Règle les couches de communes selon la vue : `on` (vue « Zones ») = retenues jusqu'à `zCommune` ; sinon plage d'origine.
 * Ne lève jamais : renvoie la liste des couches qui n'ont pas pu être réglées (vide si tout va bien).
 * @param {any} map carte MapLibre
 * @param {boolean} on vue « Zones » ouverte
 * @param {number} zCommune zoom à partir duquel les communes sont visibles en vue « Zones »
 * @returns {string[]} identifiants en échec
 */
export function setCommuneDetail(map, on, zCommune) {
  /** @type {string[]} */
  const failed = [];
  const all = [...COMMUNE_DETAIL_LAYERS, ...extraPieces().flatMap((id) => [{ id: `${id}-commune-line`, min: 9, max: 24 }, { id: `${id}-commune-label`, min: 10, max: 24 }])];
  for (const l of all) {
    try {
      if (!map.getLayer(l.id)) continue;
      const min = on && Number.isFinite(zCommune) ? Math.max(l.min, zCommune) : l.min;
      if (min >= l.max) { map.setLayoutProperty(l.id, 'visibility', 'none'); continue; } // plage vide : couche masquée
      map.setLayoutProperty(l.id, 'visibility', 'visible');
      map.setLayerZoomRange(l.id, min, l.max);
    } catch { failed.push(l.id); }
  }
  return failed;
}

/**
 * Aspect des contours en vue « Zones » : sur le voile parchemin, les contours d'origine (tracés beige clair) seraient
 * presque invisibles ; on les fonce tant que la vue est ouverte, puis on rétablit les valeurs d'origine. (Le fond « terre » n'est PAS
 * modifié : il est la couleur d'une zone dévoilée, face au voile parchemin plus foncé.)
 * Ne lève jamais : renvoie la liste des réglages qui n'ont pas pu être appliqués (vide si tout va bien).
 */
const ZONES_LOOK = Object.freeze([
  { id: 'idf-dept-line', prop: 'line-color', on: dark('#4a3d2c'), off: PALETTE.dept },
  { id: 'idf-dept-line', prop: 'line-opacity', on: 1, off: 0.8 },
  { id: 'idf-group-line', prop: 'line-color', on: dark('#5b4a2a'), off: PALETTE.dept },
  { id: 'idf-group-line', prop: 'line-opacity', on: 1, off: 0.85 },
  { id: 'idf-commune-line', prop: 'line-color', on: dark('#6b5830'), off: PALETTE.commune },
  { id: 'idf-commune-line', prop: 'line-opacity', on: 1, off: 0.7 },
  { id: 'pc-commune-line', prop: 'line-color', on: dark('#6b5830'), off: PALETTE.commune },
  { id: 'pc-commune-line', prop: 'line-opacity', on: 1, off: 0.75 },
  { id: 'alpes-dept-line', prop: 'line-color', on: dark('#4a3d2c'), off: PALETTE.dept },
  { id: 'alpes-dept-line', prop: 'line-opacity', on: 1, off: 0.8 },
  { id: 'alpes-group-line', prop: 'line-color', on: dark('#5b4a2a'), off: PALETTE.dept },
  { id: 'alpes-group-line', prop: 'line-opacity', on: 1, off: 0.85 },
  { id: 'alpes-commune-line', prop: 'line-color', on: dark('#6b5830'), off: PALETTE.commune },
  { id: 'alpes-commune-line', prop: 'line-opacity', on: 1, off: 0.7 },
]);

/**
 * Applique (`on`) ou rétablit l'aspect « Zones » des contours.
 * @param {any} map carte MapLibre
 * @param {boolean} on vue « Zones » ouverte
 * @returns {string[]} réglages en échec (`id/propriété`), vide si tout va bien
 */
export function setZonesLook(map, on) {
  /** @type {string[]} */
  const failed = [];
  const all = [...ZONES_LOOK, ...extraPieces().flatMap((id) => [
    { id: `${id}-dept-line`, prop: 'line-color', on: dark('#4a3d2c'), off: PALETTE.dept }, { id: `${id}-dept-line`, prop: 'line-opacity', on: 1, off: 0.8 },
    { id: `${id}-group-line`, prop: 'line-color', on: dark('#5b4a2a'), off: PALETTE.dept }, { id: `${id}-group-line`, prop: 'line-opacity', on: 1, off: 0.85 },
    { id: `${id}-commune-line`, prop: 'line-color', on: dark('#6b5830'), off: PALETTE.commune }, { id: `${id}-commune-line`, prop: 'line-opacity', on: 1, off: 0.7 },
  ])];
  for (const l of all) {
    try {
      if (!map.getLayer(l.id)) continue;
      map.setPaintProperty(l.id, l.prop, on ? l.on : l.off);
    } catch { failed.push(l.id + '/' + l.prop); }
  }
  return failed;
}

/** Source GeoJSON des noms de départements (remplie par zones-view.js). */
export const DEPT_LABEL_SOURCE = 'areas-dept';

/** Couches du liseré doré des zones maîtrisées (visibilité pilotée par mastery-view.js). */
export const GOLD_LAYER_IDS = Object.freeze(['zones-gold-idf-low', 'zones-gold-idf-high', 'zones-gold-pc', 'zones-gold-alpes']);

/** Liserés dorés, tous morceaux chargés confondus. @returns {string[]} */
export function goldLayerIds() { return [...GOLD_LAYER_IDS, ...extraPieces().map((id) => `zones-gold-${id}`)]; }

/** Sources de tuiles portant une couche `commune` (feature-states `pct`, `sel`, `mastered`, `pulse` posés sur chacune par code INSEE). */
export const COMMUNE_SOURCES = Object.freeze(['idf', 'pc', 'alpes']);

/** Remontées « au sol » (téléskis, tapis) : dessinées en pointillés ; les autres (télésièges, télécabines, téléphériques) en trait plein. */
const DRAG_LIFTS = ['drag_lift', 't-bar', 'j-bar', 'platter', 'rope_tow', 'magic_carpet'];

/**
 * Départements portés par chaque morceau régional installé (leurs communes ne sont que dans la source du morceau, nommée comme lui).
 * Vide par défaut : tant qu'aucun morceau n'est chargé, aucun département ne renvoie vers une source régionale (qui n'existe pas dans
 * le style). Rempli par `setPieceDepts` avec la liste réelle du manifeste (qui fait foi).
 * @type {Map<string, string[]>}
 */
const PIECE_DEPTS = new Map();

/**
 * Enregistre les départements d'un morceau (manifest.depts). Identifiant ou liste invalide / vide : valeur courante conservée.
 * @param {string} id identifiant du morceau (nom de sa source) @param {unknown} depts codes de département (chaînes)
 * @returns {boolean} true si la liste a été prise en compte
 */
export function setPieceDepts(id, depts) {
  if (!validPieceId(id) || !Array.isArray(depts)) return false;
  const l = depts.filter((d) => typeof d === 'string' && d.length > 0);
  if (l.length === 0) return false;
  PIECE_DEPTS.set(id, l);
  return true;
}

/** Vide les départements de TOUS les morceaux (aucun morceau chargé). Ne lève jamais. @returns {void} */
export function resetPieceDepts() { PIECE_DEPTS.clear(); }

/** Vide les départements du morceau `alpes` seul (compatibilité R1b). @returns {void} */
export function resetAlpesDepts() { PIECE_DEPTS.delete('alpes'); }

/** Enregistre les départements du morceau `alpes` (compatibilité R1b ; voir `setPieceDepts`). @param {unknown} depts @returns {boolean} */
export function setAlpesDepts(depts) { return setPieceDepts('alpes', depts); }

/**
 * Sources de tuiles qui portent les communes d'un département : Petite Couronne = `idf` (zoom bas) + `pc` (zoom >= 11) ; départements d'un
 * morceau régional chargé (manifeste) = la source de ce morceau ; reste de l'IDF = `idf`. Sert à poser les feature-states sans les
 * envoyer à des sources sans cet objet.
 * @param {string} dept code de département
 * @returns {string[]}
 */
export function communeSourcesOf(dept) {
  for (const [id, depts] of PIECE_DEPTS) if (depts.includes(dept)) return [id];
  return PC_DEPTS.includes(dept) ? ['idf', 'pc'] : ['idf'];
}

/** Sources déjà signalées en échec (une seule ligne de log par source). */
const stateWarned = new Set();

/**
 * Pose un feature-state sur une commune dans toutes les sources qui la portent. Une source en échec (pas encore chargée, retirée) est
 * loguée une seule fois et n'empêche pas les autres. Ne lève jamais.
 * @param {any} map carte MapLibre @param {{code?:string, dept:string}} zone @param {Record<string, any>} st
 */
export function setCommuneState(map, zone, st) {
  if (!zone || !zone.code) return;
  for (const source of communeSourcesOf(zone.dept)) {
    try { map.setFeatureState({ source, sourceLayer: 'commune', id: zone.code }, st); }
    catch (e) { if (!stateWarned.has(source)) { stateWarned.add(source); console.error('map-style | état de commune impossible | source=%s', source, e); } }
  }
}

/**
 * DZ7 — Pose le feature-state `pct` sur le NOM d'une commune (couche de tuiles `commune_label`), dans les mêmes sources que sa commune.
 * Aucun appel pour une commune à 0 % : l'état absent masque déjà le nom. Ne lève jamais (échec loggué une fois par source).
 * @param {any} map carte MapLibre @param {{code?:string, dept:string}} zone @param {{pct:number}} st
 * @returns {void}
 */
export function setCommuneLabelState(map, zone, st) {
  if (!zone || !zone.code) return;
  for (const source of communeSourcesOf(zone.dept)) {
    try { map.setFeatureState({ source, sourceLayer: 'commune_label', id: zone.code }, st); }
    catch (e) { const k = 'label:' + source; if (!stateWarned.has(k)) { stateWarned.add(k); console.error('map-style | état de nom impossible | source=%s', source, e); } }
  }
}

/** Couches de noms de communes soumises à la porte, tous morceaux chargés confondus (zoom d'origine de `text-opacity` : voir `PC_LABEL_STOPS`). @returns {string[]} */
export function nameGateLayerIds() {
  return ['idf-commune-label', 'pc-commune-label', 'alpes-commune-label', ...extraPieces().map((id) => `${id}-commune-label`)];
}

/** Couches de noms de sommets, tous morceaux chargés confondus : masquées sur la carte d'accueil (pas d'identifiant de commune). @returns {string[]} */
export function peakLabelIds() { return ['alpes', ...extraPieces()].map((id) => `${id}-peak-label`); }

/**
 * DZ7 — Active ou lève la porte des noms. `gated` (carte d'accueil, défaut du style) : un nom de commune n'apparaît que si sa commune est
 * découverte, les noms de sommets sont masqués. `!gated` (vue « Zones ») : noms de zones toujours lisibles, sommets rétablis (le voile des zones les
 * couvre dans les communes à 0 %). Avec l'habillage, les sommets restent masqués dans les deux cas (un nom pourrait déborder de l'inconnu).
 * Une couche absente est ignorée. Ne lève jamais.
 * @param {any} map carte MapLibre @param {boolean} gated
 * @returns {string[]} couches en échec (vide si tout va bien)
 */
export function setNameGate(map, gated) {
  /** @type {string[]} */
  const failed = [];
  for (const id of nameGateLayerIds()) {
    try {
      if (!map.getLayer(id)) continue;
      map.setPaintProperty(id, 'text-opacity', nameOpacity(gated, id === 'pc-commune-label' ? PC_LABEL_STOPS : null));
    } catch (e) { console.error('map-style | porte des noms impossible | couche=%s', id, e); failed.push(id); }
  }
  for (const id of peakLabelIds()) {
    try {
      if (!map.getLayer(id)) continue;
      map.setLayoutProperty(id, 'visibility', gated || SKINNED ? 'none' : 'visible');
    } catch (e) { console.error('map-style | porte des sommets impossible | couche=%s', id, e); failed.push(id); }
  }
  return failed;
}

/** Teinte d'une piste selon sa difficulté (champ `diff` des tuiles). */
function pisteColor() {
  return ['match', ['get', 'diff'], 'novice', PALETTE.pisteGreen, 'easy', PALETTE.pisteBlue, 'intermediate', PALETTE.pisteRed, ['advanced', 'expert'], PALETTE.pisteBlack, PALETTE.pisteOther];
}

/**
 * Couches d'un morceau régional (source nommée comme lui, ids préfixés) sous le voile des zones : surfaces, routes, pistes, remontées,
 * noms de sommets. Une couche de tuiles absente du morceau est sans effet (MapLibre ne trace rien).
 * @param {string} S identifiant du morceau (ex. `alpes`, `rhone`)
 * @returns {any[]}
 */
function pieceLayers(S) {
  const roads = [
    ['minor', [12, 0.6, 19, 6], PALETTE.roadMinor],
    ['tertiary', [11, 0.7, 19, 8], PALETTE.roadMinor],
    ['secondary', [10, 0.8, 19, 10], PALETTE.roadMajor],
    ['primary', [8, 0.7, 19, 12], PALETTE.roadMajor],
    ['trunk', [6, 0.8, 19, 13], PALETTE.roadMajor],
    ['motorway', [6, 0.9, 19, 13], PALETTE.roadMajor],
  ];
  const labelPaint = { 'text-color': PALETTE.textSoft, 'text-halo-color': PALETTE.halo, 'text-halo-width': 1.4, 'text-halo-blur': 0.5 };
  const fills = roads.map(([name, w, color]) => ({
    id: `${S}-road-${name}`, type: 'line', source: S, 'source-layer': 'transportation', filter: ['==', ['get', 'class'], name],
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': lw(/** @type {any} */ (w)[0], /** @type {any} */ (w)[1], /** @type {any} */ (w)[2], /** @type {any} */ (w)[3]) },
  }));
  /** Liseré blanc sous les pistes puis sous les remontées (habillage seulement). @param {string} id @param {string} layer @param {any} width @returns {any[]} */
  const liseré = (id, layer, width) => (SKINNED ? [{ id: `${S}-${id}-casing`, type: 'line', source: S, 'source-layer': layer,
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': SKIN.pisteCasing, 'line-width': width } }] : []);
  return [
    { id: `${S}-landuse`, type: 'fill', source: S, 'source-layer': 'landuse', paint: { 'fill-color': landuseColor(true), 'fill-opacity': SKINNED ? 1 : 0.9 } },
    ...woodPatternLayers(S),
    // Sans habillage : couches et ordre d'origine.
    ...(SKINNED ? mountainLayers(S) : [
      { id: `${S}-rock`, type: 'fill', source: S, 'source-layer': 'rock', paint: { 'fill-color': ['match', ['get', 'class'], 'scree', PALETTE.scree, PALETTE.rock], 'fill-opacity': 0.85 } },
      { id: `${S}-water`, type: 'fill', source: S, 'source-layer': 'water', paint: { 'fill-color': PALETTE.water } },
      { id: `${S}-glacier`, type: 'fill', source: S, 'source-layer': 'glacier', paint: { 'fill-color': PALETTE.glacier, 'fill-outline-color': PALETTE.glacierLine } },
    ]),
    { id: `${S}-waterway`, type: 'line', source: S, 'source-layer': 'waterway',
      paint: { 'line-color': PALETTE.waterLine, 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 8, 0.8, 13, 2.2, 18, 8] } },
    ...casingLayers(fills),
    ...fills,
    { id: `${S}-rail`, type: 'line', source: S, 'source-layer': 'transportation', filter: ['==', ['get', 'class'], 'rail'],
      paint: { 'line-color': PALETTE.rail, 'line-width': lw(8, 0.6, 16, 1.6), 'line-dasharray': [3, 2] } },
    // Pistes : alpin en trait plein (vert / bleu / rouge / noir), fond en tirets violets. Au-dessus des routes, sous les remontées.
    ...liseré('piste', 'piste', lw(11, 2.7, 17, 6.4)),
    { id: `${S}-piste`, type: 'line', source: S, 'source-layer': 'piste', filter: ['==', ['get', 'type'], 'downhill'],
      layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': pisteColor(), 'line-width': lw(11, 0.9, 17, 3.4), 'line-opacity': 0.95 } },
    { id: `${S}-piste-nordic`, type: 'line', source: S, 'source-layer': 'piste', filter: ['==', ['get', 'type'], 'nordic'],
      paint: { 'line-color': PALETTE.pisteNordic, 'line-width': lw(12, 0.8, 17, 2.4), 'line-dasharray': [2, 1.5], 'line-opacity': 0.9 } },
    // Remontées : traits fins encre (pas de couleur de difficulté), tirets courts pour les téléskis.
    ...liseré('aerialway', 'aerialway', lw(9, 2.5, 16, 4.4)),
    { id: `${S}-aerialway`, type: 'line', source: S, 'source-layer': 'aerialway', filter: ['!', ['in', ['get', 'kind'], ['literal', DRAG_LIFTS]]],
      paint: { 'line-color': PALETTE.lift, 'line-width': lw(9, 0.9, 16, 2), 'line-opacity': 0.85 } },
    { id: `${S}-aerialway-drag`, type: 'line', source: S, 'source-layer': 'aerialway', filter: ['in', ['get', 'kind'], ['literal', DRAG_LIFTS]],
      paint: { 'line-color': PALETTE.lift, 'line-width': lw(11, 0.8, 16, 1.8), 'line-opacity': 0.85, 'line-dasharray': [1.2, 1.4] } },
    // Noms de sommets avec altitude : SOUS le voile des zones (donc invisibles dans une zone à 0 %) ; le brouillard les couvre ailleurs.
    { id: `${S}-peak-label`, type: 'symbol', source: S, 'source-layer': 'peak',
      // DZ7 : sans identifiant de commune dans les tuiles, un sommet ne peut pas être « découvert » : masqué sur la carte d'accueil
      // (`visibility: none` ; setNameGate le rétablit en vue « Zones », où le voile des zones le couvre dans les communes à 0 %).
      layout: { visibility: 'none', 'text-field': ['concat', ['get', 'name'], '\n', ['to-string', ['coalesce', ['get', 'ele'], '']], ' m'], 'text-font': FONT, 'text-size': lw(8, 9, 14, 12), 'text-max-width': 8, 'text-padding': 3, 'text-anchor': 'top', 'text-offset': [0, 0.3] },
      paint: labelPaint },
  ];
}

/**
 * Contours d'un morceau régional : communes, groupes (vue « Zones » seulement), départements.
 * @param {string} S identifiant du morceau @param {number} zGroup zoom minimal des groupes @returns {any[]}
 */
function pieceLineLayers(S, zGroup) {
  return [
    { id: `${S}-commune-line`, type: 'line', source: S, 'source-layer': 'commune_line', minzoom: 9,
      paint: { 'line-color': PALETTE.commune, 'line-width': lw(9, 0.7, 17, 1.6), 'line-dasharray': [2, 2], 'line-opacity': 0.7 } },
    { id: `${S}-group-line`, type: 'line', source: S, 'source-layer': 'group_line', minzoom: zGroup, layout: { visibility: 'none' },
      paint: { 'line-color': PALETTE.dept, 'line-width': lw(8, 0.8, 14, 2), 'line-dasharray': [5, 2], 'line-opacity': 0.85 } },
    { id: `${S}-dept-line`, type: 'line', source: S, 'source-layer': 'dept_line',
      paint: { 'line-color': PALETTE.dept, 'line-width': lw(6, 0.8, 14, 2), 'line-opacity': 0.8 } },
  ];
}

/**
 * Noms d'un morceau régional : communes et groupes (vue « Zones » seulement).
 * @param {string} S identifiant du morceau @param {number} zGroup @param {number} zCommune @param {any} labelPaint @returns {any[]}
 */
function pieceLabelLayers(S, zGroup, zCommune, labelPaint) {
  return [
    { id: `${S}-commune-label`, type: 'symbol', source: S, 'source-layer': 'commune_label', minzoom: 10,
      layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': lw(10, 11, 14, 13), 'text-max-width': 7, 'text-padding': 4 }, paint: { ...labelPaint, 'text-opacity': nameOpacity(true, null) } },
    { id: `${S}-group-label`, type: 'symbol', source: S, 'source-layer': 'group_label', minzoom: zGroup, maxzoom: zCommune,
      layout: { visibility: 'none', 'text-field': ['get', 'name'], 'text-font': FONT_BOLD, 'text-size': lw(9, 12, 12, 13), 'text-max-width': 8, 'text-padding': 6 },
      paint: { ...labelPaint, 'text-color': PALETTE.ink, 'text-halo-width': 2 } },
  ];
}

/**
 * Construit le style complet.
 * @param {{glyphsUrl:string, zoomGroupMin?:number, zoomCommuneMin?:number, installed?:string[], fonds?:string[], deptLabel?:{minZoom?:number,fadeEndZoom?:number,px?:number,pxHi?:number}}} opts deptLabel : noms de départements (lot B) ; glyphsUrl : URL ABSOLUE de la même origine, avec {fontstack} et {range} ;
 *   zoomGroupMin / zoomCommuneMin : seuils de zoom des niveaux (config `areas`), défauts 9 et 10,5 ;
 *   installed : identifiants des morceaux régionaux dont la CARTE est chargée (un morceau « allégé » n'en fait pas partie). Chacun a sa source
 *   `pmtiles://<id>` et ses couches ; un morceau absent de la liste n'a ni source ni couche (MapLibre chercherait sinon une archive jamais
 *   enregistrée). Liste absente / invalide : comportement historique (Alpes émises).
 *   fonds : identifiants des fonds frontaliers dont la carte est chargée (absent : aucun).
 * @returns {any} objet style MapLibre (spécification v8)
 */
export function buildStyle(opts) {
  let zGroup = Number.isFinite(opts.zoomGroupMin) ? /** @type {number} */ (opts.zoomGroupMin) : DEFAULT_ZOOM_GROUP;
  let zCommune = Number.isFinite(opts.zoomCommuneMin) ? /** @type {number} */ (opts.zoomCommuneMin) : DEFAULT_ZOOM_COMMUNE;
  // `step` exige des seuils strictement croissants (la config les valide déjà ; garde-fou si le style est construit ailleurs).
  if (!(zGroup < zCommune)) { zGroup = DEFAULT_ZOOM_GROUP; zCommune = DEFAULT_ZOOM_COMMUNE; }
  const labelPaint = { 'text-color': PALETTE.text, 'text-halo-color': PALETTE.halo, 'text-halo-width': 1.4, 'text-halo-blur': 0.5 };
  // Lot B : noms de départements (config `areas.deptLabel*`). Valeurs absentes / incohérentes : défauts (6,5 -> 7,5 ; 11 -> 12 px).
  const dl = opts.deptLabel || {};
  const dept = {
    minZoom: Number.isFinite(dl.minZoom) ? /** @type {number} */ (dl.minZoom) : 6.5,
    fadeEndZoom: Number.isFinite(dl.fadeEndZoom) ? /** @type {number} */ (dl.fadeEndZoom) : 7.5,
    px: Number.isFinite(dl.px) ? /** @type {number} */ (dl.px) : 11,
    pxHi: Number.isFinite(dl.pxHi) ? /** @type {number} */ (dl.pxHi) : 12,
  };
  // `interpolate` exige des zooms strictement croissants : minZoom < fadeEndZoom < zGroup (sinon défauts, jamais d'exception de style).
  if (!(dept.minZoom < dept.fadeEndZoom && dept.fadeEndZoom < zGroup)) { dept.minZoom = 6.5; dept.fadeEndZoom = 7.5; }
  /** @type {string[]} */
  const pieces = Array.isArray(opts.installed) ? [...new Set(opts.installed.filter(validPieceId))] : ['alpes'];
  // Un identifiant déjà pris par un morceau est ignoré (jamais deux sources ou deux couches de même nom).
  const fonds = Array.isArray(opts.fonds) ? [...new Set(opts.fonds.filter(validPieceId))].filter((id) => !pieces.includes(id)) : [];
  /** @type {any} */
  const style = {
    version: 8,
    name: 'Meridien',
    glyphs: opts.glyphsUrl,
    sources: {
      // promoteId : le code INSEE (propriété `code` de la couche `commune`) sert d'identifiant d'objet, ce qui permet de
      // colorer chaque commune par feature-state (choroplèthe de l'étape 22) sans recharger les tuiles.
      idf: { type: 'vector', url: 'pmtiles://idf', promoteId: { ...PROMOTE_ID } },
      pc: { type: 'vector', url: 'pmtiles://pc', promoteId: { ...PROMOTE_ID } },
      ...Object.fromEntries(pieces.map((id) => [id, { type: 'vector', url: `pmtiles://${id}`, promoteId: { ...PROMOTE_ID } }])),
      ...Object.fromEntries(fonds.map((id) => [id, { type: 'vector', url: `pmtiles://${id}` }])),
      [DEPT_LABEL_SOURCE]: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': PALETTE.land } },
      // Fonds frontaliers sous toutes les couches françaises : à la frontière, la France passe au-dessus.
      ...fonds.flatMap(fondLayers),
      ...areaLayers('idf', 6),
      ...roadLayers('idf', 6),
      // Recouvre l'IDF allégé là où la Petite Couronne est détaillée (zoom >= 11) pour ne pas doubler les tracés.
      { id: 'pc-cover', type: 'fill', source: 'pc', 'source-layer': 'commune', minzoom: 11, paint: { 'fill-color': PALETTE.land, 'fill-antialias': false } },
      ...areaLayers('pc', 11),
      ...roadLayers('pc', 11),
      ...pieces.flatMap(pieceLayers),
      // Noms de quartiers et de rues : SOUS le voile des zones (vue « Zones »), donc jamais visibles dans une zone encore à 0 %.
      // (Sur la carte d'accueil le brouillard les recouvre de toute façon : ordre sans effet visible.)
      { id: 'pc-place-label', type: 'symbol', source: 'pc', 'source-layer': 'place', minzoom: 12,
        layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': lw(12, 10, 16, 13), 'text-max-width': 7, 'text-transform': 'uppercase', 'text-letter-spacing': 0.08, 'text-padding': 3 },
        paint: { ...labelPaint, 'text-color': PALETTE.textSoft } },
      { id: 'pc-road-label', type: 'symbol', source: 'pc', 'source-layer': 'transportation', minzoom: 14,
        filter: ['has', 'name'],
        layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': lw(14, 10, 18, 13), 'symbol-spacing': 280, 'text-padding': 2 },
        paint: labelPaint },
      // Voile des zones à 0 % (invisible par défaut, activé par la vue « Zones », zones-view.js), liseré doré, contour de sélection.
      ...zoneLayers(pieces),
      // Limites administratives.
      { id: 'idf-commune-line', type: 'line', source: 'idf', 'source-layer': 'commune_line', minzoom: 9, maxzoom: 11,
        paint: { 'line-color': PALETTE.commune, 'line-width': 0.7, 'line-dasharray': [2, 2], 'line-opacity': 0.7 } },
      { id: 'pc-commune-line', type: 'line', source: 'pc', 'source-layer': 'commune_line', minzoom: 11,
        paint: { 'line-color': PALETTE.commune, 'line-width': lw(11, 0.7, 17, 1.6), 'line-dasharray': [2, 2], 'line-opacity': 0.75 } },
      // Contour des groupes intercommunaux (couche de tuiles group_line) : vue « Zones » seulement, de zoomGroupMin à la fin (il reste
      // en repère sous le détail des communes) ; jamais au niveau « départements » où la couleur est départementale.
      { id: 'idf-group-line', type: 'line', source: 'idf', 'source-layer': 'group_line', minzoom: zGroup, layout: { visibility: 'none' },
        paint: { 'line-color': PALETTE.dept, 'line-width': lw(8, 0.8, 14, 2), 'line-dasharray': [5, 2], 'line-opacity': 0.85 } },
      ...pieces.flatMap((id) => pieceLineLayers(id, zGroup)),
      { id: 'idf-dept-line', type: 'line', source: 'idf', 'source-layer': 'dept_line',
        paint: { 'line-color': PALETTE.dept, 'line-width': lw(6, 0.8, 14, 2), 'line-opacity': 0.8 } },
      // Étiquettes (le brouillard les recouvre tant que la zone est inconnue).
      { id: 'idf-commune-label', type: 'symbol', source: 'idf', 'source-layer': 'commune_label', minzoom: 9,
        layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': lw(9, 11, 12, 13), 'text-max-width': 7, 'text-padding': 4 }, paint: { ...labelPaint, 'text-opacity': nameOpacity(true, null) } },
      // Noms des niveaux (vue « Zones » seulement) : départements en vue large, groupes entre les deux seuils de zoom.
      // Lot B : départements en Noto Sans NORMAL, 11 -> 12 px (jamais plus gros que les régions de l'encre, 14 px), invisibles sous
      // `dept.minZoom` puis en fondu jusqu'à `dept.fadeEndZoom` : ils prennent le relais des noms de régions (qui s'effacent sur la même plage).
      { id: 'zones-dept-label', type: 'symbol', source: DEPT_LABEL_SOURCE, minzoom: dept.minZoom, maxzoom: zGroup,
        layout: { visibility: 'none', 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': lw(dept.minZoom, dept.px, zGroup, dept.pxHi), 'text-max-width': 8, 'text-transform': 'uppercase', 'text-letter-spacing': 0.06 },
        paint: { ...labelPaint, 'text-color': PALETTE.ink, 'text-halo-width': 2, 'text-opacity': ['interpolate', ['linear'], ['zoom'], dept.minZoom, 0, dept.fadeEndZoom, 1] } },
      { id: 'idf-group-label', type: 'symbol', source: 'idf', 'source-layer': 'group_label', minzoom: zGroup, maxzoom: zCommune,
        layout: { visibility: 'none', 'text-field': ['get', 'name'], 'text-font': FONT_BOLD, 'text-size': lw(9, 12, 12, 13), 'text-max-width': 8, 'text-padding': 6 },
        paint: { ...labelPaint, 'text-color': PALETTE.ink, 'text-halo-width': 2 } },
      ...pieces.flatMap((id) => pieceLabelLayers(id, zGroup, zCommune, labelPaint)),
      { id: 'pc-commune-label', type: 'symbol', source: 'pc', 'source-layer': 'commune_label', minzoom: 11,
        layout: { 'text-field': ['get', 'name'], 'text-font': FONT_BOLD, 'text-size': lw(11, 11, 15, 15), 'text-max-width': 8, 'text-padding': 4 },
        paint: { ...labelPaint, 'text-opacity': nameOpacity(true, PC_LABEL_STOPS) } },
    ],
  };
  return style;
}
