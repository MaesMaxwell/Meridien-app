// @ts-check
/**
 * zones-mosaic.js — lot P1-1a : CALCUL de la mosaïque du voile « France entière » de la vue Zones (zooms 4 à 8,5).
 *
 * AUCUN affichage ici : le module n'est branché nulle part (ni main.js, ni style). Il ne contient que des fonctions
 * pures ; l'affichage (source MapLibre, fondu, recalcul au moveend) viendra au lot P1-1b.
 *
 * Principe : une petite grille de points posée sur l'écran (un point tous les `stepPx` px CSS) ; pour chaque point, la zone
 * contenant le point est lue dans le raster DÉJÀ en mémoire (`zoneAt` de zones-data.js), puis colorée selon son état
 * (0 voilée, 1 dévoilée, 2 maîtrisée). La mosaïque LIT les états, elle n'en calcule aucun.
 *
 * Coût (docs/validation/MESURES_P1_0.md) : la conversion pixel -> lat/lon se fait en Mercator DIRECT (sans `map.unproject`,
 * trop lent à CPU x4 : 102-118 ms). Comme la carte n'a ni rotation ni inclinaison, la longitude ne dépend que de la colonne et
 * la latitude que de la ligne : on ne calcule que `cols + rows` conversions trigonométriques, pas `cols x rows`.
 * Mémoire : seule la grille d'indices (Int32Array cols x rows, ~0,33 Mo pour 195 x 422) et l'image RGBA (idem) existent, le
 * temps d'un calcul ; rien n'est conservé par ce module.
 *
 * Contrat : les fonctions faillibles renvoient {ok, error, data} et loguent ; aucune ne lève.
 */

/** Taille du monde à zoom 0 dans MapLibre (px CSS) : worldSize = 512 · 2^zoom. */
const WORLD_PX = 512;

/**
 * Valeurs par défaut du bloc `zonesMosaic` (miroir du schéma de core/config.js ; sert si `cfg` est partiel).
 * Couleurs : voilée = parchemin du brouillard (PALETTE.fog) ; dévoilée = crème mesuré en P1-0 (#eadfc2) ; maîtrisée = crème doré.
 */
export const MOSAIC_DEFAULTS = Object.freeze({
  startZoom: 4, fadeStartZoom: 8, endZoom: 8.5, stepPx: 2, minSpotPx: 0,
  veilR: 203, veilG: 190, veilB: 154,
  openR: 234, openG: 223, openB: 194,
  masteredR: 232, masteredG: 208, masteredB: 140,
});

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }

/** @param {unknown} e @returns {string} */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/** @param {unknown} v @returns {boolean} nombre fini */
function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }

/**
 * Valeur numérique de config, ou défaut si absente / invalide.
 * @param {any} cfg @param {keyof typeof MOSAIC_DEFAULTS} k @returns {number}
 */
function opt(cfg, k) {
  const v = cfg && typeof cfg === 'object' ? cfg[k] : undefined;
  return isNum(v) ? v : MOSAIC_DEFAULTS[k];
}

/**
 * La mosaïque doit-elle être calculée / affichée ? Faux hors vue Zones, faux au-delà de `endZoom`, faux sous `startZoom`.
 * Fonction totale : une entrée invalide donne false (on ne calcule rien).
 * @param {number} zoom zoom MapLibre @param {boolean} zonesOpen vue Zones ouverte @param {any} cfg bloc zonesMosaic
 * @returns {boolean}
 */
export function mosaicActive(zoom, zonesOpen, cfg) {
  if (zonesOpen !== true || !isNum(zoom)) return false;
  return zoom >= opt(cfg, 'startZoom') && zoom <= opt(cfg, 'endZoom');
}

/**
 * Opacité de la mosaïque : 1 jusqu'à `fadeStartZoom`, 0 à `endZoom`, linéaire entre les deux (les tuiles des morceaux prennent
 * le relais dès z8 avec le même voile). Fonction totale : entrée invalide -> 0.
 * @param {number} zoom @param {any} cfg
 * @returns {number} 0..1
 */
export function mosaicOpacity(zoom, cfg) {
  if (!isNum(zoom)) return 0;
  const a = opt(cfg, 'fadeStartZoom');
  const b = opt(cfg, 'endZoom');
  if (zoom <= a) return 1;
  if (zoom >= b || b <= a) return 0;
  return 1 - (zoom - a) / (b - a);
}

