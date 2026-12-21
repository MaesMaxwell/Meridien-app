// Service Worker de Méridien (étape 27) : appli 100 % hors ligne après le premier chargement.
//
// - installation : télécharge TOUS les fichiers listés dans precache.json (taille + SHA-256), vérifie chaque empreinte,
//   les range dans un cache nommé d'après la version ; progression envoyée aux pages (messages « precache-progress ») ;
//   les fichiers inchangés depuis la version précédente sont recopiés du cache précédent (pas de re-téléchargement) ;
// - mise à jour : le fichier sw.js change (ligne BUILD, voir tools/build-precache.mjs) -> nouveau cache, ancien supprimé
//   à l'activation ; la nouvelle version attend que la page demande « Recharger » (message « skip-waiting ») ;
//   exception : toute première installation, où elle prend la main tout de suite ;
// - requêtes : cache d'abord pour tout ce qui est de la même origine ; TOUTE requête vers une autre origine est refusée ;
//   les requêtes « Range » ne sont pas interceptées (l'appli lit la carte en entier, elle n'en émet pas).
// - morceaux de région (lot R1c) : cache dédié « mregion-v1 », écrit par la PAGE (app/pack-store.js), lu ici après le cache de
//   version, jamais supprimé par ce fichier ; une URL de morceau absente des caches reçoit 404 SANS réseau, sauf requête
//   portant l'en-tête de téléchargement explicite posé par origin-files.js (geste de l'utilisateur) ;
// - migration des Alpes (lot R1e) : seule écriture de ce fichier dans « mregion-v1 » (recopie vérifiée depuis l'ancien cache, voir
//   migrateAlpes) ; ce fichier ne télécharge JAMAIS un fichier de morceau de lui-même ;
// Aucune télémétrie, aucun accès hors origine. Les erreurs sont loguées et n'arrêtent jamais le navigateur.

const BUILD = '6538b8ad9214436b';
const CACHE_PREFIX = 'meridien-';
const CACHE = CACHE_PREFIX + BUILD;
// Cache des morceaux de région : ne commence JAMAIS par CACHE_PREFIX (la boucle de nettoyage d'activate le supprimerait).
const REGION_CACHE = 'mregion-v1';
/** En-tête posé par streamLocal (origin-files.js) : seul laissez-passer réseau pour une URL de morceau. */
const PACK_DOWNLOAD_HEADER = 'x-meridien-pack-download';
/** URL d'un fichier de morceau : dossier « packs/ » de l'appli, ou dépôt de données « Meridien-donnees-N/ » (chemin absolu). */
const PACK_URL_RE = /(^|\/)packs\/|^\/Meridien-donnees-\d+\//;
const LIST_URL = 'precache.json';
const CONCURRENCY = 4;

/** @param {string} rel @returns {string} URL absolue dans la portée du Service Worker */
const abs = (rel) => new URL(rel, self.registration.scope).href;

/** Envoie un message à toutes les pages ouvertes (y compris celles qui ne sont pas encore contrôlées). */
async function broadcast(msg) {
  try {
    const cs = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
    for (const c of cs) c.postMessage(msg);
  } catch (e) { console.error('sw | diffusion impossible', e); }
}

/** Type MIME servi pour un fichier de morceau recopié (identique à mimeOf de app/pack-store.js). @param {string} name */
function mimeOf(name) {
  if (name.endsWith('.json')) return 'application/json';
  if (name.endsWith('.gz')) return 'application/gzip';
  return 'application/octet-stream';
}

/** SHA-256 hexadécimal d'un ArrayBuffer. */
async function sha256(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let h = '';
  for (let i = 0; i < d.length; i++) h += d[i].toString(16).padStart(2, '0');
  return h;
}

/** Table url -> sha256 du cache d'une version précédente (via la liste qu'il contient), ou null. */
async function previousIndex(name) {
  try {
    const c = await caches.open(name);
    const r = await c.match(abs(LIST_URL));
    if (!r) return null;
    const j = await r.json();
    const m = new Map();
    for (const f of j.files) m.set(f.url, f.sha256);
    return { cache: c, hashes: m };
  } catch (e) { console.error('sw | ancien cache illisible | %s', name, e); return null; }
}

