// @ts-check
/**
 * souvenir-state.js — état partagé des souvenirs côté interface (docs/SPEC_SOUVENIRS.md, Phase 2) : points, plan dérivé, % par
 * zone, réglages d'affichage. Un seul objet que les écrans (Souvenirs/Carnet, Zones, Profil) et le brouillard consultent.
 *
 * Règles :
 *  - n'appelle QUE `souvenir-service.js` (jamais le Store, jamais un Worker directement) ;
 *  - ne lit ni n'écrit rien qui touche l'XP, les lieux, la maîtrise ou les titres : il ne fournit que des données d'AFFICHAGE ;
 *  - les rechargements sont sérialisés (un seul en cours, le dernier demandé est rejoué) ; une erreur est loguée, mémorisée dans
 *    `error` et n'arrête jamais l'appli ;
 *  - `refreshStats()` (rapide, ~50 ms à 50 000 points) suit chaque changement des plans de DÉCOUVERTE : le % souvenir est le
 *    complément de l'exploré, il baisse quand on explore pour de vrai ; `reload()` relit les points (import, suppression, réimport).
 */
import {
  ensureSouvenirPlane, souvenirOverview, getSouvenirPrefs, getPhotosAsTraces, setFreeMode, setShowSouvenirs, souvenirAggregate, displayBundle, displayAggregate, locatorFor,
} from './souvenir-service.js';

/**
 * @typedef {import('../core/souvenirs.js').Souvenir} Souvenir
 * @typedef {import('../core/souvenir-stats.js').SouvZoneStat} SouvZoneStat
 * @typedef {Object} SouvenirStateCtx
 * @property {any} cfg
 * @property {any} grid
 * @property {()=>any} getStore
 * @property {()=>(import('./zones-data.js').ZonesModel|null)} getModel
 * @property {()=>({setSouvenirPlane:(p:any)=>boolean, setSouvenirsVisible:(v:boolean)=>void}|null)} getFog
 * @property {()=>void} [onChange]  appelé après chaque mise à jour (vues à rafraîchir)
 */

/**
 * @param {SouvenirStateCtx} ctx
 */
