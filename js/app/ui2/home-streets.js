// @ts-check
/**
 * ui2/home-streets.js — grandes rues et eau en gris clair dans un rond de 700 m autour de la destination de l'accueil
 * (docs/CORRECTION_ACCUEIL_DEPART.md, étapes 10b-1 et 10b-2 ; docs/ETUDE_RUES_GRISES.md).
 *
 * Un canvas de la taille du rond, posé au-dessus de la carte et du brouillard, sous les repères. Les formes sont lues dans les cartes
 * DÉJÀ chargées, quand la carte est au repos (aucune requête ajoutée). AUCUN NOM : de chaque objet on ne garde que sa forme et « rue »
 * ou « eau » ; aucune couche de noms ni de lieux n'est lue, aucun texte n'est écrit. Purement décoratif : rien n'est enregistré ni
 * compté. Données absentes ou erreur : pas de gris, une ligne au journal. Aucune exception ne sort.
 *
 * Rien de gris là où c'est exploré : le dessin est découpé avec l'image du brouillard (`.fog-canvas`), LUE et jamais modifiée. Il se fait
 * sur l'événement `render`, donc après celui du brouillard (abonné plus tôt). Brouillard absent, masqué ou illisible : aucun gris.
 */

/** Rayon (m) du rond. */
const RADIUS_M = 700;
/** Au-delà de ce zoom le rond dépasse l'écran : pas de gris. */
const MAX_ZOOM = 15;
/** Seules ces classes de voies sont dessinées. */
const ROAD_CLASSES = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);
/** Couches lues, et ce que le module en retient. */
const LAYERS = /** @type {const} */ ([['transportation', 'rue'], ['water', 'eau'], ['waterway', 'eau']]);
/** Côté maximal (px réels) du canvas : la découpe coûte en proportion de sa surface (moins de 8 ms par image, processeur ralenti). */
const MAX_BACKING_PX = 400;
/** Largeur (px) des traits. */
const LINE_PX = 2;
/** Écart (px) sous lequel la destination est tenue pour restée au même endroit de l'écran. */
const SAME_PX = 2;

/** @typedef {{lat:number, lon:number}} Point */
/** @typedef {{kind:'rue'|'eau', area:boolean, parts:number[][][]}} Shape  parts : lignes, ou anneaux d'une surface, en [lon, lat] */
/**
 * Forme prête à dessiner : chaque partie est une suite x, y en Web Mercator (monde = 1) RELATIVE à la destination. La carte n'est ni
 * pivotable ni inclinable : la place à l'écran n'est qu'une multiplication, sans map.project pour des milliers de points à chaque image.
 * @typedef {{area:boolean, flat:Float64Array[]}} Traced
 */

/** Ordonnée Web Mercator (monde = 1, vers le sud). @param {number} lat */
const mercY = (lat) => -Math.asinh(Math.tan((lat * Math.PI) / 180)) / (2 * Math.PI);

/** Projette une forme une fois pour toutes. @param {Shape} s @param {Point} at destination @returns {Traced} */
function project(s, at) {
  const x0 = at.lon / 360, y0 = mercY(at.lat);
  return { area: s.area, flat: s.parts.map((part) => Float64Array.from(part.flatMap(([lon, lat]) => [lon / 360 - x0, mercY(lat) - y0]))) };
}

/**
 * Formes d'une géométrie GeoJSON : lignes d'une part, surfaces (un objet par polygone) de l'autre. Les points sont ignorés.
 * @param {any} g @param {'rue'|'eau'} kind
 * @returns {Shape[]}
 */
function shapesOf(g, kind) {
  switch (g?.type) {
    case 'LineString': return [{ kind, area: false, parts: [g.coordinates] }];
    case 'MultiLineString': return [{ kind, area: false, parts: g.coordinates }];
    case 'Polygon': return kind === 'eau' ? [{ kind, area: true, parts: g.coordinates }] : [];
    case 'MultiPolygon': return kind === 'eau' ? g.coordinates.map((/** @type {number[][][]} */ rings) => ({ kind, area: true, parts: rings })) : [];
    default: return [];
  }
}

