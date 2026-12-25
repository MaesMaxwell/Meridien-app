// @ts-check
/**
 * backup.js — sauvegarde JSON complète (export), lecture et validation d'une sauvegarde (réimport), téléchargement local.
 *
 * Format (produit par Store.exportAll, version 2 ; la version 1 reste LUE) :
 *   v1 : {format:'meridien-export', version:1, exportedAt, gridKey, settings, sorties:[Sortie avec track en base64]}
 *   v2 : v1 avec version:2 + `souvenirs`:[{id, lat, lon, t, tEnd, tq, prov, r, batch, addedAt}] (core/souvenirs.js) ; une sortie peut
 *        porter un champ `provenance` ('mesuree' | 'importee' | 'photo' | 'declaree'), absent = mesurée.
 *        Champ FACULTATIF `recompenses` : {format, ouvertes} (récompenses d'itinéraire ouvertes, core/recompenses.js). Abîmé, il est
 *        ignoré (compté dans `invalidRecompenses`) sans empêcher la lecture des sorties et des souvenirs.
 *   track.lat / track.lon / track.t : octets des Int32Array en base64 (little-endian), track.cls : octets Uint8 en base64.
 * Pourquoi une v2 et non une v1 enrichie : l'ancien code, qui n'accepte que version 1, REFUSE une sauvegarde v2 avec son message
 * habituel ; une v1 enrichie serait lue par lui en PERDANT les souvenirs sans rien dire. Les zones d'exclusion (domicile, travail)
 * ne sont jamais exportées. Une version inconnue (3, ...) est refusée.
 * Rien ne quitte l'appareil : l'export est un fichier téléchargé localement, le réimport lit un fichier choisi par l'utilisateur.
 * Les réglages contenus dans la sauvegarde ne sont PAS réappliqués au réimport (seules les sorties le sont).
 *
 * Contrat : ne lève jamais ; {ok, error, data}.
 */

import { validateSouvenir, SORTIE_PROVENANCES } from '../core/souvenirs.js';
import { lireEtat } from '../core/recompenses.js';

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

const SOURCES = ['gpx', 'tcx', 'fit', 'strava', 'apple', 'live'];
const MODES = ['humain', 'mixte', 'vehicule'];

/**
 * Base64 -> octets.
 * @param {string} s
 * @returns {Uint8Array}
 */
function fromBase64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Déclenche le téléchargement d'un fichier JSON (lien temporaire sur un Blob local).
 * @param {unknown} obj
 * @param {string} fileName
 * @returns {{ok:true,error:null,data:{bytes:number}}|{ok:false,error:string,data:null}}
 */
export function downloadJson(obj, fileName) {
  try {
    const text = JSON.stringify(obj);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fileName; a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Libération différée : certains navigateurs lisent l'URL après le retour du clic.
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { console.error('backup | libération de l\'URL du fichier impossible (déjà libérée ?) | file=%s', fileName, e); } }, 30000);
    return { ok: true, error: null, data: { bytes: blob.size } };
  } catch (e) {
    console.error('backup | téléchargement impossible', e);
    return bad('téléchargement impossible : ' + msg(e));
  }
}

/** Nom de fichier daté : meridien-sauvegarde-2026-12-12.json */
export function backupFileName() {
  const d = new Date();
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `meridien-sauvegarde-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`;
}

/**
 * Valide et décode une sauvegarde. Une sortie illisible n'empêche pas les autres (elle est listée dans `invalid`).
 * @param {string} text contenu du fichier
 * @returns {{ok:true,error:null,data:{sorties:any[], invalid:{id:string,reason:string}[], exportedAt:string|null, version:1|2, souvenirs:any[], invalidSouvenirs:{id:string,reason:string}[], recompenses:import('../core/recompenses.js').Etat|null, invalidRecompenses:number}}|{ok:false,error:string,data:null}}
 *   souvenirs : points validés (liste vide pour une v1) ; une v1 est lue sans souvenir, une v2 exige la liste `souvenirs`.
 *   Un point illisible n'empêche pas les autres (il est listé dans invalidSouvenirs, comme les sorties dans invalid).
 */
