// @ts-check
/**
 * import.js — orchestration pure de l'import (ARCHITECTURE §4, §11). Pas de DOM, pas de réseau, pas de stockage.
 *
 * Entrées : liste de {name, source} où `source` est une ByteSource (voir parse/container.js : {size, read(offset,length)})
 *           ou {name, bytes:Uint8Array} (pratique en test) ; l'index de dédoublonnage existant ; la Config.
 * Ce que gère importFiles :
 *   - fichiers isolés .gpx / .tcx (+ .gz) ; .fit : compté « non supporté » (parse/fit.js, point d'extension) ;
 *   - ZIP générique de traces ; ZIP imbriqués (profondeur max 3) ;
 *   - ZIP Strava (activities.csv repéré => le type d'activité du CSV prime sur celui du fichier) ;
 *   - ZIP Apple Santé (export.xml balayé en flux => type et fichier GPX de chaque séance) ;
 *   - par fichier : classification véhicule, trous, simplification, encodage, dédoublonnage ; une erreur sur un fichier
 *     n'arrête JAMAIS le lot (elle est listée dans `errors`).
 *
 * Sortie (data) :
 *   sorties : Sortie[] nouvelles (id = 32 premiers hex du SHA-256 du contenu décompressé : déterministe) ;
 *   skipped : [{name, reason:'duplicate'|'unsupported'|'empty', detail, duplicateOf?}] ;
 *   errors  : [{name, error}] fichiers illisibles/corrompus ;
 *   index   : DedupIndex mis à jour (copie ; l'index passé en argument n'est pas modifié) ;
 *   stats   : {traces, imported, duplicates, unsupported, empty, errors, ignored (entrées non-trace), archives} ;
 *   warnings: messages non bloquants (ex. rappel de progression qui a levé).
 * Sortie = {id, source:'gpx'|'tcx'|'fit'|'strava'|'apple'|'live', fileName, startTime|null, durationS, distanceM,
 *           activityTypeRaw|null, modeAuto, modeOverride:null, contentHash, track} (track : voir track-codec.js).
 *
 * Progression : onProgress({phase:'archive'|'trace', name, processed, imported, duplicates, errors}) appelée après chaque
 * trace ; une exception du rappel est capturée (une seule alerte dans warnings) et n'interrompt pas l'import.
 */

import { parseGpx } from './parse/gpx.js';
import { parseTcx } from './parse/tcx.js';
import { parseFit, FIT_SUPPORTED, FIT_UNSUPPORTED_MESSAGE } from './parse/fit.js';
import { bytesSource, sniff, gunzip, listEntries, readEntry, streamEntry, DEFAULT_MAX_BYTES } from './parse/container.js';
import { parseActivitiesCsv, findByFileName, lookupKey } from './parse/strava-csv.js';
import { createWorkoutScanner } from './parse/apple-health.js';
import { classify } from './vehicle.js';
import { applyGaps } from './discover.js';
import { simplifyClassed } from './simplify.js';
import { encodeTrack } from './track-codec.js';
import { contentHash, fingerprint, isDuplicate, addToIndex, createIndex } from './dedup.js';
import { gridForConfig } from './grid-bands.js';
import { pathLengthM } from './geo.js';

/** Profondeur maximale d'archives imbriquées. */
const MAX_DEPTH = 3;
/** Taille max d'un fichier de trace lu en mémoire (octets). */
const MAX_TRACE_BYTES = 256 * 1024 * 1024;
/** Plafond par défaut de export.xml (Apple Santé) décompressé : 8 Gio (les très gros exports dépassent rarement 4 Gio). */
const DEFAULT_MAX_EXPORT_XML_BYTES = 8 * 1024 * 1024 * 1024;

/**
 * @typedef {import('./parse/container.js').ByteSource} ByteSource
 * @typedef {import('./dedup.js').DedupIndex} DedupIndex
 * @typedef {{name:string, source?:ByteSource, bytes?:Uint8Array}} ImportInput
 * @typedef {Object} Sortie
 * @property {string} id
 * @property {'gpx'|'tcx'|'fit'|'strava'|'apple'|'live'} source
 * @property {string} fileName
 * @property {number|null} startTime
 * @property {number} durationS
 * @property {number} distanceM
 * @property {string|null} activityTypeRaw
 * @property {'humain'|'mixte'|'vehicule'} modeAuto
 * @property {null|'humain'|'vehicule'} modeOverride
 * @property {string} contentHash
 * @property {import('./track-codec.js').Track} track
 */

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * Extension utile d'un nom de fichier : 'gpx' | 'tcx' | 'fit' | 'zip' | null (après retrait éventuel de « .gz »).
 * @param {string} name
 * @returns {{ext:'gpx'|'tcx'|'fit'|'zip'|null, gz:boolean}}
 */
