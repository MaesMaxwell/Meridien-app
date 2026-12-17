// @ts-check
/**
 * photo-extract.js — lecture par lots de la position et de la date d'une liste de photos, SANS rien conserver d'autre
 * (docs/SPEC_SOUVENIRS.md §1a, §7, §8 ; étape S9). Cœur pur : aucun DOM, aucun réseau, aucune base ; les fichiers sont des objets
 * à `slice(début, fin).arrayBuffer()` (File / Blob du navigateur, Blob de Node), lus par `readPhotoMeta` (au plus 2 lectures de
 * `readBytes` octets par fichier, jamais d'image décodée ni de vignette).
 *
 * CE QUI EST CONSERVÉ, par photo AYANT une position : latitude et longitude en micro-degrés, date (s Unix ou NaN) et sa qualité.
 * Rien d'autre : ni nom de fichier, ni chemin, ni taille, ni format, ni modèle d'appareil (ce module ne lit jamais `file.name`).
 * Stockage compact : quatre tableaux typés de la taille du nombre de photos (~17 octets par photo : 50 000 photos = 0,85 Mo),
 * réduits au nombre de photos localisées à la fin.
 *
 * Mémoire bornée : traitement par lots (`batchFiles`) avec `concurrency` lectures simultanées au plus => au plus
 * concurrency x readBytes octets en mémoire, quel que soit le nombre de photos. Annulation testée avant chaque fichier : rien
 * n'est renvoyé (rien n'a été écrit nulle part). Un fichier illisible est compté en erreur, le lot continue.
 *
 * Contrat : ne lève jamais ; {ok, error, data}. `onProgress` et `isCancelled` fournis par l'appelant ne doivent pas lever (s'ils
 * lèvent, l'erreur est loggée et ignorée : un affichage cassé ne doit pas interrompre l'import).
 */

import { readPhotoMeta, blobReader, DEFAULT_READ_BYTES } from './photo-meta.js';

/** Codes de qualité de date dans le tableau compact `tq`. */
export const TQ_CODES = Object.freeze(['none', 'gps', 'offset', 'local']);

/** @typedef {{processed:number, total:number, withLocation:number, withoutLocation:number, errors:number}} ExtractProgress */
/**
 * @typedef {Object} ExtractedPhotos
 * @property {number} n nombre de photos avec position
 * @property {Int32Array} lat micro-degrés
 * @property {Int32Array} lon micro-degrés
 * @property {Float64Array} t secondes Unix, NaN si la photo n'a pas de date
 * @property {Uint8Array} tq indice dans TQ_CODES
 */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function fail(error) { return { ok: false, error, data: null }; }
/** @param {any} v @param {number} lo @param {number} hi @param {number} dflt @returns {number} */
function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

/**
 * Lit les photos et renvoie les positions/dates.
 * @param {ArrayLike<any>} files liste de fichiers (références, pas de copie)
 * @param {{readBytes?:number, batchFiles?:number, concurrency?:number, onProgress?:(p:ExtractProgress)=>void, isCancelled?:()=>boolean, progressEveryMs?:number, now?:()=>number}} [opts]
 * @returns {Promise<{ok:true,error:null,data:{cancelled:boolean, photos:ExtractedPhotos|null, counts:ExtractProgress, stats:{ms:number, reads:number, bytes:number, maxRead:number, firstError:string|null}}}|{ok:false,error:string,data:null}>}
 *   si `cancelled` : `photos` est null (rien n'est rendu)
 */