export function decodeBackup(text) {
  try {
    let j;
    try { j = JSON.parse(text); } catch (e) { return bad('ce fichier n\'est pas un JSON valide (' + msg(e) + ')'); }
    if (!j || typeof j !== 'object' || j.format !== 'meridien-export') return bad('ce fichier n\'est pas une sauvegarde Méridien (champ « format » absent ou différent).');
    if (j.version !== 1 && j.version !== 2) return bad(`version de sauvegarde non prise en charge : ${JSON.stringify(j.version)} (attendu : 1 ou 2).`);
    if (!Array.isArray(j.sorties)) return bad('sauvegarde illisible : liste de sorties absente.');
    if (j.version === 2 && !Array.isArray(j.souvenirs)) return bad('sauvegarde illisible : liste de souvenirs absente (version 2).');
    /** @type {any[]} */
    const sorties = [];
    /** @type {{id:string,reason:string}[]} */
    const invalid = [];
    for (let i = 0; i < j.sorties.length; i++) {
      const s = j.sorties[i];
      const id = s && typeof s.id === 'string' ? s.id : `#${i}`;
      try {
        const why = checkMeta(s);
        if (why) { invalid.push({ id, reason: why }); continue; }
        const tr = s.track;
        const latB = fromBase64(tr.lat), lonB = fromBase64(tr.lon), clsB = fromBase64(tr.cls);
        if (latB.length % 4 || lonB.length % 4) { invalid.push({ id, reason: 'trace tronquée (octets non multiples de 4)' }); continue; }
        const lat = new Int32Array(latB.buffer, 0, latB.length / 4), lon = new Int32Array(lonB.buffer, 0, lonB.length / 4);
        const n = lat.length;
        if (lon.length !== n || n < 2 || clsB.length !== n - 1) { invalid.push({ id, reason: 'longueurs de trace incohérentes' }); continue; }
        /** @type {Int32Array|null} */
        let t = null;
        if (tr.t !== null && tr.t !== undefined) {
          const tB = fromBase64(tr.t);
          if (tB.length % 4 || tB.length / 4 !== n) { invalid.push({ id, reason: 'horodatages incohérents' }); continue; }
          t = new Int32Array(tB.buffer, 0, n);
        }
        for (let k = 0; k < n; k++) {
          if (Math.abs(lat[k]) > 90e6 || Math.abs(lon[k]) > 180e6) { invalid.push({ id, reason: 'coordonnées hors limites' }); throw new Error('skip'); }
        }
        for (let k = 0; k < clsB.length; k++) if (clsB[k] > 2) { invalid.push({ id, reason: 'classe de segment invalide' }); throw new Error('skip'); }
        /** @type {any} */
        const out = {
          id: s.id, source: s.source, fileName: String(s.fileName ?? ''), startTime: s.startTime === null ? null : s.startTime,
          durationS: s.durationS, distanceM: s.distanceM, activityTypeRaw: s.activityTypeRaw ?? null, modeAuto: s.modeAuto,
          modeOverride: s.modeOverride ?? null, contentHash: s.contentHash, track: { lat, lon, t, cls: clsB },
        };
        // Provenance : conservée SEULEMENT si présente (absent = mesurée, jamais réécrit : l'aller-retour reste identique).
        if (s.provenance !== undefined) out.provenance = s.provenance;
        sorties.push(out);
      } catch (e) {
        if (!(e instanceof Error && e.message === 'skip')) invalid.push({ id, reason: 'illisible : ' + msg(e) });
      }
    }
    // Souvenirs (v2) : validation stricte point par point ; seuls les champs du modèle sont gardés (aucun nom de fichier, aucune image).
    /** @type {any[]} */
    const souvenirs = [];
    /** @type {{id:string,reason:string}[]} */
    const invalidSouvenirs = [];
    const seen = new Set();
    if (j.version === 2) {
      for (let i = 0; i < j.souvenirs.length; i++) {
        const p = j.souvenirs[i];
        const id = p && typeof p.id === 'string' ? p.id : `#${i}`;
        const v = validateSouvenir(p);
        if (!v.ok) { invalidSouvenirs.push({ id, reason: v.error }); continue; }
        if (seen.has(v.data.id)) continue; // doublon dans le fichier : une seule copie (même empreinte = même point)
        seen.add(v.data.id);
        souvenirs.push(v.data);
      }
    }
    /** @type {import('../core/recompenses.js').Etat|null} */
    let recompenses = null;
    let invalidRecompenses = 0;
    if (j.recompenses !== undefined && j.recompenses !== null) {
      const e = lireEtat(j.recompenses);
      if (e.ok) { recompenses = e.data.etat; invalidRecompenses = e.data.ignorees; } else invalidRecompenses = 1;
    }
    return { ok: true, error: null, data: { sorties, invalid, exportedAt: typeof j.exportedAt === 'string' ? j.exportedAt : null, version: j.version, souvenirs, invalidSouvenirs, recompenses, invalidRecompenses } };
  } catch (e) {
    console.error('backup | lecture impossible', e);
    return bad('lecture de la sauvegarde impossible : ' + msg(e));
  }
}

