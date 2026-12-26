// @ts-check
/**
 * recompenses.js — ce que dévoile la réussite d'un itinéraire (docs/PLAN_RECOMPENSE_ITINERAIRE.md).
 * Cœur pur : aucun DOM, aucun réseau, aucune base, aucune horloge. Contrat : {ok, error, data}, jamais d'exception.
 *
 * Le fichier public `recompenses.json` (produit par tools/publier-recompenses.mjs) liste, par portion de traversée et par parc
 * d'exploits, les communes (codes INSEE) offertes. L'état gardé en base dit ce qui a été OUVERT :
 *   {format:1, ouvertes:{<clé>: {date (ms), communes:[codes], exploits?:[ids], contours?:[[[lat,lon],…],…], portions?:[ids]}}}
 *   clé = 'i1|p3' (portion), 'parc:<id>' ou 'zone:i2' (zone dessinée, docs/PLAN_ZONES_DESSINEES.md : `contours` ouverts et
 *   `portions` exigées ce jour-là). Une ancienne appli ignore la clé 'zone:' sans l'effacer.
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
/** Forme d'un contour (le contrôle géométrique complet est fait à l'atelier, core/contour.js). @param {any} v */
const isContour = (v) => Array.isArray(v) && v.length >= 3 && v.length <= 500 && v.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite));
/** Contours réunis, sans répétition. @param {number[][][]} liste @returns {number[][][]} */
const sansDoublon = (liste) => [...new Map(liste.map((c) => [JSON.stringify(c), c])).values()];

/**
 * @typedef {{id:string, type:'traversee', portions:{id:string, communes:string[]}[], zone?:number[][], communes?:string[]}|{id:string, type:'exploit', parc:string}} Classement
 *   zone / communes : contour dessiné et communes qu'il dore (itinéraire avec zone).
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
      if ((i.zone !== undefined || i.communes !== undefined) && (i.type !== 'traversee' || !isContour(i.zone) || !isCodes(i.communes))) return refuser(`loadRecompenses: ${i.id} : zone invalide`);
    }
    return okr(/** @type {Table} */ (j));
  } catch (e) {
    console.error('recompenses | loadRecompenses | %s', emsg(e), e);
    return fail('loadRecompenses: ' + emsg(e));
  }
}

/** État sans aucune récompense ouverte. @returns {Etat} */
export function etatVide() { return { format: 1, ouvertes: {} }; }

/** Clé d'un parc, d'une zone ou d'une portion dans l'état. */
const RE_CLE = /^(?:parc:.{1,120}|zone:i[0-9]{1,9}|i[0-9]{1,9}\|p[0-9]{1,9})$/;
/** Une zone ouverte porte toujours ses contours et les portions exigées. @param {string} cle @param {any} o */
const zoneComplete = (cle, o) => !cle.startsWith('zone:') || (Array.isArray(o.contours) && o.contours.length > 0 && o.contours.every(isContour)
  && Array.isArray(o.portions) && o.portions.length > 0 && o.portions.every(isText));

/**
 * @typedef {{date:number, communes:string[], exploits?:string[], contours?:number[][][], portions?:string[]}} Ouverture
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
      if (!RE_CLE.test(cle) || !isObj(o) || !Number.isFinite(o.date) || !isCodes(o.communes) || !(o.exploits === undefined || (Array.isArray(o.exploits) && o.exploits.every(isText))) || !zoneComplete(cle, o)) {
        ignorees++; console.error('recompenses | ouverture illisible ignorée | cle=%s', cle); continue;
      }
      etat.ouvertes[cle] = { date: o.date, communes: [...o.communes], ...(o.exploits ? { exploits: [...o.exploits] } : {}),
        ...(cle.startsWith('zone:') ? { contours: structuredClone(o.contours), portions: [...o.portions] } : {}) };
    }
    return okr({ etat, ignorees });
  } catch (e) {
    console.error('recompenses | lireEtat | %s', emsg(e), e);
    return fail('lireEtat: ' + emsg(e));
  }
}

/**
 * Union de deux états (réimport d'une sauvegarde, ouverture) : la date la plus ancienne, ses exploits et ses portions exigés sont
 * gardés, les communes et les contours sont réunis. Les entrées ne sont pas modifiées.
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
      out.ouvertes[cle] = { date: ancien.date, communes: [...new Set([...cur.communes, ...o.communes])].sort(), ...(ancien.exploits ? { exploits: ancien.exploits } : {}),
        ...(cle.startsWith('zone:') ? { contours: sansDoublon([...(cur.contours ?? []), ...(o.contours ?? [])]), portions: ancien.portions } : {}) };
    }
    return okr(out);
  } catch (e) {
    console.error('recompenses | fusionnerEtats | %s', emsg(e), e);
    return fail('fusionnerEtats: ' + emsg(e));
  }
}

/**
 * Ouvre une récompense proposée (élément de `aFeter`). Déjà ouverte : l'état est rendu inchangé. L'état reçu n'est pas modifié.
 * @param {unknown} etat @param {{cle:string, communes:string[], exploits?:string[]|null, contours?:number[][][], portions?:string[]}} item @param {number} date ms
 * @returns {{ok:true,error:null,data:Etat}|{ok:false,error:string,data:null}}
 */