// ---- Migration des Alpes : du préchargement vers « mregion-v1 » (lot R1e, docs/SPEC_REGIONS_A_LA_DEMANDE.md §7.1) --------------
// Les fichiers « packs/alpes/* » ne sont plus au précache. Un appareil qui les a déjà dans l'ancien cache les recopie ICI, sans
// réseau, avant que activate ne supprime cet ancien cache. Deux verrous : (1) install ÉCHOUE plutôt que de perdre les Alpes
// (l'ancienne version reste active, son cache reste entier) ; (2) activate ne supprime pas un ancien cache qui contient encore des
// Alpes tant que installed.json ne confirme pas la migration. L'ancien cache n'est JAMAIS modifié par ce code. Aucun fetch ici.
/** Chemin (relatif à la portée) du registre des morceaux, identique à INSTALLED_PATH de app/pack-store.js. */
const REGISTRY_REL = 'mregion/installed.json';
const MIGRATED_PIECE = 'alpes';
/** Valeurs de `migration` (haut niveau de installed.json) qui autorisent activate à supprimer un ancien cache contenant des Alpes. */
const MIGRATION_FINAL = ['faite', 'rien', 'abandonnée'];
const ALPES_URL_RE = /(^|\/)packs\/alpes\//;
/**
 * Alpes v2 : description FIGÉE de la v1 publiée (dossier historique « packs/alpes/ », sans numéro). Le catalogue annonce désormais la v2
 * (« packs/alpes/v2/ ») ; or un appareil resté sur l'ancien précache n'a que les fichiers v1 : c'est donc cette description (et non
 * l'entrée du catalogue) qui sert à les recopier. Valeurs = manifest.json de la v1 (sauvegardé dans build-cache/p1-test/v1-publie/alpes/).
 * L'appareil se voit ensuite proposer « Mettre à jour » (v1 -> v2) comme tout le monde.
 */
const LEGACY_ALPES = {
  path: 'packs/alpes/', version: 1, totalBytes: 24572622,
  files: {
    'zones.json': { bytes: 233291, sha256: '6c66394dd98d1a1ef2d967781db42ff744a6667cf633502f596aab528a2f23bb' },
    'areas.json': { bytes: 28709, sha256: '8473b7cf9db29f20cd379f45f29151700a1cf775c7e486aa5d51050497513680' },
    'zones.bin': { bytes: 1831302, sha256: 'c1f5a66101be721887152bbdbc5d26e01809c82d2757e72eb603d0e30688d4f1' },
    'accessible.bin.gz': { bytes: 1947264, sha256: 'b6834b2f7736e3798186d81e5de99401e3585ccaac5f4061347a45b2fc309386' },
    'poi.json': { bytes: 885951, sha256: 'cba1d47452e331a4c65bab4f8c84b5fecb35e2b325899ef4178574880701d82e' },
    'alpes.pmtiles': { bytes: 18433970, sha256: '008a7a670277c60d9614fd18b08f67ddc850e21b85353339b7acb94e0d33cd35' },
    'domaines.json': { bytes: 1210485, sha256: '427a8a7b3c782c2a7f98b754580cbecf31716bd8da376f173ae0e65883b37d87' },
    'manifest.json': { bytes: 1650, sha256: 'a15f1c8df6d9ade526ea13b2766af749fe324bffb800ee643f27ea1f9602cb5c' },
  },
};
/** Code porté par l'erreur d'install quand la mise à jour est reportée pour protéger les Alpes (la page propose alors la sortie de secours). */
const MIGRATION_ERROR_CODE = 'migration-reportee';
const MIGRATION_ERROR_TEXT = "Mise à jour reportée : pas assez d'espace pour conserver les Alpes.";

/** @param {string} text @param {unknown} cause @returns {Error} erreur d'install portant le code de report */
function migrationError(text, cause) {
  const e = /** @type {any} */ (new Error(text + (cause ? ' (' + (cause instanceof Error ? cause.message : String(cause)) + ')' : '')));
  e.code = MIGRATION_ERROR_CODE;
  return e;
}

