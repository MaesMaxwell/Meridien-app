// @ts-check
/**
 * poi-cercle.js — petit cercle sans voile de 7 m autour de chaque lieu trouvé (docs/PLAN_ZONES_DESSINEES.md, lot Z10).
 *
 * Peintre du brouillard (fog-layer `setPainter`) : un trou rond à bord doux, dessiné par-dessus le voile. Aucun effet sur les cases,
 * les pourcentages ni l'XP. Un lieu NOUVELLEMENT trouvé et visible à l'écran s'ouvre en 0,5 s avec un fin anneau (12 au plus à la
 * fois) ; les lieux déjà connus à l'ouverture, ou trop nombreux, ont leur cercle sans animation ; « réduire les animations » : direct.
 *
 * Contrat : aucune fonction ne lève ; `actualiser` rend {ok, error, data}.
 */

export const RAYON_M = 7;
/** Le cercle n'est dessiné qu'à partir de ce zoom (plus loin il ferait moins de 3 px) ; l'anneau l'est à tous les zooms. */
export const ZOOM_MIN = 14;
export const DUREE_MS = 500;
export const MAX_ANIMES = 12;
/** Circonférence de la Terre (m) et taille d'une tuile MapLibre (px) : mètres par pixel au zoom z. */
const TERRE_M = 40075016.686, TUILE = 512;
/** Bord doux : [facteur du rayon, opacité d'effacement] ; le rayon nominal est celui de la couche du milieu. */
const COUCHES = [[1.2, 0.35], [1, 0.7], [0.8, 1]];

/** Rayon à l'écran (px CSS) du cercle de 7 m. @param {number} lat @param {number} zoom @returns {number} */
export function rayonPx(lat, zoom) {
  const mpp = (TERRE_M * Math.cos((lat * Math.PI) / 180)) / (TUILE * 2 ** zoom);
  return Number.isFinite(mpp) && mpp > 0 ? RAYON_M / mpp : 0;
}

/**
 * @param {{map:any, getModel:()=>any, redraw:()=>void, reduit?:()=>boolean, maintenant?:()=>number, image?:(f:()=>void)=>void}} ctx
 */
export function createPoiCercle(ctx) {
  const maintenant = ctx.maintenant ?? (() => performance.now());
  const image = ctx.image ?? ((/** @type {()=>void} */ f) => requestAnimationFrame(f));
  /** @type {Set<string>|null} lieux déjà connus ; null : la prochaine liste lue sert de référence, sans animation */
  let connus = null;
  /** @type {any} dernier ensemble lu (identité : le modèle en rend un neuf à chaque recalcul) */ let vu = null;
  /** @type {any} */ let liste = null;
  /** @type {{id:string, lat:number, lon:number}[]} */ let points = [];
  /** @type {Map<string, number>} lieu -> début de son ouverture */ const ouvertures = new Map();
  let attente = false;

  /** Relit les lieux trouvés si le modèle a changé ; lance les ouvertures des nouveaux visibles. */
  function lire() {
    const model = ctx.getModel();
    const po = model?.getPoi();
    if (!po?.ok) return;
    const trouves = po.data.discovered;
    if (trouves === vu && model.pois === liste) return;
    vu = trouves; liste = model.pois;
    points = [];
    for (const p of model.pois) if (trouves.has(p.id) && p.pts?.[0]) points.push({ id: p.id, lat: p.pts[0][0], lon: p.pts[0][1] });
    if (connus && !(ctx.reduit?.() ?? false)) {
      const b = ctx.map.getBounds();
      const t = maintenant();
      for (const p of points) {
        if (ouvertures.size >= MAX_ANIMES) break;
        if (!connus.has(p.id) && p.lon >= b.getWest() && p.lon <= b.getEast() && p.lat >= b.getSouth() && p.lat <= b.getNorth()) ouvertures.set(p.id, t);
      }
    }
    connus = new Set(trouves);
  }

  /** Dessine les cercles (et les ouvertures en cours). @param {CanvasRenderingContext2D} g @param {number} w @param {number} h */
  function peindre(g, w, h) {
    try {
      lire();
      const zoom = ctx.map.getZoom();
      const t = maintenant();
      /** @type {{x:number, y:number, r:number}[]} */ const trous = [];
      /** @type {{x:number, y:number, k:number}[]} */ const anneaux = [];
      if (zoom >= ZOOM_MIN || ouvertures.size) {
        const b = ctx.map.getBounds();
        const marge = 0.002; // ~200 m : un lieu juste hors champ garde son bord
        const o = b.getWest() - marge, e = b.getEast() + marge, s = b.getSouth() - marge, n = b.getNorth() + marge;
        for (const p of points) {
          if (p.lon < o || p.lon > e || p.lat < s || p.lat > n) continue;
          const debut = ouvertures.get(p.id);
          if (debut === undefined && zoom < ZOOM_MIN) continue;
          const xy = ctx.map.project([p.lon, p.lat]);
          if (xy.x < -40 || xy.y < -40 || xy.x > w + 40 || xy.y > h + 40) continue;
          let k = 1;
          if (debut !== undefined) {
            k = Math.min(1, Math.max(0, (t - debut) / DUREE_MS));
            anneaux.push({ x: xy.x, y: xy.y, k });
          }
          if (zoom >= ZOOM_MIN) trous.push({ x: xy.x, y: xy.y, r: rayonPx(p.lat, zoom) * (1 - (1 - k) ** 2) });
        }
      }
      if (trous.length) {
        g.globalCompositeOperation = 'destination-out';
        // Un seul remplissage par couche, quel que soit le nombre de lieux (coût par image).
        for (const [f, a] of COUCHES) {
          g.globalAlpha = a; g.beginPath();
          for (const c of trous) { if (c.r <= 0) continue; g.moveTo(c.x + c.r * f, c.y); g.arc(c.x, c.y, c.r * f, 0, Math.PI * 2); }
          g.fill();
        }
      }
      if (anneaux.length) {
        g.globalCompositeOperation = 'source-over';
        g.lineWidth = 1.5; g.strokeStyle = '#3f1150';
        for (const c of anneaux) { g.globalAlpha = 1 - c.k; g.beginPath(); g.arc(c.x, c.y, 18 + 12 * c.k, 0, Math.PI * 2); g.stroke(); }
      }
      g.globalAlpha = 1;
      for (const [id, debut] of ouvertures) if (t - debut >= DUREE_MS) ouvertures.delete(id);
      if (ouvertures.size && !attente) {
        attente = true;
        image(() => { attente = false; try { ctx.redraw(); } catch (e) { console.error('poi-cercle | image suivante impossible', e); } });
      }
    } catch (e) {
      ouvertures.clear();
      console.error('poi-cercle | cercles non dessinés', e);
    }
  }

  return {
    peindre,
    /** Les lieux trouvés ont pu changer : redessine. @returns {{ok:true,error:null,data:null}|{ok:false,error:string,data:null}} */
    actualiser() {
      try { ctx.redraw(); return { ok: true, error: null, data: null }; }
      catch (e) { console.error('poi-cercle | actualisation impossible', e); return { ok: false, error: String(e), data: null }; }
    },
    /** La liste change sans découverte (lieux nuls acquis remis) : la prochaine lecture ne déclenche aucune ouverture. */
    oublier() { connus = null; vu = null; },
  };
}
