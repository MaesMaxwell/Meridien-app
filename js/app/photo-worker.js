// @ts-check
/**
 * photo-worker.js — Web Worker (module ES) de l'écran « Vérifier mes photos » (docs/SPEC_SOUVENIRS.md, étape 0 / S3).
 *
 * Rôle : pour chaque photo choisie, lire au plus 64 Kio d'en-tête (File.slice, 2 lectures maximum) et savoir si elle contient
 * une position GPS et une date. Aucune image n'est décodée, aucune vignette n'est lue, rien n'est conservé :
 * seuls des compteurs et, par fichier, une étiquette minuscule PARTAGÉE (format + position oui/non + date oui/non) qui sert au
 * résumé final. Pas d'accès à la base, pas de réseau, pas de nom de fichier gardé ni renvoyé.
 *
 * Protocole (messages structurés) :
 *   UI -> worker  {type:'start', files:File[], readBytes?, batchFiles?, concurrency?}
 *                 {type:'cancel'}                                  arrêt entre deux fichiers (rien n'a été écrit nulle part)
 *   worker -> UI  {type:'progress', processed, total, withLocation, withoutLocation, errors}   (au plus ~10 messages / s)
 *                 {type:'done', summary, stats:{ms, reads, bytes, maxRead}}   summary = data de summarizePhotoResults
 *                 {type:'cancelled', processed, total}
 *                 {type:'fatal', error}
 *
 * Mémoire bornée : les fichiers sont traités par lots (200 par défaut) avec peu de lectures simultanées (6 par défaut) ;
 * au plus `concurrency` x 64 Kio sont en mémoire à un instant donné, quel que soit le nombre de photos.
 */
import { readPhotoMeta, blobReader, summarizePhotoResults, DEFAULT_READ_BYTES } from '../core/photo-meta.js';

const DEFAULT_BATCH = 200;
const DEFAULT_CONCURRENCY = 6;
const PROGRESS_EVERY_MS = 100;
/** Nombre maximal de messages d'erreur détaillés écrits dans la console (jamais de nom de fichier). */
const MAX_LOGGED_ERRORS = 5;

/** Étiquette de fichier illisible (partagée). */
const ERR_RESULT = Object.freeze({ ok: false, error: 'illisible', data: null });
/** @type {Map<string, any>} étiquettes partagées par combinaison (format, position, date) : 16 objets au plus, jamais un par fichier */
const SHARED = new Map();

/**
 * Réduit le résultat complet d'un fichier à l'étiquette minimale dont le résumé a besoin.
 * @param {any} r résultat de readPhotoMeta
 * @returns {any} objet partagé (même référence pour deux fichiers de mêmes caractéristiques)
 */
function compact(r) {
  if (!r || !r.ok || !r.data) return ERR_RESULT;
  const format = String(r.data.format), loc = !!r.data.hasLocation, date = !!r.data.hasDate;
  const key = `${format}|${loc}|${date}`;
  let c = SHARED.get(key);
  if (!c) { c = Object.freeze({ ok: true, error: null, data: Object.freeze({ format, hasLocation: loc, hasDate: date }) }); SHARED.set(key, c); }
  return c;
}

/** @param {any} m @param {Transferable[]} [transfer] */
function send(m, transfer = []) { /** @type {any} */ (self).postMessage(m, transfer); }

let running = false;
let cancelled = false;

/** @param {MessageEvent} ev */
self.onmessage = (ev) => {
  const m = ev.data;
  try {
    if (m && m.type === 'cancel') { cancelled = true; return; }
    if (m && m.type === 'start') {
      if (running) { send({ type: 'fatal', error: 'vérification déjà en cours' }); return; }
      running = true; cancelled = false;
      run(m).catch((e) => {
        console.error('photo-worker | échec inattendu', e);
        send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
      }).finally(() => { running = false; });
    }
  } catch (e) {
    console.error('photo-worker | message illisible', e);
    send({ type: 'fatal', error: 'message invalide : ' + (e instanceof Error ? e.message : String(e)) });
  }
};

/**
 * Traite la liste de fichiers par lots.
 * @param {{files:any, readBytes?:number, batchFiles?:number, concurrency?:number}} m
 * @returns {Promise<void>}
 */
async function run(m) {
  const files = m.files;
  if (!files || typeof files.length !== 'number') { send({ type: 'fatal', error: 'liste de photos invalide' }); return; }
  const total = files.length;
  // Bornes des paramètres : jamais plus de 64 Kio par lecture, lots et parallélisme raisonnables.
  const readBytes = clampInt(m.readBytes, 1024, DEFAULT_READ_BYTES, DEFAULT_READ_BYTES);
  const batchFiles = clampInt(m.batchFiles, 1, 1000, DEFAULT_BATCH);
  const concurrency = clampInt(m.concurrency, 1, 16, DEFAULT_CONCURRENCY);

  /** @type {any[]} références vers les étiquettes partagées (8 octets par fichier) */
  const results = new Array(total);
  let processed = 0, withLocation = 0, withoutLocation = 0, errors = 0;
  let reads = 0, bytes = 0, maxRead = 0, loggedErrors = 0;
  const t0 = Date.now();
  let lastProgress = 0;

  const progress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastProgress < PROGRESS_EVERY_MS) return;
    lastProgress = now;
    send({ type: 'progress', processed, total, withLocation, withoutLocation, errors });
  };

  /** Lecteur de plages qui mesure ce qui est réellement lu (pour la mesure de l'étape, jamais conservé). @param {Blob} f */
  const measured = (f) => {
    const inner = blobReader(f);
    /** @type {import('../core/photo-meta.js').RangeReader} */
    const rd = async (offset, length) => {
      const b = await inner(offset, length);
      const n = b.byteLength;
      reads++; bytes += n; if (n > maxRead) maxRead = n;
      return b;
    };
    return rd;
  };

  /** @param {any} f @returns {Promise<any>} */
  const one = async (f) => {
    try {
      if (!f || typeof f.slice !== 'function') throw new Error('entrée sans lecture par tranche');
      return compact(await readPhotoMeta(measured(f), { readBytes }));
    } catch (e) {
      if (loggedErrors++ < MAX_LOGGED_ERRORS) console.error('photo-worker | fichier illisible | %s', e instanceof Error ? e.message : String(e));
      return ERR_RESULT;
    }
  };

  send({ type: 'progress', processed: 0, total, withLocation: 0, withoutLocation: 0, errors: 0 });
  for (let start = 0; start < total && !cancelled; start += batchFiles) {
    const end = Math.min(start + batchFiles, total);
    let next = start;
    // Quelques « voies » parallèles lisent chacune un fichier à la fois ; l'annulation est testée avant chaque fichier.
    const lane = async () => {
      while (!cancelled) {
        const i = next++;
        if (i >= end) return;
        const r = await one(files[i]);
        results[i] = r;
        processed++;
        if (!r.ok) errors++; else if (r.data.hasLocation) withLocation++; else withoutLocation++;
        progress();
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, end - start) }, lane));
    // Cède la main entre deux lots : un message « cancel » en attente est ainsi traité sans attendre la fin.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  if (cancelled) { send({ type: 'cancelled', processed, total }); return; }
  progress(true);
  const s = summarizePhotoResults(results);
  if (!s.ok) { send({ type: 'fatal', error: 'résumé impossible : ' + s.error }); return; }
  send({ type: 'done', summary: s.data, stats: { ms: Date.now() - t0, reads, bytes, maxRead } });
}

/** @param {any} v @param {number} lo @param {number} hi @param {number} dflt @returns {number} entier borné, ou la valeur par défaut */
function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}
