// @ts-check
/**
 * recompenses.js — ce que dévoile la réussite d'un itinéraire (docs/PLAN_RECOMPENSE_ITINERAIRE.md).
 * Cœur pur : aucun DOM, aucun réseau, aucune base, aucune horloge. Contrat : {ok, error, data}, jamais d'exception.
 *
 * Le fichier public `recompenses.json` (produit par tools/publier-recompenses.mjs) liste, par portion de traversée et par parc
 * d'exploits, les communes (codes INSEE) offertes. L'état gardé en base dit ce qui a été OUVERT :
 *   {format:1, ouvertes:{<clé>: {date (ms), communes:[codes], exploits?:[ids]}}}  clé = 'i1|p3' (portion) ou 'parc:<id>'.
 * Une récompense est ACTIVE si elle est ouverte et toujours réussie ; elle n'est retirée que SUR PREUVE (une sortie recalculée ne la
 * valide plus). Calcul en échec ou données absentes : elle reste.
 */

/** Version du format du fichier public et de l'état gardé en base. */
export const RECOMPENSES_FORMAT = 1;

/** @param {string} error */
const fail = (error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
/** @template T @param {T} data */
const okr = (data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });
/** Refus constaté ici : journalisé une seule fois, à l'origine. @param {string} error */
const refuser = (error) => { console.error('recompenses | refus | %s', error); return fail(error); };
/** @param {unknown} e */
const emsg = (e) => (e instanceof Error ? e.message : String(e));
/** @param {any} v */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {any} v */
const isText = (v) => typeof v === 'string' && v.trim() !== '' && v.length <= 120;
/** Code INSEE d'une commune (Corse : 2A / 2B). @param {any} v */
const isCode = (v) => typeof v === 'string' && /^(?:[0-9]{2}|2[AB])[0-9]{3}$/.test(v);
/** @param {any} v */
const isCodes = (v) => Array.isArray(v) && v.every(isCode) && new Set(v).size === v.length;

/**
 * @typedef {{id:string, type:'traversee', portions:{id:string, communes:string[]}[]}|{id:string, type:'exploit', parc:string}} Classement
 * @typedef {{id:string, nom:string, communes:string[], exploits:string[]}} Parc
 * @typedef {{format:1, itineraires:Classement[], parcs:Parc[]}} Table
 */

/**
 * Valide le fichier public des récompenses. Une seule erreur refuse TOUT le fichier (jamais de chargement partiel).
 * @param {unknown} json objet déjà parsé
 * @returns {{ok:true,error:null,data:Table}|{ok:false,error:string,data:null}}
 */
export function loadRecompenses(json) {
  try {
    const j = /** @type {any} */ (json);
    if (!isObj(j) || j.format !== RECOMPENSES_FORMAT || !Array.isArray(j.itineraires) || !Array.isArray(j.parcs)) return refuser('loadRecompenses: {format:1, itineraires, parcs} attendu');
    const ids = new Set(), parcIds = new Set();
    for (const p of j.parcs) {
      if (!isObj(p) || !isText(p.id) || parcIds.has(p.id) || !isText(p.nom) || !isCodes(p.communes) || !Array.isArray(p.exploits) || p.exploits.length === 0 || !p.exploits.every(isText)) return refuser(`loadRecompenses: parc invalide (${String(p && p.id)})`);
      parcIds.add(p.id);
    }
    for (const i of j.itineraires) {
      if (!isObj(i) || !isText(i.id) || ids.has(i.id)) return refuser('loadRecompenses: itinéraire sans id ou en double');
      ids.add(i.id);
      if (i.type === 'exploit') {
        if (!parcIds.has(i.parc)) return refuser(`loadRecompenses: ${i.id} : parc inconnu`);
      } else if (i.type !== 'traversee' || !Array.isArray(i.portions) || !i.portions.every((/** @type {any} */ p) => isObj(p) && isText(p.id) && isCodes(p.communes))
        || new Set(i.portions.map((/** @type {any} */ p) => p.id)).size !== i.portions.length) {
        return refuser(`loadRecompenses: ${i.id} : type ou portions invalides`);
      }
    }
    return okr(/** @type {Table} */ (j));
  } catch (e) {
    console.error('recompenses | loadRecompenses | %s', emsg(e), e);
    return fail('loadRecompenses: ' + emsg(e));
  }
}