export function ouvrirRecompense(etat, item, date) {
  try {
    const r = lireEtat(etat);
    if (!r.ok) return fail(r.error);
    if (!item || !RE_CLE.test(String(item.cle)) || !isCodes(item.communes) || !Number.isFinite(date) || !zoneComplete(String(item.cle), item)) return refuser('ouvrirRecompense: récompense ou date invalide');
    const out = r.data.etat;
    if (!out.ouvertes[item.cle]) {
      out.ouvertes[item.cle] = { date, communes: [...item.communes], ...(item.exploits ? { exploits: [...item.exploits] } : {}),
        ...(item.cle.startsWith('zone:') ? { contours: structuredClone(item.contours), portions: [...(item.portions ?? [])] } : {}) };
    }
    return okr(out);
  } catch (e) {
    console.error('recompenses | ouvrirRecompense | %s', emsg(e), e);
    return fail('ouvrirRecompense: ' + emsg(e));
  }
}

/**
 * @typedef {Object} AFeter récompense réussie, pas encore ouverte
 * @property {string} cle @property {'portion'|'parc'|'zone'} type @property {string|null} route @property {string|null} portion
 * @property {string|null} parc @property {string|null} nom nom du parc @property {string[]} communes
 * @property {string[]} nouvelles communes pas encore offertes par une autre récompense active
 * @property {string[]} manquantes codes dont la région n'est pas installée @property {boolean} enAttente
 * @property {string[]|null} exploits exploits exigés (parc), à garder avec l'ouverture
 * @property {number[][][]} [contours] contour à ouvrir (zone) @property {string[]} [portions] portions exigées (zone)
 * @typedef {{cle:string, type:'portion'|'parc'|'zone', route:string|null, portion:string|null, parc:string|null, communes:string[], date:number,
 *   exploits?:string[], contours?:number[][][], portions?:string[]}} Active
 * @typedef {{aFeter:AFeter[], actives:Active[], communes:string[], offertes:Map<string,string[]>,
 *   exploitsRestants:{parc:string, nom:string, restants:string[], total:number}[]}} Evaluation
 *   communes = codes offerts par les récompenses actives (triés) ; offertes = code -> clés qui l'offrent.
 */

