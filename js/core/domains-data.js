// @ts-check
/**
 * domains-data.js — chargement, validation et index spatial de `public/packs/alpes/domaines.json` (docs/SPEC_DOMAINE_SKI.md §2.1 et §5,
 * étape D3). Cœur pur : aucun DOM, aucun réseau, aucun fichier (l'appelant fournit l'objet JSON déjà parsé).
 *
 * Contrat : `loadDomains` et `domainIndex` renvoient {ok, error, data} et ne lèvent jamais. Un fichier invalide donne `ok:false` avec
 * le premier problème trouvé (jamais un chargement partiel : un élément ignoré en silence fausserait les pourcentages).
 *
 * Format lu (format 1) : {format, source, sampleM, domains:[{id,name,kind,bbox:[minLon,minLat,maxLon,maxLat],hull,depts,communes,partial,
 * sectors?,counts}], pistes:[{id,domain,sector,name,diff,lenM,osm,geom}], lifts:[{id,domain,sector,name,kind,lenM,low,high,geom}],
 * medals:[{id,domain,sector,cat,name,pt}]}. `geom` = lignes en polyligne 1e5 ; plusieurs parties disjointes sont séparées par « ; »
 * (caractère absent de l'alphabet de polyline.js) : on découpe sur « ; » AVANT `decodePolyline`.
 *
 * Les éléments sont rangés dans des tableaux GLOBAUX (`pistes`, `lifts`, `medals`) ; chaque domaine garde les numéros des siens.
 * L'index spatial (stations des pistes tous les `sampleM` m, seaux de 200 m, gares, médailles) est construit PARESSEUSEMENT par domaine
 * (`domainIndex`) : un domaine que la trace ne croise jamais ne coûte que sa validation.
 */
import { decodePolyline } from './polyline.js';
import { makeProjection, projectPoints, buildLineSet, buildPointIndex, forEachNear } from './lines-data.js';

/** @template T @typedef {{ok:true,error:null,data:T}|{ok:false,error:string,data:null}} Result */
const fail = (/** @type {string} */ error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
const okr = (/** @type {any} */ data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });
/** @param {unknown} e */
const emsg = (e) => (e instanceof Error ? e.message : String(e));

const isStr = (/** @type {unknown} */ v) => typeof v === 'string' && v.length > 0;
const isLL = (/** @type {unknown} */ v) => Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Math.abs(v[0]) <= 90 && Math.abs(v[1]) <= 180;

/**
 * @typedef {{id:string, name:string}} Sector
 * @typedef {Object} Domain
 * @property {string} id @property {string} name @property {string} kind
 * @property {number[]} bbox [minLon, minLat, maxLon, maxLat] du fichier
 * @property {number[]} ext  emprise EFFECTIVE [minLon, minLat, maxLon, maxLat] : union de bbox et de tous les éléments
 * @property {string[]} depts @property {boolean} partial @property {Sector[]} sectors
 * @property {number[]} pistes numéros (globaux) des pistes du domaine @property {number[]} lifts @property {number[]} medals
 * @property {any} _idx index spatial paresseux (voir `domainIndex`)
 * @typedef {{id:string, domain:number, sector:string|null, name:string, diff:string, lenM:number, parts:number[][][]}} Piste
 * @typedef {{id:string, domain:number, sector:string|null, name:string, kind:string, lenM:number, low:number[], high:number[], pts:number[][]}} Lift
 * @typedef {{id:string, domain:number, sector:string|null, cat:string, name:string, pt:number[]}} Medal
 * @typedef {{format:number, source:any, sampleM:number, domains:Domain[], pistes:Piste[], lifts:Lift[], medals:Medal[], domainById:Map<string,number>, pisteById:Map<string,number>, liftById:Map<string,number>, medalById:Map<string,number>}} DomainsData
 */

/**
 * Décode une géométrie « parties séparées par ; » en parties de points [lat, lon].
 * @param {unknown} geom @param {string} what contexte pour le message d'erreur
 * @returns {Result<number[][][]>}
 */
function decodeParts(geom, what) {
  if (typeof geom !== 'string' || geom.length === 0) return fail(`${what}: geom absente ou vide`);
  const parts = geom.split(';');
  /** @type {number[][][]} */ const out = [];
  for (let i = 0; i < parts.length; i++) {
    const r = decodePolyline(parts[i]);
    if (!r.ok) return fail(`${what}: geom partie ${i} : ${r.error}`);
    if (r.data.length < 2) return fail(`${what}: geom partie ${i} : au moins 2 points attendus`);
    out.push(r.data);
  }
  return okr(out);
}

