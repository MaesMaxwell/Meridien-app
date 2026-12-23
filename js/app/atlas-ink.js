// @ts-check
/**
 * atlas-ink.js — « encre d'atlas » : mer, côtes, frontières, régions, départements et noms (mers, pays, régions) dessinés sur un canvas
 * posé JUSTE AU-DESSUS du brouillard (docs/SPEC_DEZOOM_ORIENTATION.md §3.2-§5, plan planches 2/3 lots DZ2 + DZ3).
 *
 * Principes :
 *  - le brouillard n'est jamais modifié (0,94 inchangé) : rien de ce qui est dessous n'est dévoilé ;
 *  - aucun nom de ville, de commune ni de département : seuls les noms de `sea_label`, `country_label`, `region_label` sont dessinés ;
 *  - la mer n'est peinte QUE dans les cadres `sea_frame` (hors cadre, la terre voisine n'est pas dans le fichier) ;
 *  - les limites de régions viennent de `region_line` (jamais des polygones `region`, qui doubleraient côte et frontières) ;
 *  - `data/atlas.json` est chargé PARESSEUSEMENT (au premier passage sous `atlas.loadZoom`), une seule fois, via `loadFile` (même origine) ;
 *  - redessiné sur `render` de MapLibre seulement si la vue a changé ; canvas caché (et bitmap libérée) au-delà de `fogInkEndZoom` ;
 *  - au-delà de `fadeEndZoom` (z9) : mer, côtes et frontières seulement (AUCUN nom), peintes UNIQUEMENT là où il y a du brouillard
 *    (image du canvas de brouillard utilisée comme masque `destination-in`, sans canvas supplémentaire ; fog-layer.js intact) ;
 *  - lots P2-3a / P2-3b : un « peintre » optionnel (`opts.overlay`, fourni par zone-contours.js via main.js) dessine ses traits dans CE canvas, avant
 *    le masque de brouillard (donc uniquement sur le brouillard). Il n'est appelé qu'au-delà de `fadeEndZoom` ; le canvas reste alloué
 *    tant qu'il est actif, même au-delà de `fogInkEndZoom` (l'atlas, lui, n'est plus peint). Sans lui : comportement inchangé.
 *
 * Contrat : aucune fonction exportée ne lève ; les fonctions faillibles renvoient {ok, error, data} ; tout `catch` logue.
 */
import { loadFile } from './origin-files.js';

/** Taille du monde à zoom 0 dans MapLibre (px CSS) : worldSize = 512 · 2^zoom. */
const WORLD_PX = 512;
/** Encre (PALETTE.hatchRgb), papier (liseré clair), mer plus soutenue que l'eau de la carte, encres des noms. Valeurs de départ (DZ4 règle les alphas en config). */
// Encre et liseré par défaut ; l'habillage en passe d'autres par opts.colors (aucun import ajouté : ce module reste isolé).
const INK = '42,33,24';
const PAPER = '244,236,216';
const SEA = '143,176,166';
const SEA_NAME = '38,78,76';
const COUNTRY_NAME = '70,54,38';
const REGION_NAME = '70,54,38';
const FONT = "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Georgia, serif";

/**
 * Peintre additionnel (P2-3a) : interface minimale, voir zone-contours.js.
 * @typedef {Object} InkOverlay
 * @property {(z:number)=>boolean} active doit-il dessiner à ce zoom ?
 * @property {()=>string} signature état du peintre, ajouté à la signature de vue
 * @property {(fn:()=>void)=>void} [setRedraw] reçoit la fonction de redessin (cache modifié hors rendu)
 * @property {(ctx:CanvasRenderingContext2D, f:{W:number,H:number,z:number,cx:number,cy:number,dpr:number})=>{ok:boolean,error:string|null,data:any}} paint
 * @property {()=>Record<string, any>} [stats]
 */

/** @typedef {{kind:'sea'|'country'|'region', nom:string, mx:number, my:number}} AtlasLabel */
/** @typedef {{seaFill:Path2D|null, frames:Path2D|null, coast:Path2D|null, country:Path2D|null, region:Path2D|null, dept:Path2D|null, labels:AtlasLabel[], vertices:number}} AtlasPaths */

// ───────────────────────────── fonctions pures (exportées pour les tests) ─────────────────────────────

/**
 * Longitude / latitude -> Mercator normalisé (x, y dans [0, 1], y vers le sud), comme MapLibre.
 * @param {number} lon @param {number} lat
 * @returns {[number, number]}
 */