/** Lit installed.json. Lève si le format est inconnu (on ne l'écrase jamais à l'aveugle). @returns {Promise<any>} registre (vide si absent) */
async function readRegion(regCache) {
  const r = await regCache.match(abs(REGISTRY_REL));
  if (!r) return { format: 1, pieces: {} };
  const j = await r.json();
  if (!j || j.format !== 1 || typeof j.pieces !== 'object' || !j.pieces) throw new Error('installed.json : format inconnu');
  return j;
}

/** Écrit installed.json en UNE opération (jamais d'état à moitié écrit). */
async function writeRegion(regCache, reg) {
  await regCache.put(abs(REGISTRY_REL), new Response(JSON.stringify(reg), { status: 200, headers: { 'content-type': 'application/json' } }));
}

/** Vrai si ce cache contient au moins une URL « packs/alpes/ ». Lève si le cache est illisible. */
async function holdsAlpes(cache) {
  for (const rq of await cache.keys()) if (ALPES_URL_RE.test(new URL(rq.url).pathname)) return true;
  return false;
}

/**
 * Copie (avec vérification taille + SHA-256) les fichiers Alpes des anciens caches vers « mregion-v1 », puis écrit installed.json
 * en dernier. Idempotente : un fichier déjà présent ET vérifié dans « mregion-v1 » n'est pas recopié.
 * Résultats : {migration:'rien'|'faite'|'partielle'|'abandonnée'|null, ...}. LÈVE (erreur à code migration-reportee) si une source saine
 * ne peut pas être copiée ou si l'état ne peut pas être établi : install échoue alors et l'ancienne version reste active.
 * @returns {Promise<{migration:string|null, copied:number, ms:number}>}
 */
