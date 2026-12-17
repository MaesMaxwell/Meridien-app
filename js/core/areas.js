// @ts-check
/**
 * areas.js — hiérarchie des zones région > département > intercommunalité (groupe) > commune
 * (docs/SPEC_EVOLUTIONS_POC2.md §A ; données produites par tools/build-areas.mjs). Cœur pur : ni DOM, ni réseau, ni fichier.
 *
 * FORMAT areas.json : [{id, level:0|1|2, kind:'region'|'dept'|'epci', code, name, parent:string|null, centroid:[lat,lon],
 *   bbox:[minLon,minLat,maxLon,maxLat], children:string[], leafCount, accessible, poiTotal, masterable}].
 *   Ids : région `R11`, département `D91`, groupe `G91-<siren>`, commune FEUILLE `C<code INSEE>` (une feuille n'est pas une
 *   entrée de areas.json : ses données sont dans zones.json). Une commune peut être enfant direct d'un département
 *   (Paris, Petite Couronne, communes hors groupe) : la liste d'un nœud mélange donc groupes et communes.
 * zones.json : chaque zone porte `parent` (id d'un département ou d'un groupe) et `level: 3`.
 *
 * Agrégats d'un nœud N sur ses communes feuilles F(N) : JAMAIS une moyenne de pourcentages.
 *   pct(N) = Σ explorées / Σ accessibles (null si Σ accessibles = 0) ; lieux = Σ found / Σ total ;
 *   maîtrise X / Y avec la règle de mastery.js (état 'none' hors dénominateur) ; nœud doré ⇔ Y >= 1 et X = Y.
 * La commune reste l'unité d'XP et de maîtrise : rien ici ne produit de bonus de groupe.
 *
 * Toutes les fonctions renvoient {ok, error, data} et ne lèvent jamais.
 */

import { haversineM } from './geo.js';

/**
 * @typedef {{id:string, level:number, kind:'region'|'dept'|'epci', code:string, name:string, parent:string|null,
 *   centroid:[number,number], bbox:[number,number,number,number], children:string[], leafCount:number,
 *   accessible:number, poiTotal:number, masterable:number}} AreaNode
 * @typedef {{id:string, kind:'region'|'dept'|'epci'|'commune', level:number, zone:number|null, name:string}} AreaChild
 *   (zone = indice dans zones.json pour une commune, null pour un nœud)
 * @typedef {{nodes:Map<string,AreaNode>, roots:string[], zoneCount:number, parentOfZone:(string|null)[], leafIdOfZone:(string|null)[],
 *   zoneOfLeaf:Map<string,number>, zones:import('./zones.js').Zone[]}} AreaTree
 * @typedef {{id:string, explored:number, accessible:number, pct:number|null, poiFound:number, poiTotal:number,
 *   mastered:number, masterable:number, golden:boolean}} AreaAgg
 */

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/** Au plus ce nombre de problèmes est détaillé dans le message d'erreur (le reste est résumé). */
const MAX_PROBLEMS = 12;

/** @param {string[]} p */
function problemsError(p) {
  return p.slice(0, MAX_PROBLEMS).join(' ; ') + (p.length > MAX_PROBLEMS ? ` ; … (+${p.length - MAX_PROBLEMS})` : '');
}

/**
 * Contrôle la cohérence de l'arbre : ids uniques, parents existants, pas de cycle, niveaux cohérents, enfants cohérents avec
 * les parents, chaque zone rattachée exactement une fois (parent existant, présente dans `children` de ce parent),
 * `leafCount` égal au nombre de feuilles réellement descendantes.
 * @param {unknown} areas contenu de areas.json
 * @param {import('./zones.js').Zone[]} zones contenu de zones.json (avec `parent`)
 * @returns {{ok:true,error:null,data:{nodes:number,leaves:number}}|{ok:false,error:string,data:null}}
 */
