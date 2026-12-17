// @ts-check
/**
 * souvenirs.js — points « souvenir » (voyages sans trace GPS), provenance, empreinte, dédoublonnage, groupes denses et zones
 * d'exclusion (docs/SPEC_SOUVENIRS.md §2, §3, §7 ; étape S4). Cœur pur : aucun DOM, aucun réseau, aucune base, aucune horloge
 * (la date d'ajout est fournie par l'appelant).
 *
 * Un souvenir n'apporte NI XP, NI lieu, NI maîtrise : ce module n'est importé par aucun code du rejeu (progress.js, poi.js,
 * mastery.js, discover.js). Isolation structurelle (SPEC §5), vérifiée par test.
 *
 * Point souvenir (le SEUL contenu stocké : jamais d'image, de vignette, de nom de fichier ni de modèle d'appareil) :
 *   {id, lat, lon, t, tEnd, tq, prov, r, batch, addedAt}
 *   id      empreinte (voir fingerprintOf) ; sert de clé de stockage
 *   lat/lon micro-degrés ENTIERS (comme les traces)
 *   t       secondes Unix (début) ou null ; tEnd : fin d'une période déclarée, ou null
 *   tq      qualité de la date : 'gps' | 'offset' | 'local' | 'none' (none <=> t = null)
 *   prov    'photo' | 'declaree'
 *   r       rayon en m propre à ce point (déclaré), ou null = rayon de config `souvenirs.radiusM`
 *   batch   identifiant du lot d'import (ou de la déclaration)
 *   addedAt secondes Unix de l'ajout
 *
 * Empreinte (SPEC §2, option B : position arrondie à 1e-5° ~ 1 m + date à la seconde ; stable entre appareils) :
 *   photo     `p:<latE5>:<lonE5>:<t|x>`
 *   déclaré   `d:<latE5>:<lonE5>:<t|x>[~<tEnd>]:<r|c>`  (écart à la spec : `~tEnd` ajouté quand une PÉRIODE est déclarée, sinon deux
 *             périodes de même début au même endroit seraient fusionnées ; `c` = rayon de config)
 * Deux photos de la même seconde au même mètre fusionnent (rafale) : sans effet sur la carte (un disque en double ne change pas
 * l'union), seulement sur les compteurs.
 *
 * Provenance des SORTIES (SPEC §3) : champ optionnel `provenance` ; absent => 'mesuree' (`provenanceOf`), aucune réécriture.
 *
 * Contrat : aucune fonction ne lève ; {ok, error, data}.
 */

import { haversineM } from './geo.js';

/** Provenances possibles d'une sortie (absent => 'mesuree'). */
export const SORTIE_PROVENANCES = Object.freeze(['mesuree', 'importee', 'photo', 'declaree']);
/** Provenances possibles d'un souvenir. */
export const SOUVENIR_PROVENANCES = Object.freeze(['photo', 'declaree']);
/** Qualités de date. */
export const TIME_QUALITIES = Object.freeze(['gps', 'offset', 'local', 'none']);
/** Bornes du rayon d'un souvenir (m) ; DOIT rester égal aux bornes de `souvenirs.radiusM` dans config.js. */
export const RADIUS_MIN_M = 50;
export const RADIUS_MAX_M = 1000;
/** Bornes des dates acceptées (s Unix) : 1970-01-01 .. 2100-01-01. Hors bornes = horloge d'appareil absurde. */
export const T_MIN = 0;
export const T_MAX = 4102444800;

/** @typedef {{id:string, lat:number, lon:number, t:number|null, tEnd:number|null, tq:'gps'|'offset'|'local'|'none', prov:'photo'|'declaree', r:number|null, batch:string, addedAt:number}} Souvenir */
/** @typedef {{id:string, lat:number, lon:number, r:number, createdAt:number}} Exclusion zone d'exclusion (micro-degrés, rayon m) */
/** @typedef {{ok:true,error:null,data:any}|{ok:false,error:string,data:null}} Result */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function fail(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Provenance d'une sortie : la valeur connue si présente, sinon 'mesuree' (toutes les sorties d'avant le champ sont mesurées).
 * Pure, ne lève jamais, ne réécrit rien.
 * @param {any} sortie
 * @returns {'mesuree'|'importee'|'photo'|'declaree'}
 */