/** État sans aucune récompense ouverte. @returns {Etat} */
export function etatVide() { return { format: 1, ouvertes: {} }; }

/** Clé d'un parc ou d'une portion dans l'état. */
const RE_CLE = /^(?:parc:.{1,120}|i[0-9]{1,9}\|p[0-9]{1,9})$/;

/**
 * @typedef {{date:number, communes:string[], exploits?:string[]}} Ouverture
 * @typedef {{format:1, ouvertes:Record<string, Ouverture>}} Etat
 */

/**
 * Relit un état venu de la base ou d'une sauvegarde : les entrées abîmées sont écartées (et comptées), les autres gardées.
 * Absent (null / undefined) : état vide.
 * @param {unknown} brut
 * @returns {{ok:true,error:null,data:{etat:Etat, ignorees:number}}|{ok:false,error:string,data:null}}
 */
export function lireEtat(brut) {
  try {
    if (brut === null || brut === undefined) return okr({ etat: etatVide(), ignorees: 0 });
    const b = /** @type {any} */ (brut);
    if (!isObj(b) || b.format !== RECOMPENSES_FORMAT || !isObj(b.ouvertes)) return refuser('lireEtat: état des récompenses illisible');
    const etat = etatVide();
    let ignorees = 0;
    for (const [cle, o] of Object.entries(/** @type {Record<string, any>} */ (b.ouvertes))) {
      if (!RE_CLE.test(cle) || !isObj(o) || !Number.isFinite(o.date) || !isCodes(o.communes) || !(o.exploits === undefined || (Array.isArray(o.exploits) && o.exploits.every(isText)))) {
        ignorees++; console.error('recompenses | ouverture illisible ignorée | cle=%s', cle); continue;
      }
      etat.ouvertes[cle] = { date: o.date, communes: [...o.communes], ...(o.exploits ? { exploits: [...o.exploits] } : {}) };
    }
    return okr({ etat, ignorees });
  } catch (e) {
    console.error('recompenses | lireEtat | %s', emsg(e), e);
    return fail('lireEtat: ' + emsg(e));
  }
}

/**
 * Union de deux états (réimport d'une sauvegarde, ouverture) : la date la plus ancienne et ses exploits exigés sont gardés, les
 * communes sont réunies. Les entrées ne sont pas modifiées.
 * @param {unknown} a @param {unknown} b
 * @returns {{ok:true,error:null,data:Etat}|{ok:false,error:string,data:null}}
 */
export function fusionnerEtats(a, b) {
  try {
    const x = lireEtat(a), y = lireEtat(b);
    if (!x.ok) return fail(x.error);
    if (!y.ok) return fail(y.error);
    const out = x.data.etat;
    for (const [cle, o] of Object.entries(y.data.etat.ouvertes)) {
      const cur = out.ouvertes[cle];
      if (!cur) { out.ouvertes[cle] = o; continue; }
      const ancien = o.date < cur.date ? o : cur;
      out.ouvertes[cle] = { date: ancien.date, communes: [...new Set([...cur.communes, ...o.communes])].sort(), ...(ancien.exploits ? { exploits: ancien.exploits } : {}) };
    }
    return okr(out);
  } catch (e) {
    console.error('recompenses | fusionnerEtats | %s', emsg(e), e);
    return fail('fusionnerEtats: ' + emsg(e));
  }
}

/**
 * Ouvre une récompense proposée (élément de `aFeter`). Déjà ouverte : l'état est rendu inchangé. L'état reçu n'est pas modifié.
 * @param {unknown} etat @param {{cle:string, communes:string[], exploits?:string[]|null}} item @param {number} date ms
 * @returns {{ok:true,error:null,data:Etat}|{ok:false,error:string,data:null}}
 */
