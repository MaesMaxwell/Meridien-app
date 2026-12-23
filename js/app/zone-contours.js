// @ts-check
/**
 * zone-contours.js — lots P2-3a (limites des GROUPES de communes en tirets longs) et P2-3b (limites des COMMUNES en pointillé fin),
 * dessinées dans le canvas d'« encre d'atlas » (atlas-ink.js), au-dessus du brouillard et SEULEMENT sur le brouillard (atlas-ink applique
 * le masque `.fog-canvas`).
 *
 * Ce module ne possède AUCUN canvas : il fournit à atlas-ink un « peintre » (interface `overlay`) :
 *   active(z) · signature() · paint(ctx, frame) · setRedraw(fn) · stats() · destroy().
 * Il ne dessine aucun nom (ni commune, ni lieu). Il lit les limites dans les cartes régionales DÉJÀ installées (`querySourceFeatures` sur
 * les couches de tuiles `group_line` et `commune_line`), jamais de réseau, aucune donnée nouvelle.
 *
 * Coût maîtrisé (mesures docs/validation/MESURES_P2_0.md : le coût suit le nombre de sommets, pas le style de trait) :
 *  - collecte à l'ARRÊT de la carte (`idle`), mise en cache en Mercator (jamais par image) ; les communes ne sont collectées qu'à partir de
 *    `communeStartZoom` (en dessous, leur cache est libéré) ; plafond de cache TOTAL (groupes + communes) ;
 *  - chemin reconstruit seulement si le zoom a bougé d'un pas, si la vue sort de la zone déjà construite, si le cache ou le niveau change ;
 *  - ÉTALEMENT (P2-3b) : la reconstruction est découpée en tranches de `buildSliceMs` ; entre deux tranches l'ancien chemin reste affiché
 *    (le chemin est mis à l'échelle), la suite est replanifiée hors de l'image (requestIdleCallback, sinon setTimeout) : pas d'à-coup ;
 *  - décimation radiale des sommets (tolérance en px écran, donc plus forte quand on dézoome), lignes plus petites que la tolérance écartées,
 *    plafond de sommets STRICT par image (groupes : `maxVertices`, communes : `communeMaxVertices`) ;
 *  - UN trait par famille (liseré clair des groupes optionnel, désactivé par défaut) ;
 *  - levier adaptatif : si le tracé dépasse le budget `budgetMs` plusieurs images de suite, on monte d'un niveau (décimation plus forte,
 *    puis trait plein au dernier niveau : plein pâle pour les communes) ; on redescend quand le coût est revenu sous la moitié du budget.
 * Les limites restent affichées en roulant (décision de Yanis) ; elles sont masquées quand la vue « Zones » est ouverte.
 *
 * Contrat : aucune fonction exportée ne lève ; les fonctions faillibles renvoient {ok, error, data} ; tout `catch` logue.
 */
import { levelLayerIds, communeLineLayerIds, INK_RGB } from './map-style.js';

/** Taille du monde à zoom 0 dans MapLibre (px CSS) : worldSize = 512 · 2^zoom. */
const WORLD_PX = 512;
/** Encre (même teinte que atlas-ink.js) et papier du liseré. */
// Encre et liseré, prune et blanc en Surimpression (design/SURIMPRESSION.md §8).
const INK = INK_RGB.ink;
const PAPER = INK_RGB.paper;
/** Nombre maximal de niveaux d'économie ; le dernier niveau passe en trait plein. */
const MAX_LEVEL = 3;
/** Taille de la fenêtre glissante pour la médiane des coûts (images). */
const RING = 31;
/** Tentatives de décimation avant la troncature stricte (la dernière tronque). */
const MAX_ATTEMPTS = 5;
/** Travail (sommets bruts parcourus) entre deux lectures de l'horloge pendant une tranche : les petits jeux ne sont jamais découpés. */
const WORK_BETWEEN_CLOCK = 2000;

/** @typedef {{pts:Float64Array, x0:number, y0:number, x1:number, y1:number}} ContourLine ligne en Mercator normalisé (x, y alternés) + boîte englobante */
/** @typedef {{path:any, vertices:number, lines:number, tolPx:number, capped:boolean}} PathResult */

// ───────────────────────────── fonctions pures (exportées pour les tests) ─────────────────────────────

/**
 * Longitude / latitude -> Mercator normalisé (x, y dans [0, 1], y vers le sud), comme MapLibre.
 * @param {number} lon @param {number} lat @returns {[number, number]}
 */
export function mercator(lon, lat) {
  const la = Math.max(-85.0511287798, Math.min(85.0511287798, lat));
  return [lon / 360 + 0.5, 0.5 - Math.log(Math.tan(Math.PI / 4 + (la * Math.PI) / 360)) / (2 * Math.PI)];
}

/**
 * Plage de zoom où les contours sont dessinés (bornes incluses).
 * @param {Record<string, any>} cfg bloc `contours` @returns {{min:number, max:number}}
 */
export function contourZoomRange(cfg) {
  return { min: cfg.startZoom, max: cfg.endZoom };
}

/**
 * Motif de trait des GROUPES pour un niveau d'économie : tirets longs (`dashPx`, `gapPx`) aux niveaux 0 à MAX_LEVEL-1, trait plein au dernier.
 * @param {Record<string, any>} cfg bloc `contours` @param {number} [level] niveau d'économie 0..MAX_LEVEL
 * @returns {{solid:boolean, dash:number[]}} `dash` vide si trait plein
 */