export function lonLatToMerc(lon, lat) {
  const la = Math.max(-85.0511287798, Math.min(85.0511287798, lat));
  const x = lon / 360 + 0.5;
  const y = 0.5 - Math.log(Math.tan(Math.PI / 4 + (la * Math.PI) / 360)) / (2 * Math.PI);
  return [x, y];
}

/**
 * Interpolation linéaire bornée : `a` pour z <= z0, `b` pour z >= z1.
 * @param {number} z @param {number} z0 @param {number} z1 @param {number} a @param {number} b
 */
export function lerpZoom(z, z0, z1, a, b) {
  if (!(z1 > z0)) return z >= z1 ? b : a; // bornes dégénérées : marche d'escalier, jamais de division par zéro
  const t = Math.max(0, Math.min(1, (z - z0) / (z1 - z0)));
  return a + (b - a) * t;
}

/**
 * Alpha global de l'encre selon le zoom (lot C1) : 1 jusqu'à `fadeStartZoom`, puis décroît jusqu'au palier `fogInkAlpha` à `fadeEndZoom`,
 * reste à ce palier jusqu'à `fogInkHoldZoom`, puis s'éteint à 0 à `fogInkEndZoom` (0 au-delà). Sans les clés `fogInk*` (ancienne config) :
 * ancien comportement (palier 0, extinction à `fadeEndZoom`). Au-delà de `fadeEndZoom` l'encre n'est peinte que sur le brouillard (cf. paint).
 * @param {number} zoom @param {Record<string, any>} cfg bloc `atlas`
 */
export function atlasAlpha(zoom, cfg) {
  const floor = Number.isFinite(cfg.fogInkAlpha) ? cfg.fogInkAlpha : 0;
  const hold = Number.isFinite(cfg.fogInkHoldZoom) ? cfg.fogInkHoldZoom : cfg.fadeEndZoom;
  const end = Number.isFinite(cfg.fogInkEndZoom) ? cfg.fogInkEndZoom : cfg.fadeEndZoom;
  if (zoom <= cfg.fadeEndZoom) return lerpZoom(zoom, cfg.fadeStartZoom, cfg.fadeEndZoom, 1, floor);
  if (zoom <= hold) return floor;
  return lerpZoom(zoom, hold, end, floor, 0);
}

/** Alpha global des NOMS : 1 jusqu'à `nameFadeStartZoom`, 0 à `nameFadeEndZoom`. */
export function nameAlpha(zoom, cfg) {
  return lerpZoom(zoom, cfg.nameFadeStartZoom, cfg.nameFadeEndZoom, 1, 0);
}

/**
 * Alpha propre aux NOMS DE RÉGIONS (lot B) : 1 jusqu'à `regionFadeStartZoom`, 0 à `regionFadeEndZoom`. Les noms de départements
 * (MapLibre, vue Zones) apparaissent sur la même plage : les deux niveaux se passent le relais, jamais affichés ensemble.
 * @param {number} zoom @param {Record<string, any>} cfg bloc `atlas`
 */
export function regionNameAlpha(zoom, cfg) {
  return lerpZoom(zoom, cfg.regionFadeStartZoom, cfg.regionFadeEndZoom, 1, 0);
}

/**
 * Largeur de trait (px CSS) d'un élément selon le zoom : valeur `<kind>W4` à `widthZoomLo`, `<kind>W7` à `widthZoomHi`.
 * @param {'country'|'coast'|'region'|'dept'} kind @param {number} zoom @param {Record<string, any>} cfg
 */
export function atlasWidth(kind, zoom, cfg) {
  return lerpZoom(zoom, cfg.widthZoomLo, cfg.widthZoomHi, cfg[kind + 'W4'], cfg[kind + 'W7']);
}

/**
 * Opacité de l'encre d'un élément (hors fondu global) : constante, sauf les départements (plus pâles de loin, `deptAlphaLo` -> `deptAlphaHi`).
 * @param {'country'|'coast'|'region'|'dept'} kind @param {number} zoom @param {Record<string, any>} cfg
 */
export function atlasInkAlpha(kind, zoom, cfg) {
  if (kind === 'dept') return lerpZoom(zoom, cfg.deptAlphaZoomLo, cfg.deptAlphaZoomHi, cfg.deptAlphaLo, cfg.deptAlphaHi);
  return cfg[kind + 'Alpha'];
}

/**
 * Chevauchement de deux rectangles {x0,y0,x1,y1}.
 * @param {{x0:number,y0:number,x1:number,y1:number}} a @param {{x0:number,y0:number,x1:number,y1:number}} b
 */