export function ouvrirRecompense(etat, item, date) {
  try {
    const r = lireEtat(etat);
    if (!r.ok) return fail(r.error);
    if (!item || !RE_CLE.test(String(item.cle)) || !isCodes(item.communes) || !Number.isFinite(date)) return refuser('ouvrirRecompense: récompense ou date invalide');
    const out = r.data.etat;
    if (!out.ouvertes[item.cle]) out.ouvertes[item.cle] = { date, communes: [...item.communes], ...(item.exploits ? { exploits: [...item.exploits] } : {}) };
    return okr(out);
  } catch (e) {
    console.error('recompenses | ouvrirRecompense | %s', emsg(e), e);
    return fail('ouvrirRecompense: ' + emsg(e));
  }
}

/**
 * @typedef {Object} AFeter récompense réussie, pas encore ouverte
 * @property {string} cle @property {'portion'|'parc'} type @property {string|null} route @property {string|null} portion
 * @property {string|null} parc @property {string|null} nom nom du parc @property {string[]} communes
 * @property {string[]} nouvelles communes pas encore offertes par une autre récompense active
 * @property {string[]} manquantes codes dont la région n'est pas installée @property {boolean} enAttente
 * @property {string[]|null} exploits exploits exigés (parc), à garder avec l'ouverture
 * @typedef {{cle:string, type:'portion'|'parc', route:string|null, portion:string|null, parc:string|null, communes:string[], date:number}} Active
 * @typedef {{aFeter:AFeter[], actives:Active[], communes:string[], offertes:Map<string,string[]>,
 *   exploitsRestants:{parc:string, nom:string, restants:string[], total:number}[]}} Evaluation
 *   communes = codes offerts par les récompenses actives (triés) ; offertes = code -> clés qui l'offrent.
 */

/**
 * Ce qui est à fêter, ce qui est actif et ce qui reste à réussir.
 * @param {{table:Table|null, cumul:{enabled:boolean, routes:any[]}|null, etat:unknown, communeConnue?:(code:string)=>boolean}} o
 *   table : fichier public (`loadRecompenses`), null s'il est indisponible ; cumul : data de `cumulerRoutes`, null si le calcul n'a pas
 *   abouti (rien n'est alors proposé ni retiré) ; communeConnue : la commune est-elle installée ? (absente : toutes le sont).
 * @returns {{ok:true,error:null,data:Evaluation}|{ok:false,error:string,data:null}}
 */
