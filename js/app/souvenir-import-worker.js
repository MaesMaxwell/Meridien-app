// @ts-check
/**
 * souvenir-import-worker.js — Web Worker (module ES) de l'IMPORT des souvenirs depuis des photos (docs/SPEC_SOUVENIRS.md §1a, §8 ;
 * étape S9). Distinct de photo-worker.js (écran « Vérifier mes photos », lecture seule, qui ne rend que des compteurs) : celui-ci
 * rend aussi, pour chaque photo localisée, position + date + qualité de date, rien d'autre.
 *
 * Aucune image décodée, aucune vignette lue (File.slice, 2 lectures max de `readBytes` octets par fichier), AUCUN nom de fichier
 * lu ni renvoyé, aucun accès à la base ni au réseau : la lecture est faite par core/photo-extract.js. Rien n'est écrit :
 * l'enregistrement a lieu après la revue et la confirmation du joueur (souvenir-service.js).
 *
 * Protocole (messages structurés) :
 *   UI -> worker  {type:'start', files:File[], readBytes?, batchFiles?, concurrency?}
 *                 {type:'cancel'}                          arrêt entre deux fichiers ; rien n'est renvoyé
 *   worker -> UI  {type:'progress', processed, total, withLocation, withoutLocation, errors}   (au plus ~10 messages / s)
 *                 {type:'done', photos:{n, lat:Int32Array, lon:Int32Array, t:Float64Array, tq:Uint8Array}, counts, stats}
 *                    (tableaux transférés sans copie ; t = NaN si pas de date ; tq = indice dans TQ_CODES)
 *                 {type:'cancelled', counts}
 *                 {type:'fatal', error}
 * Mémoire bornée : lots de 200 fichiers, 6 lectures simultanées au plus (donc <= 6 x 64 Kio en lecture) + 17 octets par photo.
 */
import { extractPhotoPoints } from '../core/photo-extract.js';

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
      if (running) { send({ type: 'fatal', error: 'import déjà en cours' }); return; }
      running = true; cancelled = false;
      run(m).catch((e) => {
        console.error('souvenir-import-worker | échec inattendu', e);
        send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
      }).finally(() => { running = false; });
    }
  } catch (e) {
    console.error('souvenir-import-worker | message illisible', e);
    send({ type: 'fatal', error: 'message invalide : ' + (e instanceof Error ? e.message : String(e)) });
  }
};

/** @param {{files:any, readBytes?:number, batchFiles?:number, concurrency?:number}} m */
async function run(m) {
  const r = await extractPhotoPoints(m.files, {
    readBytes: m.readBytes, batchFiles: m.batchFiles, concurrency: m.concurrency,
    isCancelled: () => cancelled,
    onProgress: (p) => send({ type: 'progress', ...p }),
  });
  if (!r.ok) { send({ type: 'fatal', error: r.error }); return; }
  if (r.data.cancelled || !r.data.photos) { send({ type: 'cancelled', counts: r.data.counts }); return; }
  const p = r.data.photos;
  send({ type: 'done', photos: p, counts: r.data.counts, stats: r.data.stats }, [p.lat.buffer, p.lon.buffer, p.t.buffer, p.tq.buffer]);
}
