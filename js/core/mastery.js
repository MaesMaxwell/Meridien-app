// @ts-check
/**
 * mastery.js — « ville maîtrisée » (docs/SPEC_NIVEAUX_MAITRISE.md §7). Cœur pur : ni DOM ni réseau.
 *
 * Règle : une zone est MAÎTRISÉE ⇔ elle a au moins `zones.masteryMinPoi` lieux répertoriés ET tous ses lieux sont
 * découverts (found == total ; règle de découverte de poi.js : plan exploré seul, centre du lieu `pts[0]` à <= `poiRadiusM` = 42 m).
 * États :
 *  - 'none'     : zone non maîtrisable (total < masteryMinPoi, donc aucun lieu ou trop peu) : jamais maîtrisée,
 *                 EXCLUE du dénominateur « Y » des compteurs ;
 *  - 'open'     : maîtrisable, il reste au moins un lieu à découvrir ;
 *  - 'mastered' : maîtrisable et tous les lieux sont découverts.
 * Commune OFFERTE par une récompense d'itinéraire : état 'mastered' marqué `offert` (même sans aucun lieu), `gagnee` disant si elle
 * l'est AUSSI par ses lieux. Ses comptes de lieux ne changent pas : ils restent à trouver. L'XP de maîtrise ne vient que du rejeu.
 * Distinct du pourcentage d'exploration (computeStats) : une zone peut être maîtrisée à 30 % explorée.
 *
 * Toutes les fonctions renvoient {ok, error, data} et ne lèvent jamais.
 */

/**
 * @typedef {{zone:number, total:number, found:number}} PoiCount   (sortie de poi.js countByZone)
 * @typedef {{zone:number, total:number, found:number, state:'none'|'open'|'mastered', absent?:true, offert?:true, gagnee?:boolean}} MasteryEntry
 *   (absent:true = zone fantôme R4a, numéro d'un morceau non installé : état 'none', ignorée par les listes et compteurs par département)
 */

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

const NAME_COLLATOR = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });

/**
 * Règle de maîtrise pour UNE zone, partagée avec le rejeu d'XP (progress.js) pour qu'il n'existe qu'une définition.
 * @param {number} total nombre de lieux répertoriés
 * @param {number} found nombre de lieux découverts
 * @param {number} minPoi zones.masteryMinPoi
 * @returns {boolean}
 */
export function isMastered(total, found, minPoi) {
  return total >= minPoi && total >= 1 && found === total;
}

/**
 * État de maîtrise de chaque zone.
 * @param {PoiCount[]} counts une entrée par zone (countByZone), indexée par indice de zone
 * @param {import('./zones.js').Zone[]} zones tableau indexé par indice de zone (sert à valider la correspondance)
 * @param {{zones:{masteryMinPoi:number}}} cfg
 * @param {Set<number>|null} [offertes] indices des communes offertes (absent : aucune, résultat habituel)
 * @returns {{ok:true,error:null,data:MasteryEntry[]}|{ok:false,error:string,data:null}}
 */