export function provenanceOf(sortie) {
  const p = sortie && typeof sortie === 'object' ? sortie.provenance : undefined;
  return typeof p === 'string' && SORTIE_PROVENANCES.includes(p) ? /** @type {any} */ (p) : 'mesuree';
}

/** @param {number} micro micro-degrés entiers @returns {number} 1e-5° (~1 m) */
function e5(micro) { return Math.round(micro / 10); }

/**
 * Empreinte d'un point (voir en-tête). Ne valide pas : appeler `validateSouvenir` pour un point venu de l'extérieur.
 * @param {{lat:number, lon:number, t:number|null, tEnd?:number|null, prov:string, r?:number|null}} p
 * @returns {string}
 */
export function fingerprintOf(p) {
  const t = p.t === null || p.t === undefined ? 'x' : String(p.t);
  if (p.prov === 'declaree') {
    const te = p.tEnd === null || p.tEnd === undefined ? '' : '~' + p.tEnd;
    const r = p.r === null || p.r === undefined ? 'c' : String(p.r);
    return `d:${e5(p.lat)}:${e5(p.lon)}:${t}${te}:${r}`;
  }
  return `p:${e5(p.lat)}:${e5(p.lon)}:${t}`;
}

/** @param {any} v @returns {boolean} entier fini */
function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }

/**
 * Validation STRICTE d'un point tel qu'il est stocké ou lu dans une sauvegarde. Les champs en trop ne sont pas conservés
 * (on ne peut donc pas glisser un nom de fichier dans le magasin par ce chemin) ; une valeur invalide est refusée avec sa raison.
 * Un `id` fourni doit être égal à l'empreinte recalculée (sinon : donnée corrompue).
 * @param {any} input
 * @returns {{ok:true,error:null,data:Souvenir}|{ok:false,error:string,data:null}}
 */
export function validateSouvenir(input) {
  try {
    if (!input || typeof input !== 'object') return fail('souvenir invalide : objet attendu');
    const { lat, lon, t, tEnd, tq, prov, r, batch, addedAt } = input;
    if (!isInt(lat) || Math.abs(lat) > 90e6) return fail('latitude invalide (entier en micro-degrés, |lat| <= 90e6)');
    if (!isInt(lon) || Math.abs(lon) > 180e6) return fail('longitude invalide (entier en micro-degrés, |lon| <= 180e6)');
    const tt = t === undefined ? null : t;
    const te = tEnd === undefined ? null : tEnd;
    if (tt !== null && (!isInt(tt) || tt < T_MIN || tt > T_MAX)) return fail('date invalide (secondes Unix entre 1970 et 2100)');
    if (te !== null && (tt === null || !isInt(te) || te < tt || te > T_MAX)) return fail('fin de période invalide');
    if (!TIME_QUALITIES.includes(tq)) return fail('qualité de date inconnue');
    if ((tt === null) !== (tq === 'none')) return fail('qualité de date incohérente avec la date');
    if (!SOUVENIR_PROVENANCES.includes(prov)) return fail('provenance inconnue');
    const rr = r === undefined ? null : r;
    if (rr !== null && (!isInt(rr) || rr < RADIUS_MIN_M || rr > RADIUS_MAX_M)) return fail(`rayon invalide (entier entre ${RADIUS_MIN_M} et ${RADIUS_MAX_M} m, ou null)`);
    if (prov === 'photo' && (te !== null || rr !== null)) return fail('une photo n\'a ni période ni rayon propre');
    if (typeof batch !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(batch)) return fail('identifiant de lot invalide');
    if (!isInt(addedAt) || addedAt < 0) return fail('date d\'ajout invalide');
    const out = { id: '', lat, lon, t: tt, tEnd: te, tq, prov, r: rr, batch, addedAt };
    out.id = fingerprintOf(out);
    if (input.id !== undefined && input.id !== out.id) return fail('identifiant différent de l\'empreinte (donnée corrompue)');
    return { ok: true, error: null, data: /** @type {Souvenir} */ (out) };
  } catch (e) {
    return fail('validateSouvenir: ' + msg(e));
  }
}

