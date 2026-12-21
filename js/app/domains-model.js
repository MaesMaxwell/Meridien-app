// @ts-check
/**
 * domains-model.js — logique d'AFFICHAGE des domaines skiables, pure (aucun DOM, aucune base, aucun réseau) : libellés d'états, groupes
 * de difficulté, tri et filtre de la liste, regroupement des pistes d'un domaine pour la fiche (docs/SPEC_DOMAINE_SKI.md §6, étape D7).
 * Séparée de domains-view.js pour être testable en Node.
 *
 * Contrat : aucune fonction ne lève ; une entrée inattendue donne un résultat neutre (liste vide, libellé par défaut).
 */

/** @typedef {'inconnu'|'entame'|'habitue'|'maitrise'} DomainState */

/** Libellés d'état en toutes lettres (l'état n'est JAMAIS porté par la seule couleur : le mot est toujours affiché). */
export const STATE_LABELS = Object.freeze({ inconnu: 'Inconnu', entame: 'Entamé', habitue: 'Habitué', maitrise: 'Maîtrisé' });

/**
 * Libellé d'un état de domaine.
 * @param {string} state @returns {string}
 */
export function stateLabel(state) {
  // Object.hasOwn : une clé du prototype ('constructor', '__proto__', 'toString'...) ne doit jamais renvoyer une fonction.
  if (typeof state === 'string' && Object.hasOwn(STATE_LABELS, state)) return /** @type {Record<string,string>} */ (STATE_LABELS)[state];
  return STATE_LABELS.inconnu;
}

/**
 * Groupes de difficulté : couleur du code des stations (vert, bleu, rouge, noir) ET nom ET forme (le groupe est reconnaissable en niveaux
 * de gris). `diffs` = valeurs `diff` de domaines.json qui y tombent ; tout le reste (freeride, extrême, inconnu) va dans « Autres ».
 * @type {ReadonlyArray<{key:string, label:string, single:string, diffs:string[], color:string, shape:'circle'|'square'|'diamond'|'diamond2'|'dash'}>}
 */
export const DIFF_GROUPS = Object.freeze([
  { key: 'green', label: 'Pistes vertes', single: 'verte', diffs: ['novice'], color: '#4f8a4b', shape: 'circle' },
  { key: 'blue', label: 'Pistes bleues', single: 'bleue', diffs: ['easy'], color: '#3c78a8', shape: 'square' },
  { key: 'red', label: 'Pistes rouges', single: 'rouge', diffs: ['intermediate'], color: '#b4452c', shape: 'diamond' },
  { key: 'black', label: 'Pistes noires', single: 'noire', diffs: ['advanced', 'expert'], color: '#2a2118', shape: 'diamond2' },
  { key: 'other', label: 'Autres pistes (freeride, difficulté inconnue)', single: 'autre', diffs: [], color: '#8a7a5a', shape: 'dash' },
]);

/**
 * Groupe de difficulté d'une valeur `diff`.
 * @param {string} diff @returns {string} clé de groupe (`green`, `blue`, `red`, `black`, `other`)
 */
export function diffGroupOf(diff) {
  for (const g of DIFF_GROUPS) if (g.diffs.includes(diff)) return g.key;
  return 'other';
}

/** Ordre d'affichage des états pour le tri « état » (du plus avancé au moins avancé). */
const STATE_RANK = /** @type {Record<string,number>} */ ({ maitrise: 3, habitue: 2, entame: 1, inconnu: 0 });

/**
 * Remise en forme sans accent ni casse (recherche).
 * @param {string} s @returns {string}
 */
export function normText(s) { return String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); }

/**
 * Filtre de la liste.
 * @param {any[]} list résultats de replayDomains (`result.domains`)
 * @param {'all'|'entame'|'habitue'|'maitrise'|'inconnu'|'started'} filter `started` = tous sauf « inconnu »
 * @param {string} [q] recherche par nom
 * @returns {any[]}
 */
export function filterDomains(list, filter, q = '') {
  try {
    const n = normText(q.trim());
    return list.filter((d) => {
      if (filter === 'started' && d.state === 'inconnu') return false;
      if ((filter === 'entame' || filter === 'habitue' || filter === 'maitrise' || filter === 'inconnu') && d.state !== filter) return false;
      return !n || normText(d.name).includes(n);
    });
  } catch (e) { console.error('domains-model | filtre impossible', e); return []; }
}

