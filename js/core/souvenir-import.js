// @ts-check
/**
 * souvenir-import.js — du résultat de la lecture des photos à la liste de points à ÉCRIRE, avec l'écran de revue
 * (docs/SPEC_SOUVENIRS.md §7, §8 ; étape S9). Cœur pur : aucune base, aucune horloge (l'appelant fournit `addedAt` et le nonce
 * du lot), aucun DOM.
 *
 * RIEN N'EST ENREGISTRÉ AVANT VALIDATION : ce module ne fait que préparer. `buildImportReview` calcule ce que l'écran de revue
 * montre (comptes, doublons, points retirés par les zones mémorisées, groupes denses PROPOSÉS, points hors carte) ;
 * `applyReviewChoices` applique les choix du joueur (groupes à exclure, zones à mémoriser) et rend les points à écrire.
 * Un groupe dense n'est jamais exclu d'office : seul un choix explicite l'exclut ; un point exclu est jeté, jamais stocké.
 *
 * Contrat : aucune fonction ne lève ; {ok, error, data}.
 */

import { souvenirFromPhoto, dedupeSouvenirs, findDenseClusters, applyExclusions, makeExclusion } from './souvenirs.js';
import { TQ_CODES } from './photo-extract.js';

/** @typedef {import('./souvenirs.js').Souvenir} Souvenir */
/** @typedef {import('./souvenirs.js').Exclusion} Exclusion */
/**
 * @typedef {Object} ReviewCluster
 * @property {string} id identifiant local au lot ('k1', 'k2'...)
 * @property {number} lat centre (micro-degrés) @property {number} lon
 * @property {number} r rayon du cercle proposé (m)
 * @property {number} count effectif
 * @property {number|null} tMin plus ancienne date du groupe (s Unix) @property {number|null} tMax
 * @property {boolean|null} inMap le centre est-il dans une zone installée ? null si non évalué (pas de `locate`)
 * @property {number[]} indices positions dans `review.fresh`
 */