export function dashFor(cfg, level = 0) {
  if (level >= MAX_LEVEL) return { solid: true, dash: [] };
  return { solid: false, dash: [cfg.dashPx, cfg.gapPx] };
}

/**
 * Motif de trait des COMMUNES (P2-3b) : pointillé fin (`communeDotPx`, `communeGapPx`, plus court que les tirets des groupes) aux niveaux
 * 0 à MAX_LEVEL-1 ; au dernier niveau, trait plein PÂLE (`communeSolidAlpha`), moins cher que le pointillé sur Safari.
 * @param {Record<string, any>} cfg @param {number} [level]
 * @returns {{solid:boolean, dash:number[], alpha:number}}
 */
export function communeDashFor(cfg, level = 0) {
  if (level >= MAX_LEVEL) return { solid: true, dash: [], alpha: cfg.communeSolidAlpha };
  return { solid: false, dash: [cfg.communeDotPx, cfg.communeGapPx], alpha: cfg.communeAlpha };
}

/**
 * Tolérance de décimation (px écran) pour un niveau d'économie : `tolPx` · `levelTolMult`^niveau.
 * @param {Record<string, any>} cfg @param {number} level @returns {number}
 */
export function tolFor(cfg, level) {
  return cfg.tolPx * Math.pow(cfg.levelTolMult, Math.max(0, Math.min(MAX_LEVEL, level)));
}

/**
 * Collecte les lignes d'une couche de tuiles (`sourceLayer`) des sources données, converties en Mercator, dédoublonnées (les tuiles
 * voisines répètent les lignes qui les traversent) et plafonnées (`maxLines`, `maxVertices`). Ne lève pas ; une source en erreur est
 * ignorée et loguée UNE fois par message (`warned` : ensemble persistant fourni par l'appelant, sinon local à l'appel), les autres sont conservées.
 * @param {any} map carte MapLibre (`querySourceFeatures`) @param {string[]} sourceIds @param {string} sourceLayer couche de tuiles (`group_line`, `commune_line`)
 * @param {{maxLines:number, maxVertices:number}} limits @param {Set<string>} [warned] messages d'erreur déjà logués
 * @returns {{ok:true,error:null,data:{lines:ContourLine[], vertices:number, dropped:number, failed:string[], checksum:number}}|{ok:false,error:string,data:null}}
 */
