// @ts-check
/**
 * import-worker.js — Web Worker (module ES) d'import : le thread de l'interface reste fluide pendant l'analyse.
 *
 * Protocole (messages structurés) :
 *   UI -> worker  {type:'start', cfg, index, files:[{name, file:File}]}   cfg = Config validée, index = index de dédoublonnage
 *                 {type:'ack', seq, ok}                                    accusé d'enregistrement d'un lot (ok=false => arrêt)
 *   worker -> UI  {type:'progress', ...}                                   avancement (au plus ~10 messages / s)
 *                 {type:'batch', seq, sorties, fingerprints, delta:{explored:[{key,bits}], glimpse:[...]},
 *                                skipped, errors, stats, fitCount, bounds}  résultat d'UN fichier/archive d'entrée
 *                 {type:'done', totals} | {type:'fatal', error}
 *
 * Un lot est envoyé après chaque fichier d'entrée (une archive ZIP = un lot) et ATTEND l'accusé de l'interface avant de
 * continuer : ce qui est enregistré l'est complètement, et une erreur d'écriture arrête l'import au lieu de l'aggraver.
 * Les blocs de découverte (`delta`) sont calculés ici (rastérisation des nouvelles sorties) pour ne rien faire de lourd
 * sur le thread de l'interface. Aucun accès réseau, aucun accès à la base (c'est la couche UI qui enregistre).
 *
 * Limite : à l'intérieur d'UNE archive, rien n'est enregistré avant la fin de son traitement (le cœur renvoie le résultat
 * d'un import d'un seul tenant).
 */
import { importFiles } from '../core/import.js';
import { newPlanes, planeChunks, planeClear } from '../core/world.js';
import { rasterizeTrack } from '../core/discover.js';
import { gridForConfig } from '../core/grid-bands.js';
import { fingerprint } from '../core/dedup.js';

/** Plafond de lignes de détail renvoyées à l'interface par lot (les totaux, eux, sont toujours exacts). */
const MAX_DETAIL = 200;
/** Délai minimal entre deux messages de progression (ms). */
const PROGRESS_EVERY_MS = 100;

/** @type {Map<number,(ok:boolean)=>void>} résolveurs d'accusés en attente, par numéro de lot */
const waiting = new Map();
let seq = 0;
let running = false;

/**
 * Source d'octets sur un File : lecture par tranches (l'archive n'est jamais chargée d'un bloc).
 * @param {File} file
 * @returns {{size:number, read:(offset:number, length:number)=>Promise<Uint8Array>}}
 */
function fileSource(file) {
  return { size: file.size, read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()) };
}

/** @param {any} m */
function send(m, transfer = /** @type {Transferable[]} */ ([])) { /** @type {any} */ (self).postMessage(m, transfer); }

/**
 * Attend l'accusé de l'interface pour un lot.
 * @param {number} n
 * @returns {Promise<boolean>}
 */
function waitAck(n) { return new Promise((resolve) => { waiting.set(n, resolve); }); }

/** @param {MessageEvent} ev */
self.onmessage = (ev) => {
  const m = ev.data;
  try {
    if (m && m.type === 'ack') { const r = waiting.get(m.seq); if (r) { waiting.delete(m.seq); r(!!m.ok); } return; }
    if (m && m.type === 'start') {
      if (running) { send({ type: 'fatal', error: 'import déjà en cours' }); return; }
      running = true;
      run(m).catch((e) => {
        console.error('import-worker | échec inattendu', e);
        send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
      }).finally(() => { running = false; });
    }
  } catch (e) {
    console.error('import-worker | message illisible', e);
    send({ type: 'fatal', error: 'message invalide : ' + (e instanceof Error ? e.message : String(e)) });
  }
};

/**
 * Traite tous les fichiers d'entrée, un lot par fichier.
 * @param {{cfg:any, index:any, files:{name:string,file:File}[]}} m
 */