export function createSouvenirState(ctx) {
  /** @type {Souvenir[]} */
  let points = [];
  /** @type {any} */
  let plane = null;
  /** @type {SouvZoneStat[]|null} */
  let sstats = null;
  /** @type {Map<string,{id:string, souv:number, accessible:number, pct:number|null}>|null} */
  let sagg = null;
  /** @type {{points:number, photos:number, declared:number, communes:number, outside:number, souvCells:number, accessibleCells:number, pctTotal:number}|null} */
  let summary = null;
  let prefs = { showOnMap: true, freeMode: false, photosAsTraces: false };
  let loaded = false, error = '';
  let running = false, again = /** @type {null|{replan:boolean}} */ (null);
  /** @type {WeakMap<object, any>} cache des stats d'affichage par bundle de base (mode libre) */
  let dispCache = new WeakMap();

  const notify = () => { try { if (ctx.onChange) ctx.onChange(); } catch (e) { console.error('souvenir-state | onChange en échec', e); } };

  /** Pousse le plan et l'interrupteur au brouillard (un plan vide = aucun lavis). */
  function applyFog() {
    try {
      const fog = ctx.getFog();
      if (!fog) return;
      // Lot 3 : photos comptées comme des traces => le lavis sépia et sa légende ne concernent que les épingles.
      const shown = prefs.photosAsTraces ? points.filter((p) => p.prov !== 'photo').length : points.length;
      fog.setSouvenirPlane(shown > 0 ? plane : null);
      fog.setSouvenirsVisible(prefs.showOnMap);
      const lg = document.getElementById('souv-legend');
      if (lg) {
        lg.hidden = !(shown > 0 && prefs.showOnMap);
        const sp = lg.querySelector('span'); // texte de la légende : lieu ajouté à la main (photos comptées) ou photo / déclaré (réglage coupé)
        if (sp) sp.textContent = prefs.photosAsTraces ? 'Souvenir : lieu ajouté à la main — ne compte pas' : 'Souvenir : vu en photo ou déclaré — ne compte pas dans l\'exploré';
      }
    } catch (e) { console.error('souvenir-state | brouillard non mis à jour', e); }
  }

  /** Recalcule % par zone, agrégats et synthèse à partir du plan et des plans de découverte courants. */
  function recomputeStats() {
    sstats = null; sagg = null; dispCache = new WeakMap();
    const model = ctx.getModel();
    const zeroSummary = { points: points.length, photos: points.filter((p) => p.prov === 'photo').length, declared: points.filter((p) => p.prov !== 'photo').length, communes: 0, outside: points.length, souvCells: 0, accessibleCells: 0, pctTotal: 0 };
    summary = zeroSummary;
    if (!model || !plane || points.length === 0) return;
    try {
      const bs = model.getStats();
      if (!bs.ok) { console.error('souvenir-state | stats de base indisponibles | %s', bs.error); return; }
      const ov = souvenirOverview({
        points, plane, grid: ctx.grid, raster: model.raster, zones: model.zones, accessible: /** @type {any} */ (model.accessible),
        explored: /** @type {any} */ (model.planes.explored), baseStats: bs.data.stats, cfg: ctx.cfg,
      });
      if (!ov.ok) { error = ov.error; console.error('souvenir-state | vue d\'ensemble impossible | %s', ov.error); return; }
      sstats = ov.data.sstats; summary = ov.data.summary;
      if (model.tree) {
        const ag = souvenirAggregate(model.tree, ov.data.sstats);
        if (ag.ok) sagg = ag.data; else console.error('souvenir-state | agrégats souvenir impossibles | %s', ag.error);
      }
    } catch (e) { error = 'calcul des pourcentages impossible'; console.error('souvenir-state | recalcul des stats', e); }
  }

  /**
   * Relit les préférences, les points et le plan puis recalcule (sérialisé). Ne lève jamais.
   * @param {{replan?:boolean}} [o] replan:false = ne relire ni points ni plan (réglages et pourcentages seulement)
   * @returns {Promise<void>}
   */
  async function reload(o = {}) {
    const replan = o.replan !== false;
    if (running) { again = { replan: replan || (again ? again.replan : false) }; return; }
    running = true;
    try {
      const store = ctx.getStore();
      if (!store) { points = []; plane = null; sstats = null; sagg = null; summary = null; loaded = true; applyFog(); notify(); return; }
      const pr = await getSouvenirPrefs(store);
      if (pr.ok) prefs = { ...pr.data, photosAsTraces: prefs.photosAsTraces }; else console.error('souvenir-state | réglages illisibles | %s', pr.error);
      const pa = await getPhotosAsTraces(store); // Lot 3 : photos comptées comme des traces (épingles seules en sépia)
      if (pa.ok) prefs = { ...prefs, photosAsTraces: pa.data }; else console.error('souvenir-state | réglage des photos illisible | %s', pa.error);
      if (replan || !loaded) {
        const r = await ensureSouvenirPlane(store, { grid: ctx.grid, cfg: ctx.cfg, pinsOnly: prefs.photosAsTraces === true });
        if (r.ok) { points = r.data.points; plane = r.data.plane; error = ''; } else { error = r.error; console.error('souvenir-state | plan souvenir indisponible | %s', r.error); }
      }
      recomputeStats();
      loaded = true;
      applyFog();
      notify();
    } catch (e) {
      error = 'souvenirs indisponibles'; console.error('souvenir-state | rechargement', e);
    } finally {
      running = false;
      if (again) { const a = again; again = null; void reload(a); }
    }
  }

  /** Après un changement des plans de découverte : seuls les % changent (le plan souvenir ne dépend pas de l'exploré). */
  function refreshStats() {
    try { if (!loaded) return; recomputeStats(); notify(); } catch (e) { console.error('souvenir-state | mise à jour des % impossible', e); }
  }

  /**
   * @param {boolean} on
   * @returns {Promise<{ok:boolean, error:string|null}>}
   */
  async function setShowOnMap(on) {
    const r = await setShowSouvenirs(ctx.getStore(), on);
    if (!r.ok) return { ok: false, error: r.error };
    prefs = { ...prefs, showOnMap: r.data }; applyFog(); notify();
    return { ok: true, error: null };
  }

  /**
   * Mode libre : n'agit que sur les % et couleurs AFFICHÉS (jamais XP, lieux, maîtrise, titres).
   * @param {boolean} on
   * @returns {Promise<{ok:boolean, error:string|null}>}
   */
  async function setFree(on) {
    const r = await setFreeMode(ctx.getStore(), on);
    if (!r.ok) return { ok: false, error: r.error };
    prefs = { ...prefs, freeMode: r.data }; dispCache = new WeakMap(); notify();
    return { ok: true, error: null };
  }

  return {
    reload, refreshStats, setShowOnMap, setFree,
    points: () => points,
    summary: () => summary,
    prefs: () => prefs,
    isFree: () => prefs.freeMode === true,
    isLoaded: () => loaded,
    /** Localisateur « le point est-il dans une zone installée ? » (tout est « hors carte » tant que les zones ne sont pas chargées). */
    locate() {
      const model = ctx.getModel();
      return model ? locatorFor(ctx.grid, model.raster) : () => false;
    },
    error: () => error,
    /** Stats souvenir d'une zone (null si aucune). @param {number} zone */
    zoneStat: (zone) => (sstats ? sstats[zone] ?? null : null),
    /** Agrégat souvenir d'un nœud de la hiérarchie. @param {string} id */
    nodeStat: (id) => (sagg ? sagg.get(id) ?? null : null),
    /**
     * Stats AFFICHÉES : le bundle de base tel quel si le mode libre est éteint (même référence), l'union sinon.
     * @param {import('./zones-data.js').StatsBundle} bundle @param {import('../core/zones.js').Zone[]} zones
     * @returns {{bundle:import('./zones-data.js').StatsBundle, withSouvenirs:boolean}}
     */
    display(bundle, zones) {
      if (!prefs.freeMode || !sstats) return { bundle, withSouvenirs: false };
      const hit = dispCache.get(bundle);
      if (hit) return hit;
      const d = displayBundle(bundle, sstats, zones, true);
      if (!d.ok) { console.error('souvenir-state | stats affichées impossibles | %s', d.error); return { bundle, withSouvenirs: false }; }
      dispCache.set(bundle, d.data);
      return d.data;
    },
    /**
     * Agrégats de hiérarchie AFFICHÉS en mode libre (null si le mode est éteint : l'appelant garde les agrégats de base).
     * @param {import('../core/areas.js').AreaTree} tree @param {import('./zones-data.js').StatsBundle} displayed bundle déjà converti par `display` @param {any} states
     * @returns {Map<string, any>|null}
     */
    displayAgg(tree, displayed, states) {
      const r = displayAggregate(tree, displayed.stats, states);
      if (!r.ok) { console.error('souvenir-state | agrégats affichés impossibles | %s', r.error); return null; }
      return r.data;
    },
  };
}