export function validateTree(areas, zones) {
  try {
    if (!Array.isArray(areas) || !Array.isArray(zones)) return fail('validateTree: areas et zones doivent être des tableaux');
    /** @type {string[]} */
    const p = [];
    /** @type {Map<string,any>} */
    const nodes = new Map();
    for (const a of areas) {
      if (!a || typeof a.id !== 'string' || !Array.isArray(a.children)) { p.push('nœud mal formé'); continue; }
      if (nodes.has(a.id)) p.push(`id en double : ${a.id}`);
      nodes.set(a.id, a);
    }
    if (p.length) return fail(problemsError(p));
    // Feuilles : id C<code>, une par zone, parent = nœud existant.
    /** @type {Map<string,string>} id de feuille -> parent */
    const leafParent = new Map();
    for (let i = 0; i < zones.length; i++) {
      const z = /** @type {any} */ (zones[i]);
      if (!z || z.i !== i) { p.push(`zones[${i}] : indice i incohérent`); continue; }
      // Zone fantôme (R4a) : numéro d'un morceau non installé ; ni feuille, ni parent, hors hiérarchie.
      if (z.absent === true) continue;
      const lid = 'C' + z.code;
      if (typeof z.code !== 'string' || leafParent.has(lid)) { p.push(`feuille en double ou sans code : ${lid}`); continue; }
      if (typeof z.parent !== 'string' || !nodes.has(z.parent)) { p.push(`zone ${z.code} : parent inconnu ${JSON.stringify(z.parent)}`); continue; }
      if (z.level !== 3) p.push(`zone ${z.code} : level 3 attendu`);
      leafParent.set(lid, z.parent);
    }
    /** @type {Map<string,number>} nb de feuilles descendantes par nœud */
    const leafCount = new Map();
    for (const [id, a] of nodes) {
      if (a.parent !== null && !nodes.has(a.parent)) p.push(`${id} : parent inconnu ${a.parent}`);
      if (a.parent === null && a.level !== 0) p.push(`${id} : racine de niveau ${a.level} (0 attendu)`);
      if (a.parent !== null && nodes.has(a.parent) && !(a.level > nodes.get(a.parent).level)) p.push(`${id} : niveau non supérieur à celui de son parent`);
      // Cycle : on remonte au plus nodes.size fois.
      let cur = a, k = 0;
      while (cur && cur.parent !== null && k++ <= nodes.size) cur = nodes.get(cur.parent);
      if (k > nodes.size) p.push(`cycle détecté depuis ${id}`);
      for (const c of a.children) {
        if (c[0] === 'C') { if (leafParent.get(c) !== id) p.push(`${id} : enfant ${c} n'a pas ce parent`); }
        else if (!nodes.has(c) || nodes.get(c).parent !== id) p.push(`${id} : enfant ${c} inconnu ou de parent différent`);
      }
    }
    if (p.length) return fail(problemsError(p));
    // Chaque feuille est listée par son parent ; chaque nœud (hors racine) par son parent ; leafCount exact.
    for (const [lid, par] of leafParent) if (!nodes.get(par).children.includes(lid)) p.push(`${par} ne liste pas sa feuille ${lid}`);
    for (const [id, a] of nodes) if (a.parent !== null && !nodes.get(a.parent).children.includes(id)) p.push(`${a.parent} ne liste pas ${id}`);
    for (const par of leafParent.values()) { for (let n = par; n; n = nodes.get(n).parent) leafCount.set(n, (leafCount.get(n) ?? 0) + 1); }
    for (const [id, a] of nodes) {
      if ((leafCount.get(id) ?? 0) === 0) p.push(`${id} : aucune feuille`);
      else if (a.leafCount !== leafCount.get(id)) p.push(`${id} : leafCount ${a.leafCount} != ${leafCount.get(id)}`);
    }
    if (p.length) return fail(problemsError(p));
    return { ok: true, error: null, data: { nodes: nodes.size, leaves: leafParent.size } };
  } catch (e) {
    return fail('validateTree: ' + msg(e));
  }
}