/**
 * Charge et valide `domaines.json`.
 * @param {unknown} json objet déjà parsé
 * @returns {Result<DomainsData>}
 */
export function loadDomains(json) {
  try {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return fail('loadDomains: la racine doit être un objet');
    const j = /** @type {Record<string, any>} */ (json);
    if (j.format !== 1) return fail(`loadDomains: format 1 attendu, reçu ${JSON.stringify(j.format)}`);
    if (!Array.isArray(j.domains) || !Array.isArray(j.pistes) || !Array.isArray(j.lifts) || !Array.isArray(j.medals)) return fail('loadDomains: domains, pistes, lifts et medals doivent être des tableaux');
    if (j.sampleM !== undefined && !(Number.isFinite(j.sampleM) && j.sampleM > 0)) return fail('loadDomains: sampleM invalide');

    /** @type {Domain[]} */ const domains = [];
    /** @type {Map<string, number>} */ const domainById = new Map();
    for (let i = 0; i < j.domains.length; i++) {
      const d = j.domains[i];
      const w = `domaine ${i}`;
      if (!d || typeof d !== 'object' || !isStr(d.id) || !isStr(d.name) || !isStr(d.kind)) return fail(`loadDomains: ${w} : id, name, kind attendus`);
      if (domainById.has(d.id)) return fail(`loadDomains: ${w} : id en double ${d.id}`);
      const b = d.bbox;
      if (!Array.isArray(b) || b.length !== 4 || !b.every((/** @type {any} */ v) => Number.isFinite(v)) || b[0] > b[2] || b[1] > b[3] || Math.abs(b[1]) > 90 || Math.abs(b[3]) > 90 || Math.abs(b[0]) > 180 || Math.abs(b[2]) > 180) return fail(`loadDomains: ${w} (${d.id}) : bbox [minLon, minLat, maxLon, maxLat] invalide`);
      if (d.hull !== undefined && typeof d.hull !== 'string') return fail(`loadDomains: ${w} (${d.id}) : hull doit être une chaîne`);
      /** @type {Sector[]} */ const sectors = [];
      if (d.sectors !== undefined) {
        if (!Array.isArray(d.sectors)) return fail(`loadDomains: ${w} (${d.id}) : sectors doit être un tableau`);
        const seen = new Set();
        for (const s of d.sectors) {
          if (!s || !isStr(s.id) || !isStr(s.name) || seen.has(s.id)) return fail(`loadDomains: ${w} (${d.id}) : secteur invalide ou en double`);
          seen.add(s.id); sectors.push({ id: s.id, name: s.name });
        }
      }
      domainById.set(d.id, domains.length);
      domains.push({ id: d.id, name: d.name, kind: d.kind, bbox: b.slice(), ext: b.slice(), depts: Array.isArray(d.depts) ? d.depts.map(String) : [], partial: d.partial === true, sectors, pistes: [], lifts: [], medals: [], _idx: null });
    }

    /** Rattache un élément à son domaine et à son secteur ; étend l'emprise effective. @returns {string|null} message d'erreur */
    const attach = (/** @type {any} */ e, /** @type {string} */ w) => {
      if (!e || typeof e !== 'object' || !isStr(e.id)) return `${w} : id attendu`;
      const di = domainById.get(e.domain);
      if (di === undefined) return `${w} (${e.id}) : domaine inconnu ${JSON.stringify(e.domain)}`;
      if (e.sector !== null && e.sector !== undefined) {
        if (!domains[di].sectors.some((s) => s.id === e.sector)) return `${w} (${e.id}) : secteur inconnu ${JSON.stringify(e.sector)}`;
      } else if (domains[di].sectors.length > 0) return `${w} (${e.id}) : le domaine ${e.domain} a des secteurs, l'élément doit en porter un`;
      return null;
    };
    /** @param {Domain} d @param {number[][]} pts */
    const grow = (d, pts) => { for (const p of pts) { if (p[1] < d.ext[0]) d.ext[0] = p[1]; if (p[0] < d.ext[1]) d.ext[1] = p[0]; if (p[1] > d.ext[2]) d.ext[2] = p[1]; if (p[0] > d.ext[3]) d.ext[3] = p[0]; } };

    /** @type {Piste[]} */ const pistes = [];
    /** @type {Map<string, number>} */ const pisteById = new Map();
    for (let i = 0; i < j.pistes.length; i++) {
      const p = j.pistes[i];
      const w = `piste ${i}`;
      const err = attach(p, w);
      if (err) return fail('loadDomains: ' + err);
      if (pisteById.has(p.id)) return fail(`loadDomains: ${w} : id en double ${p.id}`);
      if (typeof p.name !== 'string' || typeof p.diff !== 'string' || !Number.isFinite(p.lenM) || p.lenM < 0) return fail(`loadDomains: ${w} (${p.id}) : name, diff, lenM invalides`);
      const g = decodeParts(p.geom, `loadDomains: ${w} (${p.id})`);
      if (!g.ok) return g;
      const di = /** @type {number} */ (domainById.get(p.domain));
      pisteById.set(p.id, pistes.length);
      domains[di].pistes.push(pistes.length);
      for (const part of g.data) grow(domains[di], part);
      pistes.push({ id: p.id, domain: di, sector: p.sector ?? null, name: p.name, diff: p.diff, lenM: p.lenM, parts: g.data });
    }

    /** @type {Lift[]} */ const lifts = [];
    /** @type {Map<string, number>} */ const liftById = new Map();
    for (let i = 0; i < j.lifts.length; i++) {
      const l = j.lifts[i];
      const w = `remontée ${i}`;
      const err = attach(l, w);
      if (err) return fail('loadDomains: ' + err);
      if (liftById.has(l.id)) return fail(`loadDomains: ${w} : id en double ${l.id}`);
      if (typeof l.name !== 'string' || !isStr(l.kind) || !Number.isFinite(l.lenM) || l.lenM < 0 || !isLL(l.low) || !isLL(l.high)) return fail(`loadDomains: ${w} (${l.id}) : name, kind, lenM, low, high invalides`);
      const g = decodeParts(l.geom, `loadDomains: ${w} (${l.id})`);
      if (!g.ok) return g;
      if (g.data.length !== 1) return fail(`loadDomains: ${w} (${l.id}) : une remontée a UNE seule partie de géométrie`);
      const di = /** @type {number} */ (domainById.get(l.domain));
      liftById.set(l.id, lifts.length);
      domains[di].lifts.push(lifts.length);
      grow(domains[di], g.data[0]); grow(domains[di], [l.low, l.high]);
      lifts.push({ id: l.id, domain: di, sector: l.sector ?? null, name: l.name, kind: l.kind, lenM: l.lenM, low: l.low.slice(), high: l.high.slice(), pts: g.data[0] });
    }

    /** @type {Medal[]} */ const medals = [];
    /** @type {Map<string, number>} */ const medalById = new Map();
    for (let i = 0; i < j.medals.length; i++) {
      const m = j.medals[i];
      const w = `médaille ${i}`;
      const err = attach(m, w);
      if (err) return fail('loadDomains: ' + err);
      if (medalById.has(m.id)) return fail(`loadDomains: ${w} : id en double ${m.id}`);
      if (typeof m.name !== 'string' || !isStr(m.cat) || !isLL(m.pt)) return fail(`loadDomains: ${w} (${m.id}) : name, cat, pt invalides`);
      const di = /** @type {number} */ (domainById.get(m.domain));
      medalById.set(m.id, medals.length);
      domains[di].medals.push(medals.length);
      grow(domains[di], [m.pt]);
      medals.push({ id: m.id, domain: di, sector: m.sector ?? null, cat: m.cat, name: m.name, pt: m.pt.slice() });
    }
    return okr({ format: 1, source: j.source ?? null, sampleM: j.sampleM ?? 20, domains, pistes, lifts, medals, domainById, pisteById, liftById, medalById });
  } catch (e) {
    console.error('domains-data | loadDomains | %s', emsg(e));
    return fail('loadDomains: ' + emsg(e));
  }
}