export async function extractPhotoPoints(files, opts = {}) {
  try {
    if (!files || typeof files.length !== 'number') return fail('extractPhotoPoints: liste de fichiers invalide');
    const total = files.length;
    const readBytes = clampInt(opts.readBytes, 1024, DEFAULT_READ_BYTES, DEFAULT_READ_BYTES);
    const batchFiles = clampInt(opts.batchFiles, 1, 1000, 200);
    const concurrency = clampInt(opts.concurrency, 1, 16, 6);
    const clock = opts.now ?? (() => Date.now());
    const everyMs = Number.isFinite(opts.progressEveryMs) ? /** @type {number} */ (opts.progressEveryMs) : 100;
    const cancelled = () => { try { return !!(opts.isCancelled && opts.isCancelled()); } catch (e) { console.error('photo-extract | isCancelled en échec', e); return false; } };

    const lat = new Int32Array(total), lon = new Int32Array(total), t = new Float64Array(total), tq = new Uint8Array(total);
    let n = 0, processed = 0, withLocation = 0, withoutLocation = 0, errors = 0, reads = 0, bytes = 0, maxRead = 0, loggedErrors = 0;
    const t0 = clock();
    let lastProgress = -Infinity;
    const progress = (force = false) => {
      const now = clock();
      if (!force && now - lastProgress < everyMs) return;
      lastProgress = now;
      try { if (opts.onProgress) opts.onProgress({ processed, total, withLocation, withoutLocation, errors }); } catch (e) { console.error('photo-extract | onProgress en échec', e); }
    };

    /**
     * Lecteur qui mesure ce qui est réellement lu (preuve du plafond de lecture), sans rien garder.
     * `st.threw` passe à true si la lecture elle-même a levé (fichier devenu illisible, lecture refusée) : ce cas, et lui seul,
     * mérite une seconde tentative isolée (voir `handle`).
     * @param {any} f @param {{threw:boolean}} st
     */
    const measured = (f, st) => {
      const inner = blobReader(f);
      /** @type {import('./photo-meta.js').RangeReader} */
      const rd = async (offset, length) => {
        try {
          const b = await inner(offset, length);
          reads++; bytes += b.byteLength; if (b.byteLength > maxRead) maxRead = b.byteLength;
          return b;
        } catch (e) { st.threw = true; throw e; }
      };
      return rd;
    };
    /** Cause de la première lecture en échec (jamais de nom de fichier) : remontée à l'écran pour diagnostiquer (iPhone). @type {string|null} */
    let firstError = null;
    /** @param {unknown} e */
    const noteError = (e) => { if (firstError === null) firstError = String(e).slice(0, 160); };

    /**
     * Lit UN fichier et met les compteurs à jour. Si la lecture a LEVÉ et que `canRetry`, rien n'est compté et la fonction rend
     * false : l'appelant relancera ce fichier seul, après que les lectures parallèles du lot sont terminées (certains navigateurs
     * mobiles refusent des lectures simultanées de fichiers de la photothèque). Un échec d'analyse (fichier lu mais sans Exif
     * valable) n'est jamais relancé : il ne changerait pas.
     * @param {any} f @param {boolean} canRetry @returns {Promise<boolean>} true si le fichier est compté
     */
    const handle = async (f, canRetry) => {
      const st = { threw: false };
      try {
        if (!f || typeof f.slice !== 'function') throw new Error('entrée sans lecture par tranche');
        const r = await readPhotoMeta(measured(f, st), { readBytes });
        if (!r.ok) {
          if (st.threw && canRetry) { noteError(r.error); if (loggedErrors++ < 5) console.error('photo-extract | lecture refusée, seconde tentative isolée | %s', r.error); return false; }
          errors++; noteError(r.error);
          if (loggedErrors++ < 5) console.error('photo-extract | fichier illisible | %s', r.error);
        } else if (r.data.hasLocation && r.data.latMicro !== null && r.data.lonMicro !== null) {
          withLocation++;
          // Écriture à l'indice n (ordre d'arrivée, sans lien avec l'indice du fichier : aucune trace de l'ordre ni du nom).
          lat[n] = r.data.latMicro; lon[n] = r.data.lonMicro;
          t[n] = r.data.t === null ? NaN : r.data.t;
          tq[n] = Math.max(0, TQ_CODES.indexOf(r.data.tq));
          n++;
        } else withoutLocation++;
      } catch (e) {
        errors++; noteError(e);
        if (loggedErrors++ < 5) console.error('photo-extract | fichier illisible | %s', e instanceof Error ? e.message : String(e));
      }
      return true;
    };

    progress(true);
    for (let start = 0; start < total && !cancelled(); start += batchFiles) {
      const end = Math.min(start + batchFiles, total);
      let next = start;
      // Quelques « voies » parallèles lisent chacune un fichier à la fois ; l'annulation est testée avant chaque fichier.
      /** @type {any[]} fichiers dont la lecture parallèle a levé : relus un par un après le lot */
      const retry = [];
      const lane = async () => {
        while (!cancelled()) {
          const i = next++;
          if (i >= end) return;
          const counted = await handle(files[i], true);
          if (!counted) { retry.push(files[i]); continue; }
          processed++;
          progress();
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, end - start) }, lane));
      // Seconde chance, une lecture à la fois (aucune lecture simultanée) ; l'échec définitif est alors compté en erreur.
      for (const f of retry) {
        if (cancelled()) break;
        await handle(f, false);
        processed++;
        progress();
      }
      // Cède la main entre deux lots : un message d'annulation en attente est traité sans attendre la fin.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const counts = { processed, total, withLocation, withoutLocation, errors };
    const stats = { ms: clock() - t0, reads, bytes, maxRead, firstError };
    if (cancelled()) return { ok: true, error: null, data: { cancelled: true, photos: null, counts, stats } };
    progress(true);
    return { ok: true, error: null, data: { cancelled: false, photos: { n, lat: lat.slice(0, n), lon: lon.slice(0, n), t: t.slice(0, n), tq: tq.slice(0, n) }, counts, stats } };
  } catch (e) {
    console.error('photo-extract | échec inattendu', e);
    return fail('extractPhotoPoints: ' + (e instanceof Error ? e.message : String(e)));
  }
}
