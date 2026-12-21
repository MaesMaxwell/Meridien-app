// @ts-check
/**
 * poi-layer.js — lieux (POI) sur la carte : lieux DÉCOUVERTS (icône de catégorie + nom) et repères « ? » (lieux non découverts
 * proches d'une trace).
 *
 * Règle de confidentialité du jeu : un lieu non découvert n'a NI nom NI catégorie dans la couche de rendu. Garantie structurelle :
 * la liste d'éléments de cette couche est construite à partir de `getPoi().discovered` (lieux découverts : nom et catégorie) et de
 * `getHints()` (repères « ? » : position et distance seulement, sans nom, catégorie ni identifiant) ; poi.json complet reste dans
 * ZonesModel et n'est jamais lu ici autrement que pour les lieux découverts. Un lieu qui n'est ni découvert ni proche d'une
 * trace n'a donc aucune représentation, même cachée derrière un filtre.
 *
 * Rendu : un <canvas> 2D (pointer-events: none) posé AU-DESSUS du brouillard : les repères restent visibles même sous le voile (un
 * lieu découvert à 75 m d'une trace, ou un « ? », se trouve souvent sur une case encore voilée) et ne dépendent ni de MapLibre,
 * ni de polices distantes (icônes tracées localement : poi-icons.js ; noms en police système). Dessiné à chaque image de la carte
 * (au plus ~160 repères), sélection recalculée en fin de mouvement (poi-select.js : palier de priorité par catégorie, zoom
 * minimal par palier avec plancher commun = zoom des « ? », masquage des repères trop proches, plafond).
 *
 * Contact : le canvas ne reçoit aucun événement ; le toucher est traité par `hitTest` (zone de toucher ~48 px) à partir de l'événement
 * `click` de la carte.
 *
 * EN DIRECT (Lot 3 B) : `setLiveItems` ajoute, SANS recalcul global, les lieux TROUVÉS pendant la sortie (identifiants fournis par core/live-poi.js :
 * nom et icône sont lus ici, comme pour un lieu découvert) et les repères « ? » issus de la superposition de la trace en cours (position et
 * distance seulement). Un repère de base placé sur un lieu trouvé en direct est masqué. `setLiveItems(null)` retire tout (arrêt de la sortie).
 *
 * Aucune exception ne sort : erreurs loguées, la carte continue.
 */
import { makePoiCanvas, HINT_CAT } from './poi-icons.js';
import { selectVisible, tierOf, HINT_TIER, HINT_MIN_ZOOM } from './poi-select.js';

/**
 * @typedef {import('./zones-data.js').ZonesModel} ZonesModel
 * @typedef {{kind:'d', id:string, name:string, cat:string, zone:number, lon:number, lat:number, tier:number, rank:number}} FoundItem  lieu découvert
 * @typedef {{kind:'h', lon:number, lat:number, tier:number, rank:number, distM:number}} HintItem  repère « ? » (ni nom, ni catégorie, ni identifiant)
 * @typedef {FoundItem|HintItem} PoiItem
 * @typedef {Object} PoiLayerCtx
 * @property {any} map
 * @property {()=>ZonesModel|null} getModel
 * @property {number} [maxHints] plafond de « ? » affichés en même temps QUAND le bonus de repérage élargit leur portée (cfg.explorerView.hintMaxShown) ;
 *   sans bonus actif (portée de base) la sélection reste celle d'avant. Absent : pas de plafond propre.
 */

/** Rayon de toucher (px) autour du centre d'une icône : cible de ~48 px. */
const HIT_RADIUS = 24;
/** Zoom à partir duquel le nom d'un lieu découvert est écrit sous son icône. */
const LABEL_ZOOM = 14.2;
/** Rang d'un « ? » dans son palier : toujours après les lieux découverts (rangs 0 et 1), puis du plus proche au plus lointain d'une trace (le plafond garde les plus proches). */
function hintRank(/** @type {number} */ distM) { return 2 + Math.min(Number.isFinite(distM) ? distM : 9999, 9999) / 10000; }
/** Côté de l'icône (px CSS) selon le zoom. */
function iconSize(/** @type {number} */ z) { return z < 12 ? 22 : z < 14 ? 26 : 30; }

/**
 * Crée la couche de lieux et renvoie son API.
 * @param {PoiLayerCtx} ctx
 * @returns {{refresh:()=>void, schedule:()=>void, setLiveItems:(live:{found:string[], hints:{lat:number,lon:number,distM:number}[]}|null)=>void, liveCount:()=>number, count:()=>number, hintCount:()=>number, visibleCount:()=>number, hitTest:(pt:{x:number,y:number})=>({item:PoiItem,x:number,y:number}|null), onPick:(fn:(it:PoiItem, x:number, y:number)=>void)=>void, onMiss:(fn:()=>void)=>void, setVisible:(v:boolean)=>void, redraw:()=>void}}
 */