/**
 * Valide puis indexe la hiérarchie.
 * @param {unknown} areas contenu de areas.json
 * @param {import('./zones.js').Zone[]} zones contenu de zones.json (avec `parent`)
 * @returns {{ok:true,error:null,data:AreaTree}|{ok:false,error:string,data:null}}
 */
export function loadAreas(areas, zones) {
  try {
    const v = validateTree(areas, zones);
    if (!v.ok) return v;
    const list = /** @type {AreaNode[]} */ (areas);
    /** @type {Map<string,AreaNode>} */
    const nodes = new Map(list.map((a) => [a.id, a]));
    /** @type {Map<string,number>} */
    const zoneOfLeaf = new Map();
    const parentOfZone = new Array(zones.length), leafIdOfZone = new Array(zones.length);
    for (let i = 0; i < zones.length; i++) {
      const z = /** @type {any} */ (zones[i]);
      // Zone fantôme : parent et feuille `null` (les tableaux gardent la longueur zones.length), absente de zoneOfLeaf.
      if (z.absent === true) { parentOfZone[i] = null; leafIdOfZone[i] = null; continue; }
      parentOfZone[i] = z.parent; leafIdOfZone[i] = 'C' + z.code;
      zoneOfLeaf.set('C' + z.code, i);
    }
    return { ok: true, error: null, data: { nodes, roots: list.filter((a) => a.parent === null).map((a) => a.id), zoneCount: zones.length, parentOfZone, leafIdOfZone, zoneOfLeaf, zones } };
  } catch (e) {
    return fail('loadAreas: ' + msg(e));
  }
}

/**
 * Enfants d'un nœud, dans l'ordre de areas.json (groupes puis communes directes, chacun par nom).
 * @param {AreaTree} tree
 * @param {string|null} id id du nœud, ou null pour les racines
 * @returns {{ok:true,error:null,data:AreaChild[]}|{ok:false,error:string,data:null}}
 */
export function childrenOf(tree, id) {
  try {
    /** @param {string} cid @returns {AreaChild|null} */
    const ref = (cid) => {
      if (cid[0] === 'C') {
        const zi = tree.zoneOfLeaf.get(cid);
        if (zi === undefined) return null;
        return { id: cid, kind: 'commune', level: 3, zone: zi, name: tree.zones[zi].name };
      }
      const n = tree.nodes.get(cid);
      return n ? { id: cid, kind: n.kind, level: n.level, zone: null, name: n.name } : null;
    };
    const ids = id === null ? tree.roots : tree.nodes.get(id)?.children;
    if (!ids) return fail(`childrenOf: nœud inconnu ${JSON.stringify(id)}`);
    /** @type {AreaChild[]} */
    const out = [];
    for (const cid of ids) { const r = ref(cid); if (!r) return fail(`childrenOf: enfant inconnu ${cid}`); out.push(r); }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('childrenOf: ' + msg(e));
  }
}

/**
 * Un département « transparent » est l'unique enfant d'une région (DOM : R01 > D971). Il n'apporte aucun niveau de navigation :
 * l'écran Zones le saute (fil d'Ariane et descente). Les régions à plusieurs départements ne sont jamais concernées.
 * @param {AreaTree} tree
 * @param {string} id id de nœud
 * @returns {boolean} faux pour un id inconnu (jamais d'exception)
 */
export function isSoleDept(tree, id) {
  try {
    const n = tree.nodes.get(id);
    if (!n || n.kind !== 'dept' || !n.parent) return false;
    const p = tree.nodes.get(n.parent);
    return !!p && p.kind === 'region' && p.children.length === 1 && p.children[0] === id;
  } catch (e) {
    console.error('areas | isSoleDept | id=%s', id, e);
    return false;
  }
}

