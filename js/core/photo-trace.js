// @ts-check
/**
 * photo-trace.js — « sorties photo » dérivées : une photo géolocalisée compte comme un point de trace (Lot 3, partie A ;
 * docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md §A). Cœur pur : aucun DOM, aucun réseau, aucune base, aucune horloge.
 *
 * Décisions de Yanis (2026-12-14) :
 *  - une photo (`prov:'photo'`) dévoile un disque EXPLORÉ de `souvenirs.photoRadiusM` (50 m) : brouillard, % explorés, lieux (règle du centre
 *    à 42 m), XP de découverte, maîtrise, halo, titres ; PAS d'XP de distance ; elle ne rend pas une semaine « active » pour la série ;
 *  - l'épingle posée à la main (`prov:'declaree'`) reste sépia et SANS effet : `photoSorties` ne la lit jamais (filtre unique, testé) ;
 *  - aucun plafond d'XP (la revue d'import affiche le gain avant l'enregistrement).
 *
 * Mécanisme : chaque JOUR CIVIL (Europe/Paris, `dayKey`) de photos devient une pseudo-sortie `ph:AAAA-MM-JJ` (`ph:x` pour les photos sans date)
 * dont TOUS les segments sont des trous (classe 2). D'après `rasterizeTrack`, un trou ne marque que ses extrémités dans le plan EXPLORÉ, au rayon
 * de la config : chaque photo devient donc un disque, sans segment entre deux photos (relier deux photos inventerait un chemin à travers un
 * bâtiment ou un trajet en voiture), et 0 km d'effort (`humanM` exclut les trous). Le rayon propre (`radiusM`) et le marqueur `pseudoPhoto` sont
 * lus par `sortieCfg` (discover.js) : le rayon de 30 m des vraies traces et `configGridKey` ne changent pas.
 * Ces pseudo-sorties ne sont JAMAIS stockées (ni dans `sorties`, ni dans l'export) : recalculées à la demande depuis les points (source de vérité).
 *
 * Contrat : aucune fonction ne lève ; `photoSorties` et `photoSignatureText` sont des fonctions totales, `photoSignature` renvoie {ok, error, data}.
 */

import { dayKey } from './progress.js';
import { contentHash } from './dedup.js';

/** Identifiant de la pseudo-sortie des photos sans date. */
export const NO_DATE_ID = 'ph:x';

/**
 * Les points qui comptent comme des traces : les photos SEULES (filtre unique du modèle ; une épingle déclarée n'en fait jamais partie).
 * @param {{prov?:string}[]} points
 * @returns {any[]}
 */
export function photoPoints(points) {
  if (!Array.isArray(points)) return [];
  return points.filter((p) => p && p.prov === 'photo');
}

/**
 * Rayon (m) dévoilé autour d'une photo : `souvenirs.photoRadiusM` si valide, sinon `discovery.radiusM` (rayon d'une trace).
 * @param {{souvenirs?:{photoRadiusM?:number}, discovery:{radiusM:number}}} cfg
 * @returns {number}
 */
export function photoRadiusOf(cfg) {
  const r = cfg && cfg.souvenirs ? cfg.souvenirs.photoRadiusM : NaN;
  return Number.isFinite(r) && /** @type {number} */ (r) > 0 ? /** @type {number} */ (r) : cfg.discovery.radiusM;
}

/** Comparaison binaire d'identifiants (déterministe, indépendante de la locale). @param {string} a @param {string} b */
function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

/**
 * Construit les pseudo-sorties photo : une par jour civil Europe/Paris, plus `ph:x` pour les photos sans date. Déterministe : le résultat ne
 * dépend pas de l'ordre des points en entrée (points triés par (t, id) dans chaque jour). Les épingles (`prov !== 'photo'`) sont ignorées.
 * @param {any[]} points points du magasin `souvenirs` (micro-degrés entiers ; `t` en secondes Unix ou null)
 * @param {{souvenirs?:{photoRadiusM?:number}, discovery:{radiusM:number}}} cfg
 * @returns {{id:string, startTime:number|null, track:{lat:Int32Array, lon:Int32Array, t:Int32Array|null, cls:Uint8Array}, provenance:'photo', activityTypeRaw:null, durationS:number, modeOverride:null, pseudoPhoto:true, radiusM:number}[]}
 */