function extOf(name) {
  let n = name.toLowerCase();
  let gz = false;
  if (n.endsWith('.gz')) { gz = true; n = n.slice(0, -3); }
  const m = /\.(gpx|tcx|fit|zip)$/.exec(n);
  return { ext: m ? /** @type {any} */ (m[1]) : null, gz };
}

/**
 * Construit une Sortie à partir d'une trace parsée (réutilisable par le mode direct).
 * Enchaîne : véhicule -> trous (coupures de segment + règle distance/temps) -> simplification -> encodage.
 * @param {{points:{lat:number,lon:number,t:number|null}[], segmentStarts:number[], activityTypeRaw:string|null}} parsed
 * @param {{source:'gpx'|'tcx'|'fit'|'strava'|'apple'|'live', fileName:string, contentHash:string, activityTypeRaw?:string|null, startFallback?:number|null}} meta
 * @param {import('./config.js').Config} cfg
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid
 * @returns {{ok:true,error:null,data:Sortie}|{ok:false,error:string,data:null,code?:string}}
 */
export function makeSortie(parsed, meta, cfg, grid) {
  try {
    const pts = parsed.points;
    if (!Array.isArray(pts) || pts.length < 2) return { ...fail('trace réduite à moins de 2 points'), code: 'empty' };
    const type = meta.activityTypeRaw ?? parsed.activityTypeRaw ?? null;
    const c = classify(pts, type, cfg);
    if (!c.ok) return c;
    const cls = c.data.cls.slice();
    // Les coupures <trkseg>/<Track> n'ont pas été parcourues d'un trait : segment marqué « trou ».
    for (const k of parsed.segmentStarts) if (k >= 1 && k - 1 < cls.length) cls[k - 1] = 2;
    const g = applyGaps(grid, pts, cls, cfg.discovery);
    if (!g.ok) return g;
    const s = simplifyClassed(pts, g.data, cfg.discovery.simplifyToleranceM, cfg.discovery);
    if (!s.ok) return s;
    const e = encodeTrack(s.data.points, s.data.cls);
    if (!e.ok) return e;
    const timed = pts[0].t !== null && pts[pts.length - 1].t !== null && e.data.startTime !== null;
    const startTime = e.data.startTime ?? (Number.isFinite(meta.startFallback) ? /** @type {number} */ (meta.startFallback) : null);
    const durationS = timed ? Math.max(0, Math.round(/** @type {number} */ (pts[pts.length - 1].t) - /** @type {number} */ (pts[0].t))) : 0;
    return {
      ok: true, error: null,
      data: {
        id: meta.contentHash.slice(0, 32),
        source: meta.source,
        fileName: meta.fileName,
        startTime,
        durationS,
        distanceM: Math.round(pathLengthM(pts)),
        activityTypeRaw: type,
        modeAuto: c.data.modeAuto,
        modeOverride: null,
        contentHash: meta.contentHash,
        track: e.data.track,
      },
    };
  } catch (e) {
    return fail('makeSortie: ' + msg(e));
  }
}

/**
 * Importe un lot de fichiers.
 * @param {ImportInput[]} inputs
 * @param {DedupIndex|null} existingIndex index de dédoublonnage existant (null => vide)
 * @param {import('./config.js').Config} cfg
 * @param {((p:{phase:string,name:string,processed:number,imported:number,duplicates:number,errors:number})=>void)|null} [onProgress]
 * @param {{maxExportXmlBytes?:number}} [options] maxExportXmlBytes : plafond de export.xml décompressé (défaut 8 Gio)
 * @returns {Promise<{ok:true,error:null,data:{sorties:Sortie[],skipped:{name:string,reason:string,detail:string,duplicateOf?:string}[],errors:{name:string,error:string}[],index:DedupIndex,stats:Record<string,number>,warnings:string[]}}|{ok:false,error:string,data:null}>}
 */
