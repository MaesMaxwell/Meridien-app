// @ts-check
/**
 * poi-icons.js — icônes de catégorie des lieux, DESSINÉES LOCALEMENT sur un canvas (aucune image, aucune police, aucun réseau).
 *
 * Une icône = pastille crème cerclée (couleur du groupe de catégories) + pictogramme encre tracé au contexte 2D, dans un repère
 * centré de ±14 unités. Les 15 catégories réelles de poi.json (dont `peak` et `refuge`, paquet Alpes) (museum, castle, attraction, culture, religion, monument,
 * viewpoint, park, square, memorial, forest, water, station) ont chacune un pictogramme distinct ; le repère « ? » (lieu non
 * découvert proche d'une trace) a le sien. La même fonction sert à la carte, à la légende et à la feuille d'un lieu.
 *
 * Aucune exception ne sort : en cas de problème de canvas, les fonctions renvoient null et l'appelant retombe sur « rien dessiné ».
 */

import { isSurimpression } from './skin.js';

/** Couleurs de la direction artistique « Carnet d'explorateur ». */
const INK = '#2a2118', CREAM = '#fbf5e4', VERMILION = '#b4452c', FOREST_ORIGINE = '#3f5b44', TEAL = '#3b6e7c', BROWN = '#675742', HINT = '#8a7a5a';
/** Cercle des lieux de nature. Nouvelle interface : pas de vert (réservé aux bois et aux pistes vertes). */
const FOREST = isSurimpression() ? '#6B4A75' : FOREST_ORIGINE;

/**
 * Catégories connues : libellé de légende (français, avec majuscule) et couleur du cercle.
 * L'ordre est celui de la légende. `?` n'est pas une catégorie de poi.json : c'est le repère de lieu non découvert.
 * @type {ReadonlyArray<{cat:string,label:string,ring:string}>}
 */
export const POI_CATS = Object.freeze([
  { cat: 'monument', label: 'Monument', ring: VERMILION },
  { cat: 'castle', label: 'Château', ring: VERMILION },
  { cat: 'museum', label: 'Musée', ring: VERMILION },
  { cat: 'attraction', label: 'Site touristique', ring: VERMILION },
  { cat: 'culture', label: 'Lieu culturel', ring: VERMILION },
  { cat: 'religion', label: 'Lieu de culte', ring: VERMILION },
  { cat: 'memorial', label: 'Mémorial', ring: VERMILION },
  { cat: 'square', label: 'Place', ring: BROWN },
  { cat: 'station', label: 'Gare', ring: BROWN },
  { cat: 'park', label: 'Parc', ring: FOREST },
  { cat: 'forest', label: 'Forêt', ring: FOREST },
  { cat: 'viewpoint', label: 'Point de vue', ring: FOREST },
  { cat: 'water', label: "Plan d'eau", ring: TEAL },
  // Montagne (paquet Alpes).
  { cat: 'peak', label: 'Sommet', ring: FOREST },
  { cat: 'refuge', label: 'Refuge', ring: BROWN },
]);

/** Identifiant de l'icône du repère « lieu à découvrir ». */
export const HINT_CAT = '?';
/** Libellé de légende du repère « ? ». */
export const HINT_LABEL = 'Lieu à découvrir';

const BY_CAT = new Map(POI_CATS.map((c) => [c.cat, c]));

/**
 * Libellé de catégorie (légende) ; catégorie inconnue -> « Lieu ».
 * @param {string} cat
 * @returns {string}
 */
export function poiCatLabel(cat) { return BY_CAT.get(cat)?.label ?? 'Lieu'; }

/**
 * Pictogrammes : chaque fonction trace dans le repère centré (±14), couleur d'encre déjà choisie par l'appelant.
 * `cut` = couleur de découpe (crème) pour les détails clairs (portes, fenêtres).
 * @type {Record<string, (g:CanvasRenderingContext2D, cut:string)=>void>}
 */