/**
 * @typedef {Object} ImportReview
 * @property {string} batch @property {number} addedAt
 * @property {{files:number, withPosition:number, withoutPosition:number, errors:number, points:number, invalidPoints:number}} counts
 *   files = fichiers lus ; points = points valides issus des photos localisées
 * @property {number} inBatch doublons à l'intérieur du lot (rafales, même seconde et même mètre)
 * @property {number} alreadyStored points déjà enregistrés (réimport : 0 nouveau)
 * @property {number} excludedByZones points retirés par une zone d'exclusion mémorisée
 * @property {Souvenir[]} fresh points nouveaux (avant le choix des groupes à exclure)
 * @property {ReviewCluster[]} clusters groupes denses proposés (cases NON cochées par défaut côté interface)
 * @property {{inMap:number, outside:number}|null} placement répartition de `fresh` dans / hors des zones installées (null si non évalué)
 */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function fail(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Identifiant d'un lot d'import ou d'une déclaration.
 * @param {number} addedAt secondes Unix
 * @param {string} nonce 1 à 16 caractères [a-z0-9] (aléa fourni par l'appelant)
 * @returns {{ok:true,error:null,data:string}|{ok:false,error:string,data:null}}
 */
export function makeBatchId(addedAt, nonce) {
  if (!Number.isInteger(addedAt) || addedAt < 0 || typeof nonce !== 'string' || !/^[a-z0-9]{1,16}$/.test(nonce)) return fail('makeBatchId: date entière et nonce [a-z0-9]{1,16} attendus');
  return { ok: true, error: null, data: `b${addedAt.toString(36)}-${nonce}` };
}

/**
 * Convertit les tableaux compacts d'extractPhotoPoints en points souvenir (provenance 'photo'). Un point inutilisable
 * (position hors du monde) est compté dans `invalid` et ignoré ; une date absurde devient « sans date ».
 * @param {import('./photo-extract.js').ExtractedPhotos} photos
 * @param {{batch:string, addedAt:number}} ctx
 * @returns {{ok:true,error:null,data:{points:Souvenir[], invalid:number}}|{ok:false,error:string,data:null}}
 */
export function pointsFromPhotos(photos, ctx) {
  try {
    if (!photos || !Number.isInteger(photos.n) || photos.lat.length < photos.n || photos.lon.length < photos.n) return fail('pointsFromPhotos: tableaux invalides');
    /** @type {Souvenir[]} */
    const points = [];
    let invalid = 0;
    for (let i = 0; i < photos.n; i++) {
      const tv = photos.t[i];
      const r = souvenirFromPhoto({
        latMicro: photos.lat[i], lonMicro: photos.lon[i],
        t: Number.isFinite(tv) ? tv : null, tq: TQ_CODES[photos.tq[i]] ?? 'none',
      }, ctx);
      if (r.ok) points.push(r.data); else invalid++;
    }
    return { ok: true, error: null, data: { points, invalid } };
  } catch (e) {
    return fail('pointsFromPhotos: ' + msg(e));
  }
}

/**
 * Prépare l'écran de revue d'un import (AUCUNE écriture).
 * Ordre : doublons (dans le lot puis déjà enregistrés) -> zones d'exclusion mémorisées -> groupes denses PROPOSÉS.
 * @param {Souvenir[]} points points candidats (pointsFromPhotos)
 * @param {{batch:string, addedAt:number, counts:{files:number, withPosition:number, withoutPosition:number, errors:number, invalidPoints?:number},
 *   existingIds?:Iterable<string>, exclusions?:Exclusion[], cluster:{clusterRadiusM:number, clusterMinCount:number},
 *   locate?:(latMicro:number, lonMicro:number)=>boolean}} o
 *   locate : (injecté) le point est-il dans une zone installée ? sert à « groupe hors carte n° 2 » et au compte « hors carte »
 * @returns {{ok:true,error:null,data:ImportReview}|{ok:false,error:string,data:null}}
 */
export function buildImportReview(points, o) {
  try {
    if (!Array.isArray(points) || !o || !o.counts || !o.cluster) return fail('buildImportReview: arguments invalides');
    const d = dedupeSouvenirs(points, o.existingIds);
    if (!d.ok) return d;
    const ex = applyExclusions(d.data.kept, o.exclusions ?? []);
    if (!ex.ok) return ex;
    const fresh = ex.data.kept;
    const cl = findDenseClusters(fresh, o.cluster);
    if (!cl.ok) return cl;
    const loc = o.locate;
    /** @type {ReviewCluster[]} */
    const clusters = cl.data.map((c) => ({
      id: c.id, lat: c.lat, lon: c.lon, r: c.r, count: c.count, tMin: c.tMin, tMax: c.tMax,
      inMap: loc ? !!loc(c.lat, c.lon) : null, indices: c.indices,
    }));
    /** @type {{inMap:number, outside:number}|null} */
    let placement = null;
    if (loc) {
      let inMap = 0;
      for (const p of fresh) if (loc(p.lat, p.lon)) inMap++;
      placement = { inMap, outside: fresh.length - inMap };
    }
    return {
      ok: true, error: null,
      data: {
        batch: o.batch, addedAt: o.addedAt,
        counts: { files: o.counts.files, withPosition: o.counts.withPosition, withoutPosition: o.counts.withoutPosition, errors: o.counts.errors, points: points.length, invalidPoints: o.counts.invalidPoints ?? 0 },
        inBatch: d.data.inBatch, alreadyStored: d.data.alreadyStored, excludedByZones: ex.data.excluded, fresh, clusters, placement,
      },
    };
  } catch (e) {
    return fail('buildImportReview: ' + msg(e));
  }
}

/**
 * Applique les choix du joueur sur la revue : groupes à exclure (leurs points sont jetés) et, parmi eux, ceux dont la zone est
 * à mémoriser pour les imports suivants. Rend les points à écrire. Par défaut (aucun choix) : TOUT est gardé.
 * @param {ImportReview} review
 * @param {{exclude?:string[], remember?:string[], createdAt:number}} choices
 *   exclude : ids de groupes à exclure ; remember : sous-ensemble de `exclude` dont la zone est mémorisée ; createdAt : s Unix
 * @returns {{ok:true,error:null,data:{points:Souvenir[], excluded:number, zonesToRemember:Exclusion[]}}|{ok:false,error:string,data:null}}
 */
export function applyReviewChoices(review, choices) {
  try {
    if (!review || !Array.isArray(review.fresh) || !Array.isArray(review.clusters) || !choices) return fail('applyReviewChoices: arguments invalides');
    const exclude = new Set(choices.exclude ?? []), remember = new Set(choices.remember ?? []);
    const known = new Map(review.clusters.map((c) => [c.id, c]));
    for (const id of exclude) if (!known.has(id)) return fail(`applyReviewChoices: groupe inconnu « ${id} »`);
    for (const id of remember) if (!exclude.has(id)) return fail(`applyReviewChoices: le groupe « ${id} » ne peut être mémorisé sans être exclu`);
    const drop = new Uint8Array(review.fresh.length);
    for (const id of exclude) for (const i of /** @type {ReviewCluster} */ (known.get(id)).indices) drop[i] = 1;
    /** @type {Souvenir[]} */
    const points = [];
    let excluded = 0;
    for (let i = 0; i < review.fresh.length; i++) { if (drop[i]) excluded++; else points.push(review.fresh[i]); }
    /** @type {Exclusion[]} */
    const zonesToRemember = [];
    for (const id of remember) {
      const c = /** @type {ReviewCluster} */ (known.get(id));
      const z = makeExclusion({ lat: c.lat, lon: c.lon, r: c.r }, choices.createdAt);
      if (!z.ok) return fail('applyReviewChoices: ' + z.error);
      zonesToRemember.push(z.data);
    }
    return { ok: true, error: null, data: { points, excluded, zonesToRemember } };
  } catch (e) {
    return fail('applyReviewChoices: ' + msg(e));
  }
}