async function migrateAlpes() {
  const t0 = Date.now();
  const names = (await caches.keys()).filter((n) => n.startsWith(CACHE_PREFIX) && n !== CACHE);
  /** @type {any[]} */ const olds = [];
  for (const n of names) {
    try { const c = await caches.open(n); if (await holdsAlpes(c)) olds.push(c); }
    catch (e) { console.error('sw | migration | ancien cache illisible, ignoré | %s', n, e); } // rien de récupérable dedans
  }
  const regCache = await caches.open(REGION_CACHE);
  /** @type {any} */ let reg = null;
  /** @type {unknown} */ let regErr = null;
  try { reg = await readRegion(regCache); } catch (e) { regErr = e; console.error('sw | migration | installed.json illisible', e); }

  // Migration déjà tranchée (faite ou abandonnée sur choix) : on ne touche plus à rien.
  if (reg && (reg.migration === 'faite' || reg.migration === 'abandonnée')) return { migration: reg.migration, copied: 0, ms: Date.now() - t0 };

  if (olds.length === 0) {
    // Rien à protéger : nouvel utilisateur, ou ancien cache sans Alpes. « rien » est inscrit une fois (jamais par-dessus un autre état).
    if (!reg || reg.migration) return { migration: reg ? reg.migration : null, copied: 0, ms: Date.now() - t0 };
    try { await writeRegion(regCache, { ...reg, migration: 'rien' }); }
    catch (e) { console.error('sw | migration | inscription de « rien » impossible (non bloquant : aucune Alpes à protéger)', e); return { migration: null, copied: 0, ms: Date.now() - t0 }; }
    return { migration: 'rien', copied: 0, ms: Date.now() - t0 };
  }

  // Des Alpes sont présentes dans un ancien cache : à partir d'ici, toute incertitude fait ÉCHOUER l'installation.
  if (!reg) throw migrationError("Mise à jour reportée : registre des régions illisible, les Alpes sont gardées.", regErr);
  /** @type {any} */ let cat, piece;
  try {
    const r = await (await caches.open(CACHE)).match(abs('data/catalog.json'));
    if (!r) throw new Error('data/catalog.json absent du précache');
    cat = await r.json();
    // Le catalogue ne sert plus qu'à l'hôte et au champ « registry » : les fichiers à retrouver sont ceux de la v1 figée (LEGACY_ALPES).
    const cp = cat.pieces.find((/** @type {any} */ p) => p.id === MIGRATED_PIECE);
    if (!cp || cp.status !== 'built' || !cat.hosts || typeof cat.hosts[cp.host] !== 'string') throw new Error('morceau alpes absent ou invalide dans le catalogue');
    piece = { ...LEGACY_ALPES, host: cp.host };
  } catch (e) { throw migrationError('Mise à jour reportée : catalogue illisible, les Alpes sont gardées.', e); }
  // Même dossier que pack-store.js (pieceBase) : hôte du catalogue + chemin du morceau.
  const base = String(cat.hosts[piece.host]) + String(piece.path);
  const entries = Object.entries(piece.files);
  /** @type {Record<string,{bytes:number,sha256:string}>} */ const safe = {};
  /** @type {string[]} */ const written = [];
  let copied = 0;
  try {
    for (const [name, spec] of /** @type {[string,any][]} */ (entries)) {
      const url = abs(base + name);
      // Déjà dans mregion-v1 et sain (reprise après interruption, ou Alpes téléchargées depuis l'écran Régions) : on saute.
      const ex = await regCache.match(url);
      if (ex) {
        const b = await ex.arrayBuffer();
        if (b.byteLength === spec.bytes && (await sha256(b)) === spec.sha256) { safe[name] = { bytes: spec.bytes, sha256: spec.sha256 }; continue; }
      }
      // Source saine dans un ancien cache ? On recalcule le SHA-256 (on ne fait pas confiance à l'ancienne liste).
      /** @type {ArrayBuffer|null} */ let src = null;
      for (const o of olds) {
        const r = await o.match(url);
        if (!r) continue;
        const b = await r.arrayBuffer();
        if (b.byteLength === spec.bytes && (await sha256(b)) === spec.sha256) { src = b; break; }
        console.error('sw | migration | source abîmée, non copiée | %s', name);
      }
      if (!src) continue; // absente ou abîmée : rien de sain à protéger pour ce fichier
      written.push(url);
      await regCache.put(url, new Response(src, { status: 200, headers: { 'content-type': mimeOf(name), 'content-length': String(spec.bytes) } }));
      const back = await regCache.match(url);
      if (!back || (await back.arrayBuffer()).byteLength !== spec.bytes) throw new Error(`${name} : copie relue de taille différente`);
      safe[name] = { bytes: spec.bytes, sha256: spec.sha256 };
      copied++;
    }
    const complete = entries.every(([n]) => safe[n]);
    const next = { ...reg, pieces: { ...reg.pieces }, migration: complete ? 'faite' : 'partielle' };
    if (Object.keys(safe).length > 0) {
      next.pieces[MIGRATED_PIECE] = {
        id: MIGRATED_PIECE, version: piece.version, registry: cat.registry, base, date: new Date().toISOString(),
        bytes: Object.values(safe).reduce((s, f) => s + f.bytes, 0), total: piece.totalBytes,
        state: complete ? 'complet' : 'incomplet', migration: next.migration, files: safe,
      };
    }
    await writeRegion(regCache, next); // en dernier, en une seule écriture
    return { migration: next.migration, copied, ms: Date.now() - t0 };
  } catch (e) {
    console.error('sw | migration | copie impossible, installation annulée (les Alpes restent dans l\'ancien cache) | copied=%s', copied, e);
    // On retire seulement ce que CETTE tentative a écrit et que installed.json ne mentionne pas. Jamais caches.delete(REGION_CACHE).
    const listed = new Set(Object.keys((reg.pieces[MIGRATED_PIECE] && reg.pieces[MIGRATED_PIECE].files) || {}).map((n) => abs(base + n)));
    for (const u of written) if (!listed.has(u)) { try { await regCache.delete(u); } catch (e2) { console.error('sw | migration | nettoyage de %s impossible', u, e2); } }
    throw migrationError(MIGRATION_ERROR_TEXT, e);
  }
}

/** Vrai si installed.json confirme que les Alpes ne dépendent plus d'un ancien cache. Lecture seule (ne crée pas le cache). */
async function migrationConfirmed() {
  try {
    const r = await caches.match(abs(REGISTRY_REL), { cacheName: REGION_CACHE });
    if (!r) return false;
    const j = await r.json();
    return !!j && MIGRATION_FINAL.includes(j.migration);
  } catch (e) { console.error('sw | activate | installed.json illisible : migration non confirmée', e); return false; }
}