export async function importFiles(inputs, existingIndex, cfg, onProgress = null, options = {}) {
  try {
    if (!Array.isArray(inputs)) return fail('importFiles: inputs doit être un tableau');
    const gridR = gridForConfig(cfg); // grille de la config (bandes ou locale) : sert aux règles de trou (applyGaps)
    if (!gridR.ok) return fail('importFiles: ' + gridR.error);
    const base = existingIndex ?? createIndex();
    /** Copie de l'index : l'argument n'est pas modifié. */
    const index = { byHash: { ...base.byHash }, timed: base.timed.slice(), untimed: base.untimed.slice() };
    /** @type {Ctx} */
    const ctx = {
      cfg, grid: gridR.data, index, onProgress,
      maxExportXmlBytes: Number.isFinite(options && options.maxExportXmlBytes) && /** @type {number} */ (options.maxExportXmlBytes) > 0 ? /** @type {number} */ (options.maxExportXmlBytes) : DEFAULT_MAX_EXPORT_XML_BYTES, progressFailed: false,
      sorties: [], skipped: [], errors: [], warnings: [],
      stats: { traces: 0, imported: 0, duplicates: 0, unsupported: 0, empty: 0, errors: 0, ignored: 0, archives: 0 },
    };
    for (const inp of inputs) {
      try {
        const src = inp.source ?? (inp.bytes ? bytesSource(inp.bytes) : null);
        if (!inp || typeof inp.name !== 'string' || !src) { addError(ctx, String(inp && inp.name), 'entrée invalide (nom ou contenu manquant)'); continue; }
        await processSource(ctx, inp.name, src, 0, { source: null });
      } catch (e) {
        addError(ctx, String(inp && inp.name), 'exception inattendue : ' + msg(e));
      }
    }
    return { ok: true, error: null, data: { sorties: ctx.sorties, skipped: ctx.skipped, errors: ctx.errors, index: ctx.index, stats: ctx.stats, warnings: ctx.warnings } };
  } catch (e) {
    return fail('importFiles: ' + msg(e));
  }
}

/**
 * @typedef {Object} Ctx
 * @property {import('./config.js').Config} cfg
 * @property {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid
 * @property {DedupIndex} index
 * @property {Sortie[]} sorties
 * @property {{name:string,reason:string,detail:string,duplicateOf?:string}[]} skipped
 * @property {{name:string,error:string}[]} errors
 * @property {string[]} warnings
 * @property {Record<string,number>} stats
 * @property {any} onProgress
 * @property {boolean} progressFailed
 * @property {number} maxExportXmlBytes
 *
 * @typedef {{source:'strava'|'apple'|null, type?:string|null, startFallback?:number|null}} Meta
 */

/** @param {Ctx} ctx @param {string} name @param {string} error */
function addError(ctx, name, error) { ctx.errors.push({ name, error }); ctx.stats.errors++; }

/** @param {Ctx} ctx @param {string} phase @param {string} name */
function progress(ctx, phase, name) {
  if (!ctx.onProgress) return;
  try {
    ctx.onProgress({ phase, name, processed: ctx.stats.traces, imported: ctx.stats.imported, duplicates: ctx.stats.duplicates, errors: ctx.stats.errors });
  } catch (e) {
    if (!ctx.progressFailed) { ctx.progressFailed = true; ctx.warnings.push('le rappel de progression a levé une exception : ' + msg(e)); }
  }
}

/**
 * Traite une source (fichier ou entrée d'archive) selon son contenu réel (signature), pas seulement son extension.
 * @param {Ctx} ctx @param {string} name @param {ByteSource} src @param {number} depth @param {Meta} meta
 */
async function processSource(ctx, name, src, depth, meta) {
  const { ext } = extOf(name);
  // FIT : on ne lit même pas le fichier tant que le parseur n'existe pas.
  if (ext === 'fit' && !FIT_SUPPORTED) { unsupported(ctx, name, FIT_UNSUPPORTED_MESSAGE); return; }
  const head = await src.read(0, 16);
  const kind = sniff(head);
  if (kind === 'zip') {
    if (depth >= MAX_DEPTH) { addError(ctx, name, `archives imbriquées au-delà de ${MAX_DEPTH} niveaux`); return; }
    await processZip(ctx, name, src, depth, meta);
    return;
  }
  if (kind === 'unknown' && ext === null) { ctx.stats.ignored++; return; }
  if (src.size > MAX_TRACE_BYTES) { addError(ctx, name, `fichier de ${src.size} octets : trop gros pour une trace (plafond ${MAX_TRACE_BYTES})`); return; }
  let bytes = await src.read(0, src.size);
  if (kind === 'gzip') {
    const g = gunzip(bytes, { maxBytes: MAX_TRACE_BYTES });
    if (!g.ok) { addError(ctx, name, g.error); return; }
    bytes = g.data;
  }
  const inner = sniff(bytes.subarray(0, 16));
  if (inner === 'zip') { // .zip.gz ou zip dans zip lu en mémoire
    if (depth >= MAX_DEPTH) { addError(ctx, name, `archives imbriquées au-delà de ${MAX_DEPTH} niveaux`); return; }
    await processZip(ctx, name, bytesSource(bytes), depth, meta);
    return;
  }
  if (inner === 'fit') { if (!FIT_SUPPORTED) { unsupported(ctx, name, FIT_UNSUPPORTED_MESSAGE); return; } }
  await addTrace(ctx, name, bytes, meta);
}

