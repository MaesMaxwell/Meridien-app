// @ts-check
/**
 * explorer-view.js — contrôleur de la « vue d'explorateur » (AFFICHAGE SEUL ; docs/SPEC_EVOLUTIONS_POC2.md §C.2 B2).
 *
 * Rôle : à partir du niveau ACTUEL (résultat du rejeu), demander le plan halo à halo-service.js, le donner au brouillard et tenir à jour
 * la légende de la carte. Le halo n'entre dans AUCUN calcul de %, d'XP, de lieux, de maîtrise, de titres ou de série ; les souvenirs n'y
 * entrent pas non plus. Interrupteur éteint : plus aucun plan halo dans le brouillard, rendu identique à celui d'avant le Lot 2.
 *
 * Déclenchement : `sync(level)` à chaque nouveau résultat de progression (lancement depuis le cache, import, correction de mode,
 * sortie en direct terminée, recalcul) : halo-service ne recalcule que si sa clé (grille, rayon affiché, sorties et modes) a changé,
 * un appel inutile ne coûte donc qu'une lecture du cache. Les appels sont sérialisés (le dernier niveau demandé gagne).
 * Contrat : jamais d'exception ; un échec du halo est journalisé et la carte reste en rendu de base.
 */
import { ensureHalo, getExplorerPrefs, setExplorerViewOn, setTierSeen } from './halo-service.js';
import { haloTier } from '../core/halo.js';
import { showToast } from './toast.js';

/**
 * @typedef {Object} ExplorerCtx
 * @property {any} cfg
 * @property {()=>any} getStore  Store ou null (mode démo : pas de halo)
 * @property {()=>any} getFog    FogApi ou null
 * @property {()=>void} [onChange]  appelé quand l'état affiché change (le profil se redessine)
 */

/**
 * @param {ExplorerCtx} ctx
 */
export function createExplorerView(ctx) {
  let on = true, prefsLoaded = false;
  let level = 0, cells = 0, pct = 0, error = '', loading = false;
  /** Dernier palier annoncé (%), null = jamais enregistré. */
  let tierSeen = /** @type {number|null} */ (null);
  let seq = 0, chain = Promise.resolve();

  const notify = () => { try { if (ctx.onChange) ctx.onChange(); } catch (e) { console.error('explorer-view | onChange en échec', e); } };

  /** Légende de la carte : visible seulement si un halo est réellement affiché. @param {boolean} shown */
  function setLegend(shown) {
    try { const lg = document.getElementById('halo-legend'); if (lg) lg.hidden = !shown; } catch (e) { console.error('explorer-view | légende impossible', e); }
  }

  /** Retire le halo du brouillard (rendu de base). */
  function clearFog() {
    try { const fog = ctx.getFog(); if (fog && typeof fog.setHaloPlane === 'function') fog.setHaloPlane(null); } catch (e) { console.error('explorer-view | brouillard non remis à zéro', e); }
    setLegend(false);
  }

  async function loadPrefs() {
    if (prefsLoaded) return;
    const r = await getExplorerPrefs(ctx.getStore());
    if (r.ok) { on = r.data.on; tierSeen = r.data.tierSeen; } else console.error('explorer-view | réglages illisibles (valeurs par défaut) | %s', r.error);
    prefsLoaded = true;
  }

  /** Toast au passage d'un palier de vue (jamais au premier lancement : on mémorise le palier courant en silence). */
  async function announceTier(/** @type {number} */ tierPct) {
    try {
      if (tierSeen === null) { tierSeen = tierPct; await setTierSeen(ctx.getStore(), tierPct); return; }
      if (tierPct > tierSeen) {
        showToast(`Ta vue s'élargit : +${tierPct} %`, { kind: 'level', ms: 6000 });
        tierSeen = tierPct; const w = await setTierSeen(ctx.getStore(), tierPct);
        if (!w.ok) console.error('explorer-view | palier non mémorisé | %s', w.error);
      } else if (tierPct < tierSeen) {
        // Niveau en baisse (correction de mode) : pas de toast, on recale la mémoire pour annoncer le prochain vrai passage.
        tierSeen = tierPct; await setTierSeen(ctx.getStore(), tierPct);
      }
    } catch (e) { console.error('explorer-view | annonce du palier impossible', e); }
  }

  async function doSync(/** @type {number} */ mySeq) {
    try {
      await loadPrefs();
      const store = ctx.getStore();
      const tier = haloTier(level, ctx.cfg);
      pct = tier.pct;
      if (!store) { clearFog(); return; }
      await announceTier(tier.pct);
      if (!on || !(tier.pct > 0)) { cells = 0; error = ''; clearFog(); return; }
      loading = true; notify();
      const r = await ensureHalo(store, { cfg: ctx.cfg, level });
      if (mySeq !== seq) return; // un appel plus récent a pris le relais
      if (!r.ok) { error = r.error; cells = 0; console.error('explorer-view | halo indisponible (rendu de base) | %s', r.error); clearFog(); return; }
      error = ''; cells = r.data.cells;
      const fog = ctx.getFog();
      const ok = !!(fog && typeof fog.setHaloPlane === 'function' && r.data.plane && fog.setHaloPlane(r.data.plane));
      setLegend(ok && cells > 0);
      if (!ok && r.data.plane) console.error('explorer-view | le brouillard n\'a pas accepté le plan halo (grille non prise en charge ?)');
    } catch (e) {
      console.error('explorer-view | synchronisation impossible', e);
      error = 'vue d\'explorateur indisponible'; clearFog();
    } finally {
      if (mySeq === seq) { loading = false; notify(); }
    }
  }

  return {
    /**
     * À appeler à chaque nouveau résultat de progression : recalcule (ou relit du cache) le halo du niveau courant.
     * @param {number} lv niveau actuel
     * @returns {Promise<void>}
     */
    sync(lv) {
      level = Number.isFinite(lv) ? lv : 0;
      const my = ++seq;
      chain = chain.then(() => doSync(my), () => doSync(my));
      return chain;
    },
    /**
     * Interrupteur. Éteint : le halo quitte le brouillard (rendu d'avant) ; allumé : il est relu du cache ou recalculé.
     * @param {boolean} v @returns {Promise<{ok:boolean, error:string|null}>}
     */
    async setOn(v) {
      try {
        await loadPrefs();
        const w = await setExplorerViewOn(ctx.getStore(), v);
        if (!w.ok) return { ok: false, error: w.error };
        on = v !== false;
        await this.sync(level);
        return { ok: true, error: null };
      } catch (e) {
        console.error('explorer-view | interrupteur impossible', e);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
    /** État pour l'écran Profil. */
    state() { return { on, level, pct, cells, loading, error, hasStore: !!ctx.getStore() }; },
  };
}