export function collectLines(map, sourceIds, sourceLayer, limits, warned) {
  try {
    if (!map || typeof map.querySourceFeatures !== 'function') return { ok: false, error: 'querySourceFeatures indisponible', data: null };
    const logged = warned || new Set();
    /** @type {ContourLine[]} */
    const lines = [];
    const seen = new Set();
    let vertices = 0, dropped = 0, checksum = 0;
    /** @type {string[]} */
    const failed = [];
    /** @param {any[]} coords suite de [lon, lat] */
    const addLine = (coords) => {
      if (!Array.isArray(coords) || coords.length < 2) return;
      const pts = new Float64Array(coords.length * 2);
      let n = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const c of coords) {
        if (!Array.isArray(c) || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) continue;
        const [x, y] = mercator(c[0], c[1]);
        pts[n * 2] = x; pts[n * 2 + 1] = y; n++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      if (n < 2) return;
      // Doublon (même ligne vue depuis deux tuiles ou deux sources) : clé = nombre de points + extrémités arrondies (~0,1 m).
      const key = n + '|' + pts[0].toFixed(7) + ',' + pts[1].toFixed(7) + '|' + pts[n * 2 - 2].toFixed(7) + ',' + pts[n * 2 - 1].toFixed(7);
      if (seen.has(key)) return;
      seen.add(key);
      if (lines.length >= limits.maxLines || vertices + n > limits.maxVertices) { dropped++; return; }
      lines.push({ pts: n === coords.length ? pts : pts.slice(0, n * 2), x0, y0, x1, y1 });
      vertices += n;
      checksum += pts[0] + pts[1] + pts[n * 2 - 2] + pts[n * 2 - 1] + n;
    };
    for (const id of sourceIds) {
      try {
        const feats = map.querySourceFeatures(id, { sourceLayer });
        if (!Array.isArray(feats)) continue;
        for (const f of feats) {
          const g = f && f.geometry;
          if (!g || !Array.isArray(g.coordinates)) continue;
          if (g.type === 'LineString') addLine(g.coordinates);
          else if (g.type === 'MultiLineString') for (const l of g.coordinates) addLine(l);
        }
      } catch (e) {
        failed.push(id);
        const msg = e instanceof Error ? e.message : String(e);
        // Un seul log par message d'erreur (la même panne se répète à chaque arrêt de carte et pour chaque source) ; la source citée est la première touchée.
        if (!logged.has(msg)) { logged.add(msg); console.error('zone-contours | lecture de la source impossible (ignorée) | source=%s | %s', id, msg, e); }
      }
    }
    return { ok: true, error: null, data: { lines, vertices, dropped, failed, checksum } };
  } catch (e) {
    console.error('zone-contours | collecte impossible | %s', e instanceof Error ? e.message : String(e), e);
    return { ok: false, error: 'collecte : ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

/**
 * Collecte les lignes `group_line` (limites de groupes) : voir {@link collectLines}.
 * @param {any} map @param {string[]} sourceIds @param {{maxLines:number, maxVertices:number}} limits @param {Set<string>} [warned]
 */
export function collectGroupLines(map, sourceIds, limits, warned) {
  return collectLines(map, sourceIds, 'group_line', limits, warned);
}

/**
 * Collecte les lignes `commune_line` (limites de communes, P2-3b) : voir {@link collectLines}.
 * @param {any} map @param {string[]} sourceIds @param {{maxLines:number, maxVertices:number}} limits @param {Set<string>} [warned]
 */
export function collectCommuneLines(map, sourceIds, limits, warned) {
  return collectLines(map, sourceIds, 'commune_line', limits, warned);
}

/**
 * Constructeur de chemin INCRÉMENTAL : même résultat que {@link buildContourPath}, mais avancé par tranches de temps (`step(maxMs)`), pour
 * étaler le coût sur plusieurs images. Les lignes hors de `bounds` (Mercator) et celles plus petites que la tolérance (invisibles) sont écartées ;
 * les sommets sont décimés (gardé s'il est à au moins `tolPx` du dernier gardé ; l'extrémité finale est toujours gardée). Plafond STRICT :
 * si `maxVertices` est dépassé, on recommence avec une tolérance x1,6 (jusqu'à 4 fois, abandon dès le dépassement : pas de travail inutile) ;
 * à la dernière tentative le chemin est tronqué À L'INTÉRIEUR d'une ligne dès que le plafond est atteint (jamais au-delà).
 * Chemin en pixels du zoom de construction relatifs à l'origine (ox, oy) : précision conservée aux zooms élevés.
 * @param {{lines:ContourLine[], ox:number, oy:number, Sb:number, tolPx:number, bounds:{x0:number,y0:number,x1:number,y1:number}, maxVertices:number, makePath?:()=>any}} a
 * @returns {{ok:true,error:null,data:{step:(maxMs:number, clock?:()=>number)=>{ok:true,error:null,data:{done:boolean,result:PathResult|null}}|{ok:false,error:string,data:null}}}|{ok:false,error:string,data:null}}
 */
export function createPathBuilder(a) {
  try {
    const mk = a.makePath || (() => new Path2D());
    const { lines, bounds: bd, Sb, ox, oy } = a;
    const maxV = a.maxVertices;
    let attempt = 0, tol = Math.max(0, a.tolPx), tol2 = tol * tol;
    let path = mk(), li = 0, vertices = 0, nLines = 0, capped = false;
    /** @type {PathResult|null} */
    let result = null;
    /** Nouvelle tentative avec une tolérance plus forte (trop de sommets). */
    const restart = () => { attempt++; tol = Math.max(tol, 0.5) * 1.6; tol2 = tol * tol; path = mk(); li = 0; vertices = 0; nLines = 0; };
    return {
      ok: true, error: null,
      data: {
        /**
         * Avance la construction pendant au plus `maxMs` ms (`Infinity` : jusqu'au bout). Au moins une ligne par appel (progression garantie).
         * @param {number} maxMs @param {()=>number} [clock] horloge (tests)
         */
        step(maxMs, clock) {
          try {
            if (result) return { ok: true, error: null, data: { done: true, result } };
            const now = typeof clock === 'function' ? clock : () => performance.now();
            const timed = Number.isFinite(maxMs);
            const t0 = timed ? now() : 0;
            let work = 0;
            while (li < lines.length) {
              const l = lines[li];
              if (l.x1 < bd.x0 || l.x0 > bd.x1 || l.y1 < bd.y0 || l.y0 > bd.y1) { li++; continue; }
              // Ligne plus petite que la tolérance dans les deux sens : un point invisible, inutile (levier de coût aux zooms larges).
              if (tol > 0 && (l.x1 - l.x0) * Sb < tol && (l.y1 - l.y0) * Sb < tol) { li++; continue; }
              const last = attempt === MAX_ATTEMPTS - 1;
              let remaining = Infinity;
              if (last) { remaining = maxV - vertices; if (remaining < 2) { capped = true; li = lines.length; break; } }
              const p = l.pts, n = p.length / 2;
              let lx = (p[0] - ox) * Sb, ly = (p[1] - oy) * Sb;
              let kept = 1, pendX = lx, pendY = ly, overflow = false, truncated = false;
              path.moveTo(lx, ly);
              for (let i = 1; i < n; i++) {
                const x = (p[i * 2] - ox) * Sb, y = (p[i * 2 + 1] - oy) * Sb;
                pendX = x; pendY = y;
                const dx = x - lx, dy = y - ly;
                if (dx * dx + dy * dy >= tol2 && i < n - 1) {
                  path.lineTo(x, y); lx = x; ly = y; kept++;
                  if (last) { if (kept >= remaining) { truncated = true; break; } } // plafond atteint DANS la ligne : on s'arrête là
                  else if (vertices + kept > maxV) { overflow = true; break; }      // trop de sommets : tolérance plus forte
                }
              }
              if (overflow) { restart(); continue; }
              if (!truncated) { path.lineTo(pendX, pendY); kept++; } // extrémité finale toujours gardée (kept < remaining ici : le plafond tient)
              vertices += kept; nLines++; li++;
              if (truncated) { capped = true; li = lines.length; break; }
              if (!last && vertices > maxV) { restart(); continue; } // l'extrémité finale a fait dépasser d'un sommet
              work += n;
              if (timed && work >= WORK_BETWEEN_CLOCK) { if (now() - t0 >= maxMs) return { ok: true, error: null, data: { done: false, result: null } }; work = 0; }
            }
            result = { path, vertices, lines: nLines, tolPx: tol, capped };
            return { ok: true, error: null, data: { done: true, result } };
          } catch (e) {
            console.error('zone-contours | construction du chemin impossible | %s', e instanceof Error ? e.message : String(e), e);
            return { ok: false, error: 'construction : ' + (e instanceof Error ? e.message : String(e)), data: null };
          }
        },
      },
    };
  } catch (e) {
    console.error('zone-contours | construction du chemin impossible | %s', e instanceof Error ? e.message : String(e), e);
    return { ok: false, error: 'construction : ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

/**
 * Construit le chemin des lignes visibles d'un seul coup (sans étalement) : voir {@link createPathBuilder} pour les règles (décimation,
 * lignes minuscules écartées, plafond de sommets STRICT avec troncature dans la ligne en dernier recours).
 * @param {{lines:ContourLine[], ox:number, oy:number, Sb:number, tolPx:number, bounds:{x0:number,y0:number,x1:number,y1:number}, maxVertices:number, makePath?:()=>any}} a
 * @returns {{ok:true,error:null,data:PathResult}|{ok:false,error:string,data:null}}
 */
export function buildContourPath(a) {
  const b = createPathBuilder(a);
  if (!b.ok) return b;
  const r = b.data.step(Infinity);
  if (!r.ok) return r;
  if (!r.data.done || !r.data.result) return { ok: false, error: 'construction inachevée', data: null }; // inatteignable sans limite de temps
  return { ok: true, error: null, data: r.data.result };
}

/**
 * Médiane d'une liste de nombres (0 si vide).
 * @param {number[]} v @returns {number}
 */
export function median(v) {
  if (!v.length) return 0;
  const s = v.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Niveau d'économie suivant selon le coût mesuré : `over` images de suite au-dessus du budget => niveau + 1 ; `relax` images de suite
 * sous la moitié du budget => niveau - 1. Pure : l'état (compteurs) est passé et renvoyé.
 * @param {{level:number, overCount:number, underCount:number}} s état
 * @param {number} ms coût de l'image (tracé seul) @param {{budgetMs:number, overFrames:number, relaxFrames:number}} c
 * @returns {{level:number, overCount:number, underCount:number, changed:boolean}}
 */
export function adaptLevel(s, ms, c) {
  let { level, overCount, underCount } = s;
  if (ms > c.budgetMs) { overCount++; underCount = 0; }
  else if (ms < c.budgetMs / 2) { underCount++; overCount = 0; }
  else { overCount = 0; underCount = 0; }
  const before = level;
  if (overCount >= c.overFrames && level < MAX_LEVEL) { level++; overCount = 0; }
  else if (underCount >= c.relaxFrames && level > 0) { level--; underCount = 0; }
  return { level, overCount, underCount, changed: level !== before };
}

/**
 * Planificateur par défaut de la suite d'une construction étalée : requestIdleCallback si disponible (délai maximal 120 ms), sinon
 * setTimeout. Renvoie une fonction d'annulation. Ne lève pas.
 * @param {()=>void} fn @returns {()=>void}
 */
export function defaultSchedule(fn) {
  try {
    const g = /** @type {any} */ (globalThis);
    if (typeof g.requestIdleCallback === 'function') {
      const h = g.requestIdleCallback(fn, { timeout: 120 });
      return () => { try { g.cancelIdleCallback(h); } catch (e) { console.error('zone-contours | annulation de la planification impossible', e); } };
    }
    const t = setTimeout(fn, 16);
    if (t && typeof t.unref === 'function') t.unref(); // Node (tests) : ne retient pas le processus
    return () => clearTimeout(t);
  } catch (e) {
    console.error('zone-contours | planification impossible (suite à la prochaine image)', e);
    return () => {};
  }
}

// ───────────────────────────── composant ─────────────────────────────

/**
 * Crée le peintre de contours (groupes + communes). Ne lève jamais.
 * @param {{map:any, cfg:Record<string, any>, isSuppressed?:()=>boolean, makePath?:()=>any, schedule?:(fn:()=>void)=>(()=>void)}} opts
 *   `cfg` = bloc `contours` de la config ; `isSuppressed` : vrai quand la vue « Zones » est ouverte (elle dessine déjà ses propres limites) ;
 *   `makePath` (tests) remplace `new Path2D()` ; `schedule` (tests) remplace {@link defaultSchedule}.
 * @returns {{ok:true,error:null,data:ContourPainter}|{ok:false,error:string,data:null}}
 */
export function createZoneContours(opts) {
  try {
    const { map, cfg } = opts;
    if (!map || !cfg) return { ok: false, error: 'createZoneContours: map et cfg requis', data: null };
    const enabled = cfg.enabled !== false;
    const range = contourZoomRange(cfg);
    const schedule = typeof opts.schedule === 'function' ? opts.schedule : defaultSchedule;
    // Valeurs de communes absentes (config ancienne passée telle quelle) : communes désactivées, jamais d'erreur.
    const communesOn = Number.isFinite(cfg.communeStartZoom) && Number.isFinite(cfg.communeMaxVertices);
    const sliceMs = Number.isFinite(cfg.buildSliceMs) ? cfg.buildSliceMs : Infinity;

    /** @type {ContourLine[]} */
    let linesG = [];
    /** @type {ContourLine[]} */
    let linesC = [];
    let cacheVersion = 0, checkG = NaN, checkC = NaN, collectedOnce = false;
    const st = { draws: 0, lastMs: 0, sumMs: 0, maxMs: 0, strokeMs: 0, buildMs: 0, collectMs: 0, collects: 0, builds: 0, slices: 0, sliceMaxMs: 0, rawVertices: 0, rawCommuneVertices: 0, dropped: 0, capped: false };
    /** @type {number[]} */
    const ring = [];
    let ad = { level: 0, overCount: 0, underCount: 0 };
    /** @typedef {{z:number, ox:number, oy:number, Sb:number, bounds:{x0:number,y0:number,x1:number,y1:number}, version:number, level:number, withCommunes:boolean}} BuildParams */
    /** @type {(BuildParams & {groups:PathResult, communes:PathResult|null})|null} chemin affiché (jamais modifié en place : remplacé quand une construction aboutit) */
    let built = null;
    /** @type {{params:BuildParams, phase:'groups'|'communes', gb:any, cb:any, groups:PathResult|null, ms:number}|null} construction en cours (étalée) */
    let job = null;
    /** Tolérances atteintes à la dernière construction (graine de la suivante : évite de refaire 4 tentatives à chaque fois sur un jeu dense). */
    const lastTol = { g: 0, c: 0, z: NaN, level: -1 };
    /** @type {(()=>void)|null} */
    let redraw = null;
    /** @type {(()=>void)|null} annulation de la suite planifiée */
    let cancelNext = null;
    /** Erreurs déjà loguées (une fois par message : pas de spam à chaque image). */
    const warned = new Set();
    /** Messages d'erreur de lecture de tuiles déjà logués (partagé par toutes les collectes : un seul log par panne). */
    const readWarned = new Set();
    /** @param {string} k @param {string} msg @param {any} [e] */
    const warnOnce = (k, msg, e) => { if (warned.has(k)) return; warned.add(k); console.error('zone-contours | %s', msg, e); };

    /** @returns {boolean} vrai si la vue « Zones » masque les contours d'encre */
    const suppressed = () => {
      try { return typeof opts.isSuppressed === 'function' ? !!opts.isSuppressed() : false; }
      catch (e) { warnOnce('suppressed', 'état de la vue Zones illisible (contours maintenus)', e); return false; }
    };

    /**
     * Sources de carte portant une couche de limites (`suffix` : '-group-line' ou '-commune-line'), sans doublon.
     * @param {string[]} layerIds @param {string} suffix @returns {string[]}
     */
    function sourcesOf(layerIds, suffix) {
      /** @type {string[]} */
      const out = [];
      for (const id of layerIds) {
        if (!id.endsWith(suffix)) continue;
        try {
          const layer = typeof map.getLayer === 'function' ? map.getLayer(id) : null;
          const src = layer && layer.source;
          if (src && !out.includes(src) && (typeof map.getSource !== 'function' || map.getSource(src))) out.push(src);
        } catch (e) { warnOnce('layer:' + id, 'couche illisible (ignorée) : ' + id, e); }
      }
      return out;
    }

    /** @param {number} z @returns {boolean} les communes sont-elles dessinées à ce zoom ? */
    const communeZoom = (z) => communesOn && z >= cfg.communeStartZoom;

    /** @returns {number} zoom courant de la carte (NaN si illisible : ni plage ni communes) */
    const zoomNow = () => { try { return map.getZoom(); } catch (e) { warnOnce('zoom', 'zoom de la carte illisible', e); return NaN; } };

    /**
     * Relit les limites dans les tuiles chargées et met le cache à jour ; invalide le chemin seulement si le contenu a changé.
     * Les communes ne sont lues qu'à partir de `communeStartZoom` ; en dessous leur cache est libéré. Plafond de cache TOTAL : les groupes
     * passent d'abord, les communes se partagent ce qui reste.
     * @returns {{ok:boolean, error:string|null, data:{changed:boolean}|null}}
     */
    function collect() {
      try {
        const t0 = performance.now();
        const r = collectGroupLines(map, sourcesOf(levelLayerIds(), '-group-line'), { maxLines: cfg.maxCacheLines, maxVertices: cfg.maxCacheVertices }, readWarned);
        if (!r.ok) { st.collectMs = performance.now() - t0; st.collects++; warnOnce('collect:' + r.error, 'collecte en échec, contours inchangés | ' + r.error); return { ok: false, error: r.error, data: null }; }
        const g = r.data;
        /** @type {{lines:ContourLine[], vertices:number, dropped:number, checksum:number}} */
        let c = { lines: [], vertices: 0, dropped: 0, checksum: 0 };
        if (communeZoom(zoomNow())) {
          const rc = collectCommuneLines(map, sourcesOf(communeLineLayerIds(), '-commune-line'),
            { maxLines: Math.max(0, cfg.maxCacheLines - g.lines.length), maxVertices: Math.max(0, cfg.maxCacheVertices - g.vertices) }, readWarned);
          if (rc.ok) c = rc.data;
          else warnOnce('collect-c:' + rc.error, 'collecte des communes en échec (groupes conservés) | ' + rc.error);
        }
        st.collectMs = performance.now() - t0; st.collects++;
        collectedOnce = true;
        st.rawVertices = g.vertices + c.vertices; st.rawCommuneVertices = c.vertices; st.dropped = g.dropped + c.dropped;
        if (g.dropped + c.dropped > 0) warnOnce('cap', 'plafond du cache atteint, lignes ignorées | n=' + (g.dropped + c.dropped));
        const changed = g.checksum !== checkG || g.lines.length !== linesG.length || c.checksum !== checkC || c.lines.length !== linesC.length;
        // Le chemin affiché n'est PAS effacé : il reste à l'écran jusqu'à ce que la nouvelle construction (étalée) aboutisse.
        if (changed) { linesG = g.lines; linesC = c.lines; checkG = g.checksum; checkC = c.checksum; cacheVersion++; }
        return { ok: true, error: null, data: { changed } };
      } catch (e) {
        warnOnce('collect-ex', 'collecte en exception, contours inchangés', e);
        return { ok: false, error: 'collecte : ' + (e instanceof Error ? e.message : String(e)), data: null };
      }
    }

    // À l'arrêt de la carte (tuiles chargées) : relecture, puis redessin de l'encre seulement si les lignes ont changé.
    const onIdle = () => {
      try {
        const z = map.getZoom();
        if (!enabled || z < range.min || z > range.max || suppressed()) return;
        const r = collect();
        if (r.ok && r.data && r.data.changed && typeof redraw === 'function') redraw();
      } catch (e) { warnOnce('idle', 'arrêt de carte ignoré', e); }
    };
    map.on('idle', onIdle);

    /**
     * Le chemin décrit par `p` couvre-t-il la vue donnée (même cache, même niveau, zoom proche, vue dans les bornes, mêmes familles) ?
     * @param {BuildParams|null} p @param {number} z @param {{x0:number,y0:number,x1:number,y1:number}} v vue (Mercator) @param {boolean} wantC
     */
    function covers(p, z, v, wantC) {
      return !!p && p.version === cacheVersion && p.level === ad.level && p.withCommunes === wantC && Math.abs(z - p.z) < cfg.rebuildZoomStep
        && v.x0 >= p.bounds.x0 && v.x1 <= p.bounds.x1 && v.y0 >= p.bounds.y0 && v.y1 <= p.bounds.y1;
    }

    /** Planifie la suite d'une construction étalée, hors de l'image : redessin de l'encre (qui appelle paint, donc la tranche suivante). */
    function scheduleNext() {
      if (cancelNext || typeof redraw !== 'function') return; // déjà planifiée, ou personne pour redessiner (la prochaine image continuera)
      cancelNext = schedule(() => {
        cancelNext = null;
        try { if (job && typeof redraw === 'function') redraw(); } catch (e) { warnOnce('next', 'suite de la construction ignorée', e); }
      });
    }

    /**
     * Fait avancer la construction en cours d'une tranche (`buildSliceMs`) ; l'adopte quand elle est terminée, sinon planifie la suite.
     * Les groupes se construisent d'abord (plafond `maxVertices`), puis les communes (plafond `communeMaxVertices`).
     */
    function advanceJob() {
      const j = job;
      if (!j) return;
      const t0 = performance.now();
      const left = () => (Number.isFinite(sliceMs) ? Math.max(0.2, sliceMs - (performance.now() - t0)) : Infinity);
      const fail = (/** @type {string} */ msg) => { job = null; warnOnce('build:' + msg, 'construction impossible, contours inchangés | ' + msg); };
      if (j.phase === 'groups') {
        const r = j.gb.step(left());
        if (!r.ok) { fail(r.error); return; }
        if (r.data.done) { j.groups = r.data.result; j.phase = 'communes'; lastTol.g = r.data.result.tolPx; }
      }
      if (j.phase === 'communes') {
        if (j.params.withCommunes && j.cb) {
          const r = j.cb.step(left());
          if (!r.ok) { fail(r.error); return; }
          if (r.data.done) { adopt(j, r.data.result); } else { account(j, t0); scheduleNext(); }
        } else adopt(j, null);
      } else { account(j, t0); scheduleNext(); }
    }

    /** @param {NonNullable<typeof job>} j @param {number} t0 début de la tranche */
    function account(j, t0) { const d = performance.now() - t0; j.ms += d; st.slices++; if (d > st.sliceMaxMs) st.sliceMaxMs = d; }

    /** Adopte une construction terminée : remplace le chemin affiché. @param {NonNullable<typeof job>} j @param {PathResult|null} communes */
    function adopt(j, communes) {
      const groups = /** @type {PathResult} */ (j.groups);
      built = { ...j.params, groups, communes };
      st.buildMs = j.ms; st.builds++;
      st.capped = groups.capped || !!(communes && communes.capped);
      if (groups.capped) warnOnce('capped', 'plafond de sommets par image atteint, chemin tronqué | max=' + cfg.maxVertices);
      if (communes) { lastTol.c = communes.tolPx; if (communes.capped) warnOnce('capped-c', 'plafond de sommets de communes atteint, chemin tronqué | max=' + cfg.communeMaxVertices); }
      lastTol.z = j.params.z; lastTol.level = j.params.level;
      job = null;
    }

    /**
     * Garantit un chemin à jour pour la vue donnée : rien à faire si l'affiché la couvre, sinon démarre (ou poursuit) une construction étalée.
     * @param {number} z @param {number} W @param {number} H @param {number} cx @param {number} cy centre Mercator
     */
    function ensurePath(z, W, H, cx, cy) {
      const S = WORLD_PX * Math.pow(2, z);
      const hw = W / (2 * S), hh = H / (2 * S);
      const view = { x0: cx - hw, y0: cy - hh, x1: cx + hw, y1: cy + hh };
      const wantC = communeZoom(z) && linesC.length > 0;
      if (covers(built, z, view, wantC)) { job = null; if (cancelNext) { cancelNext(); cancelNext = null; } return; }
      if (!job || !covers(job.params, z, view, wantC)) { // pas de construction, ou elle vise une vue périmée : on repart de la vue courante
        const mx = hw * 2 * cfg.marginScreens, my = hh * 2 * cfg.marginScreens; // marge : bords de vue + n écrans de chaque côté
        const bounds = { x0: cx - hw - mx, y0: cy - hh - my, x1: cx + hw + mx, y1: cy + hh + my };
        const level = ad.level;
        const base = tolFor(cfg, level);
        // Graine de tolérance : près de la dernière construction (même niveau, zoom proche) on repart un cran sous celle atteinte (1 à 2 tentatives).
        const seeded = Math.abs(z - lastTol.z) < 1 && lastTol.level === level;
        const params = { z, ox: cx, oy: cy, Sb: S, bounds, version: cacheVersion, level, withCommunes: wantC };
        const gb = createPathBuilder({ lines: linesG, ox: cx, oy: cy, Sb: S, tolPx: seeded ? Math.max(base, lastTol.g / 1.6) : base, bounds, maxVertices: cfg.maxVertices, makePath: opts.makePath });
        const cb = wantC ? createPathBuilder({ lines: linesC, ox: cx, oy: cy, Sb: S, tolPx: seeded ? Math.max(base, lastTol.c / 1.6) : base, bounds, maxVertices: cfg.communeMaxVertices, makePath: opts.makePath }) : null;
        if (!gb.ok || (cb && !cb.ok)) {
          const err = !gb.ok ? gb.error : cb && !cb.ok ? cb.error : 'inconnue';
          job = null; warnOnce('build:' + err, 'construction impossible, contours inchangés | ' + err); return;
        }
        job = { params, phase: 'groups', gb: gb.data, cb: cb && cb.ok ? cb.data : null, groups: null, ms: 0 };
      }
      advanceJob();
    }

    return {
      ok: true, error: null,
      data: {
        /** Vrai si les contours doivent être dessinés à ce zoom (actif, dans la plage, vue « Zones » fermée). @param {number} z */
        active(z) { return enabled && z >= range.min && z <= range.max && !suppressed(); },
        /** Empreinte de l'état du peintre : ajoutée à la signature de vue d'atlas-ink (redessin si elle change). */
        signature() { return `${suppressed() ? 0 : 1}|${cacheVersion}|${ad.level}`; },
        /** atlas-ink fournit ici sa fonction de redessin (appelée quand le cache change à l'arrêt de la carte, ou pour la suite d'une construction étalée). @param {()=>void} fn */
        setRedraw(fn) { redraw = typeof fn === 'function' ? fn : null; },
        /** Relit les limites maintenant (tests, diagnostic). */
        collect,
        /**
         * Dessine les contours dans le contexte du canvas d'encre (appelé par atlas-ink avant le masque de brouillard). Ne lève pas.
         * Groupes (tirets longs) puis communes (pointillé fin) ; une construction en cours laisse l'ancien chemin à l'écran.
         * @param {CanvasRenderingContext2D} ctx @param {{W:number,H:number,z:number,cx:number,cy:number,dpr:number}} f vue en px CSS, centre en Mercator
         * @returns {{ok:boolean, error:string|null, data:{vertices:number, ms:number}|null}}
         */
        paint(ctx, f) {
          try {
            const t0 = performance.now();
            if (!collectedOnce) collect(); // premier dessin sans arrêt de carte préalable : une lecture, ensuite seulement à `idle`
            ensurePath(f.z, f.W, f.H, f.cx, f.cy);
            const b = built;
            const gv = b ? b.groups.vertices : 0, cv = b && b.communes ? b.communes.vertices : 0;
            if (!b || gv + cv === 0) { st.lastMs = performance.now() - t0; return { ok: true, error: null, data: { vertices: 0, ms: st.lastMs } }; }
            const S = WORLD_PX * Math.pow(2, f.z);
            const k = S / b.Sb; // rapport entre l'échelle courante et celle de construction (pincement entre deux reconstructions)
            ctx.setTransform(f.dpr * k, 0, 0, f.dpr * k, f.dpr * (f.W / 2 + (b.ox - f.cx) * S), f.dpr * (f.H / 2 + (b.oy - f.cy) * S));
            ctx.lineJoin = 'round'; ctx.lineCap = 'butt';
            const hasDash = typeof ctx.setLineDash === 'function';
            const t1 = performance.now();
            if (gv > 0) { // groupes : tirets longs (ou trait plein au dernier niveau)
              const pat = dashFor(cfg, ad.level);
              if (hasDash) ctx.setLineDash(pat.dash.map((d) => d / k));
              if (cfg.haloExtraPx > 0) { // liseré clair optionnel (double le coût : désactivé par défaut)
                ctx.lineWidth = (cfg.widthPx + cfg.haloExtraPx) / k; ctx.globalAlpha = cfg.haloAlpha; ctx.strokeStyle = `rgb(${PAPER})`; ctx.stroke(b.groups.path);
              }
              ctx.lineWidth = cfg.widthPx / k; ctx.globalAlpha = cfg.alpha; ctx.strokeStyle = `rgb(${INK})`; ctx.stroke(b.groups.path);
            }
            if (cv > 0 && b.communes) { // communes : pointillé fin (ou trait plein pâle au dernier niveau), jamais de liseré
              const cp = communeDashFor(cfg, ad.level);
              if (hasDash) ctx.setLineDash(cp.dash.map((d) => d / k));
              ctx.lineWidth = cfg.communeWidthPx / k; ctx.globalAlpha = cp.alpha; ctx.strokeStyle = `rgb(${INK})`; ctx.stroke(b.communes.path);
            }
            const t2 = performance.now();
            ctx.globalAlpha = 1;
            if (hasDash) ctx.setLineDash([]);
            st.strokeMs = t2 - t1; st.lastMs = t2 - t0; st.sumMs += st.lastMs; st.draws++; if (st.lastMs > st.maxMs) st.maxMs = st.lastMs;
            ring.push(st.lastMs); if (ring.length > RING) ring.shift();
            // Adaptation sur le coût du TRAIT seul (une construction ne doit pas faire monter le niveau).
            const a = adaptLevel(ad, st.strokeMs, { budgetMs: cfg.budgetMs, overFrames: cfg.overBudgetFrames, relaxFrames: cfg.relaxFrames });
            ad = { level: a.level, overCount: a.overCount, underCount: a.underCount };
            return { ok: true, error: null, data: { vertices: gv + cv, ms: st.lastMs } };
          } catch (e) {
            warnOnce('paint', 'dessin des contours impossible (ignoré)', e);
            return { ok: false, error: 'dessin : ' + (e instanceof Error ? e.message : String(e)), data: null };
          }
        },
        /** Mesures pour `tester` et pour l'iPhone (?debug) : coût par image, médiane, collecte, construction étalée, niveau d'économie. */
        stats() {
          return {
            enabled, draws: st.draws, contoursMs: st.lastMs, contoursAvgMs: st.draws ? st.sumMs / st.draws : 0, contoursMedianMs: median(ring), contoursMaxMs: st.maxMs,
            strokeMs: st.strokeMs, buildMs: st.buildMs, builds: st.builds, collectMs: st.collectMs, collects: st.collects,
            cacheLines: linesG.length + linesC.length, cacheVertices: st.rawVertices, dropped: st.dropped,
            drawnLines: built ? built.groups.lines + (built.communes ? built.communes.lines : 0) : 0,
            drawnVertices: built ? built.groups.vertices + (built.communes ? built.communes.vertices : 0) : 0,
            tolPx: built ? built.groups.tolPx : 0, capped: st.capped,
            // P2-3b : communes (cache, dessinées) et construction étalée (en cours ? nombre de tranches, plus longue tranche).
            cacheCommuneLines: linesC.length, cacheCommuneVertices: st.rawCommuneVertices,
            drawnCommuneLines: built && built.communes ? built.communes.lines : 0, drawnCommuneVertices: built && built.communes ? built.communes.vertices : 0,
            communeTolPx: built && built.communes ? built.communes.tolPx : 0,
            buildPending: !!job, buildSlices: st.slices, buildSliceMaxMs: st.sliceMaxMs,
            level: ad.level, solid: dashFor(cfg, ad.level).solid, version: cacheVersion,
          };
        },
        /** Retire l'écouteur, annule la suite planifiée et libère les caches et les chemins. */
        destroy() {
          try { map.off('idle', onIdle); } catch (e) { console.error('zone-contours | destruction partielle', e); }
          try { if (cancelNext) cancelNext(); } catch (e) { console.error('zone-contours | annulation impossible', e); }
          cancelNext = null; linesG = []; linesC = []; built = null; job = null; redraw = null;
        },
      },
    };
  } catch (e) {
    console.error('zone-contours | création impossible | %s', e instanceof Error ? e.message : String(e), e);
    return { ok: false, error: 'createZoneContours: ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

/**
 * @typedef {Object} ContourPainter
 * @property {(z:number)=>boolean} active
 * @property {()=>string} signature
 * @property {(fn:()=>void)=>void} setRedraw
 * @property {()=>{ok:boolean,error:string|null,data:{changed:boolean}|null}} collect
 * @property {(ctx:CanvasRenderingContext2D, f:{W:number,H:number,z:number,cx:number,cy:number,dpr:number})=>{ok:boolean,error:string|null,data:{vertices:number,ms:number}|null}} paint
 * @property {()=>Record<string, any>} stats
 * @property {()=>void} destroy
 */