export function photoSorties(points, cfg) {
  try {
    const radiusM = photoRadiusOf(cfg);
    /** @type {Map<string, any[]>} */
    const byDay = new Map();
    for (const p of photoPoints(points)) {
      if (!Number.isInteger(p.lat) || !Number.isInteger(p.lon) || Math.abs(p.lat) > 90e6 || Math.abs(p.lon) > 180e6) continue; // point inutilisable : ignoré
      const day = typeof p.t === 'number' ? dayKey(p.t) : null;
      const key = day === null ? NO_DATE_ID : 'ph:' + day;
      const a = byDay.get(key);
      if (a) a.push(p); else byDay.set(key, [p]);
    }
    const out = [];
    for (const id of [...byDay.keys()].sort(cmp)) {
      const pts = /** @type {any[]} */ (byDay.get(id));
      // Tri total (t puis empreinte) : même résultat quel que soit l'ordre d'entrée.
      pts.sort((a, b) => ((a.t ?? Infinity) === (b.t ?? Infinity) ? cmp(String(a.id), String(b.id)) : (a.t ?? Infinity) - (b.t ?? Infinity)));
      const n = pts.length;
      const lat = new Int32Array(n), lon = new Int32Array(n);
      for (let i = 0; i < n; i++) { lat[i] = pts[i].lat; lon[i] = pts[i].lon; }
      const dated = id !== NO_DATE_ID;
      const startTime = dated ? /** @type {number} */ (pts[0].t) : null;
      /** @type {Int32Array|null} */
      let t = null;
      if (dated) {
        t = new Int32Array(n);
        for (let i = 0; i < n; i++) t[i] = /** @type {number} */ (pts[i].t) - /** @type {number} */ (startTime); // même jour : écart < 2^31
      }
      // Toutes les classes valent 2 (trou) : seules les extrémités sont marquées, au rayon de la photo, dans le plan EXPLORÉ.
      const cls = new Uint8Array(Math.max(0, n - 1)).fill(2);
      out.push({ id, startTime, track: { lat, lon, t, cls }, provenance: /** @type {'photo'} */ ('photo'), activityTypeRaw: /** @type {null} */ (null), durationS: 0, modeOverride: /** @type {null} */ (null), pseudoPhoto: /** @type {true} */ (true), radiusM });
    }
    return out;
  } catch (e) {
    console.error('photo-trace | sorties photo impossibles', e);
    return [];
  }
}

/**
 * Signature canonique (texte) de ce que les photos apportent au jeu : rayon effectif et liste triée des empreintes de photos. Indépendante de
 * l'ordre, et inchangée quand on ajoute ou retire une ÉPINGLE. À hacher (SHA-256) par l'appelant.
 * @param {any[]} points
 * @param {{souvenirs?:{photoRadiusM?:number}, discovery:{radiusM:number}}} cfg
 * @returns {string}
 */
export function photoSignatureText(points, cfg) {
  const ids = photoPoints(points).map((p) => String(p.id));
  ids.sort(cmp);
  return `ph1\n${photoRadiusOf(cfg)}\n${ids.join('\n')}`;
}

/**
 * SHA-256 de `photoSignatureText` : entre dans la clé de cache de la progression, du halo et dans l'état des plans.
 * @param {any[]} points
 * @param {{souvenirs?:{photoRadiusM?:number}, discovery:{radiusM:number}}} cfg
 * @returns {Promise<{ok:true,error:null,data:string}|{ok:false,error:string,data:null}>}
 */
export async function photoSignature(points, cfg) {
  try {
    return await contentHash(new TextEncoder().encode(photoSignatureText(points, cfg)));
  } catch (e) {
    return { ok: false, error: 'photoSignature: ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}