const GLYPHS = {
  // Obélisque sur socle.
  monument(g) {
    g.beginPath(); g.moveTo(0, -14); g.lineTo(4.5, -8); g.lineTo(3.2, 8); g.lineTo(-3.2, 8); g.lineTo(-4.5, -8); g.closePath(); g.fill();
    g.fillRect(-7, 8, 14, 4);
  },
  // Tour crénelée avec porte.
  castle(g, cut) {
    g.beginPath();
    g.moveTo(-10, 12); g.lineTo(-10, -10); g.lineTo(-6, -10); g.lineTo(-6, -6); g.lineTo(-2, -6); g.lineTo(-2, -10);
    g.lineTo(2, -10); g.lineTo(2, -6); g.lineTo(6, -6); g.lineTo(6, -10); g.lineTo(10, -10); g.lineTo(10, 12); g.closePath(); g.fill();
    g.fillStyle = cut; g.beginPath(); g.moveTo(-3, 12); g.lineTo(-3, 4); g.arc(0, 4, 3, Math.PI, 0); g.lineTo(3, 12); g.closePath(); g.fill();
  },
  // Fronton, trois colonnes, socle.
  museum(g) {
    g.beginPath(); g.moveTo(-12, -5); g.lineTo(0, -13); g.lineTo(12, -5); g.closePath(); g.fill();
    g.fillRect(-9, -3, 3.4, 12); g.fillRect(-1.7, -3, 3.4, 12); g.fillRect(5.6, -3, 3.4, 12);
    g.fillRect(-12, 10, 24, 3);
  },
  // Fanion sur mât.
  attraction(g) {
    g.fillRect(-8, -13, 2.6, 26);
    g.beginPath(); g.moveTo(-5.4, -13); g.lineTo(11, -7); g.lineTo(-5.4, -1); g.closePath(); g.fill();
  },
  // Livre ouvert.
  culture(g, cut) {
    g.beginPath(); g.moveTo(-13, -7); g.lineTo(0, -4); g.lineTo(13, -7); g.lineTo(13, 8); g.lineTo(0, 11); g.lineTo(-13, 8); g.closePath(); g.fill();
    g.strokeStyle = cut; g.lineWidth = 1.8; g.beginPath(); g.moveTo(0, -4); g.lineTo(0, 11); g.stroke();
  },
  // Croix latine.
  religion(g) {
    g.fillRect(-2.6, -13, 5.2, 26); g.fillRect(-8, -7, 16, 5);
  },
  // Flamme du souvenir sur socle.
  memorial(g) {
    g.beginPath(); g.moveTo(0, -13); g.bezierCurveTo(9, -3, 9, 3, 0, 8); g.bezierCurveTo(-9, 3, -9, -3, 0, -13); g.closePath(); g.fill();
    g.fillRect(-6, 9, 12, 3.5);
  },
  // Place : carré cerné et fontaine centrale.
  square(g) {
    g.lineWidth = 3; g.strokeRect(-9.5, -9.5, 19, 19);
    g.beginPath(); g.arc(0, 0, 3.6, 0, Math.PI * 2); g.fill();
  },
  // Façade de train : caisse, vitre, phares, rails.
  station(g, cut) {
    g.beginPath(); g.moveTo(-8, 8); g.lineTo(-8, -7); g.quadraticCurveTo(-8, -12, -3, -12); g.lineTo(3, -12); g.quadraticCurveTo(8, -12, 8, -7); g.lineTo(8, 8); g.closePath(); g.fill();
    g.fillStyle = cut; g.fillRect(-5, -8, 10, 7); g.beginPath(); g.arc(-4, 4, 1.6, 0, Math.PI * 2); g.arc(4, 4, 1.6, 0, Math.PI * 2); g.fill();
    g.strokeStyle = INK; g.lineWidth = 2.2; g.beginPath(); g.moveTo(-6, 13); g.lineTo(-4, 8); g.moveTo(6, 13); g.lineTo(4, 8); g.stroke();
  },
  // Arbre feuillu.
  park(g) {
    g.beginPath(); g.arc(0, -4, 9, 0, Math.PI * 2); g.fill(); g.fillRect(-1.7, 3, 3.4, 10);
  },
  // Deux sapins superposés.
  forest(g) {
    g.beginPath(); g.moveTo(0, -13); g.lineTo(8, -1); g.lineTo(-8, -1); g.closePath(); g.fill();
    g.beginPath(); g.moveTo(0, -6); g.lineTo(11, 8); g.lineTo(-11, 8); g.closePath(); g.fill();
    g.fillRect(-1.6, 8, 3.2, 5);
  },
  // Œil.
  viewpoint(g, cut) {
    g.beginPath(); g.moveTo(-13, 0); g.quadraticCurveTo(0, -14, 13, 0); g.quadraticCurveTo(0, 14, -13, 0); g.closePath(); g.fill();
    g.fillStyle = cut; g.beginPath(); g.arc(0, 0, 5.2, 0, Math.PI * 2); g.fill();
    g.fillStyle = INK; g.beginPath(); g.arc(0, 0, 3, 0, Math.PI * 2); g.fill();
  },
  // Goutte d'eau.
  water(g) {
    g.beginPath(); g.moveTo(0, -13); g.bezierCurveTo(4, -6, 10, -1, 10, 5); g.arc(0, 5, 10, 0, Math.PI, false); g.bezierCurveTo(-10, -1, -4, -6, 0, -13); g.closePath(); g.fill();
  },
  // Sommet : deux pics, le grand coiffé de neige (découpe claire).
  peak(g, cut) {
    g.beginPath(); g.moveTo(-13, 11); g.lineTo(-3, -11); g.lineTo(3, -3); g.lineTo(6, -8); g.lineTo(14, 11); g.closePath(); g.fill();
    g.fillStyle = cut; g.beginPath(); g.moveTo(-3, -11); g.lineTo(-7.2, -2); g.lineTo(-4.5, -3.6); g.lineTo(-3, -0.5); g.lineTo(-1.4, -3.6); g.lineTo(1, -3.2); g.closePath(); g.fill();
  },
  // Refuge : chalet à toit pentu, porte claire.
  refuge(g, cut) {
    g.beginPath(); g.moveTo(-13, 1); g.lineTo(0, -12); g.lineTo(13, 1); g.lineTo(10, 1); g.lineTo(10, 11); g.lineTo(-10, 11); g.lineTo(-10, 1); g.closePath(); g.fill();
    g.fillStyle = cut; g.fillRect(-3, 3, 6, 8); g.fillRect(-8, 3, 3, 3);
  },
  // Point d'interrogation (tracé, sans caractère de police).
  '?'(g) {
    g.lineWidth = 4; g.lineCap = 'round'; g.lineJoin = 'round';
    g.beginPath(); g.arc(0, -5, 6.2, Math.PI * 1.1, Math.PI * 2.55); g.lineTo(0, 3.6); g.stroke();
    g.beginPath(); g.arc(0, 10, 2.3, 0, Math.PI * 2); g.fill();
  },
};