/** Sortie de secours, sur choix de l'utilisateur : la migration est « abandonnée », activate pourra nettoyer l'ancien cache. */
async function abandonMigration() {
  try {
    const regCache = await caches.open(REGION_CACHE);
    let reg;
    try { reg = await readRegion(regCache); } catch (e) { console.error('sw | abandon | registre illisible, recréé', e); reg = { format: 1, pieces: {} }; }
    await writeRegion(regCache, { ...reg, migration: 'abandonnée' });
    return true;
  } catch (e) { console.error('sw | abandon de la migration impossible', e); return false; }
}

/** Télécharge toute la liste dans le cache de cette version. Lève en cas d'échec (l'installation est alors annulée). */
async function precache() {
  const lr = await fetch(abs(LIST_URL), { cache: 'no-store' });
  if (!lr.ok) throw new Error(`precache.json : HTTP ${lr.status}`);
  const listText = await lr.clone().text();
  const list = JSON.parse(listText);
  if (list.version !== BUILD) throw new Error(`version incohérente : precache.json ${list.version} / sw.js ${BUILD} (relancer tools/build-precache.mjs)`);
  const total = list.totalBytes;
  const cache = await caches.open(CACHE);

  // Ancien cache le plus récent à réutiliser (même fichier, même empreinte => recopie locale).
  const names = (await caches.keys()).filter((n) => n.startsWith(CACHE_PREFIX) && n !== CACHE);
  const olds = [];
  for (const n of names) { const p = await previousIndex(n); if (p) olds.push(p); }

  let loaded = 0, lastSent = 0, reused = 0;
  const progress = (file, force) => {
    const now = Date.now();
    if (!force && now - lastSent < 120) return;
    lastSent = now;
    broadcast({ type: 'precache-progress', loaded, total, file, version: BUILD });
  };
  progress('', true);

  const queue = list.files.slice();
  const worker = async () => {
    for (;;) {
      const f = queue.shift();
      if (!f) return;
      const url = abs(f.url);
      // Réutilisation locale.
      let done = false;
      for (const o of olds) {
        if (o.hashes.get(f.url) === f.sha256) {
          const r = await o.cache.match(url);
          if (r) { await cache.put(url, r); loaded += f.size; reused += f.size; done = true; break; }
        }
      }
      if (done) { progress(f.url, false); continue; }
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) throw new Error(`${f.url} : HTTP ${r.status}`);
      // Lecture par morceaux pour faire avancer la barre de progression pendant les gros fichiers.
      const parts = [];
      let got = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done: d, value } = await reader.read();
        if (d) break;
        parts.push(value); got += value.length; loaded += value.length;
        progress(f.url, false);
      }
      if (got !== f.size) throw new Error(`${f.url} : taille ${got} reçue, ${f.size} attendue`);
      const blob = new Blob(parts, { type: r.headers.get('content-type') || 'application/octet-stream' });
      if ((await sha256(await blob.arrayBuffer())) !== f.sha256) throw new Error(`${f.url} : empreinte SHA-256 différente de precache.json`);
      await cache.put(url, new Response(blob, { status: 200, headers: { 'content-type': blob.type, 'content-length': String(got) } }));
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  // La liste est rangée dans le cache (sert à la réutilisation à la version suivante).
  await cache.put(abs(LIST_URL), new Response(listText, { status: 200, headers: { 'content-type': 'application/json' } }));
  loaded = total; progress('', true);
  broadcast({ type: 'precache-done', total, reused, version: BUILD });
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      await precache();
      // Alpes de l'ancien précache -> mregion-v1 (lève, donc install échoue, si elles ne peuvent pas être conservées).
      const mg = await migrateAlpes();
      broadcast({ type: 'migration-done', migration: mg.migration, copied: mg.copied, ms: mg.ms, version: BUILD });
      // Première installation : on prend la main immédiatement. Mise à jour : on attend la demande de la page.
      if (!self.registration.active) await self.skipWaiting();
    } catch (e) {
      console.error('sw | installation impossible', e);
      try { await caches.delete(CACHE); } catch (e2) { console.error('sw | nettoyage impossible', e2); }
      await broadcast({ type: 'precache-error', error: e instanceof Error ? e.message : String(e), code: (e && /** @type {any} */ (e).code) || null, version: BUILD });
      throw e; // installation annulée : l'ancienne version (s'il y en a une) reste active
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      // Jamais le cache des morceaux (garde explicite en plus du préfixe : un renommage futur ne doit pas l'exposer).
      // Verrou 2 : un ancien cache qui contient encore des Alpes n'est supprimé que si installed.json confirme la migration.
      /** @type {boolean|null} */ let confirmed = null;
      for (const n of await caches.keys()) {
        if (!n.startsWith(CACHE_PREFIX) || n === CACHE || n === REGION_CACHE) continue;
        try {
          let holds = true; // cache illisible : par prudence on le suppose porteur d'Alpes
          try { holds = await holdsAlpes(await caches.open(n)); } catch (e) { console.error('sw | activate | ancien cache illisible | %s', n, e); }
          if (holds) {
            if (confirmed === null) confirmed = await migrationConfirmed();
            if (!confirmed) {
              console.error('sw | activate | ancien cache CONSERVÉ : Alpes non migrées (installed.json ne confirme pas) | %s', n);
              await broadcast({ type: 'migration-locked', cache: n, version: BUILD });
              continue;
            }
          }
          await caches.delete(n);
        } catch (e) { console.error('sw | activate | suppression de %s impossible', n, e); }
      }
      await self.clients.claim();
    } catch (e) { console.error('sw | activation incomplète', e); }
  })());
});