/**
 * Tri de la liste. Les mini-domaines (moins de 3 éléments : pistes + remontées) vont toujours en fin de liste (spec §2.2). Egalité : nom.
 * @param {any[]} list
 * @param {'pctDesc'|'pctAsc'|'name'|'state'|'near'|'remainingDesc'} key
 * @param {{distKm?:(d:any)=>number}} [o] `distKm` : distance (km) d'un domaine au point de référence (tri « near »)
 * @returns {any[]} nouvelle liste (l'originale n'est pas modifiée)
 */
export function sortDomains(list, key, o = {}) {
  try {
    const mini = (/** @type {any} */ d) => (d.pistes.total + d.lifts.total < 3 ? 1 : 0);
    const byName = (/** @type {any} */ a, /** @type {any} */ b) => a.name.localeCompare(b.name, 'fr');
    const rest = (/** @type {any} */ d) => d.pistes.total + d.lifts.total - d.pistes.done - d.lifts.done;
    /** @type {(a:any,b:any)=>number} */
    let cmp;
    if (key === 'name') cmp = byName;
    else if (key === 'pctAsc') cmp = (a, b) => a.pct - b.pct || byName(a, b);
    else if (key === 'state') cmp = (a, b) => (STATE_RANK[b.state] ?? 0) - (STATE_RANK[a.state] ?? 0) || b.pct - a.pct || byName(a, b);
    else if (key === 'remainingDesc') cmp = (a, b) => rest(b) - rest(a) || byName(a, b);
    else if (key === 'near' && o.distKm) { const f = o.distKm; cmp = (a, b) => f(a) - f(b) || byName(a, b); }
    else cmp = (a, b) => b.pct - a.pct || byName(a, b);
    return list.slice().sort((a, b) => mini(a) - mini(b) || cmp(a, b));
  } catch (e) {
    console.error('domains-model | tri impossible', e);
    // Le repli ne doit jamais lever lui-même : liste absente ou non tableau => liste vide.
    return Array.isArray(list) ? list.slice() : [];
  }
}

/**
 * Pistes d'un domaine groupées par couleur de difficulté, pour la fiche. Chaque piste : état `done` (validée), `part` (commencée, couverture
 * connue), `todo`. Les pistes à faire sont triées de la plus avancée à la moins avancée, puis par nom ; les pistes faites par nom.
 * @param {any} data données parsées (`loadDomains`) @param {any} domainRes résultat de replayDomains pour ce domaine
 * @param {string} [sectorId] ne garder que ce secteur
 * @returns {{group:(typeof DIFF_GROUPS)[number], todo:{id:string,name:string,cov:number,lenM:number,sector:string|null}[], done:{id:string,name:string,lenM:number,sector:string|null,date:string|null}[]}[]}
 */
export function groupPistes(data, domainRes, sectorId) {
  try {
    const di = data.domainById.get(domainRes.id);
    if (di === undefined) return [];
    const touched = new Map(domainRes.touched.pistes.map((/** @type {any} */ p) => [p.id, p]));
    const out = DIFF_GROUPS.map((g) => ({ group: g, todo: /** @type {any[]} */ ([]), done: /** @type {any[]} */ ([]) }));
    const idx = new Map(DIFF_GROUPS.map((g, i) => [g.key, i]));
    for (const gi of data.domains[di].pistes) {
      const p = data.pistes[gi];
      if (sectorId && p.sector !== sectorId) continue;
      const slot = out[/** @type {number} */ (idx.get(diffGroupOf(p.diff)))];
      const t = /** @type {any} */ (touched.get(p.id));
      if (t && t.doneAt) slot.done.push({ id: p.id, name: p.name, lenM: p.lenM, sector: p.sector, date: t.doneAt.date });
      else slot.todo.push({ id: p.id, name: p.name, cov: t ? t.cov : 0, lenM: p.lenM, sector: p.sector });
    }
    const label = (/** @type {{name:string}} */ p) => p.name || 'Piste sans nom';
    for (const s of out) {
      s.todo.sort((a, b) => b.cov - a.cov || label(a).localeCompare(label(b), 'fr'));
      s.done.sort((a, b) => label(a).localeCompare(label(b), 'fr'));
    }
    return out.filter((s) => s.todo.length + s.done.length > 0);
  } catch (e) { console.error('domains-model | groupement des pistes impossible', e); return []; }
}