export function rectsOverlap(a, b) {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

/**
 * Sélection des noms à dessiner : on parcourt la liste DANS L'ORDRE DE PRIORITÉ (mers, puis pays, puis régions) et on omet tout nom
 * dont le rectangle chevauche un nom déjà retenu ou sort entièrement de la vue.
 * @param {{rect:{x0:number,y0:number,x1:number,y1:number}}[]} items déjà triés par priorité décroissante
 * @param {number} W largeur de la vue (px CSS) @param {number} H hauteur
 * @returns {number[]} indices retenus (ordre d'entrée)
 */
export function placeLabels(items, W, H) {
  /** @type {number[]} */
  const kept = [];
  for (let i = 0; i < items.length; i++) {
    const r = items[i].rect;
    if (r.x1 < 0 || r.y1 < 0 || r.x0 > W || r.y0 > H) continue;
    let clash = false;
    for (const k of kept) { if (rectsOverlap(r, items[k].rect)) { clash = true; break; } }
    if (!clash) kept.push(i);
  }
  return kept;
}

/**
 * Retour à la ligne d'un nom trop large : 1 ligne si elle tient dans `maxW`, sinon 2 lignes coupées après un espace ou un tiret
 * (le tiret reste en fin de première ligne), au point qui équilibre le mieux les deux largeurs. Sans point de coupe : 1 ligne.
 * Pure (la mesure est injectée) ; ne lève pas.
 * @param {string} text @param {(s:string)=>number} measure largeur en px d'une chaîne @param {number} maxW largeur maximale d'une ligne
 * @returns {string[]} 1 ou 2 lignes
 */
export function wrapLabel(text, measure, maxW) {
  if (typeof text !== 'string' || typeof measure !== 'function') return [String(text ?? '')];
  if (measure(text) <= maxW) return [text];
  let best = null, bestW = Infinity;
  for (let i = 1; i < text.length; i++) {
    const ch = text[i - 1];
    if (ch !== ' ' && ch !== '-') continue; // coupe seulement après un espace ou un tiret
    const a = text.slice(0, i).trimEnd(), b = text.slice(i).trimStart();
    if (!a || !b) continue;
    const w = Math.max(measure(a), measure(b));
    if (w < bestW) { bestW = w; best = [a, b]; }
  }
  return best || [text];
}

/**
 * Convertit atlas.json (GeoJSON lon/lat) en Path2D en Mercator normalisé + liste des noms. Ne garde AUCUNE autre donnée que les noms
 * des types `sea_label` / `country_label` / `region_label` (liste blanche : jamais de ville ni de département).
 * @param {any} geo objet GeoJSON déjà parsé
 * @param {() => any} [makePath] fabrique de chemin (par défaut `new Path2D()` ; injectable pour les tests Node)
 * @returns {{ok:true,error:null,data:AtlasPaths}|{ok:false,error:string,data:null}}
 */
export function buildAtlasPaths(geo, makePath) {
  try {
    if (!geo || !Array.isArray(geo.features)) return { ok: false, error: 'atlas.json : FeatureCollection attendue', data: null };
    const mk = makePath || (() => new Path2D());
    /** @type {AtlasPaths} */
    const out = { seaFill: null, frames: null, coast: null, country: null, region: null, dept: null, labels: [], vertices: 0 };
    let skipped = 0;
    /** @param {any} p chemin @param {any[]} line suite de [lon,lat] @param {boolean} close */
    const addRing = (p, line, close) => {
      let n = 0;
      for (const pt of line) {
        if (!Array.isArray(pt) || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) { skipped++; continue; }
        const [x, y] = lonLatToMerc(pt[0], pt[1]);
        if (n === 0) p.moveTo(x, y); else p.lineTo(x, y);
        n++;
      }
      if (close && n > 2) p.closePath();
      out.vertices += n;
    };
    /** @param {any} p @param {any} g géométrie (Polygon/MultiPolygon/LineString/MultiLineString) */
    const addGeom = (p, g) => {
      if (!g || !Array.isArray(g.coordinates)) { skipped++; return; }
      switch (g.type) {
        case 'LineString': addRing(p, g.coordinates, false); break;
        case 'MultiLineString': for (const l of g.coordinates) addRing(p, l, false); break;
        case 'Polygon': for (const r of g.coordinates) addRing(p, r, true); break;
        case 'MultiPolygon': for (const poly of g.coordinates) for (const r of poly) addRing(p, r, true); break;
        default: skipped++;
      }
    };
    const frames = mk(), seaFill = mk();
    let nFrames = 0, nLand = 0;
    for (const f of geo.features) {
      const t = f && f.properties && f.properties.type;
      const g = f && f.geometry;
      switch (t) {
        case 'sea_frame': addGeom(frames, g); addGeom(seaFill, g); nFrames++; break;
        case 'land': addGeom(seaFill, g); nLand++; break; // la terre rejoint les cadres dans UN chemin (evenodd = mer en creux)
        case 'coast': out.coast = out.coast || mk(); addGeom(out.coast, g); break;
        case 'country': out.country = out.country || mk(); addGeom(out.country, g); break;
        case 'region_line': out.region = out.region || mk(); addGeom(out.region, g); break; // lignes internes : jamais les polygones `region`
        case 'dept': out.dept = out.dept || mk(); addGeom(out.dept, g); break;
        case 'sea_label': case 'country_label': case 'region_label': {
          const nom = f.properties.nom;
          const c = g && g.type === 'Point' ? g.coordinates : null;
          if (typeof nom !== 'string' || !nom || !c || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) { skipped++; break; }
          const [mx, my] = lonLatToMerc(c[0], c[1]);
          out.labels.push({ kind: t === 'sea_label' ? 'sea' : t === 'country_label' ? 'country' : 'region', nom, mx, my });
          break;
        }
        default: break; // `region` (polygones) et tout type inconnu : ignorés (jamais dessinés)
      }
    }
    // Mer « en creux » : cadres + terre, règle evenodd, découpée aux cadres au dessin (rien n'est peint hors cadre).
    if (nFrames > 0 && nLand > 0) { out.frames = frames; out.seaFill = seaFill; }
    if (!out.coast && !out.country && !out.region && !out.dept && !out.seaFill) return { ok: false, error: 'atlas.json : aucune couche exploitable', data: null };
    if (skipped > 0) console.warn('atlas-ink | éléments ignorés à la conversion | n=%d', skipped);
    return { ok: true, error: null, data: out };
  } catch (e) {
    console.error('atlas-ink | conversion d\'atlas.json impossible | %s', e instanceof Error ? e.message : String(e), e);
    return { ok: false, error: 'conversion : ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

// ───────────────────────────── composant ─────────────────────────────

/**
 * Crée l'encre d'atlas. Ne lève jamais.
 * @param {{map:any, container:HTMLElement, cfg:Record<string, any>, load?:()=>Promise<{ok:boolean,error:string|null,data:any}>, overlay?:InkOverlay|null, fogVersion?:()=>number, colors?:{ink:string, paper:string}}} opts
 *   `cfg` = bloc `atlas` de la config ; `load` (tests) remplace la lecture réseau de data/atlas.json ; `overlay` = peintre additionnel (P2-3a) ;
 *   `fogVersion` = compteur de dessins du brouillard : s'il est fourni, au-delà de `fadeEndZoom` on ne redessine que si la vue, le peintre
 *   ou le brouillard ont changé (sinon : un dessin par rendu, comportement historique) ; `colors` = encre et liseré « r,v,b » de l'habillage.
 * @returns {{ok:true,error:null,data:{setEnabled:(on:boolean)=>void, refresh:()=>void, stats:()=>Record<string, any>, destroy:()=>void}}|{ok:false,error:string,data:null}}
 */
export function createAtlasInk(opts) {
  try {
    const { map, container, cfg } = opts;
    if (!map || !container || !cfg) return { ok: false, error: 'createAtlasInk: map, container et cfg requis', data: null };
    const inkRgb = opts.colors?.ink || INK, paperRgb = opts.colors?.paper || PAPER;
    const canvas = document.createElement('canvas');
    canvas.className = 'atlas-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.display = 'none';
    container.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    if (!ctx) { canvas.remove(); return { ok: false, error: 'createAtlasInk: contexte 2D indisponible', data: null }; }

    let enabled = cfg.enabled !== false;
    const withNames = cfg.names !== false;
    /** @type {'idle'|'loading'|'ready'|'failed'} */
    let state = 'idle';
    /** @type {AtlasPaths|null} */
    let paths = null;
    let lastSig = '';
    let hidden = true;
    let maskWarned = false;
    const st = { draws: 0, lastMs: 0, sumMs: 0, loadMs: 0, parseMs: 0, buildMs: 0, vertices: 0, jsonBytes: 0, alpha: 0, labelsDrawn: 0 };
    /** @type {string[]} textes dessinés au dernier passage (contrôle : mers / pays / régions seulement) */
    let drawnNames = [];

    const loader = opts.load || (async () => loadFile('data/atlas.json'));
    const overlay = opts.overlay && typeof opts.overlay.paint === 'function' && typeof opts.overlay.active === 'function' ? opts.overlay : null;
    const fogVersion = typeof opts.fogVersion === 'function' ? opts.fogVersion : null;
    let lastFogVer = NaN;
    let overlayWarned = false;
    let overlayDrawn = false; // le peintre a-t-il dessiné à la dernière image ?
    let overlayStats = { ms: 0, vertices: 0 };

    /** @param {number} z @returns {boolean} le peintre additionnel demande-t-il le canvas à ce zoom ? (jamais d'exception) */
    function overlayActive(z) {
      if (!overlay) return false;
      try { return !!overlay.active(z); } catch (e) { if (!overlayWarned) { overlayWarned = true; console.error('atlas-ink | peintre additionnel indisponible | %s', e instanceof Error ? e.message : String(e), e); } return false; }
    }

    /** Chargement paresseux, une seule fois : fetch (même origine) -> JSON -> Path2D ; le GeoJSON est ensuite libéré. */
    async function ensureLoaded() {
      if (state !== 'idle') return;
      state = 'loading';
      try {
        const t0 = performance.now();
        const r = await loader();
        if (!r.ok) { state = 'failed'; console.error('atlas-ink | chargement d\'atlas.json impossible, pas d\'encre | %s', r.error); return; }
        const t1 = performance.now();
        const bytes = r.data;
        st.jsonBytes = bytes && bytes.byteLength ? bytes.byteLength : 0;
        const geo = bytes instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(bytes)) : bytes;
        const t2 = performance.now();
        const b = buildAtlasPaths(geo);
        if (!b.ok) { state = 'failed'; console.error('atlas-ink | atlas.json inexploitable, pas d\'encre | %s', b.error); return; }
        paths = b.data;
        st.vertices = b.data.vertices;
        st.loadMs = t1 - t0; st.parseMs = t2 - t1; st.buildMs = performance.now() - t2;
        state = 'ready';
        draw(true);
      } catch (e) {
        state = 'failed';
        console.error('atlas-ink | chargement d\'atlas.json en échec, pas d\'encre | %s', e instanceof Error ? e.message : String(e), e);
      }
    }

    /** Cache le canvas et libère sa bitmap (aucun coût aux zooms de rue). */
    function hide() {
      overlayDrawn = false; // canvas libéré : le peintre ne dessine plus, la mesure ne doit pas rester périmée (même si déjà caché)
      if (hidden) return;
      hidden = true;
      canvas.style.display = 'none';
      canvas.width = 0; canvas.height = 0;
    }

    /**
     * Ne conserve de l'encre déjà peinte que la part située sous du brouillard : `destination-in` avec le canvas de brouillard (alpha > 0
     * = brouillard). Pas d'allocation. Si le canvas de brouillard est introuvable ou illisible : on efface tout (jamais d'encre sur du
     * terrain parcouru) et on le logue une seule fois.
     * @param {number} cw largeur du canvas (px bitmap) @param {number} ch hauteur
     */
    function maskToFog(cw, ch) {
      try {
        const fog = typeof container.querySelector === 'function' ? container.querySelector('.fog-canvas') : null;
        if (!fog || !(fog.width > 0) || !(fog.height > 0)) throw new Error('canvas de brouillard introuvable ou vide');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(fog, 0, 0, cw, ch);
      } catch (e) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
        ctx.clearRect(0, 0, cw, ch);
        if (!maskWarned) { maskWarned = true; console.error('atlas-ink | masque de brouillard indisponible, pas d\'encre au-delà du zoom %s | %s', cfg.fadeEndZoom, e instanceof Error ? e.message : String(e), e); }
      } finally {
        ctx.globalCompositeOperation = 'source-over';
      }
    }

    /** @param {number} W @param {number} H @param {number} z @param {number} cx @param {number} cy centre en Mercator normalisé
     *  @param {boolean} withOverlay le peintre additionnel dessine-t-il ? (atlas absent / non chargé : seul le peintre dessine) */
    function paint(W, H, z, cx, cy, withOverlay) {
      const p = paths; // peut être null : atlas non chargé ou au-delà de son extinction, seul le peintre additionnel travaille
      const dpr = Math.max(1, Math.min(cfg.maxDpr, window.devicePixelRatio || 1));
      const cw = Math.round(W * dpr), ch = Math.round(H * dpr);
      if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      const g = atlasAlpha(z, cfg);
      const S = WORLD_PX * Math.pow(2, z); // px CSS par unité Mercator
      // Transformation unique : unités Mercator -> pixels écran (carte jamais pivotée ni inclinée).
      const setWorld = () => ctx.setTransform(dpr * S, 0, 0, dpr * S, dpr * (W / 2 - cx * S), dpr * (H / 2 - cy * S));
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';

      // Mer : seulement dans les cadres (clip), cadres moins terre (evenodd).
      if (p && g > 0.004 && p.seaFill && p.frames) {
        setWorld();
        ctx.save();
        ctx.clip(p.frames);
        ctx.globalAlpha = g * cfg.seaAlpha;
        ctx.fillStyle = `rgb(${SEA})`;
        ctx.fill(p.seaFill, 'evenodd');
        ctx.restore();
      }
      // Traits, du plus fin au plus épais : liseré clair puis encre. Largeurs divisées par l'échelle (le trait reste constant en px écran).
      /** @type {[ 'dept'|'region'|'coast'|'country', Path2D|null ][]} */
      const layers = p ? [['dept', p.dept], ['region', p.region], ['coast', p.coast], ['country', p.country]] : [];
      for (const [kind, path] of layers) {
        if (!p || !path) continue;
        const w = atlasWidth(kind, z, cfg) / S;
        const a = atlasInkAlpha(kind, z, cfg) * g;
        if (a <= 0.004 || w <= 0) continue;
        setWorld();
        ctx.lineWidth = w + cfg.haloExtraPx / S;
        ctx.globalAlpha = cfg.haloAlpha * g;
        ctx.strokeStyle = `rgb(${paperRgb})`;
        ctx.stroke(path);
        ctx.lineWidth = w;
        ctx.globalAlpha = a;
        ctx.strokeStyle = `rgb(${inkRgb})`;
        ctx.stroke(path);
      }
      ctx.globalAlpha = 1;

      // Lot P2-3a : peintre additionnel, seulement dans le régime « sur le brouillard » (z > fadeEndZoom), AVANT le masque.
      overlayDrawn = false;
      if (withOverlay && overlay && z > cfg.fadeEndZoom) {
        try {
          const r = overlay.paint(ctx, { W, H, z, cx, cy, dpr });
          overlayDrawn = !!(r && r.ok);
          if (r && r.ok && r.data) overlayStats = { ms: r.data.ms || 0, vertices: r.data.vertices || 0 };
          if (r && !r.ok && !overlayWarned) { overlayWarned = true; console.error('atlas-ink | peintre additionnel en échec (ignoré) | %s', r.error); }
        } catch (e) {
          if (!overlayWarned) { overlayWarned = true; console.error('atlas-ink | peintre additionnel en exception (ignoré) | %s', e instanceof Error ? e.message : String(e), e); }
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1;
      }

      // Lot C1 : au-delà de fadeEndZoom, on ne garde l'encre que sur le brouillard (rien sur les zones déjà parcourues) et AUCUN nom.
      if (z > cfg.fadeEndZoom) {
        maskToFog(cw, ch);
        drawnNames = [];
        st.labelsDrawn = 0;
        return;
      }

      // Noms (mers > pays > régions), pixels écran, omission en cas de chevauchement.
      drawnNames = [];
      // Lot B : mers / pays gardent leur fondu (z6 -> z8) ; les régions ont le leur (z6,5 -> z7,5), plus foncées.
      const na = withNames ? nameAlpha(z, cfg) * g * cfg.nameAlpha : 0;
      const nr = withNames ? regionNameAlpha(z, cfg) * g * cfg.regionNameAlpha : 0;
      if (p && (na > 0.02 || nr > 0.02) && p.labels.length) paintNames(p.labels, W, H, z, cx, cy, dpr, na, nr);
      st.labelsDrawn = drawnNames.length;
    }

    /** @param {AtlasLabel[]} labels @param {number} W @param {number} H @param {number} z @param {number} cx @param {number} cy @param {number} dpr
     *  @param {number} na opacité des mers / pays @param {number} nr opacité des régions (0 = régions non dessinées) */
    function paintNames(labels, W, H, z, cx, cy, dpr, na, nr) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const S = WORLD_PX * Math.pow(2, z);
      const order = { sea: 0, country: 1, region: 2 };
      const sorted = labels.slice().sort((a, b) => order[a.kind] - order[b.kind]);
      const cands = [];
      for (const l of sorted) {
        let x = W / 2 + (l.mx - cx) * S; const y = H / 2 + (l.my - cy) * S;
        if (x < -300 || y < -40 || x > W + 300 || y > H + 40) continue; // loin de la vue : inutile de mesurer
        // Un nom déjà effacé (son fondu est terminé) ne réserve pas de place : il ne doit pas en masquer un autre.
        if ((l.kind === 'region' ? nr : na) <= 0.02) continue;
        const px = l.kind === 'sea' ? cfg.seaPx : l.kind === 'country' ? cfg.countryPx : cfg.regionPx;
        const text = l.kind === 'sea' ? l.nom : l.nom.toUpperCase();
        const spacing = l.kind === 'country' ? 2 : l.kind === 'region' ? 0.6 : 0;
        ctx.font = labelFont(l.kind, px);
        // letterSpacing absent d'anciens Safari : alors on dessine sans espacement (mesure et dessin restent cohérents).
        if ('letterSpacing' in ctx) /** @type {any} */ (ctx).letterSpacing = spacing + 'px';
        // Nom plus large que ~70 % de l'écran : 2 lignes max (coupe aux tirets / espaces), centrées ; la boîte de collision suit.
        const lines = wrapLabel(text, (s) => ctx.measureText(s).width, W * 0.7);
        const w = Math.max(...lines.map((s) => ctx.measureText(s).width));
        // Recadrage horizontal : un nom dont le centre est dans l'écran mais dont les bords sortiraient est décalé pour rester entier (marge 4 px)
        // quand il y tient ; la boîte de collision suit le x décalé. Centre hors écran : jamais déplacé (pas de nom fantôme).
        if (x >= 0 && x <= W && w + 8 <= W) x = Math.max(4 + w / 2, Math.min(W - 4 - w / 2, x));
        const step = px * 1.4 + 4.2; // interligne : au moins la hauteur de boîte de collision (1,4 px + 2 x 2), les deux lignes ne se chevauchent jamais
        const half = (step * (lines.length - 1) + px * 1.4) / 2; // 1 ligne : px * 0.7, comme avant
        cands.push({ l, x, y, px, text, lines, step, spacing, w, rect: { x0: x - w / 2 - 3, x1: x + w / 2 + 3, y0: y - half - 2, y1: y + half + 2 } });
      }
      const kept = placeLabels(cands, W, H);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
      for (const i of kept) {
        const c = cands[i];
        ctx.font = labelFont(c.l.kind, c.px);
        if ('letterSpacing' in ctx) /** @type {any} */ (ctx).letterSpacing = c.spacing + 'px';
        const ink = c.l.kind === 'sea' ? SEA_NAME : c.l.kind === 'country' ? COUNTRY_NAME : REGION_NAME;
        const a = c.l.kind === 'region' ? nr : na;
        // Liseré clair autour des lettres : lisibles sur les hachures du brouillard.
        ctx.globalAlpha = Math.min(1, a * 1.2);
        ctx.lineWidth = 3; ctx.strokeStyle = `rgba(${paperRgb},0.85)`;
        const y0 = c.y - (c.step * (c.lines.length - 1)) / 2; // lignes centrées verticalement sur le point
        c.lines.forEach((s, k) => ctx.strokeText(s, c.x, y0 + k * c.step));
        ctx.globalAlpha = a;
        ctx.fillStyle = `rgb(${ink})`;
        c.lines.forEach((s, k) => ctx.fillText(s, c.x, y0 + k * c.step));
        drawnNames.push(c.l.nom);
      }
      ctx.globalAlpha = 1;
      if ('letterSpacing' in ctx) /** @type {any} */ (ctx).letterSpacing = '0px';
    }

    /**
     * Redessine la vue si elle a changé (centre, zoom, taille, état).
     * @param {boolean} [force]
     */
    function draw(force) {
      try {
        if (!enabled) { hide(); return; }
        const z = map.getZoom();
        const g = atlasAlpha(z, cfg);
        const ovOn = overlayActive(z);
        if (g <= 0 && !ovOn) { hide(); st.alpha = 0; return; }
        if (state === 'idle' && g > 0) { void ensureLoaded(); return; }
        // Atlas non prêt (chargement, échec) ou éteint : seul le peintre additionnel dessine, s'il est actif.
        if (state !== 'ready' && !ovOn) { hide(); return; }
        const W = container.clientWidth, H = container.clientHeight;
        if (W < 2 || H < 2) return;
        const c = map.getCenter();
        let ovSig = '';
        if (ovOn && overlay) { try { ovSig = overlay.signature(); } catch (e) { ovSig = 'err'; if (!overlayWarned) { overlayWarned = true; console.error('atlas-ink | signature du peintre illisible | %s', e instanceof Error ? e.message : String(e), e); } } }
        const baseSig = `${c.lng.toFixed(6)}|${c.lat.toFixed(6)}|${z.toFixed(4)}|${W}x${H}|${window.devicePixelRatio || 1}|${state}|${ovOn ? 1 : 0}`;
        const sig = baseSig + '|' + ovSig;
        // Au-delà de fadeEndZoom le masque dépend du brouillard (qui peut changer sans bouger la carte) : sans compteur de dessins du
        // brouillard on redessine à chaque rendu ; avec compteur, seulement si la vue, le peintre ou le brouillard ont changé.
        let fogChanged = true;
        if (z > cfg.fadeEndZoom && fogVersion) {
          try { const v = fogVersion(); fogChanged = v !== lastFogVer; lastFogVer = v; } catch (e) { fogChanged = true; if (!overlayWarned) { overlayWarned = true; console.error('atlas-ink | version du brouillard illisible (redessin à chaque rendu) | %s', e instanceof Error ? e.message : String(e), e); } }
        }
        if (!force && !hidden && sig === lastSig && !(z > cfg.fadeEndZoom && fogChanged)) return;
        const t0 = performance.now();
        const [cx, cy] = lonLatToMerc(c.lng, c.lat);
        paint(W, H, z, cx, cy, ovOn);
        if (hidden) { hidden = false; canvas.style.display = ''; }
        // Le peintre peut avoir changé d'état PENDANT le dessin (première lecture des limites, niveau d'économie) : on mémorise la signature d'après.
        let sigAfter = sig;
        if (ovOn && overlay) { try { sigAfter = baseSig + '|' + overlay.signature(); } catch (e) { sigAfter = sig; if (!overlayWarned) { overlayWarned = true; console.error('atlas-ink | signature du peintre illisible | %s', e instanceof Error ? e.message : String(e), e); } } }
        lastSig = sigAfter;
        st.alpha = g;
        st.lastMs = performance.now() - t0;
        if (!ovOn) overlayDrawn = false;
        st.sumMs += st.lastMs; st.draws++;
      } catch (e) {
        console.error('atlas-ink | dessin impossible (ignoré) | zoom=%s', safeZoom(map), e);
      }
    }

    // Chargement anticipé : dès que le zoom passe sous loadZoom (un peu avant le début du fondu), pas avant.
    const onRender = () => {
      try {
        if (enabled && state === 'idle' && map.getZoom() < cfg.loadZoom) void ensureLoaded();
        draw(false);
      } catch (e) { console.error('atlas-ink | rendu ignoré', e); }
    };
    map.on('render', onRender);
    map.on('resize', onRender);
    // Le peintre additionnel relit ses données à l'arrêt de la carte : il demande alors un redessin forcé.
    if (overlay && typeof overlay.setRedraw === 'function') overlay.setRedraw(() => { lastSig = ''; draw(true); });

    return {
      ok: true, error: null,
      data: {
        /** Active / désactive l'encre (réglage éventuel, tests). @param {boolean} on */
        setEnabled(on) { enabled = !!on; lastSig = ''; draw(true); },
        /** Force un redessin. */
        refresh() { lastSig = ''; draw(true); },
        /** Mesures pour `tester` : état, coûts de chargement, dessin et textes dessinés. */
        stats() {
          return {
            state, enabled, hidden, alpha: st.alpha, draws: st.draws, atlasMs: st.lastMs, atlasAvgMs: st.draws ? st.sumMs / st.draws : 0,
            loadMs: st.loadMs, parseMs: st.parseMs, buildMs: st.buildMs, vertices: st.vertices, jsonBytes: st.jsonBytes,
            canvasBytes: canvas.width * canvas.height * 4, labelsDrawn: st.labelsDrawn, names: drawnNames.slice(),
            // P2-3a : coût du peintre additionnel (ms de la dernière image où il a dessiné) et ses mesures détaillées.
            overlayDrawn, contoursMs: overlayDrawn ? overlayStats.ms : 0, contours: overlay && typeof overlay.stats === 'function' ? safeStats(overlay) : null,
          };
        },
        /** Retire le canvas et les écouteurs. */
        destroy() { try { map.off('render', onRender); map.off('resize', onRender); canvas.remove(); paths = null; } catch (e) { console.error('atlas-ink | destruction partielle', e); } },
      },
    };
  } catch (e) {
    console.error('atlas-ink | création impossible | %s', e instanceof Error ? e.message : String(e), e);
    return { ok: false, error: 'createAtlasInk: ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}

/**
 * Police canvas d'un nom d'atlas : mers en italique, régions en demi-gras (600), pays en normal.
 * @param {'sea'|'country'|'region'} kind @param {number} px corps en px CSS @returns {string}
 */
function labelFont(kind, px) {
  const style = kind === 'sea' ? 'italic ' : kind === 'region' ? '600 ' : '';
  return `${style}${px}px ${FONT}`;
}

/** @param {InkOverlay} o @returns {Record<string, any>|null} mesures du peintre, jamais d'exception */
function safeStats(o) { try { return o.stats ? o.stats() : null; } catch (e) { console.error('atlas-ink | mesures du peintre illisibles', e); return null; } }

/** @param {any} map @returns {string} zoom lisible pour un log, jamais d'exception */
function safeZoom(map) { try { return String(map.getZoom()); } catch { return '?'; } }