/**
 * Nœud sur lequel on ATTERRIT en touchant `id` : le département unique d'une région à un seul département (R01 -> D971, on arrive
 * directement aux groupes), sinon `id` lui-même. Un id inconnu est rendu tel quel.
 * @param {AreaTree} tree
 * @param {string} id
 * @returns {string}
 */
export function landingNode(tree, id) {
  try {
    const n = tree.nodes.get(id);
    if (n && n.kind === 'region' && n.children.length === 1 && isSoleDept(tree, n.children[0])) return n.children[0];
    return id;
  } catch (e) {
    console.error('areas | landingNode | id=%s', id, e);
    return id;
  }
}

/**
 * La région est-elle d'outre-mer ? Codes régionaux INSEE 01 à 06 (Guadeloupe, Martinique, Guyane, La Réunion, Mayotte) ; la métropole
 * commence à 11. Sert seulement à séparer visuellement les deux listes (aucun effet sur les agrégats).
 * @param {{kind?:string, code?:string}|null|undefined} node
 * @returns {boolean}
 */
export function isOverseasRegion(node) {
  return !!node && node.kind === 'region' && /^0[1-6]$/.test(String(node.code));
}

/**
 * Nœud affiché pour une commune quand on regarde le niveau `level` (0 région, 1 département, 2 groupe, 3 commune) :
 * l'ancêtre de ce niveau s'il existe ; sinon la commune elle-même (commune sans groupe, vue « groupes » : elle s'affiche
 * telle quelle, avec son propre pourcentage). Sert à poser le feature-state de la carte.
 * @param {AreaTree} tree
 * @param {number} zone indice de zone (zones.json)
 * @param {number} level 0..3
 * @returns {{ok:true,error:null,data:string}|{ok:false,error:string,data:null}} id du nœud (ou `C<code>`)
 */
export function ancestorAt(tree, zone, level) {
  try {
    if (!Number.isInteger(zone) || zone < 0 || zone >= tree.zoneCount) return fail(`ancestorAt: zone invalide ${zone}`);
    if (!Number.isInteger(level) || level < 0 || level > 3) return fail(`ancestorAt: niveau invalide ${level}`);
    if (tree.leafIdOfZone[zone] === null) return fail(`ancestorAt: zone ${zone} absente (morceau non installé)`);
    if (level === 3) return { ok: true, error: null, data: tree.leafIdOfZone[zone] };
    for (let id = /** @type {string|null} */ (tree.parentOfZone[zone]); id; id = tree.nodes.get(id)?.parent ?? null) {
      const n = tree.nodes.get(id);
      if (!n) return fail(`ancestorAt: nœud inconnu ${id}`);
      if (n.level === level) return { ok: true, error: null, data: id };
      if (n.level < level) break; // niveau sauté (commune directement sous un département) : la commune s'affiche seule
    }
    return { ok: true, error: null, data: tree.leafIdOfZone[zone] };
  } catch (e) {
    return fail('ancestorAt: ' + msg(e));
  }
}

/**
 * Agrégats de TOUS les nœuds et de toutes les feuilles, en un seul passage sur les communes (somme des numérateurs et des
 * dénominateurs ; jamais de moyenne de pourcentages).
 * @param {AreaTree} tree
 * @param {import('./zones.js').ZoneStat[]} stats une entrée par zone, indexée par indice de zone (computeStats)
 * @param {import('./mastery.js').MasteryEntry[]|null} [states] états de maîtrise par zone (masteryState) ; null => lieux et maîtrise à 0
 * @returns {{ok:true,error:null,data:Map<string,AreaAgg>}|{ok:false,error:string,data:null}} clé : id de nœud ou de feuille
 */