/**
 * Dessine l'icône d'une catégorie dans un contexte 2D, centrée en (cx, cy) sur un carré de côté `size` (px du contexte).
 * Catégorie inconnue : pastille neutre sans pictogramme (le lieu reste cliquable). Ne lève jamais.
 * @param {CanvasRenderingContext2D} g
 * @param {string} cat catégorie de poi.json, ou HINT_CAT
 * @param {number} cx @param {number} cy @param {number} size
 * @returns {boolean} true si dessiné
 */
export function drawPoiIcon(g, cat, cx, cy, size) {
  try {
    const hint = cat === HINT_CAT;
    const ring = hint ? HINT : (BY_CAT.get(cat)?.ring ?? BROWN);
    const R = size / 2;
    g.save();
    g.translate(cx, cy);
    // Pastille : crème, cercle de groupe (en tirets pour le repère « ? »).
    g.beginPath(); g.arc(0, 0, R - 0.5, 0, Math.PI * 2); g.fillStyle = CREAM; g.fill();
    g.lineWidth = Math.max(1.5, size * 0.07); g.strokeStyle = ring;
    if (hint && typeof g.setLineDash === 'function') g.setLineDash([size * 0.12, size * 0.1]);
    g.stroke();
    if (hint && typeof g.setLineDash === 'function') g.setLineDash([]);
    // Pictogramme : repère ±14 mis à l'échelle (marge de la pastille comprise).
    const k = (R * 0.62) / 14;
    g.scale(k, k);
    g.fillStyle = INK; g.strokeStyle = INK;
    const draw = GLYPHS[hint ? '?' : cat];
    if (draw) draw(g, CREAM);
    g.restore();
    return true;
  } catch (e) {
    console.error('poi-icons | dessin impossible | cat=%s', cat, e);
    return false;
  }
}

/**
 * Crée un canvas contenant l'icône (pour `map.addImage`, la légende, la feuille d'un lieu). null si le canvas est indisponible.
 * @param {string} cat @param {number} px côté en pixels réels
 * @returns {HTMLCanvasElement|null}
 */
export function makePoiCanvas(cat, px) {
  try {
    const c = document.createElement('canvas');
    c.width = px; c.height = px;
    const g = c.getContext('2d');
    if (!g) return null;
    return drawPoiIcon(g, cat, px / 2, px / 2, px) ? c : null;
  } catch (e) {
    console.error('poi-icons | canvas impossible | cat=%s', cat, e);
    return null;
  }
}