self.addEventListener('message', (event) => {
  const m = event.data;
  if (m && m.type === 'skip-waiting') self.skipWaiting();
  else if (m && m.type === 'get-version' && event.source) event.source.postMessage({ type: 'version', version: BUILD });
  else if (m && m.type === 'migration-abandon') {
    // Sortie de secours choisie par l'utilisateur (« Mettre à jour quand même ») : jamais envoyée automatiquement.
    const src = event.source;
    event.waitUntil(abandonMigration().then((ok) => { if (src) src.postMessage({ type: 'migration-abandoned', ok }); }));
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Aucune requête hors de l'origine de l'appli, jamais.
  if (url.origin !== self.location.origin) {
    console.error('sw | requête hors origine bloquée | %s', req.url);
    event.respondWith(Response.error());
    return;
  }
  if (req.headers.has('range')) return; // non utilisé par l'appli ; on laisse le navigateur faire
  const isPack = PACK_URL_RE.test(url.pathname);
  const explicitDownload = isPack && req.headers.get(PACK_DOWNLOAD_HEADER) === '1';
  event.respondWith((async () => {
    try {
      // Téléchargement de morceau voulu par l'utilisateur : réseau direct, rien n'est écrit ici (la page range et vérifie).
      if (explicitDownload) return await fetch(req);
      const cache = await caches.open(CACHE);
      // Exact d'abord ; puis sans la partie « ?... » (MapLibre ajoute ?v=<version> à l'URL de son worker, les pages ?debug=1...).
      let r = await cache.match(req);
      if (!r) r = await cache.match(req, { ignoreSearch: true });
      if (!r && req.mode === 'navigate') r = await cache.match(abs('index.html'));
      if (r) return r;
      if (isPack) {
        // Morceau installé par l'utilisateur ? (lecture seule ; caches.match ne crée pas le cache s'il n'existe pas)
        const rr = await caches.match(req, { cacheName: REGION_CACHE });
        if (rr) return rr;
        // Morceau non installé : JAMAIS de repli réseau implicite (aucun téléchargement sans geste, spec §3.4).
        return new Response('Morceau non installé.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      // Absent du cache (ne devrait pas arriver après le préchargement) : réseau, sans le stocker.
      return await fetch(req);
    } catch (e) {
      console.error('sw | réponse impossible | %s', req.url, e);
      return new Response('Hors ligne : ressource indisponible.', { status: 504, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
  })());
});