async function run(m) {
  const { cfg, files } = m;
  let index = m.index;
  if (!cfg || !Array.isArray(files)) { send({ type: 'fatal', error: 'paramètres d\'import invalides' }); return; }
  const g = gridForConfig(cfg); // grille par bandes (plans creux) ou locale (plans denses) selon cfg.grid.kind
  if (!g.ok) { send({ type: 'fatal', error: 'grille invalide : ' + g.error }); return; }
  const grid = g.data;
  const tmp = newPlanes(grid);
  if (!tmp.ok) { send({ type: 'fatal', error: 'plans impossibles à créer : ' + tmp.error }); return; }
  const pe = { data: tmp.data.explored }, pg = { data: tmp.data.glimpse };

  const totals = { traces: 0, imported: 0, duplicates: 0, unsupported: 0, fit: 0, empty: 0, errors: 0, ignored: 0, archives: 0, files: files.length };
  let lastProgress = 0;

  for (let fi = 0; fi < files.length; fi++) {
    const item = files[fi];
    const base = { processed: totals.traces, imported: totals.imported, duplicates: totals.duplicates, errors: totals.errors };
    /** Relaye la progression du cœur, décalée des totaux déjà acquis. @param {any} p */
    const onProgress = (p) => {
      const now = Date.now();
      if (now - lastProgress < PROGRESS_EVERY_MS && p.phase !== 'archive') return;
      lastProgress = now;
      send({ type: 'progress', fileIndex: fi, fileCount: files.length, fileName: item.name, phase: p.phase, current: p.name,
        processed: base.processed + p.processed, imported: base.imported + p.imported, duplicates: base.duplicates + p.duplicates, errors: base.errors + p.errors });
    };
    send({ type: 'progress', fileIndex: fi, fileCount: files.length, fileName: item.name, phase: 'file', current: item.name, ...base });

    /** @type {any} */
    let r;
    try {
      r = await importFiles([{ name: item.name, source: fileSource(item.file) }], index, cfg, onProgress);
    } catch (e) {
      console.error('import-worker | importFiles a levé | file=%s', item.name, e);
      r = { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
    }
    if (!r.ok) {
      // Échec global sur ce fichier : on le compte en erreur et on continue avec le suivant.
      totals.errors++;
      send({ type: 'batch', seq: ++seq, sorties: [], fingerprints: [], delta: { explored: [], glimpse: [] }, skipped: [], errors: [{ name: item.name, error: r.error }], stats: { errors: 1 }, fitCount: 0, bounds: null });
      if (!(await waitAck(seq))) { send({ type: 'fatal', error: 'enregistrement refusé, import arrêté' }); return; }
      continue;
    }
    const d = r.data;
    index = d.index;

    // Découverte des nouvelles sorties -> blocs de delta (plans temporaires réinitialisés à chaque lot).
    planeClear(pe.data); planeClear(pg.data);
    const fps = [];
    let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
    for (const s of d.sorties) {
      const rr = rasterizeTrack(grid, s.track, cfg, { explored: pe.data, glimpse: pg.data });
      if (!rr.ok) { d.errors.push({ name: s.fileName, error: 'rastérisation : ' + rr.error }); continue; }
      const fp = fingerprint(s);
      if (fp.ok) fps.push({ id: s.id, fp: fp.data });
      for (let i = 0; i < s.track.lat.length; i++) {
        const la = s.track.lat[i] / 1e6, lo = s.track.lon[i] / 1e6;
        if (la < minLat) minLat = la; if (la > maxLat) maxLat = la; if (lo < minLon) minLon = lo; if (lo > maxLon) maxLon = lo;
      }
    }
    const dx = planeChunks(pe.data), dg = planeChunks(pg.data);
    const fitCount = d.skipped.filter((/** @type {any} */ s) => s.reason === 'unsupported' && (/\.fit(\.gz)?$/i.test(s.name) || /FIT/.test(s.detail))).length;

    for (const k of /** @type {const} */ (['traces', 'imported', 'duplicates', 'unsupported', 'empty', 'errors', 'ignored', 'archives'])) totals[k] += d.stats[k] || 0;
    totals.fit += fitCount;
    const transfer = [...dx.map((c) => c.bits.buffer), ...dg.map((c) => c.bits.buffer)];
    const n = ++seq;
    send({
      type: 'batch', seq: n, sorties: d.sorties, fingerprints: fps, delta: { explored: dx, glimpse: dg },
      skipped: d.skipped.slice(0, MAX_DETAIL), errors: d.errors.slice(0, MAX_DETAIL), stats: d.stats, fitCount,
      bounds: d.sorties.length > 0 ? [minLon, minLat, maxLon, maxLat] : null, warnings: d.warnings,
    }, /** @type {Transferable[]} */ (transfer));
    if (!(await waitAck(n))) { send({ type: 'fatal', error: 'enregistrement refusé, import arrêté' }); return; }
  }
  send({ type: 'done', totals });
}