/**
 * La forme touche-t-elle le carré qui entoure le rond ? (comparaison des boîtes : une longue ligne qui le traverse est gardée)
 * @param {Shape} s @param {Point} c centre du rond
 */
function near(s, c) {
  const dLat = RADIUS_M / 110540, dLon = RADIUS_M / (111320 * Math.cos((c.lat * Math.PI) / 180));
  let w = Infinity, e = -Infinity, so = Infinity, n = -Infinity;
  for (const part of s.parts) for (const [lon, lat] of part) { if (lon < w) w = lon; if (lon > e) e = lon; if (lat < so) so = lat; if (lat > n) n = lat; }
  return w <= c.lon + dLon && e >= c.lon - dLon && so <= c.lat + dLat && n >= c.lat - dLat;
}

/**
 * Lecture cumulée pour une destination et un niveau de détail. `complete` : le rond entier était à l'écran lors d'une lecture.
 * `views` : cadrages déjà lus (position de la destination à l'écran et zoom).
 * @typedef {{key:string, level:number, shapes:Traced[], seen:Set<string>, complete:boolean, views:{x:number, y:number, zoom:number}[]}} Reading
 */

/** Rayon du rond en pixels (tuiles de 512 px, mètres par pixel à sa latitude). @param {number} lat @param {number} zoom */
const radiusPx = (lat, zoom) => RADIUS_M / ((78271.517 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom));

/**
 * Prépare le calque gris. Le canvas n'est créé qu'au premier affichage.
 * @param {{map:any}} ctx
 * @returns {{ok:boolean, error:string|null, data:{show:(dest:Point)=>void, clear:()=>void}|null}} ok faux : carte incapable de fournir des rues
 */