/** @param {Ctx} ctx @param {string} name @param {string} detail */
function unsupported(ctx, name, detail) {
  ctx.stats.unsupported++;
  ctx.skipped.push({ name, reason: 'unsupported', detail });
}

/**
 * Parse, construit la Sortie, dédoublonne, enregistre.
 * @param {Ctx} ctx @param {string} name @param {Uint8Array} bytes contenu décompressé @param {Meta} meta
 */
async function addTrace(ctx, name, bytes, meta) {
  ctx.stats.traces++;
  try {
    const h = await contentHash(bytes);
    if (!h.ok) { addError(ctx, name, h.error); return; }
    if (Object.prototype.hasOwnProperty.call(ctx.index.byHash, h.data)) {
      ctx.stats.duplicates++;
      ctx.skipped.push({ name, reason: 'duplicate', detail: 'contenu identique', duplicateOf: ctx.index.byHash[h.data] });
      return;
    }
    // Choix du parseur d'après le contenu (balise racine), pas l'extension.
    const headText = new TextDecoder('utf-8').decode(bytes.subarray(0, 4096));
    /** @type {'gpx'|'tcx'|'fit'|null} */
    let fmt = null;
    if (sniff(bytes.subarray(0, 16)) === 'fit') fmt = 'fit';
    else if (/<gpx[\s>]/.test(headText)) fmt = 'gpx';
    else if (/<TrainingCenterDatabase[\s>]/.test(headText)) fmt = 'tcx';
    else if (/<HealthData[\s>]/.test(headText)) { addError(ctx, name, 'export.xml isolé : importer le ZIP complet de l\'export Santé (les parcours GPS sont dans l\'archive)'); return; }
    if (fmt === null) { addError(ctx, name, 'format non reconnu (ni GPX, ni TCX, ni FIT)'); return; }
    const parsed = fmt === 'gpx' ? parseGpx(bytes) : fmt === 'tcx' ? parseTcx(bytes) : parseFit(bytes);
    if (!parsed.ok) {
      if (/** @type {any} */ (parsed).code === 'unsupported') unsupported(ctx, name, parsed.error);
      else addError(ctx, name, parsed.error);
      return;
    }
    const sourceTag = meta.source ?? fmt;
    const r = makeSortie(parsed.data, { source: sourceTag, fileName: name, contentHash: h.data, activityTypeRaw: meta.type ?? null, startFallback: meta.startFallback ?? null }, ctx.cfg, ctx.grid);
    if (!r.ok) {
      if (/** @type {any} */ (r).code === 'empty') { ctx.stats.empty++; ctx.skipped.push({ name, reason: 'empty', detail: r.error }); }
      else addError(ctx, name, r.error);
      return;
    }
    const sortie = r.data;
    const fp = fingerprint(sortie);
    if (!fp.ok) { addError(ctx, name, fp.error); return; }
    const d = isDuplicate(fp.data, ctx.index, ctx.cfg.dedup);
    if (!d.ok) { addError(ctx, name, d.error); return; }
    if (d.data.id !== null) {
      ctx.stats.duplicates++;
      ctx.skipped.push({ name, reason: 'duplicate', detail: d.data.reason === 'geometry' ? 'même parcours (sans horodatage)' : 'même sortie vue par une autre source', duplicateOf: d.data.id });
      return;
    }
    addToIndex(ctx.index, sortie.id, fp.data);
    ctx.sorties.push(sortie);
    ctx.stats.imported++;
  } catch (e) {
    addError(ctx, name, 'exception inattendue : ' + msg(e));
  } finally {
    progress(ctx, 'trace', name);
  }
}

