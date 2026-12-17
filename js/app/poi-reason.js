// @ts-check
/**
 * poi-reason.js — UNE ligne qui dit pourquoi un lieu est un lieu (récompense « lieu découvert » du direct).
 *
 * Pure (aucun DOM, aucune base, aucun réseau). Contrat : ne lève jamais, renvoie toujours une chaîne non vide.
 *
 * Limite assumée : poi.json (IDF) et le paquet Alpes ne contiennent que {id, name, cat, zone, pts}. Aucun tag OpenStreetMap n'est conservé.
 * La phrase vient donc de la CATÉGORIE seule, telle que définie à la construction (tools/tiles/process-inter-alpes.lua : historic=*,
 * tourism=*, amenity=*...). Elle dit ce que la catégorie regroupe, JAMAIS plus (pas de « classé » ni de « monument historique » : rien
 * dans les données ne le prouve). Pour une vraie raison par lieu (sous-type, classement, wikidata), il faudrait que build-poi / build-pack
 * écrivent les tags utiles dans poi.json (voir le journal).
 */

/** Phrase par catégorie (clé = `cat` de poi.json). Libellés français, formulés comme ce que la catégorie regroupe réellement. */
export const POI_REASONS = Object.freeze({
  monument: 'Monument, site archéologique ou ruines',
  castle: 'Château, fort, palais ou manoir',
  museum: 'Musée',
  attraction: 'Site touristique référencé',
  culture: 'Théâtre, centre d\'art ou bibliothèque',
  religion: 'Lieu de culte notable',
  memorial: 'Mémorial',
  square: 'Place',
  station: 'Gare',
  park: 'Parc',
  forest: 'Grande forêt, bois ou réserve naturelle',
  viewpoint: 'Point de vue',
  water: 'Plan d\'eau',
  peak: 'Sommet',
  refuge: 'Refuge ou cabane de montagne',
});

/** Phrase de repli (catégorie absente ou inconnue). */
const FALLBACK = 'Lieu référencé sur OpenStreetMap';

/**
 * Phrase décrivant la catégorie d'un lieu.
 * @param {unknown} cat valeur `cat` d'un lieu de poi.json
 * @returns {string} jamais vide
 */
export function poiReason(cat) {
  try {
    // Object.hasOwn : « constructor », « toString »... ne doivent jamais renvoyer une fonction du prototype.
    if (typeof cat === 'string' && Object.hasOwn(POI_REASONS, cat)) return /** @type {Record<string,string>} */ (POI_REASONS)[cat];
  } catch (e) { console.error('poi-reason | catégorie illisible', e); }
  return FALLBACK;
}