/**
 * Dimensions de la grille d'échantillonnage pour un écran de w x h px CSS (un point tous les `stepPx`).
 * @param {number} w @param {number} h @param {number} stepPx
 * @returns {{ok:true,error:null,data:{cols:number,rows:number}}|{ok:false,error:string,data:null}}
 */
export function sampleGrid(w, h, stepPx) {
  if (!isNum(w) || !isNum(h) || !isNum(stepPx) || w <= 0 || h <= 0 || stepPx <= 0) {
    const error = `sampleGrid | dimensions invalides | data=${JSON.stringify({ w, h, stepPx })}`;
    console.error(error);
    return bad(error);
  }
  return { ok: true, error: null, data: { cols: Math.max(1, Math.ceil(w / stepPx)), rows: Math.max(1, Math.ceil(h / stepPx)) } };
}

/**
 * Couleur RGBA d'un état de zone. État -1 (hors zone) ou inconnu : transparent (la carte dessous reste visible).
 * @param {number} state -1 hors zone, 0 voilée, 1 dévoilée, 2 maîtrisée @param {any} cfg
 * @returns {[number,number,number,number]} RGBA 0..255 (jamais une exception : état invalide -> transparent)
 */
export function stateColor(state, cfg) {
  const c = (/** @type {'veil'|'open'|'mastered'} */ p) => /** @type {[number,number,number,number]} */ ([
    clamp255(opt(cfg, /** @type {any} */ (p + 'R'))), clamp255(opt(cfg, /** @type {any} */ (p + 'G'))), clamp255(opt(cfg, /** @type {any} */ (p + 'B'))), 255]);
  if (state === 0) return c('veil');
  if (state === 1) return c('open');
  if (state === 2) return c('mastered');
  return [0, 0, 0, 0];
}

/** @param {number} v @returns {number} entier 0..255 */
function clamp255(v) { return Math.max(0, Math.min(255, Math.round(v))); }

/**
 * Grille des indices de zone sous chaque point, en Mercator direct (aucun appel MapLibre par point).
 * Hypothèse : carte sans rotation ni inclinaison (c'est le cas de l'appli). Le point (i, j) est le CENTRE de la maille
 * [i·step, (i+1)·step[ de l'écran. Hors de la sphère Mercator (latitude > ~85°) : -1.
 * @param {{zoneAt:(lat:number,lon:number)=>number}} model modèle de zones (seul `zoneAt` est utilisé)
 * @param {{lng:number,lat:number,zoom:number,width:number,height:number}} view centre, zoom et taille de la vue (px CSS)
 * @param {number} stepPx pas de la grille
 * @param {Int32Array} [reuse] tampon réutilisable (s'il a la bonne taille, aucune allocation)
 * @returns {{ok:true,error:null,data:{idx:Int32Array,cols:number,rows:number}}|{ok:false,error:string,data:null}}
 */
export function sampleZoneIdx(model, view, stepPx, reuse) {
  try {
    if (!model || typeof model.zoneAt !== 'function') return logBad('sampleZoneIdx | modèle de zones absent', null);
    if (!view || !isNum(view.lng) || !isNum(view.lat) || !isNum(view.zoom) || !isNum(view.width) || !isNum(view.height)) {
      return logBad('sampleZoneIdx | vue invalide', view);
    }
    const g = sampleGrid(view.width, view.height, stepPx);
    if (!g.ok) return g;
    const { cols, rows } = g.data;
    const world = WORLD_PX * Math.pow(2, view.zoom);
    // Centre de la vue en pixels Mercator (haut de la carte = y 0).
    const latR = Math.max(-85.0511287798, Math.min(85.0511287798, view.lat)) * Math.PI / 180;
    const cx = (view.lng + 180) / 360 * world;
    const cy = (0.5 - Math.log(Math.tan(Math.PI / 4 + latR / 2)) / (2 * Math.PI)) * world;
    // Longitude par colonne et latitude par ligne : cols + rows conversions seulement.
    const lons = new Float64Array(cols);
    for (let i = 0; i < cols; i++) {
      const X = cx + ((i + 0.5) * stepPx - view.width / 2);
      let lon = X / world * 360 - 180;
      lon = ((lon + 180) % 360 + 360) % 360 - 180; // repli sur [-180, 180[ (vue à cheval sur l'antiméridien)
      lons[i] = lon;
    }
    const lats = new Float64Array(rows);
    const nan = Number.NaN;
    for (let j = 0; j < rows; j++) {
      const Y = cy + ((j + 0.5) * stepPx - view.height / 2);
      lats[j] = Y < 0 || Y > world ? nan : Math.atan(Math.sinh(Math.PI * (1 - 2 * Y / world))) * 180 / Math.PI;
    }
    const idx = reuse && reuse.length === cols * rows ? reuse : new Int32Array(cols * rows);
    for (let j = 0, k = 0; j < rows; j++) {
      const lat = lats[j];
      if (Number.isNaN(lat)) { for (let i = 0; i < cols; i++) idx[k++] = -1; continue; }
      for (let i = 0; i < cols; i++) {
        const z = model.zoneAt(lat, lons[i]);
        idx[k++] = Number.isInteger(z) ? z : -1; // zoneAt ne renvoie qu'un entier ; tout autre cas = hors zone
      }
    }
    return { ok: true, error: null, data: { idx, cols, rows } };
  } catch (e) {
    return logBad('sampleZoneIdx | calcul impossible : ' + msg(e), view, e);
  }
}