/**
 * Fabrique un point souvenir. Indulgent sur la DATE seulement : une date absurde (horloge d'appareil, hors 1970-2100) devient
 * « sans date » plutôt que de faire perdre la position ; tout le reste est validé strictement (validateSouvenir).
 * @param {{lat:number, lon:number, t?:number|null, tEnd?:number|null, tq?:string, prov:string, r?:number|null, batch:string, addedAt:number}} input
 *   lat/lon en micro-degrés entiers
 * @returns {{ok:true,error:null,data:Souvenir}|{ok:false,error:string,data:null}}
 */
export function makeSouvenir(input) {
  try {
    if (!input || typeof input !== 'object') return fail('makeSouvenir: objet attendu');
    let { t, tEnd, tq } = input;
    if (t === undefined || t === null || !isInt(t) || t < T_MIN || t > T_MAX) { t = null; tEnd = null; tq = 'none'; }
    else if (tEnd !== undefined && tEnd !== null && (!isInt(tEnd) || tEnd < t || tEnd > T_MAX)) tEnd = null;
    return validateSouvenir({ ...input, t, tEnd: tEnd ?? null, tq: tq ?? (t === null ? 'none' : 'local') });
  } catch (e) {
    return fail('makeSouvenir: ' + msg(e));
  }
}

/**
 * Point souvenir d'une photo à partir du résultat de photo-meta (`latMicro`, `lonMicro`, `t`, `tq`). Sans position : ok:false.
 * @param {{hasLocation?:boolean, latMicro:number|null, lonMicro:number|null, t:number|null, tq:string}} meta
 * @param {{batch:string, addedAt:number}} ctx
 * @returns {{ok:true,error:null,data:Souvenir}|{ok:false,error:string,data:null}}
 */
export function souvenirFromPhoto(meta, ctx) {
  try {
    if (!meta || meta.latMicro === null || meta.lonMicro === null || meta.latMicro === undefined || meta.lonMicro === undefined) return fail('photo sans position');
    return makeSouvenir({ lat: meta.latMicro, lon: meta.lonMicro, t: meta.t, tq: meta.tq, prov: 'photo', r: null, batch: ctx.batch, addedAt: ctx.addedAt });
  } catch (e) {
    return fail('souvenirFromPhoto: ' + msg(e));
  }
}

/**
 * Point souvenir DÉCLARÉ (épingle : lieu, rayon, date ou période). Aucun texte libre (vie privée).
 * @param {{latDeg:number, lonDeg:number, radiusM?:number|null, t?:number|null, tEnd?:number|null}} d lat/lon en degrés ; t/tEnd en secondes Unix
 * @param {{batch:string, addedAt:number}} ctx
 * @returns {{ok:true,error:null,data:Souvenir}|{ok:false,error:string,data:null}}
 */
export function souvenirFromDeclaration(d, ctx) {
  try {
    if (!d || !Number.isFinite(d.latDeg) || !Number.isFinite(d.lonDeg)) return fail('déclaration : latitude / longitude invalides');
    if (Math.abs(d.latDeg) > 90 || Math.abs(d.lonDeg) > 180) return fail('déclaration : coordonnées hors du monde');
    const r = d.radiusM === undefined || d.radiusM === null ? null : Math.round(d.radiusM);
    // Une date déclarée refusée (hors bornes) est une ERREUR (le joueur l'a saisie), pas un « sans date » silencieux.
    if (d.t !== undefined && d.t !== null && (!isInt(d.t) || d.t < T_MIN || d.t > T_MAX)) return fail('déclaration : date hors 1970-2100');
    if (d.tEnd !== undefined && d.tEnd !== null && (d.t === undefined || d.t === null || !isInt(d.tEnd) || d.tEnd < d.t || d.tEnd > T_MAX)) return fail('déclaration : fin de période invalide');
    return makeSouvenir({
      lat: Math.round(d.latDeg * 1e6), lon: Math.round(d.lonDeg * 1e6), t: d.t ?? null, tEnd: d.tEnd ?? null,
      tq: d.t === undefined || d.t === null ? 'none' : 'local', prov: 'declaree', r, batch: ctx.batch, addedAt: ctx.addedAt,
    });
  } catch (e) {
    return fail('souvenirFromDeclaration: ' + msg(e));
  }
}