/**
 * @typedef {Object} DomainIndex
 * @property {import('./lines-data.js').Projection} proj projection du domaine (centre de l'emprise effective)
 * @property {number[]} pisteIds numéros globaux des pistes, dans l'ordre des lignes de `pisteSet`
 * @property {import('./lines-data.js').LineSet} pisteSet stations des pistes (tous les `sampleM` m), index par seaux
 * @property {number[]} liftIds numéros globaux des remontées du domaine
 * @property {{x:Float64Array, y:Float64Array}[]} liftXY câble de chaque remontée (points projetés, bas vers haut)
 * @property {Float64Array} gareX @property {Float64Array} gareY gares : point 2k = gare basse de la remontée k, 2k+1 = gare haute
 * @property {import('./lines-data.js').BucketIndex} gareIndex
 * @property {number[]} medalIds numéros globaux des médailles
 * @property {Float64Array} medalX @property {Float64Array} medalY
 * @property {number[][]} medalLifts pour chaque médaille : numéros LOCAUX (dans liftIds) des remontées dont la gare haute est à <= medalLiftM
 * @property {{x0:number,y0:number,x1:number,y1:number}} box emprise effective projetée (m)
 */

/**
 * Index spatial d'un domaine (construit au premier appel, mémoïsé pour les mêmes paramètres).
 * @param {DomainsData} data @param {number} di numéro du domaine
 * @param {{sampleM:number, medalLiftM:number}} params pas des stations (m) et rayon « médaille atteinte par une remontée » (m)
 * @returns {Result<DomainIndex>}
 */
