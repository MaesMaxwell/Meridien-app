// @ts-check
/**
 * halo.js — « vue d'explorateur » : brouillard plus large en AFFICHAGE SEUL (docs/SPEC_EVOLUTIONS_POC2.md §C.2 B2). Cœur pur.
 *
 * Principe : le rayon AFFICHÉ = rayon de découverte × (1 + pct/100), où pct dépend du niveau ACTUEL par paliers
 * (`explorerView.tiers`). Rétroactif : appliqué à tout l'historique, jamais au niveau de l'époque, donc aucune boucle
 * niveau -> rayon -> XP. Le halo est un plan SÉPARÉ de l'exploré : il ne change ni les % de zones, ni l'XP, ni les lieux, ni la
 * maîtrise, ni les titres, ni la série. Les plans exploré / aperçu / souvenir ne sont jamais touchés.
 *
 * Ce qui s'élargit : seulement les segments HUMAINS (à pied, à vélo) ; jamais le véhicule (aperçu) ni les souvenirs (épingles déclarées).
 * Lot 3 : les « sorties photo » dérivées (photos comptées comme des traces) sont élargies comme des traces, à partir de leur rayon propre.
 * Le plan renvoyé est le DELTA « halo moins exploré » : cellules visibles au rayon élargi qui ne sont PAS explorées. Priorité de
 * rendu : exploré > halo > aperçu > souvenir > inconnu (le brouillard teste le plan de base d'abord).
 *
 * Contrat : `haloTier` et `displayRadiusM` sont des fonctions totales ; `computeHalo` renvoie {ok, error, data} et ne lève jamais.
 */

import { newPlane, planeChunks, planeCount, blockBits, planeFromChunks } from './world.js';
import { rasterizeTrack, sortieCfg } from './discover.js';
import { effectiveClasses } from './vehicle.js';

/**
 * Palier de vue d'explorateur atteint à un niveau.
 * @param {number} level niveau ACTUEL du joueur (non entier ou invalide => palier 0)
 * @param {{explorerView:{tiers:{level:number,pct:number}[]}}} cfg
 * @returns {{pct:number, level:number|null, next:{level:number,pct:number}|null}} pct = élargissement actuel (%), level = niveau du
 *   palier atteint (null si aucun), next = palier suivant (null au dernier)
 */
export function haloTier(level, cfg) {
  const tiers = cfg && cfg.explorerView && Array.isArray(cfg.explorerView.tiers) ? cfg.explorerView.tiers : [];
  const lv = Number.isFinite(level) ? level : 0;
  /** @type {{pct:number, level:number|null, next:{level:number,pct:number}|null}} */
  const out = { pct: 0, level: null, next: null };
  for (const t of tiers) {
    if (t.level <= lv) { out.pct = t.pct; out.level = t.level; }
    else { out.next = { level: t.level, pct: t.pct }; break; }
  }
  return out;
}

/**
 * Bonus de repérage : portée (m) des repères « ? » au niveau ACTUEL. Même principe que `haloTier` (rétroactif, par paliers) mais
 * SANS lien avec le rayon de découverte : c'est une portée d'affichage et d'annonce, jamais une règle de validation d'un lieu.
 * Fonction totale : niveau invalide ou config sans palier => portée de base `ui.poiHintRadiusM`.
 * @param {number} level niveau ACTUEL du joueur
 * @param {{ui:{poiHintRadiusM:number}, explorerView:{hintTiers:{level:number,hintM:number}[]}}} cfg
 * @returns {{hintM:number, level:number|null, next:{level:number,hintM:number}|null}} hintM = portée actuelle (m) ; level = niveau du palier atteint
 *   (null = base) ; next = palier suivant (null au dernier)
 */
export function hintRange(level, cfg) {
  const base = cfg && cfg.ui && Number.isFinite(cfg.ui.poiHintRadiusM) ? cfg.ui.poiHintRadiusM : 0;
  const tiers = cfg && cfg.explorerView && Array.isArray(cfg.explorerView.hintTiers) ? cfg.explorerView.hintTiers : [];
  const lv = Number.isFinite(level) ? level : 0;
  /** @type {{hintM:number, level:number|null, next:{level:number,hintM:number}|null}} */
  const out = { hintM: base, level: null, next: null };
  for (const t of tiers) {
    if (t.level <= lv) { out.hintM = Math.max(base, t.hintM); out.level = t.level; }
    else { out.next = { level: t.level, hintM: t.hintM }; break; }
  }
  return out;
}

/**
 * Portée (m) du « flair » (lieu inconnu le plus proche signalé par la boussole) au niveau ACTUEL : `explorerView.flairM` à partir de
 * `explorerView.flairLevel`, 0 avant. Fonction totale.
 * @param {number} level @param {{explorerView:{flairLevel:number, flairM:number}}} cfg
 * @returns {number}
 */
export function flairRangeM(level, cfg) {
  const ev = cfg && cfg.explorerView;
  if (!ev || !Number.isFinite(level) || !(ev.flairM > 0)) return 0;
  return level >= ev.flairLevel ? ev.flairM : 0;
}