/**
 * Dédoublonnage par empreinte. Garde la première occurrence, conserve l'ordre.
 * @param {Souvenir[]} points
 * @param {Iterable<string>} [existingIds] identifiants déjà enregistrés (réimport : 0 nouveau)
 * @returns {{ok:true,error:null,data:{kept:Souvenir[], inBatch:number, alreadyStored:number}}|{ok:false,error:string,data:null}}
 */
export function dedupeSouvenirs(points, existingIds) {
  try {
    if (!Array.isArray(points)) return fail('dedupeSouvenirs: tableau attendu');
    const stored = existingIds instanceof Set ? existingIds : new Set(existingIds ?? []);
    const seen = new Set();
    /** @type {Souvenir[]} */
    const kept = [];
    let inBatch = 0, alreadyStored = 0;
    for (const p of points) {
      if (stored.has(p.id)) { alreadyStored++; continue; }
      if (seen.has(p.id)) { inBatch++; continue; }
      seen.add(p.id);
      kept.push(p);
    }
    return { ok: true, error: null, data: { kept, inBatch, alreadyStored } };
  } catch (e) {
    return fail('dedupeSouvenirs: ' + msg(e));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Groupes denses (domicile, travail) — SPEC §7 : PROPOSÉS au joueur, jamais exclus d'office.

const M_PER_DEG = 111320;
/** Facteurs de grille : une ligne = R mètres de latitude ; une colonne = R mètres de longitude de SA bande de 1° (cos au milieu). */
const KEY_IX = 8388608; // 2^23 : ix < 2^23 tant que R >= 10 m
const KEY_BAND = 2097152; // 2^21 : iy < 2^21 tant que R >= 10 m

/**
 * Repère les groupes denses : un groupe = au moins `clusterMinCount` points dans un cercle de rayon `clusterRadiusM`.
 * Méthode : points rangés dans une grille de cellules de R mètres ; les cellules sont examinées par voisinage 3x3 décroissant ;
 * à partir du premier point de la cellule, centre ramené 3 fois à la moyenne des points à moins de R, puis le groupe est
 * accepté s'il contient assez de points (ces points ne servent plus aux groupes suivants). Pas de chaînage de proche en proche :
 * une longue rue de photos ne devient pas un groupe. Coût ~ O(n) hors voisinages très peuplés. Résultat déterministe.
 * Cette fonction ne décide rien : elle PROPOSE (cases non cochées par défaut côté interface).
 * @param {Souvenir[]} points
 * @param {{clusterRadiusM:number, clusterMinCount:number}} opts
 * @returns {{ok:true,error:null,data:{id:string, lat:number, lon:number, r:number, count:number, tMin:number|null, tMax:number|null, indices:number[]}[]}|{ok:false,error:string,data:null}}
 *   lat/lon : centre en micro-degrés ; r : rayon du cercle proposé (m) ; indices : positions dans `points` ; triés par effectif décroissant
 */
export function findDenseClusters(points, opts) {
  try {
    if (!Array.isArray(points)) return fail('findDenseClusters: tableau attendu');
    if (!opts || !Number.isFinite(opts.clusterRadiusM) || opts.clusterRadiusM < 10 || opts.clusterRadiusM > 5000) return fail('findDenseClusters: clusterRadiusM entre 10 et 5000 m attendu');
    if (!Number.isInteger(opts.clusterMinCount) || opts.clusterMinCount < 2) return fail('findDenseClusters: clusterMinCount entier >= 2 attendu');
    const R = opts.clusterRadiusM, minCount = opts.clusterMinCount, n = points.length;
    if (n < minCount) return { ok: true, error: null, data: [] };
    const lat = new Float64Array(n), lon = new Float64Array(n);
    const band = new Int16Array(n);
    /** @type {Map<number, number[]>} cellule -> indices de points */
    const cells = new Map();
    const kxOfBand = (/** @type {number} */ b) => M_PER_DEG * Math.cos((b + 0.5 - 90) * Math.PI / 180);
    const kx = new Float64Array(180);
    for (let b = 0; b < 180; b++) kx[b] = kxOfBand(b);
    /** @param {number} b @param {number} la @param {number} lo @returns {{iy:number, ix:number}} */
    const cellIn = (b, la, lo) => ({ iy: Math.floor((la + 90) * M_PER_DEG / R), ix: Math.floor((lo + 180) * kx[b] / R) });
    const keyOf = (/** @type {number} */ b, /** @type {number} */ iy, /** @type {number} */ ix) => (b * KEY_BAND + iy) * KEY_IX + ix;
    for (let i = 0; i < n; i++) {
      const p = points[i];
      lat[i] = p.lat / 1e6; lon[i] = p.lon / 1e6;
      const b = Math.min(179, Math.max(0, Math.floor(lat[i] + 90)));
      band[i] = b;
      const c = cellIn(b, lat[i], lon[i]);
      const k = keyOf(b, c.iy, c.ix);
      const list = cells.get(k);
      if (list) list.push(i); else cells.set(k, [i]);
    }
    /**
     * Points des cellules du voisinage 3x3 d'un emplacement (bandes voisines incluses si on est près d'une frontière de bande).
     * @param {number} la @param {number} lo @param {number} b
     * @param {(i:number)=>void} visit
     */
    const forNeighborhood = (la, lo, b, visit) => {
      const dN = (la + 90 - b) * M_PER_DEG; // distance (m) à la frontière sud de la bande
      const bands = [b];
      if (dN < 2 * R && b > 0) bands.push(b - 1);
      if ((1 - (la + 90 - b)) * M_PER_DEG < 2 * R && b < 179) bands.push(b + 1);
      for (const bb of bands) {
        const c = cellIn(bb, la, lo);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const list = cells.get(keyOf(bb, c.iy + dy, c.ix + dx));
          if (list) for (const i of list) visit(i);
        }
      }
    };
    // Cellules candidates : voisinage 3x3 d'au moins minCount points, examinées par effectif décroissant.
    /** @type {{key:number, rep:number, nb:number}[]} */
    const cands = [];
    for (const [key, list] of cells) {
      const rep = list[0];
      let nb = 0;
      forNeighborhood(lat[rep], lon[rep], band[rep], () => { nb++; });
      if (nb >= minCount) cands.push({ key, rep, nb });
    }
    cands.sort((a, b) => b.nb - a.nb || a.key - b.key);
    const alive = new Uint8Array(n).fill(1);
    /** @type {{id:string, lat:number, lon:number, r:number, count:number, tMin:number|null, tMax:number|null, indices:number[]}[]} */
    const out = [];
    for (const cand of cands) {
      // Centre de départ : premier point encore libre de la cellule germe.
      const seedList = /** @type {number[]} */ (cells.get(cand.key));
      let seed = -1;
      for (const i of seedList) if (alive[i]) { seed = i; break; }
      if (seed < 0) continue;
      /** @type {number[]} */
      const near = [];
      forNeighborhood(lat[seed], lon[seed], band[seed], (i) => { if (alive[i]) near.push(i); });
      if (near.length < minCount) continue;
      let cla = lat[seed], clo = lon[seed];
      /** @type {number[]} */
      let members = [];
      for (let it = 0; it < 3; it++) {
        const ky = M_PER_DEG, kxm = M_PER_DEG * Math.cos(cla * Math.PI / 180);
        members = [];
        let sa = 0, so = 0;
        for (const i of near) {
          const dy = (lat[i] - cla) * ky, dx = (lon[i] - clo) * kxm;
          if (dx * dx + dy * dy <= R * R) { members.push(i); sa += lat[i]; so += lon[i]; }
        }
        if (members.length === 0) break;
        cla = sa / members.length; clo = so / members.length;
      }
      // Dernier recensement autour du centre final (le centre a bougé à la dernière itération).
      const ky = M_PER_DEG, kxm = M_PER_DEG * Math.cos(cla * Math.PI / 180);
      members = near.filter((i) => { const dy = (lat[i] - cla) * ky, dx = (lon[i] - clo) * kxm; return dx * dx + dy * dy <= R * R; });
      if (members.length < minCount) continue;
      let tMin = null, tMax = null;
      for (const i of members) {
        alive[i] = 0;
        const t = points[i].t;
        if (t !== null) { if (tMin === null || t < tMin) tMin = t; if (tMax === null || t > tMax) tMax = t; }
      }
      members.sort((a, b) => a - b);
      out.push({ id: '', lat: Math.round(cla * 1e6), lon: Math.round(clo * 1e6), r: R, count: members.length, tMin, tMax, indices: members });
    }
    out.sort((a, b) => b.count - a.count || a.lat - b.lat || a.lon - b.lon);
    out.forEach((c, k) => { c.id = 'k' + (k + 1); });
    return { ok: true, error: null, data: out };
  } catch (e) {
    return fail('findDenseClusters: ' + msg(e));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Zones d'exclusion mémorisées localement (SPEC §7) : stockées dans `meta`, JAMAIS exportées, supprimables.

/**
 * Fabrique une zone d'exclusion (cercle).
 * @param {{lat:number, lon:number, r:number}} z lat/lon en micro-degrés entiers ; r en m (10..5000)
 * @param {number} createdAt secondes Unix
 * @returns {{ok:true,error:null,data:Exclusion}|{ok:false,error:string,data:null}}
 */
export function makeExclusion(z, createdAt) {
  try {
    if (!z || !isInt(z.lat) || Math.abs(z.lat) > 90e6 || !isInt(z.lon) || Math.abs(z.lon) > 180e6) return fail('zone d\'exclusion : position invalide');
    if (!Number.isFinite(z.r) || z.r < 10 || z.r > 5000) return fail('zone d\'exclusion : rayon entre 10 et 5000 m attendu');
    if (!isInt(createdAt) || createdAt < 0) return fail('zone d\'exclusion : date de création invalide');
    const r = Math.round(z.r);
    return { ok: true, error: null, data: { id: `x:${e5(z.lat)}:${e5(z.lon)}:${r}`, lat: z.lat, lon: z.lon, r, createdAt } };
  } catch (e) {
    return fail('makeExclusion: ' + msg(e));
  }
}

/**
 * Valide une liste de zones lue en base (donnée locale : une entrée invalide est écartée et comptée, le reste est gardé).
 * @param {any} list
 * @returns {{ok:true,error:null,data:{zones:Exclusion[], invalid:number}}|{ok:false,error:string,data:null}}
 */
export function loadExclusions(list) {
  try {
    if (list === null || list === undefined) return { ok: true, error: null, data: { zones: [], invalid: 0 } };
    if (!Array.isArray(list)) return fail('zones d\'exclusion : tableau attendu');
    /** @type {Exclusion[]} */
    const zones = [];
    const ids = new Set();
    let invalid = 0;
    for (const z of list) {
      const r = z ? makeExclusion(z, z.createdAt) : fail('vide');
      if (!r.ok || ids.has(r.data.id)) { invalid++; continue; }
      ids.add(r.data.id); zones.push(r.data);
    }
    return { ok: true, error: null, data: { zones, invalid } };
  } catch (e) {
    return fail('loadExclusions: ' + msg(e));
  }
}

/**
 * Retire les points situés dans une zone d'exclusion mémorisée. Point jeté = jamais stocké.
 * @param {Souvenir[]} points
 * @param {Exclusion[]} zones
 * @returns {{ok:true,error:null,data:{kept:Souvenir[], excluded:number}}|{ok:false,error:string,data:null}}
 */
export function applyExclusions(points, zones) {
  try {
    if (!Array.isArray(points) || !Array.isArray(zones)) return fail('applyExclusions: tableaux attendus');
    if (zones.length === 0) return { ok: true, error: null, data: { kept: points.slice(), excluded: 0 } };
    /** @type {Souvenir[]} */
    const kept = [];
    let excluded = 0;
    for (const p of points) {
      let inside = false;
      for (const z of zones) {
        // Pré-filtre en degrés (évite la trigonométrie de haversine pour l'immense majorité des points lointains).
        if (Math.abs(p.lat - z.lat) / 1e6 * M_PER_DEG > z.r * 1.5) continue;
        if (haversineM(p.lat / 1e6, p.lon / 1e6, z.lat / 1e6, z.lon / 1e6) <= z.r) { inside = true; break; }
      }
      if (inside) excluded++; else kept.push(p);
    }
    return { ok: true, error: null, data: { kept, excluded } };
  } catch (e) {
    return fail('applyExclusions: ' + msg(e));
  }
}