/**
 * Recherche tolérante d'un chemin d'archive : essaie le chemin complet puis le chemin privé de ses dossiers de tête
 * (l'export Santé place tout sous « apple_health_export/ » alors que FileReference dit « /workout-routes/x.gpx »).
 * @template T
 * @param {string} path @param {(k:string)=>T|null|undefined} get
 * @returns {T|null}
 */
function looseLookup(path, get) {
  let p = path.replace(/\\/g, '/');
  for (;;) {
    const v = get(p);
    if (v) return v;
    const i = p.indexOf('/');
    if (i < 0) return null;
    p = p.slice(i + 1);
  }
}

/**
 * Traite une archive ZIP : détecte Strava / Apple Santé / générique, puis parcourt les entrées utiles.
 * @param {Ctx} ctx @param {string} name @param {ByteSource} src @param {number} depth @param {Meta} meta
 */
async function processZip(ctx, name, src, depth, meta) {
  const l = await listEntries(src);
  if (!l.ok) { addError(ctx, name, l.error); return; }
  ctx.stats.archives++;
  progress(ctx, 'archive', name);
  const entries = l.data.filter((e) => !e.isDir);
  const base = (/** @type {string} */ n) => n.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';

  /** @type {Map<string, import('./parse/strava-csv.js').Activity>|null} */
  let stravaMap = null;
  /** @type {Map<string, {type:string|null,start:number|null}>|null} */
  let appleMap = null;
  /** @type {'strava'|'apple'|null} */
  let kind = meta.source;

  const exportXml = entries.find((e) => base(e.name) === 'export.xml');
  const csv = entries.find((e) => base(e.name) === 'activities.csv');
  if (exportXml) {
    const sc = createWorkoutScanner();
    let feedErr = null;
    const r = await streamEntry(src, exportXml, (c) => { if (!feedErr) { const f = sc.feed(c); if (!f.ok) feedErr = f.error; } }, { maxBytes: ctx.maxExportXmlBytes });
    const e = r.ok && !feedErr ? sc.end() : null;
    if (e && e.ok) {
      appleMap = new Map();
      for (const w of e.data.workouts) if (w.routeFile) appleMap.set(lookupKey(w.routeFile), { type: w.type, start: w.start });
      kind = 'apple';
    } else {
      // export.xml illisible : on continue en traces génériques (sans type d'activité) mais on le signale.
      addError(ctx, `${name}!${exportXml.name}`, 'export.xml illisible : ' + (feedErr ?? (r.ok ? (e && !e.ok ? e.error : '?') : r.error)));
    }
  } else if (csv) {
    const r = await readEntry(src, csv, { maxBytes: MAX_TRACE_BYTES });
    const p = r.ok ? parseActivitiesCsv(r.data) : r;
    if (p.ok) { stravaMap = p.data.byFileName; kind = 'strava'; }
    else addError(ctx, `${name}!${csv.name}`, 'activities.csv illisible : ' + p.error);
  }

  for (const e of entries) {
    const { ext } = extOf(e.name);
    const full = `${name}!${e.name}`;
    try {
      if (ext === null) { ctx.stats.ignored++; continue; }
      if (ext === 'fit' && !FIT_SUPPORTED) { unsupported(ctx, full, FIT_UNSUPPORTED_MESSAGE); continue; }
      /** @type {Meta} */
      const m = { source: kind };
      if (stravaMap) {
        const a = looseLookup(e.name, (k) => findByFileName(stravaMap, k));
        if (a) { m.type = a.type; m.startFallback = a.startTime; }
      } else if (appleMap) {
        const w = looseLookup(e.name, (k) => appleMap.get(lookupKey(k)));
        if (w) { m.type = w.type; m.startFallback = w.start; }
      }
      // Entrée de ZIP : lecture bornée, puis traitement sur le contenu.
      if (e.size > MAX_TRACE_BYTES && ext !== 'zip') { addError(ctx, full, `entrée de ${e.size} octets : trop grosse pour une trace`); continue; }
      const rd = await readEntry(src, e, { maxBytes: ext === 'zip' ? DEFAULT_MAX_BYTES : MAX_TRACE_BYTES });
      if (!rd.ok) { addError(ctx, full, rd.error); continue; }
      await processSource(ctx, full, bytesSource(rd.data), depth + 1, m);
    } catch (err) {
      addError(ctx, full, 'exception inattendue : ' + msg(err));
    }
  }
}