export function aggregate(tree, stats, states = null) {
  try {
    const n = tree.zoneCount;
    if (!Array.isArray(stats) || stats.length !== n) return fail(`aggregate: ${Array.isArray(stats) ? stats.length : 'pas de'} stats pour ${n} zones`);
    if (states !== null && (!Array.isArray(states) || states.length !== n)) return fail('aggregate: états de maîtrise absents ou de longueur différente');
    /** @type {Map<string,AreaAgg>} */
    const out = new Map();
    const get = (/** @type {string} */ id) => {
      let a = out.get(id);
      if (!a) { a = { id, explored: 0, accessible: 0, pct: null, poiFound: 0, poiTotal: 0, mastered: 0, masterable: 0, golden: false }; out.set(id, a); }
      return a;
    };
    for (let i = 0; i < n; i++) {
      const s = stats[i];
      if (!s || s.zone !== i || !Number.isFinite(s.explored) || !Number.isFinite(s.accessible)) return fail(`aggregate: stat invalide pour la zone ${i}`);
      const m = states ? states[i] : null;
      if (states && (!m || m.zone !== i)) return fail(`aggregate: état de maîtrise invalide pour la zone ${i}`);
      if (tree.leafIdOfZone[i] === null) continue; // zone fantôme : hors hiérarchie, ne compte dans aucun nœud
      const chain = [tree.leafIdOfZone[i]];
      for (let id = /** @type {string|null} */ (tree.parentOfZone[i]); id; id = tree.nodes.get(id)?.parent ?? null) chain.push(id);
      for (const id of chain) {
        const a = get(id);
        a.explored += s.explored; a.accessible += s.accessible;
        if (m) {
          a.poiFound += m.found; a.poiTotal += m.total;
          if (m.state !== 'none') a.masterable++;
          if (m.state === 'mastered') a.mastered++;
        }
      }
    }
    for (const a of out.values()) {
      a.pct = a.accessible > 0 ? a.explored / a.accessible : null;
      a.golden = a.masterable >= 1 && a.mastered === a.masterable;
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('aggregate: ' + msg(e));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Tris et « près de moi » sur une liste d'enfants (étape A4). Même esprit que sortStats / rankNear de zones.js (inchangés).

/** Noms comparés en français, sans casse ni accents, numériquement (« Paris 2e » avant « Paris 10e »). */
const NAME_COLLATOR = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });

/**
 * Trie une liste d'enfants (celle de childrenOf) selon leurs agrégats. Ordre total et stable : à égalité, le nom (tri naturel)
 * puis l'id. Les nœuds sans pourcentage (aucune cellule accessible) passent TOUJOURS après les autres pour les tris par %.
 *  - 'pctAsc' / 'pctDesc' : pourcentage exploré ;
 *  - 'remainingDesc'      : cellules restantes à découvrir (accessibles - explorées), les plus nombreuses d'abord ;
 *  - 'poiRemainingAsc'    : lieux restants (total - trouvés) croissants, comme sortByPoiRemaining : d'abord ceux qui ont des
 *                           lieux à découvrir (1 restant, puis 2…), puis ceux dont tous les lieux sont trouvés, puis ceux sans lieu ;
 *  - 'name'               : nom, tri naturel.
 * @param {AreaChild[]} children
 * @param {Map<string,AreaAgg>} agg résultat de aggregate
 * @param {'pctAsc'|'pctDesc'|'remainingDesc'|'poiRemainingAsc'|'name'} by
 * @returns {{ok:true,error:null,data:AreaChild[]}|{ok:false,error:string,data:null}} nouveau tableau
 */
export function sortNodes(children, agg, by) {
  try {
    if (!Array.isArray(children) || !(agg instanceof Map)) return fail('sortNodes: liste et agrégats attendus');
    for (const c of children) if (!agg.has(c.id)) return fail(`sortNodes: pas d'agrégat pour ${c.id}`);
    /** @param {AreaChild} a @param {AreaChild} b */
    const tie = (a, b) => NAME_COLLATOR.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const A = (/** @type {AreaChild} */ c) => /** @type {AreaAgg} */ (agg.get(c.id));
    /** @type {(a:AreaChild,b:AreaChild)=>number} */
    let cmp;
    switch (by) {
      case 'pctAsc': cmp = (a, b) => nullLast(A(a).pct, A(b).pct, 1) || tie(a, b); break;
      case 'pctDesc': cmp = (a, b) => nullLast(A(a).pct, A(b).pct, -1) || tie(a, b); break;
      case 'remainingDesc': cmp = (a, b) => (A(b).accessible - A(b).explored) - (A(a).accessible - A(a).explored) || tie(a, b); break;
      case 'poiRemainingAsc': {
        // rang : 0 = lieux à découvrir, 1 = tous trouvés, 2 = aucun lieu répertorié
        const rank = (/** @type {AreaAgg} */ x) => (x.poiTotal === 0 ? 2 : x.poiFound < x.poiTotal ? 0 : 1);
        cmp = (a, b) => rank(A(a)) - rank(A(b)) || (A(a).poiTotal - A(a).poiFound) - (A(b).poiTotal - A(b).poiFound) || tie(a, b);
        break;
      }
      case 'name': cmp = tie; break;
      default: return fail(`sortNodes: tri inconnu ${JSON.stringify(by)}`);
    }
    return { ok: true, error: null, data: children.slice().sort(cmp) };
  } catch (e) {
    return fail('sortNodes: ' + msg(e));
  }
}

/**
 * Compare deux pourcentages (dir = 1 croissant, -1 décroissant) en rejetant les valeurs nulles en fin de liste.
 * @param {number|null} a @param {number|null} b @param {1|-1} dir
 */
function nullLast(a, b, dir) {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return (a - b) * dir;
}

/**
 * Distance (km) d'un point à une boîte englobante [minLon,minLat,maxLon,maxLat] (0 si dedans) : haversine vers le point de
 * la boîte le plus proche, comme zones.js.
 * @param {[number,number,number,number]} bbox @param {number} lat @param {number} lon
 */
function distToBboxKm(bbox, lat, lon) {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const cl = Math.min(Math.max(lat, minLat), maxLat), co = Math.min(Math.max(lon, minLon), maxLon);
  return haversineM(lat, lon, cl, co) / 1000;
}

/**
 * « Près de moi » pour une liste d'enfants : ceux dont la boîte englobante est à moins de `nearKm` du point, triés par cellules
 * restantes décroissantes (accessibles - explorées), puis par nom.
 * @param {AreaTree} tree
 * @param {AreaChild[]} children
 * @param {Map<string,AreaAgg>} agg
 * @param {number} lat
 * @param {number} lon
 * @param {{zones:{nearKm:number}}} cfg
 * @returns {{ok:true,error:null,data:{id:string,name:string,kind:string,distKm:number,remaining:number,pct:number|null}[]}|{ok:false,error:string,data:null}}
 */
export function rankNearNodes(tree, children, agg, lat, lon, cfg) {
  try {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return fail('rankNearNodes: position invalide');
    if (!Array.isArray(children) || !(agg instanceof Map)) return fail('rankNearNodes: liste et agrégats attendus');
    const nearKm = cfg?.zones?.nearKm;
    if (!Number.isFinite(nearKm)) return fail('rankNearNodes: zones.nearKm invalide');
    const out = [];
    for (const c of children) {
      const a = agg.get(c.id);
      const bbox = c.zone !== null ? tree.zones[c.zone]?.bbox : tree.nodes.get(c.id)?.bbox;
      if (!a || !bbox) return fail(`rankNearNodes: données manquantes pour ${c.id}`);
      const d = distToBboxKm(bbox, lat, lon);
      if (d <= nearKm) out.push({ id: c.id, name: c.name, kind: c.kind, distKm: d, remaining: a.accessible - a.explored, pct: a.pct });
    }
    out.sort((a, b) => b.remaining - a.remaining || NAME_COLLATOR.compare(a.name, b.name) || (a.id < b.id ? -1 : 1));
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('rankNearNodes: ' + msg(e));
  }
}