/**
 * Peint la mosaïque : une zone par point de grille -> sa couleur d'état ; hors zone -> transparent.
 * `cfg.minSpotPx` > 0 (défaut 0 = aucun coût) épaissit les points dévoilés / maîtrisés à au moins ce nombre de px,
 * pour que la commune d'un seul pixel reste visible à z4.
 * @param {Uint8Array} states état par indice de zone : 0 voilée, 1 dévoilée, 2 maîtrisée
 * @param {Int32Array|Int16Array|Uint16Array|number[]} zoneIdx indice de zone par point (cols x rows, ligne par ligne), -1 = hors zone
 * @param {number} cols @param {number} rows @param {any} cfg bloc zonesMosaic
 * @returns {{ok:true,error:null,data:Uint8ClampedArray}|{ok:false,error:string,data:null}} image RGBA cols x rows
 */
export function paintMosaic(states, zoneIdx, cols, rows, cfg) {
  try {
    if (!(states instanceof Uint8Array)) return logBad('paintMosaic | états absents ou invalides', typeof states);
    if (!zoneIdx || typeof zoneIdx.length !== 'number') return logBad('paintMosaic | grille de zones absente', typeof zoneIdx);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0) return logBad('paintMosaic | taille invalide', { cols, rows });
    const n = cols * rows;
    if (zoneIdx.length < n) return logBad('paintMosaic | grille trop courte', { len: zoneIdx.length, cols, rows });
    // Couleurs précalculées (3 états) : pas de tableau alloué par point.
    const col = [stateColor(0, cfg), stateColor(1, cfg), stateColor(2, cfg)];
    const out = new Uint8ClampedArray(n * 4); // initialisé à 0 = transparent
    const ns = states.length;
    for (let k = 0; k < n; k++) {
      const z = zoneIdx[k];
      if (z < 0 || z >= ns) continue; // hors zone ou indice inconnu : reste transparent
      const s = states[z];
      if (s > 2) continue; // état inconnu : transparent plutôt qu'une couleur fausse
      const c = col[s];
      const o = k * 4;
      out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = 255;
    }
    // Épaississement des taches (optionnel) : la taille en mailles se déduit du pas stocké dans cfg.stepPx.
    const spot = Math.ceil(opt(cfg, 'minSpotPx') / Math.max(opt(cfg, 'stepPx'), 1e-6));
    if (spot > 1) {
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const z = zoneIdx[j * cols + i];
          if (z < 0 || z >= ns) continue;
          const s = states[z];
          if (s !== 1 && s !== 2) continue;
          const c = col[s];
          for (let dj = 0; dj < spot && j + dj < rows; dj++) {
            for (let di = 0; di < spot && i + di < cols; di++) {
              const o = ((j + dj) * cols + (i + di)) * 4;
              out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = 255;
            }
          }
        }
      }
    }
    return { ok: true, error: null, data: out };
  } catch (e) {
    return logBad('paintMosaic | peinture impossible : ' + msg(e), { cols, rows }, e);
  }
}

/**
 * Journalise et renvoie un échec structuré.
 * @param {string} error @param {unknown} data @param {unknown} [exc]
 * @returns {{ok:false,error:string,data:null}}
 */
function logBad(error, data, exc) {
  let d = '';
  try { d = JSON.stringify(data); } catch { d = String(data); }
  if (exc) console.error('zones-mosaic | %s | data=%s', error, d, exc);
  else console.error('zones-mosaic | %s | data=%s', error, d);
  return bad(error);
}