export function setupPoiLayer(ctx) {
  const map = ctx.map;
  /** @type {PoiItem[]} */
  let items = [];
  /** Éléments de BASE (calcul global des plans principaux) et éléments EN DIRECT (superposition de la sortie en cours). */
  /** @type {PoiItem[]} */
  let baseItems = [];
  /** @type {PoiItem[]} */
  let liveItems = [];
  /** @type {Map<string, any>|null} lieux par identifiant (construit une fois par modèle, pour les lieux trouvés en direct) */
  let poiById = null, poiByIdModel = null;
  let nFound = 0, nHints = 0;
  let lastKey = '';
  /** Éléments retenus à la dernière sélection : {item, x, y} (x, y = position écran au moment de la sélection). */
  /** @type {{item:PoiItem,x:number,y:number}[]} */
  let selected = [];
  /** Position écran des éléments dessinés à la dernière image (pour le toucher). */
  /** @type {{item:PoiItem,x:number,y:number}[]} */
  let drawn = [];
  let visible = true;
  let ready = false;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  /** @type {number} */
  let selRaf = 0;
  /** @type {((it:PoiItem, x:number, y:number)=>void)[]} */
  const pickers = [];
  /** @type {(()=>void)[]} */
  const missers = [];
  const warned = new Set();
  /** @param {string} what @param {unknown} e */
  function warnOnce(what, e) { if (!warned.has(what)) { warned.add(what); console.error('poi-layer | %s', what, e); } }

  // --- Canvas de rendu (au-dessus du brouillard, sous les boutons).
  const container = map.getContainer();
  const canvas = document.createElement('canvas');
  canvas.className = 'poi-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  /** @type {CanvasRenderingContext2D|null} */
  let g = null;
  try {
    container.appendChild(canvas);
    g = canvas.getContext('2d');
  } catch (e) { console.error('poi-layer | canvas indisponible', e); }

  // --- Icônes pré-rendues une fois (64 px : net jusqu'à ~3x de densité de pixels).
  /** @type {Map<string, HTMLCanvasElement>} */
  const sprites = new Map();
  try {
    const cats = ['monument', 'castle', 'museum', 'attraction', 'culture', 'religion', 'memorial', 'square', 'station', 'park', 'forest', 'viewpoint', 'water', 'peak', 'refuge', HINT_CAT];
    for (const c of cats) { const s = makePoiCanvas(c, 64); if (s) sprites.set(c, s); }
    ready = !!g && sprites.size > 0;
  } catch (e) { console.error('poi-layer | icônes indisponibles', e); }
  /** Icône de repli (catégorie inconnue) : celle du lieu « neutre ». */
  function spriteFor(/** @type {string} */ cat) {
    let s = sprites.get(cat);
    if (!s) { const n = makePoiCanvas(cat, 64); if (n) { sprites.set(cat, n); s = n; } }
    return s;
  }

  /** Reconstruit la liste des éléments (lieux découverts + repères « ? ») ; ne fait rien si rien n'a changé. */
  function refresh() {
    try {
      if (!ready) return;
      const model = ctx.getModel();
      if (!model) return;
      const r = model.getPoi();
      if (!r.ok) { console.error('poi-layer | %s', r.error); return; }
      const hr = model.getHints();
      if (!hr.ok) console.error('poi-layer | repères « ? » indisponibles | %s', hr.error);
      const key = `${model.version}|${r.data.rev}|${hr.ok ? hr.data.hints.length : -1}|${hr.ok ? hr.data.radiusM : 0}`; // la portée entre dans la clé : un palier de niveau recompose la liste
      if (key === lastKey) return;
      lastKey = key;
      /** @type {PoiItem[]} */
      const next = [];
      let f = 0;
      for (const p of model.pois) {
        if (!r.data.discovered.has(p.id)) continue; // JAMAIS de nom ni de catégorie pour un lieu non découvert
        const a = p.pts && p.pts[0];
        if (!a) continue;
        next.push({ kind: 'd', id: p.id, name: p.name, cat: p.cat, zone: p.zone, lon: a[1], lat: a[0], tier: tierOf(p.cat), rank: p.pts.length > 1 ? 0 : 1 });
        f++;
      }
      let h = 0;
      if (hr.ok) for (const x of hr.data.hints) { next.push({ kind: 'h', lon: x.lon, lat: x.lat, tier: HINT_TIER, rank: hintRank(x.distM), distM: x.distM }); h++; }
      baseItems = next; nFound = f; nHints = h;
      combine();
      select();
    } catch (e) { console.error('poi-layer | mise à jour impossible', e); }
  }

  /**
   * Fusionne éléments de base et éléments en direct dans `items` : un repère de base qui coïncide avec un lieu trouvé en direct est masqué,
   * un repère en direct qui double un repère de base est ignoré.
   */
  function combine() {
    if (liveItems.length === 0) { items = baseItems; return; }
    const foundAt = new Set(liveItems.filter((x) => x.kind === 'd').map((x) => x.lat + ',' + x.lon));
    const baseHintAt = new Set(baseItems.filter((x) => x.kind === 'h').map((x) => x.lat + ',' + x.lon));
    const out = baseItems.filter((x) => !(x.kind === 'h' && foundAt.has(x.lat + ',' + x.lon)));
    for (const x of liveItems) if (!(x.kind === 'h' && baseHintAt.has(x.lat + ',' + x.lon))) out.push(x);
    items = out;
  }

  /**
   * Lieux et repères EN DIRECT. `found` : identifiants de lieux trouvés pendant la sortie (provisoires jusqu'à l'arrêt) ; `hints` : repères
   * « ? » de la superposition (position et distance seulement). `null` : retire tous les éléments en direct. Ne lève jamais.
   * @param {{found:string[], hints:{lat:number,lon:number,distM:number}[]}|null} live
   */
  function setLiveItems(live) {
    try {
      if (!live) { if (liveItems.length === 0) return; liveItems = []; combine(); select(); return; }
      const model = ctx.getModel();
      /** @type {PoiItem[]} */
      const next = [];
      if (model) {
        if (!poiById || poiByIdModel !== model) { poiById = new Map(); for (const p of model.pois) poiById.set(p.id, p); poiByIdModel = model; }
        for (const id of live.found) {
          const p = poiById.get(id), a = p && p.pts && p.pts[0];
          if (p && a) next.push({ kind: 'd', id: p.id, name: p.name, cat: p.cat, zone: p.zone, lon: a[1], lat: a[0], tier: tierOf(p.cat), rank: 0 });
        }
      }
      for (const x of live.hints) next.push({ kind: 'h', lon: x.lon, lat: x.lat, tier: HINT_TIER, rank: hintRank(x.distM), distM: x.distM });
      liveItems = next; combine(); select();
    } catch (e) { console.error('poi-layer | éléments en direct impossibles', e); }
  }

  /** Mise à jour différée (regroupe les modifications rapprochées des plans). */
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; refresh(); }, 500);
  }

  /** Recalcule les repères retenus d'après le zoom et la vue courants. */
  function select() {
    try {
      const W = container.clientWidth, H = container.clientHeight;
      if (W < 2 || H < 2) { selected = []; return; }
      // Plafond de « ? » seulement quand le bonus de repérage a élargi la portée au-delà de la base (sinon : sélection d'avant, inchangée).
      const model = ctx.getModel();
      const bonus = !!model && !!model.cfg.ui && model.hintRadiusM() > model.cfg.ui.poiHintRadiusM;
      const r = selectVisible(items, {
        zoom: map.getZoom(), width: W, height: H,
        maxHints: bonus && Number.isFinite(ctx.maxHints) ? ctx.maxHints : undefined,
        minZoom: HINT_MIN_ZOOM, // les icônes de lieux découverts n'apparaissent pas avant les « ? » (voir poi-select.js)
        project: (lon, lat) => { const p = map.project([lon, lat]); return { x: p.x, y: p.y }; },
      });
      selected = r.ok ? r.data : [];
      if (!r.ok) warnOnce('sélection impossible | ' + r.error, null);
      paint();
    } catch (e) { warnOnce('sélection impossible', e); selected = []; }
  }

  /** Sélection regroupée sur la prochaine image (un déplacement déclenche plusieurs événements). */
  function scheduleSelect() {
    if (selRaf) return;
    selRaf = requestAnimationFrame(() => { selRaf = 0; select(); });
  }

  /** Dessine les repères retenus à leur position écran COURANTE. */
  function paint() {
    try {
      if (!g || !ready) return;
      const W = container.clientWidth, H = container.clientHeight;
      if (W < 2 || H < 2) return;
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      drawn = [];
      if (!visible) return;
      const z = map.getZoom();
      const S = iconSize(z);
      const labels = z >= LABEL_ZOOM;
      /** Rectangles de textes déjà posés (évite que deux noms se chevauchent). @type {{x0:number,y0:number,x1:number,y1:number}[]} */
      const boxes = [];
      if (labels) { g.font = '600 12px system-ui, -apple-system, "Segoe UI", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'top'; g.lineJoin = 'round'; }
      // Du moins prioritaire au plus prioritaire (le plus important finit au-dessus) ; les noms sont posés par priorité décroissante.
      for (let i = selected.length - 1; i >= 0; i--) {
        const s = selected[i];
        const p = map.project([s.item.lon, s.item.lat]);
        if (p.x < -S || p.y < -S || p.x > W + S || p.y > H + S) continue;
        const sp = spriteFor(s.item.kind === 'h' ? HINT_CAT : s.item.cat);
        if (sp) g.drawImage(sp, p.x - S / 2, p.y - S / 2, S, S);
        drawn.push({ item: s.item, x: p.x, y: p.y });
      }
      if (labels) {
        // Les icônes occupent aussi de la place : un nom ne doit pas passer sous une icône voisine.
        for (const d of drawn) boxes.push({ x0: d.x - S / 2, y0: d.y - S / 2, x1: d.x + S / 2, y1: d.y + S / 2 });
        for (const d of drawn.slice().reverse()) {
          if (d.item.kind !== 'd') continue;
          const name = d.item.name.length > 28 ? d.item.name.slice(0, 27) + '…' : d.item.name; // nom long : tronqué (la feuille du lieu donne le nom entier)
          const w = g.measureText(name).width;
          const box = { x0: d.x - w / 2 - 2, y0: d.y + S / 2 + 1, x1: d.x + w / 2 + 2, y1: d.y + S / 2 + 17 };
          if (boxes.some((b) => box.x0 < b.x1 && box.x1 > b.x0 && box.y0 < b.y1 && box.y1 > b.y0)) continue;
          boxes.push(box);
          g.lineWidth = 3.4; g.strokeStyle = 'rgba(251,245,228,0.95)'; g.strokeText(name, d.x, box.y0 + 2);
          g.fillStyle = '#2a2118'; g.fillText(name, d.x, box.y0 + 2);
        }
      }
    } catch (e) { warnOnce('dessin', e); }
  }

  const onRender = () => paint();
  const onMoveEnd = () => scheduleSelect();
  try {
    map.on('render', onRender);
    map.on('resize', onMoveEnd);
    map.on('moveend', onMoveEnd);
    map.on('click', (/** @type {any} */ ev) => {
      try {
        const hit = hitTest(ev.point);
        if (hit) { for (const f of pickers) { try { f(hit.item, hit.x, hit.y); } catch (e) { console.error('poi-layer | réaction au toucher impossible', e); } } }
        else for (const f of missers) { try { f(); } catch (e) { console.error('poi-layer | réaction au toucher impossible', e); } }
      } catch (e) { warnOnce('toucher', e); }
    });
  } catch (e) { console.error('poi-layer | événements de carte indisponibles', e); }

  /**
   * Repère touché ? Cible de ~48 px (rayon 24) autour de chaque icône dessinée ; le plus proche gagne.
   * @param {{x:number,y:number}} pt point en pixels écran (repère de la carte)
   * @returns {{item:PoiItem,x:number,y:number}|null}
   */
  function hitTest(pt) {
    try {
      if (!visible || !pt) return null;
      let best = null, bd = HIT_RADIUS * HIT_RADIUS;
      for (const d of drawn) {
        const dx = d.x - pt.x, dy = d.y - pt.y, q = dx * dx + dy * dy;
        if (q <= bd) { bd = q; best = d; }
      }
      return best;
    } catch (e) { warnOnce('toucher', e); return null; }
  }

  return {
    refresh, schedule, setLiveItems,
    /** Nombre d'éléments en direct (lieux trouvés + « ? » de la superposition). */
    liveCount: () => liveItems.length,
    /** Nombre de lieux découverts connus de la couche. */
    count: () => nFound,
    /** Nombre de repères « ? » connus de la couche. */
    hintCount: () => nHints,
    /** Nombre de repères retenus (affichables) à la dernière sélection. */
    visibleCount: () => selected.length,
    hitTest,
    onPick(fn) { if (typeof fn === 'function') pickers.push(fn); },
    onMiss(fn) { if (typeof fn === 'function') missers.push(fn); },
    setVisible(v) { visible = !!v; paint(); },
    redraw: () => select(),
  };
}