export function masteryState(counts, zones, cfg, offertes = null) {
  try {
    if (!Array.isArray(counts) || !Array.isArray(zones)) return fail('masteryState: counts et zones doivent être des tableaux');
    if (counts.length !== zones.length) return fail(`masteryState: ${counts.length} comptes pour ${zones.length} zones`);
    const minPoi = cfg?.zones?.masteryMinPoi;
    if (!Number.isInteger(minPoi) || minPoi < 1) return fail('masteryState: zones.masteryMinPoi doit être un entier >= 1');
    /** @type {MasteryEntry[]} */
    const out = [];
    for (let i = 0; i < counts.length; i++) {
      const c = counts[i];
      if (!c || c.zone !== i || !Number.isInteger(c.total) || !Number.isInteger(c.found) || c.total < 0 || c.found < 0 || c.found > c.total) {
        return fail(`masteryState: compte invalide pour la zone ${i}`);
      }
      // total >= minPoi >= 1 : une zone sans lieu n'est jamais maîtrisée (pas de « maîtrise à vide »).
      // Zone fantôme (R4a) : entrée neutre marquée absent, pour que les tableaux restent indexés par zone.
      const phantom = /** @type {any} */ (zones[i])?.absent === true;
      // Un fantôme n'est JAMAIS maîtrisé ni ouvert, même si ses compteurs étaient non nuls (donnée incohérente) : état neutre forcé.
      const state = phantom || c.total < minPoi ? 'none' : isMastered(c.total, c.found, minPoi) ? 'mastered' : 'open';
      if (!phantom && offertes && offertes.has(i)) out.push({ zone: i, total: c.total, found: c.found, state: 'mastered', offert: true, gagnee: state === 'mastered' });
      else out.push(phantom ? { zone: i, total: c.total, found: c.found, state, absent: true } : { zone: i, total: c.total, found: c.found, state });
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('masteryState: ' + msg(e));
  }
}

/**
 * Compteurs « maîtrisées X / Y » par département : Y = zones maîtrisables (état != 'none').
 * @param {MasteryEntry[]} states
 * @param {import('./zones.js').Zone[]} zones
 * @returns {{ok:true,error:null,data:{dept:string, mastered:number, masterable:number}[]}|{ok:false,error:string,data:null}}
 */
export function masteryByDept(states, zones) {
  try {
    if (!Array.isArray(states) || !Array.isArray(zones)) return fail('masteryByDept: tableaux attendus');
    /** @type {Map<string,{mastered:number,masterable:number}>} */
    const m = new Map();
    for (const s of states) {
      const z = zones[s.zone];
      if (!z || z.absent === true) continue; // fantôme : pas de département
      const a = m.get(z.dept) ?? { mastered: 0, masterable: 0 };
      if (s.state !== 'none') a.masterable++;
      if (s.state === 'mastered') a.mastered++;
      m.set(z.dept, a);
    }
    const data = [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([dept, a]) => ({ dept, ...a }));
    return { ok: true, error: null, data };
  } catch (e) {
    return fail('masteryByDept: ' + msg(e));
  }
}

/**
 * Compteur global « maîtrisées X / Y ».
 * @param {MasteryEntry[]} states
 * @returns {{ok:true,error:null,data:{mastered:number, masterable:number}}|{ok:false,error:string,data:null}}
 */
export function masterySummary(states) {
  try {
    if (!Array.isArray(states)) return fail('masterySummary: tableau attendu');
    let mastered = 0, masterable = 0;
    for (const s of states) { if (s.absent === true) continue; /* fantôme : jamais compté */ if (s.state !== 'none') masterable++; if (s.state === 'mastered') mastered++; }
    return { ok: true, error: null, data: { mastered, masterable } };
  } catch (e) {
    return fail('masterySummary: ' + msg(e));
  }
}

/**
 * Tri « lieux restants croissants » : d'abord les zones ouvertes, les plus proches de la maîtrise en tête (1 lieu
 * restant, puis 2…), puis les zones déjà maîtrisées, puis les zones non maîtrisables ; à égalité, par nom de zone.
 * @param {MasteryEntry[]} states
 * @param {import('./zones.js').Zone[]} zones
 * @returns {{ok:true,error:null,data:MasteryEntry[]}|{ok:false,error:string,data:null}} nouveau tableau
 */
export function sortByPoiRemaining(states, zones) {
  try {
    if (!Array.isArray(states) || !Array.isArray(zones)) return fail('sortByPoiRemaining: tableaux attendus');
    const rank = (/** @type {MasteryEntry} */ s) => (s.state === 'open' ? 0 : s.state === 'mastered' ? 1 : 2);
    const nm = (/** @type {MasteryEntry} */ s) => zones[s.zone]?.name ?? '';
    const data = states.filter((s) => zones[s.zone]?.absent !== true).sort((a, b) =>
      rank(a) - rank(b) || (a.total - a.found) - (b.total - b.found) || NAME_COLLATOR.compare(nm(a), nm(b)) || a.zone - b.zone);
    return { ok: true, error: null, data };
  } catch (e) {
    return fail('sortByPoiRemaining: ' + msg(e));
  }
}

/**
 * Filtre de la liste : 'all' (tout), 'mastered' (maîtrisées), 'almost' (maîtrisables avec exactement 1 lieu restant),
 * 'none' (zones non maîtrisables : sans lieu, ou avec moins de masteryMinPoi lieux).
 * @param {MasteryEntry[]} states
 * @param {'all'|'mastered'|'almost'|'none'} filter
 * @returns {{ok:true,error:null,data:MasteryEntry[]}|{ok:false,error:string,data:null}} nouveau tableau, ordre conservé
 */
export function filterMastery(states, filter) {
  try {
    if (!Array.isArray(states)) return fail('filterMastery: tableau attendu');
    let data;
    switch (filter) {
      case 'all': data = states.filter((s) => s.absent !== true); break;
      case 'mastered': data = states.filter((s) => s.state === 'mastered' && s.absent !== true); break;
      case 'almost': data = states.filter((s) => s.state === 'open' && s.absent !== true && s.total - s.found === 1); break;
      case 'none': data = states.filter((s) => s.state === 'none' && s.absent !== true); break;
      default: return fail(`filterMastery: filtre inconnu ${JSON.stringify(filter)}`);
    }
    return { ok: true, error: null, data };
  } catch (e) {
    return fail('filterMastery: ' + msg(e));
  }
}