/**
 * Ce qui est à fêter, ce qui est actif et ce qui reste à réussir.
 * @param {{table:Table|null, cumul:{enabled:boolean, routes:any[]}|null, etat:unknown, communeConnue?:(code:string)=>boolean,
 *   communeTraversee?:((code:string)=>boolean)|null}} o
 *   table : fichier public (`loadRecompenses`), null s'il est indisponible ; cumul : data de `cumulerRoutes`, null si le calcul n'a pas
 *   abouti (rien n'est alors proposé ni retiré) ; communeConnue : la commune est-elle installée ? (absente : toutes le sont) ;
 *   communeTraversee : les sorties du joueur passent-elles dans la commune ? Filtre les seules communes des PORTIONS (ouvertes au
 *   passage), jamais celles déjà en base. Absente : toutes le sont ; null : on ne sait pas (aucune portion proposée, aucun ajout).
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
    const passageInconnu = o.communeTraversee === null;
    const traversee = passageInconnu ? () => false : o.communeTraversee ?? (() => true);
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
      const zone = cle.startsWith('zone:') ? cle.slice(5) : null;
      const [route, portion] = parc !== null ? [null, null] : zone !== null ? [zone, null] : cle.split('|');
      const it = route === null ? null : itineraires.get(route);
      /** @type {string[]} exploits exigés d'un parc */ let exiges = [];
      let perdue = false;
      if (zone !== null) perdue = (ouv.portions ?? []).some((p) => reussi(zone, p) === false); // portions redécoupées : aucune preuve
      else if (parc === null) perdue = reussi(/** @type {string} */ (route), portion) === false;
      else {
        // Exploits exigés le jour de l'ouverture : un exploit ajouté ensuite ne referme pas le parc.
        exiges = ouv.exploits ?? parcs.get(parc)?.exploits ?? [];
        perdue = exiges.some((id) => reussi(id, null) === false);
      }
      if (perdue) continue;
      // Communes ouvertes = liste publiée PLUS liste gardée à l'ouverture : une liste publiée réduite ou vidée ne referme rien.
      const publiees = parc !== null ? parcs.get(parc)?.communes : it?.type !== 'traversee' ? undefined
        : zone !== null ? it.communes : it.portions.find((p) => p.id === portion)?.communes?.filter((c) => traversee(c));
      const communes = [...new Set([...(publiees ?? []), ...ouv.communes])];
      /** @type {Active} */
      const active = { cle, type: parc !== null ? 'parc' : zone !== null ? 'zone' : 'portion', route, portion, parc, communes, date: ouv.date };
      if (parc !== null) active.exploits = [...exiges];
      if (zone !== null) {
        // La zone ouverte est gardée en entier ; une zone redessinée s'AJOUTE.
        active.contours = sansDoublon([...(ouv.contours ?? []), ...(it?.type === 'traversee' && it.zone ? [it.zone] : [])]);
        active.portions = [...(ouv.portions ?? [])];
      }
      actives.push(active);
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
          // Au passage : seulement les communes traversées. Région absente : gardée, la portion attend (filtrée une fois installée).
          if (!passageInconnu && !ouvertes[cle] && reussi(it.id, p.id) === true) proposer({ cle, type: 'portion', route: it.id, portion: p.id, parc: null, nom: null, communes: p.communes.filter((c) => !connue(c) || traversee(c)), exploits: null });
        }
        // Zone dessinée : proposée quand TOUT l'itinéraire est réussi.
        if (it.zone && !ouvertes['zone:' + it.id] && reussi(it.id, null) === true) {
          const exigees = (routes.get(it.id).portions ?? []).map((/** @type {any} */ p) => p.id);
          if (exigees.length > 0) proposer({ cle: 'zone:' + it.id, type: 'zone', route: it.id, portion: null, parc: null, nom: null, communes: [...(it.communes ?? [])], exploits: null, contours: [it.zone], portions: exigees });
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
 * XP des récompenses actives : un montant fixe par portion, par parc et par zone, calculé à part du rejeu des sorties. Le résultat ne
 * dépend pas de l'ordre, et une récompense retirée reprend exactement son bonus. Deux cas sans XP :
 *  - zone d'un itinéraire dont le parc est déjà ouvert (le bonus de 300 a été donné) ;
 *  - portion unique d'un itinéraire, ouverte avec sa zone ou après elle (une seule fête, 300 XP). Ouverte AVANT, elle garde les siens.
 * @param {Active[]} actives @param {{recompenses:{xpPortion:number, xpParc:number}}} cfg
 * @returns {{ok:true,error:null,data:{xp:number, portions:number, parcs:number}}|{ok:false,error:string,data:null}}
 *   portions / parcs : nombre de récompenses qui rapportent (les zones comptent avec les parcs)
 */
export function bonusRecompenses(actives, cfg) {
  try {
    const c = cfg && cfg.recompenses;
    if (!Array.isArray(actives) || !c || !Number.isFinite(c.xpPortion) || !Number.isFinite(c.xpParc)) return refuser('bonusRecompenses: récompenses actives ou config.recompenses absentes');
    const dejaPayes = new Set(actives.filter((a) => a.type === 'parc').flatMap((a) => a.exploits ?? []));
    const zones = new Map(actives.filter((a) => a.type === 'zone').map((a) => [a.route, a]));
    let portions = 0, parcs = 0;
    for (const a of actives) {
      if (a.type === 'parc') parcs++;
      else if (a.type === 'zone') { if (!dejaPayes.has(/** @type {string} */ (a.route))) parcs++; }
      else {
        const z = zones.get(a.route);
        if (!(z && z.portions?.length === 1 && z.portions[0] === a.portion && a.date >= z.date)) portions++;
      }
    }
    return okr({ xp: portions * c.xpPortion + parcs * c.xpParc, portions, parcs });
  } catch (e) {
    console.error('recompenses | bonusRecompenses | %s', emsg(e), e);
    return fail('bonusRecompenses: ' + emsg(e));
  }
}