export function evaluerRecompenses(o) {
  try {
    if (!o) return refuser('evaluerRecompenses: paramètres absents');
    const e = lireEtat(o.etat);
    if (!e.ok) return fail(e.error);
    const ouvertes = e.data.etat.ouvertes;
    const table = o.table ?? null;
    const cumul = o.cumul && o.cumul.enabled !== false && Array.isArray(o.cumul.routes) ? o.cumul : null;
    const connue = o.communeConnue ?? (() => true);
    const routes = new Map((cumul ? cumul.routes : []).map((r) => [r.id, r]));
    const parcs = new Map((table ? table.parcs : []).map((p) => [p.id, p]));
    const itineraires = new Map((table ? table.itineraires : []).map((i) => [i.id, i]));
    /** Réussite d'un itinéraire ou d'une portion : null = on ne sait pas (donc aucune preuve). */
    const reussi = (/** @type {string} */ route, /** @type {string|null} */ portion) => {
      const r = routes.get(route);
      if (!r) return null;
      if (portion === null) return r.done === true;
      const p = Array.isArray(r.portions) ? r.portions.find((/** @type {any} */ x) => x.id === portion) : null;
      return p ? p.done === true : null;
    };

    /** @type {Active[]} */ const actives = [];
    /** @type {Map<string,string[]>} */ const offertes = new Map();
    for (const [cle, ouv] of Object.entries(ouvertes)) {
      const parc = cle.startsWith('parc:') ? cle.slice(5) : null;
      const [route, portion] = parc === null ? cle.split('|') : [null, null];
      let perdue = false;
      if (parc === null) perdue = reussi(/** @type {string} */ (route), portion) === false;
      else {
        // Exploits exigés le jour de l'ouverture : un exploit ajouté ensuite ne referme pas le parc.
        const exiges = ouv.exploits ?? parcs.get(parc)?.exploits ?? [];
        perdue = exiges.some((id) => reussi(id, null) === false);
      }
      if (perdue) continue;
      // La table publiée fait foi ; la liste gardée à l'ouverture ne sert que si la table ne connaît pas (ou plus) l'entrée.
      const it = route === null ? null : itineraires.get(route);
      const publiees = parc !== null ? parcs.get(parc)?.communes : (it && it.type === 'traversee' ? it.portions.find((p) => p.id === portion)?.communes : undefined);
      const communes = publiees ?? ouv.communes;
      actives.push({ cle, type: parc === null ? 'portion' : 'parc', route, portion, parc, communes: [...communes], date: ouv.date });
      for (const c of communes) offertes.set(c, [...(offertes.get(c) ?? []), cle]);
    }

    /** @type {AFeter[]} */ const aFeter = [];
    /** @type {Evaluation['exploitsRestants']} */ const exploitsRestants = [];
    const proposer = (/** @type {Omit<AFeter,'nouvelles'|'manquantes'|'enAttente'>} */ x) => {
      const manquantes = x.communes.filter((c) => !connue(c));
      aFeter.push({ ...x, nouvelles: x.communes.filter((c) => !offertes.has(c)), manquantes, enAttente: manquantes.length > 0 });
    };
    if (table && cumul) {
      for (const it of table.itineraires) {
        if (it.type !== 'traversee') continue;
        for (const p of it.portions) {
          const cle = it.id + '|' + p.id;
          if (!ouvertes[cle] && reussi(it.id, p.id) === true) proposer({ cle, type: 'portion', route: it.id, portion: p.id, parc: null, nom: null, communes: [...p.communes], exploits: null });
        }
      }
      for (const p of table.parcs) {
        if (ouvertes['parc:' + p.id]) continue;
        const restants = p.exploits.filter((id) => reussi(id, null) !== true);
        if (restants.length > 0) exploitsRestants.push({ parc: p.id, nom: p.nom, restants, total: p.exploits.length });
        else proposer({ cle: 'parc:' + p.id, type: 'parc', route: null, portion: null, parc: p.id, nom: p.nom, communes: [...p.communes], exploits: [...p.exploits] });
      }
    }
    return okr({ aFeter, actives, communes: [...offertes.keys()].sort(), offertes, exploitsRestants });
  } catch (e) {
    console.error('recompenses | evaluerRecompenses | %s', emsg(e), e);
    return fail('evaluerRecompenses: ' + emsg(e));
  }
}

/**
 * XP des récompenses actives : un montant fixe par portion et par parc, calculé à part du rejeu des sorties. Le résultat ne dépend
 * pas de l'ordre, et une récompense retirée reprend exactement son bonus.
 * @param {Active[]} actives @param {{recompenses:{xpPortion:number, xpParc:number}}} cfg
 * @returns {{ok:true,error:null,data:{xp:number, portions:number, parcs:number}}|{ok:false,error:string,data:null}}
 */
export function bonusRecompenses(actives, cfg) {
  try {
    const c = cfg && cfg.recompenses;
    if (!Array.isArray(actives) || !c || !Number.isFinite(c.xpPortion) || !Number.isFinite(c.xpParc)) return refuser('bonusRecompenses: récompenses actives ou config.recompenses absentes');
    const parcs = actives.filter((a) => a.type === 'parc').length, portions = actives.length - parcs;
    return okr({ xp: portions * c.xpPortion + parcs * c.xpParc, portions, parcs });
  } catch (e) {
    console.error('recompenses | bonusRecompenses | %s', emsg(e), e);
    return fail('bonusRecompenses: ' + emsg(e));
  }
}