export function domainIndex(data, di, params) {
  try {
    const d = data && data.domains && data.domains[di];
    if (!d) return fail(`domainIndex: domaine ${di} inconnu`);
    if (!params || !(params.sampleM > 0) || !Number.isFinite(params.medalLiftM) || params.medalLiftM < 0) return fail('domainIndex: paramètres invalides');
    const key = params.sampleM + '|' + params.medalLiftM;
    if (d._idx && d._idx.key === key) return okr(d._idx.value);

    const proj = makeProjection((d.ext[1] + d.ext[3]) / 2, (d.ext[0] + d.ext[2]) / 2);
    if (!proj.ok) return fail('domainIndex: ' + proj.error);
    const P = proj.data;

    const pisteIds = d.pistes.slice();
    const ls = buildLineSet(pisteIds.map((g) => ({ parts: data.pistes[g].parts })), P, params.sampleM);
    if (!ls.ok) return fail('domainIndex: ' + ls.error);

    const liftIds = d.lifts.slice();
    /** @type {{x:Float64Array,y:Float64Array}[]} */ const liftXY = [];
    const gareX = new Float64Array(2 * liftIds.length), gareY = new Float64Array(2 * liftIds.length);
    for (let k = 0; k < liftIds.length; k++) {
      const l = data.lifts[liftIds[k]];
      liftXY.push(projectPoints(l.pts, P));
      const lo = projectPoints([l.low, l.high], P);
      gareX[2 * k] = lo.x[0]; gareY[2 * k] = lo.y[0]; gareX[2 * k + 1] = lo.x[1]; gareY[2 * k + 1] = lo.y[1];
    }
    const gi = buildPointIndex(gareX, gareY);
    if (!gi.ok) return fail('domainIndex: ' + gi.error);

    const medalIds = d.medals.slice();
    const mp = projectPoints(medalIds.map((g) => data.medals[g].pt), P);
    /** @type {number[][]} */ const medalLifts = [];
    for (let m = 0; m < medalIds.length; m++) {
      /** @type {number[]} */ const ks = [];
      forEachNear(gi.data, mp.x[m], mp.y[m], params.medalLiftM, (g) => {
        if ((g & 1) === 1 && Math.hypot(gareX[g] - mp.x[m], gareY[g] - mp.y[m]) <= params.medalLiftM) ks.push(g >> 1);
      });
      ks.sort((a, b) => a - b);
      medalLifts.push(ks);
    }

    const a = projectPoints([[d.ext[1], d.ext[0]], [d.ext[3], d.ext[2]]], P);
    const value = {
      proj: P, pisteIds, pisteSet: ls.data, liftIds, liftXY, gareX, gareY, gareIndex: gi.data, medalIds, medalX: mp.x, medalY: mp.y, medalLifts,
      box: { x0: a.x[0], y0: a.y[0], x1: a.x[1], y1: a.y[1] },
    };
    d._idx = { key, value };
    return okr(value);
  } catch (e) {
    console.error('domains-data | domainIndex | di=%s | %s', String(di), emsg(e));
    return fail('domainIndex: ' + emsg(e));
  }
}