/**
 * Contrôle des métadonnées d'une sortie.
 * @param {any} s
 * @returns {string|null} raison du refus, ou null si valide
 */
function checkMeta(s) {
  if (!s || typeof s !== 'object') return 'entrée invalide';
  if (typeof s.id !== 'string' || !/^[0-9a-f]{8,64}$/i.test(s.id)) return 'identifiant invalide';
  if (typeof s.contentHash !== 'string' || s.contentHash.length < 8) return 'empreinte de contenu absente';
  if (!SOURCES.includes(s.source)) return 'source inconnue';
  if (!MODES.includes(s.modeAuto)) return 'mode détecté invalide';
  if (s.modeOverride !== null && s.modeOverride !== undefined && s.modeOverride !== 'humain' && s.modeOverride !== 'vehicule') return 'mode corrigé invalide';
  if (s.provenance !== undefined && !SORTIE_PROVENANCES.includes(s.provenance)) return 'provenance inconnue';
  if (s.startTime !== null && !Number.isFinite(s.startTime)) return 'date de départ invalide';
  if (!Number.isFinite(s.durationS) || !Number.isFinite(s.distanceM)) return 'durée ou distance invalide';
  const t = s.track;
  if (!t || typeof t.lat !== 'string' || typeof t.lon !== 'string' || typeof t.cls !== 'string') return 'trace absente';
  return null;
}

/** Clé du navigateur : instant (ms) du dernier fichier de sauvegarde produit sur cet appareil. */
const BACKUP_AT_KEY = 'meridien.sauvegarde.le';
/** Au-delà de ce nombre de jours, la sauvegarde est à refaire (docs/CONCEPTION_INTERFACE_PLAQUE.md §5.1). */
export const BACKUP_MAX_AGE_DAYS = 14;

/**
 * Note qu'une sauvegarde vient d'être téléchargée.
 * @param {number} [now] ms
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function noteBackup(now = Date.now()) {
  try {
    window.localStorage.setItem(BACKUP_AT_KEY, String(now));
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('backup | date de sauvegarde non notée', e);
    return bad('date de sauvegarde non notée : ' + msg(e));
  }
}

/**
 * Âge de la dernière sauvegarde notée.
 * @param {number} [now] ms
 * @returns {{ok:true,error:null,data:{days:number|null, stale:boolean}}|{ok:false,error:string,data:null}}
 *   days = null : aucune sauvegarde notée ici (compte comme à refaire).
 */
export function backupAge(now = Date.now()) {
  try {
    const at = Number(window.localStorage.getItem(BACKUP_AT_KEY) || NaN);
    const days = Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 86400000)) : null;
    return { ok: true, error: null, data: { days, stale: days === null || days > BACKUP_MAX_AGE_DAYS } };
  } catch (e) {
    console.error('backup | date de sauvegarde illisible', e);
    return bad('date de sauvegarde illisible : ' + msg(e));
  }
}