export function setupHomeStreets(ctx) {
  try {
    const map = ctx && ctx.map;
    if (!map || typeof map.querySourceFeatures !== 'function' || typeof map.getStyle !== 'function' || typeof map.project !== 'function') {
      console.debug('ui2/home-streets | rues indisponibles | carte sans accès à ses données');
      return { ok: false, error: 'carte sans accès à ses données', data: null };
    }
    /** Destination à l'écran (null : rien à montrer). @type {Point|null} */
    let dest = null;
    /** Lecture en cours, gardée après clear() : un même résultat réaffiché n'est pas relu. @type {Reading|null} */
    let cache = null;
    /** @type {HTMLElement|null} */ let layer = null;
    /** @type {HTMLCanvasElement|null} */ let canvas = null;
    /** Destination pour laquelle « aucune rue » a déjà été journalisé. */
    let emptyLogged = '';
    /** Brouillard illisible déjà journalisé (le dessin repasse à chaque image). */
    let fogLogged = false;

    const keyOf = (/** @type {Point} */ p) => `${p.lat},${p.lon}`;

    /** Crée le calque juste après la carte (son z-index le place sous les repères). @returns {HTMLCanvasElement|null} */
    function ensureCanvas() {
      if (canvas) return canvas;
      const mapEl = document.getElementById('map');
      if (!mapEl?.parentNode) { console.warn('ui2/home-streets | calque impossible | carte absente de la page'); return null; }
      layer = document.createElement('div');
      layer.id = 'n2-streets';
      layer.setAttribute('aria-hidden', 'true');
      canvas = document.createElement('canvas');
      layer.appendChild(canvas);
      mapEl.parentNode.insertBefore(layer, mapEl.nextSibling);
      return canvas;
    }

    /** Cadrage actuel : position de la destination à l'écran, zoom, et rond entier visible ou non (faux si l'écran n'est pas mesurable). */
    function view() {
      const at = /** @type {Point} */ (dest);
      const zoom = map.getZoom(), c = map.project([at.lon, at.lat]), r = radiusPx(at.lat, zoom);
      const mapEl = document.getElementById('map');
      const w = mapEl?.clientWidth || 0, h = mapEl?.clientHeight || 0;
      return { x: c.x, y: c.y, zoom, whole: c.x >= r && c.y >= r && c.x + r <= w && c.y + r <= h };
    }

    /**
     * La carte ne rend que les tuiles à l'écran : une lecture faite avec le rond en partie dehors est partielle. Faut-il lire ?
     * Oui si rien n'a été lu (destination, niveau, résultat vide) ou si le cadrage montre peut-être une partie jamais lue.
     * @param {ReturnType<typeof view>} v
     */
    function needsRead(v) {
      if (!cache || cache.key !== keyOf(/** @type {Point} */ (dest)) || cache.level !== Math.floor(v.zoom) || !cache.shapes.length) return true;
      // Même place à l'écran avec un zoom égal ou supérieur : on voit la même zone ou une partie de celle déjà lue.
      return !cache.complete && !cache.views.some((s) => Math.abs(s.x - v.x) <= SAME_PX && Math.abs(s.y - v.y) <= SAME_PX && s.zoom <= v.zoom);
    }

    /**
     * Lit les rues et l'eau autour de la destination dans les tuiles chargées de toutes les cartes vectorielles, et les AJOUTE à ce qui a
     * déjà été lu pour cette destination à ce niveau (sans doublon).
     * @param {ReturnType<typeof view>} v
     */
    function read(v) {
      const at = /** @type {Point} */ (dest);
      const key = keyOf(at), level = Math.floor(v.zoom);
      const kept = cache && cache.key === key && cache.level === level ? cache : { key, level, shapes: [], seen: new Set(), complete: false, views: [] };
      const sources = map.getStyle()?.sources ?? {};
      for (const [id, source] of Object.entries(sources)) {
        if (/** @type {any} */ (source).type !== 'vector') continue;
        for (const [sourceLayer, kind] of LAYERS) {
          try {
            for (const f of map.querySourceFeatures(id, { sourceLayer })) {
              if (kind === 'rue' && !ROAD_CLASSES.has(f.properties?.class)) continue;
              for (const s of shapesOf(f.geometry, kind)) {
                if (!near(s, at)) continue;
                const print = id + JSON.stringify(s); // doublons d'une même carte d'une lecture à l'autre
                if (!kept.seen.has(print)) { kept.seen.add(print); kept.shapes.push(project(s, at)); }
              }
            }
          } catch (e) { console.warn('ui2/home-streets | carte illisible | source=%s couche=%s', id, sourceLayer, e); }
        }
      }
      kept.complete = kept.complete || v.whole;
      kept.views.push({ x: v.x, y: v.y, zoom: v.zoom });
      cache = kept;
      if (!kept.shapes.length && emptyLogged !== key) { emptyLogged = key; console.info('ui2/home-streets | aucune rue ni eau dans les cartes chargées'); }
    }

    /**
     * L'image du brouillard affichée sur la carte, et la taille (px CSS) qu'elle couvre ; null si absente ou vide (journalisé une fois).
     * @returns {{image:HTMLCanvasElement, w:number, h:number}|null}
     */
    function fog() {
      const mapEl = document.getElementById('map');
      const image = /** @type {HTMLCanvasElement|null} */ (mapEl?.querySelector?.('.fog-canvas') ?? null);
      if (!image || !(image.width > 0) || !(image.height > 0)) {
        if (!fogLogged) { fogLogged = true; console.warn('ui2/home-streets | pas de gris | image du brouillard absente ou vide'); }
        return null;
      }
      // Le brouillard couvre toute la carte.
      return { image, w: mapEl?.clientWidth || image.width, h: mapEl?.clientHeight || image.height };
    }

    /** Dessine la lecture en cours ; rien sans destination, sans formes ou au-delà du zoom maximal. */
    function draw() {
      try {
        const zoom = map.getZoom();
        if (!dest || !cache || cache.key !== keyOf(dest) || !cache.shapes.length || zoom > MAX_ZOOM) { if (layer) layer.hidden = true; return; }
        const veil = fog();
        if (!veil) { if (layer) layer.hidden = true; return; }
        const cv = ensureCanvas();
        const g = cv?.getContext('2d');
        if (!cv || !g || !layer) { if (cv && !g) console.warn('ui2/home-streets | dessin impossible | contexte 2D absent'); return; }
        const r = radiusPx(dest.lat, zoom);
        const side = 2 * r;
        // Définition : celle de l'écran (2 au plus), réduite dès que le rond grandit pour ne pas dépasser MAX_BACKING_PX.
        const dpr = Math.min(2, window.devicePixelRatio || 1, MAX_BACKING_PX / side);
        const px = Math.ceil(side * dpr - 1e-6);
        if (cv.width !== px) { cv.width = px; cv.height = px; }
        const c = map.project([dest.lon, dest.lat]);
        cv.style.width = cv.style.height = `${side}px`;
        cv.style.transform = `translate(${c.x - r}px, ${c.y - r}px)`;
        layer.hidden = false;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, side, side);
        g.save();
        g.beginPath(); g.arc(r, r, r, 0, 2 * Math.PI); g.clip();
        // Traits et surfaces opaques : la transparence est celle du calque (feuille de style), les doublons ne foncent pas.
        g.fillStyle = g.strokeStyle = '#E4E0E8'; // gris clair de la carte « ardoise », plein (le calque n'est plus translucide)
        g.lineWidth = LINE_PX; g.lineJoin = 'round'; g.lineCap = 'round';
        const world = 512 * Math.pow(2, zoom); // taille du monde en pixels ; la destination est au centre du canvas
        const trace = (/** @type {Float64Array} */ f) => {
          if (!f.length) return;
          g.moveTo(r + f[0] * world, r + f[1] * world);
          for (let i = 2; i < f.length; i += 2) g.lineTo(r + f[i] * world, r + f[i + 1] * world);
        };
        g.beginPath();
        for (const s of cache.shapes) if (!s.area) s.flat.forEach(trace);
        g.stroke();
        // Une surface à la fois : deux morceaux superposés (tuiles voisines) ne doivent pas s'annuler avec « evenodd ».
        for (const s of cache.shapes) if (s.area) { g.beginPath(); s.flat.forEach(trace); g.fill('evenodd'); }
        // Le rognage en cercle est levé AVANT la découpe : sous lui, le bord lissé du rond ne serait découpé qu'en partie (arc gris
        // restant sur une zone explorée). La transformation (dpr) est celle d'avant le save().
        g.restore();
        g.save();
        // Découpe : chaque pixel gris garde l'opacité du brouillard à cet endroit (nulle là où c'est exploré). L'image entière est
        // posée décalée (le canvas la rogne) : pas de rectangle source hors image, mal géré par certains navigateurs.
        g.globalCompositeOperation = 'destination-in';
        g.drawImage(veil.image, r - c.x, r - c.y, veil.w, veil.h);
        g.restore();
      } catch (e) {
        // Découpe comprise : un dessin interrompu n'est jamais montré (il pourrait laisser du gris sur une zone explorée).
        console.error('ui2/home-streets | dessin impossible', e);
        if (layer) layer.hidden = true;
      }
    }

    /** Carte au repos : lit si nécessaire (needsRead), puis dessine. */
    function atRest() {
      try {
        if (!dest || map.getZoom() > MAX_ZOOM) return;
        if (map.isMoving?.() || map.areTilesLoaded?.() === false) return; // « idle » suivra
        const v = view();
        if (needsRead(v)) read(v);
        draw();
      } catch (e) {
        console.error('ui2/home-streets | lecture des rues impossible', e);
        cache = null;
        if (layer) layer.hidden = true;
      }
    }

    /** Retire le gris (la lecture est gardée). */
    function clear() {
      try { dest = null; if (layer) layer.hidden = true; } catch (e) { console.error('ui2/home-streets | retrait impossible', e); }
    }

    /** Montre le gris autour de `p`. @param {Point} p */
    function show(p) {
      try {
        if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) { console.warn('ui2/home-streets | destination invalide'); clear(); return; }
        dest = { lat: p.lat, lon: p.lon };
        draw(); // lecture déjà faite pour cette destination : réaffichée tout de suite
        // Au tour suivant : l'accueil a alors lancé son centrage, et la lecture attend la fin du mouvement.
        setTimeout(atRest, 0);
      } catch (e) { console.error('ui2/home-streets | affichage impossible', e); clear(); }
    }

    map.on('idle', atRest);
    map.on('render', draw); // après le brouillard, redessiné sur le même événement : la découpe n'a pas d'image de retard
    map.on('resize', draw);
    return { ok: true, error: null, data: { show, clear } };
  } catch (e) {
    console.error('ui2/home-streets | initialisation impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