/**
 * Rayon affiché (m) pour un niveau : radiusM × (1 + pct/100). Sans palier atteint : exactement `discovery.radiusM`.
 * @param {number} level @param {{discovery:{radiusM:number}, explorerView:{tiers:{level:number,pct:number}[]}}} cfg
 * @returns {number}
 */
export function displayRadiusM(level, cfg) {
  return cfg.discovery.radiusM * (1 + haloTier(level, cfg).pct / 100);
}

/**
 * Rastérise toutes les traces au rayon affiché et en déduit le plan « halo » (delta). Mêmes règles que le recalcul complet
 * (classes stockées + correction du joueur, règle de trou, plancher de rayon) : seule la valeur de `discovery.radiusM` change.
 * Chaque trace est rastérisée deux fois (rayon de base puis rayon affiché) pour que le delta soit exact quel que soit l'état des
 * plans vivants ; le plan aperçu est jeté. `rasterizeTrack` n'est PAS modifié : le rayon est surchargé par une copie de la config.
 * @param {import('./grid.js').Grid|import('./grid-bands.js').BandGrid} grid
 * @param {{id:string, track:import('./discover.js').Track, modeOverride?:'humain'|'vehicule'|null, activityTypeRaw?:string|null, pseudoPhoto?:boolean, radiusM?:number}[]} sorties
 * @param {{discovery:any}} cfg config validée
 * @param {number} radiusM rayon affiché (m), >= discovery.radiusM
 * @returns {{ok:true,error:null,data:{plane:import('./world.js').AnyPlane, chunks:{key:number,bits:Uint8Array}[], cells:number, baseCells:number, errors:{id:string,error:string}[]}}|{ok:false,error:string,data:null}}
 *   `plane` / `chunks` = delta (halo moins exploré), `cells` = cellules du delta, `baseCells` = cellules explorées de base
 */
export function computeHalo(grid, sorties, cfg, radiusM) {
  try {
    if (!Array.isArray(sorties)) return bad('computeHalo: sorties doit être un tableau');
    if (!cfg || !cfg.discovery) return bad('computeHalo: config incomplète (discovery)');
    if (!Number.isFinite(radiusM) || radiusM < cfg.discovery.radiusM) return bad('computeHalo: rayon affiché invalide (doit être >= discovery.radiusM)');
    const base = newPlane(grid), wide = newPlane(grid), junkB = newPlane(grid), junkW = newPlane(grid);
    for (const r of [base, wide, junkB, junkW]) if (!r.ok) return bad('computeHalo: ' + r.error);
    const cfgWide = { ...cfg, discovery: { ...cfg.discovery, radiusM } };
    /** @type {{id:string,error:string}[]} */
    const errors = [];
    for (const s of sorties) {
      try {
        if (!s || !s.track || !(s.track.lat instanceof Int32Array) || !(s.track.cls instanceof Uint8Array)) { errors.push({ id: String(s && s.id), error: 'track invalide' }); continue; }
        const track = { lat: s.track.lat, lon: s.track.lon, t: s.track.t ?? null, cls: effectiveClasses(s.track, s, cfg) };
        // Sortie photo dérivée (Lot 3) : son rayon propre (50 m) est élargi dans la MÊME proportion qu'une trace (rayon affiché / rayon de découverte).
        const cb = sortieCfg(s, cfg);
        const cw = s.pseudoPhoto === true ? { ...cb, discovery: { ...cb.discovery, radiusM: cb.discovery.radiusM * (radiusM / cfg.discovery.radiusM) } } : cfgWide;
        const a = rasterizeTrack(grid, track, cb, { explored: /** @type {any} */ (base.data), glimpse: /** @type {any} */ (junkB.data) });
        const b = rasterizeTrack(grid, track, cw, { explored: /** @type {any} */ (wide.data), glimpse: /** @type {any} */ (junkW.data) });
        if (!a.ok) errors.push({ id: s.id, error: a.error });
        else if (!b.ok) errors.push({ id: s.id, error: b.error });
      } catch (e) {
        console.error('halo | sortie ignorée | id=%s', s && s.id, e);
        errors.push({ id: String(s && s.id), error: e instanceof Error ? e.message : String(e) });
      }
    }
    // Delta = large ET NON base, bloc par bloc (un bloc entièrement couvert par la base disparaît).
    /** @type {{key:number,bits:Uint8Array}[]} */
    const chunks = [];
    for (const c of planeChunks(wide.data)) {
      const bb = blockBits(base.data, c.key);
      let any = false;
      for (let i = 0; i < c.bits.length; i++) { c.bits[i] &= ~bb[i]; if (c.bits[i]) any = true; }
      if (any) chunks.push(c);
    }
    const pf = planeFromChunks(grid, chunks);
    if (!pf.ok) return bad('computeHalo: ' + pf.error);
    return { ok: true, error: null, data: { plane: pf.data, chunks, cells: planeCount(pf.data), baseCells: planeCount(base.data), errors } };
  } catch (e) {
    console.error('halo | calcul impossible', e);
    return bad('computeHalo: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
