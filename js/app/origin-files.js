// @ts-check
/**
 * origin-files.js — SEUL point d'accès réseau de l'application, et uniquement pour les fichiers de sa propre origine
 * (config.json, data/*, fichiers de carte). Toute URL absolue ou d'une autre origine est refusée AVANT l'appel :
 * aucune donnée ne sort, aucune ressource tierce n'est jamais chargée (ARCHITECTURE §14, zéro télémétrie).
 *
 * Contrat : les fonctions ne lèvent jamais ; elles renvoient {ok, error, data}.
 */

/**
 * Résout un chemin relatif de l'appli et vérifie qu'il reste sur l'origine courante.
 * @param {string} relPath chemin relatif à la page (ex. « data/zones.json »)
 * @returns {{ok:true,error:null,data:string}|{ok:false,error:string,data:null}}
 */
export function resolveLocal(relPath) {
  try {
    if (typeof relPath !== 'string' || relPath === '') return bad('chemin vide');
    // Refus explicite des schémas, des URL « protocole-relatives » et de la remontée de dossier.
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relPath) || relPath.startsWith('//') || relPath.includes('..')) {
      return bad(`chemin non local refusé : ${relPath}`);
    }
    const u = new URL(relPath, document.baseURI);
    if (u.origin !== location.origin) return bad(`origine différente refusée : ${u.origin}`);
    return { ok: true, error: null, data: u.href };
  } catch (e) {
    return bad('resolveLocal: ' + msg(e));
  }
}

/** En-tête posé UNIQUEMENT par streamLocal : seul signe, pour le Service Worker, d'un téléchargement de morceau voulu par l'utilisateur. */
export const PACK_DOWNLOAD_HEADER = 'x-meridien-pack-download';

/**
 * UNIQUE point de sortie réseau de toute l'application (le seul appel du navigateur à ce service).
 * L'URL doit venir de resolveLocal : jamais de chemin brut ici.
 * @param {string} url URL absolue déjà validée par resolveLocal
 * @param {{signal?:AbortSignal, headers?:Record<string,string>, noStore?:boolean}} [extra]
 * @returns {Promise<Response>}
 */
function netGet(url, extra = {}) {
  /** @type {RequestInit} */
  const init = { credentials: 'omit', referrerPolicy: 'no-referrer' };
  if (extra.signal) init.signal = extra.signal;
  if (extra.headers) init.headers = extra.headers;
  if (extra.noStore) init.cache = 'no-store';
  return fetch(url, init);
}

/**
 * Lit un fichier local en un seul bloc (réponse 200 entière, jamais de requête Range).
 * @param {string} relPath
 * @param {{onProgress?:(loaded:number,total:number)=>void, asBlob?:boolean}} [opts]
 * @returns {Promise<{ok:true,error:null,data:Blob|Uint8Array}|{ok:false,error:string,data:null}>}
 */
export async function loadFile(relPath, opts = {}) {
  try {
    const r = resolveLocal(relPath);
    if (!r.ok) return r;
    const res = await netGet(r.data);
    if (!res.ok) return bad(`${relPath} : HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    if (!res.body || !opts.onProgress) {
      const buf = await res.arrayBuffer();
      if (opts.onProgress) opts.onProgress(buf.byteLength, buf.byteLength);
      return { ok: true, error: null, data: opts.asBlob ? new Blob([buf]) : new Uint8Array(buf) };
    }
    // Lecture en flux pour afficher la progression (fichiers de ~16 Mo).
    const reader = res.body.getReader();
    /** @type {Uint8Array[]} */
    const parts = [];
    let loaded = 0;
    let progressLogged = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.length;
      try { opts.onProgress(loaded, total || loaded); } catch (e) { if (!progressLogged) { progressLogged = true; console.error('origin-files | rappel de progression en échec (ignoré) | ' + (e instanceof Error ? e.message : String(e))); } } // un seul log par chargement
    }
    if (opts.asBlob) return { ok: true, error: null, data: new Blob(parts) };
    const out = new Uint8Array(loaded);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return { ok: true, error: null, data: out };
  } catch (e) {
    console.error('origin-files | lecture impossible | path=%s', relPath, e);
    return bad(`${relPath} : ${msg(e)}`);
  }
}

/**
 * Lit un fichier JSON local.
 * @param {string} relPath
 * @returns {Promise<{ok:true,error:null,data:any}|{ok:false,error:string,data:null}>}
 */
export async function loadJson(relPath) {
  const r = await loadFile(relPath);
  if (!r.ok) return r;
  try {
    return { ok: true, error: null, data: JSON.parse(new TextDecoder('utf-8').decode(/** @type {Uint8Array} */ (r.data))) };
  } catch (e) {
    console.error('origin-files | JSON invalide | path=%s', relPath, e);
    return bad(`${relPath} : JSON invalide (${msg(e)})`);
  }
}

/**
 * Téléchargement EXPLICITE d'un fichier de morceau (lot R1c) : flux avec progression et annulation. Passe par resolveLocal
 * puis par le même point de sortie que loadFile ; pose l'en-tête de téléchargement que le Service Worker exige pour
 * autoriser le réseau sur une URL de morceau. Refusé si `packDownload` n'est pas strictement true.
 * Aucun appel automatique : l'appelant (pack-store, sur geste de l'utilisateur) en répond.
 * @param {string} relPath chemin relatif (« ./packs/… ») ou absolu de même origine (« /Meridien-donnees-1/… »)
 * @param {{signal?:AbortSignal, onChunk?:(loaded:number,total:number)=>void, packDownload?:boolean}} opts
 * @returns {Promise<{ok:true,error:null,data:{blob:Blob,bytes:number}}|{ok:false,error:string,data:null}>}
 */
export async function streamLocal(relPath, opts) {
  try {
    if (!opts || opts.packDownload !== true) return bad('streamLocal : packDownload:true requis');
    const r = resolveLocal(relPath);
    if (!r.ok) return r;
    const res = await netGet(r.data, { signal: opts.signal, headers: { [PACK_DOWNLOAD_HEADER]: '1' }, noStore: true });
    if (!res.ok) return bad(`${relPath} : HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    /** @type {Uint8Array[]} */
    const parts = [];
    let loaded = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        loaded += value.length;
        if (opts.onChunk) {
          try { opts.onChunk(loaded, total || loaded); } catch (e) { console.error('origin-files | rappel de progression en échec (ignoré) | ' + msg(e)); }
        }
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      parts.push(buf); loaded = buf.length;
    }
    return { ok: true, error: null, data: { blob: new Blob(parts), bytes: loaded } };
  } catch (e) {
    // Annulation (AbortError) : attendue, pas une erreur de flux à alerter.
    if (e && /** @type {any} */ (e).name === 'AbortError') return bad('annulé');
    console.error('origin-files | téléchargement impossible | path=%s', relPath, e);
    return bad(`${relPath} : ${msg(e)}`);
  }
}

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }
