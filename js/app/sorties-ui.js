// @ts-check
/**
 * sorties-ui.js — liste des sorties et correction du mode (étape 25).
 *
 * Chaque sortie : date, source, distance, durée, mode détecté (à pied / vélo, véhicule, mixte), part en véhicule, et trois
 * boutons « Auto / À pied-vélo / Véhicule ». Un clic recalcule TOUTE la découverte à partir des géométries conservées
 * (`applyModeOverride` du cœur : les trous sont conservés) via recompute-flow.js ; la bascule exploré <-> aperçu est visible
 * sur la carte et dans les statistiques. La détection automatique n'est jamais écrasée : `modeOverride` est un champ à part,
 * « Auto » le remet à `null`.
 *
 * Aucune exception ne sort de ce module : erreurs loguées, message affiché.
 */
import { runRecomputeFlow } from './recompute-flow.js';
import { haversineM } from '../core/geo.js';
import { fmtKm, fmtInt, fmtPct } from './format.js';

const PAGE = 100;
/** Libellés des sources. */
const SRC = Object.freeze({ gpx: 'GPX', tcx: 'TCX', fit: 'FIT', strava: 'Strava', apple: 'Apple Santé', live: 'En direct' });
/** Libellés des modes. */
const MODE = Object.freeze({ humain: 'à pied / vélo', vehicule: 'véhicule', mixte: 'mixte' });

/**
 * Part de la sortie faite en véhicule d'après les classes STOCKÉES (détection automatique), hors trous : pondérée par la
 * durée si la trace est horodatée, sinon par la distance.
 * @param {{lat:Int32Array, lon:Int32Array, t:Int32Array|null, cls:Uint8Array}} tr
 * @returns {number} 0..1
 */
export function vehicleShareOf(tr) {
  let veh = 0, tot = 0;
  for (let i = 0; i < tr.cls.length; i++) {
    const c = tr.cls[i];
    if (c === 2) continue;
    const w = tr.t ? Math.max(0, tr.t[i + 1] - tr.t[i]) : haversineM(tr.lat[i] / 1e6, tr.lon[i] / 1e6, tr.lat[i + 1] / 1e6, tr.lon[i + 1] / 1e6);
    tot += w; if (c === 1) veh += w;
  }
  return tot > 0 ? veh / tot : 0;
}

/** @param {number} s secondes */
function fmtDurHm(s) {
  if (!(s > 0)) return '';
  const m = Math.round(s / 60);
  if (m < 60) return `${Math.max(1, m)} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

/**
 * @typedef {Object} SortiesCtx
 * @property {any} cfg
 * @property {()=>any} getStore
 * @property {{explored:any, glimpse:any}} planes
 * @property {import('./busy.js').BusyApi} busy
 * @property {()=>{invalidate:()=>void}|null} getFog
 * @property {()=>Promise<void>} onChanged   après un recalcul réussi (état, zones, lieux)
 * @property {()=>string|null} blockReason    raison pour laquelle un recalcul est impossible maintenant (import en cours…), ou null
 * @property {()=>void} onOpen
 */

/**
 * @param {SortiesCtx} ctx
 * @returns {{open:()=>void, close:()=>void, reload:()=>Promise<void>}}
 */
export function setupSortiesUi(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = $('sorties-panel'), listEl = $('sorties-list'), msgEl = $('sorties-msg'), sumEl = $('sorties-summary');
  const sortEl = /** @type {HTMLSelectElement} */ ($('sorties-sort')), filterEl = /** @type {HTMLSelectElement} */ ($('sorties-filter'));
  const moreBtn = $('sorties-more');

  /** @type {{id:string, source:string, fileName:string, startTime:number|null, durationS:number, distanceM:number, modeAuto:string, modeOverride:string|null, share:number}[]} */
  let rows = [];
  let shown = PAGE;
  let working = false;

  /** @param {string} t @param {boolean} [err] */
  function say(t, err = false) { msgEl.textContent = t; msgEl.className = err ? 'err' : ''; msgEl.hidden = !t; }

  /** Relit toutes les sorties (avec traces, pour la part véhicule) puis réaffiche. */
  async function reload() {
    try {
      const st = ctx.getStore();
      if (!st) { rows = []; sumEl.textContent = 'Stockage local indisponible : aucune sortie à afficher.'; render(); return; }
      const l = await st.listSorties({ withTrack: true });
      if (!l.ok) { say('Lecture des sorties impossible : ' + l.error, true); return; }
      rows = l.data.map((/** @type {any} */ s) => ({
        id: s.id, source: s.source, fileName: s.fileName, startTime: s.startTime, durationS: s.durationS, distanceM: s.distanceM,
        modeAuto: s.modeAuto, modeOverride: s.modeOverride ?? null, share: vehicleShareOf(s.track),
      }));
      render();
    } catch (e) { console.error('sorties-ui | lecture impossible', e); say('Affichage impossible : ' + (e instanceof Error ? e.message : String(e)), true); }
  }

  /** @param {typeof rows[0]} r @returns {number} part véhicule effective (tient compte du mode forcé) */
  function effShare(r) { return r.modeOverride === 'vehicule' ? 1 : r.modeOverride === 'humain' ? 0 : r.share; }

  function render() {
    try {
      const f = filterEl.value;
      let items = rows.filter((r) => f === 'all' || (f === 'veh' ? (r.modeOverride ? r.modeOverride === 'vehicule' : r.modeAuto !== 'humain') : r.modeOverride !== null));
      const k = sortEl.value;
      const date = (/** @type {typeof rows[0]} */ r) => r.startTime ?? 0;
      items = items.slice().sort((a, b) => k === 'dateAsc' ? date(a) - date(b) : k === 'distDesc' ? b.distanceM - a.distanceM : k === 'vehDesc' ? effShare(b) - effShare(a) : date(b) - date(a));
      const totalKm = rows.reduce((s, r) => s + r.distanceM, 0);
      const forced = rows.filter((r) => r.modeOverride).length;
      sumEl.textContent = `${fmtInt(rows.length)} sortie${rows.length > 1 ? 's' : ''} · ${fmtKm(totalKm)} au total · ${forced} corrigée${forced > 1 ? 's' : ''} à la main`;
      const frag = document.createDocumentFragment();
      for (const r of items.slice(0, shown)) frag.appendChild(rowEl(r));
      listEl.replaceChildren(frag);
      moreBtn.hidden = items.length <= shown;
      if (items.length === 0) say(rows.length === 0 ? 'Aucune sortie enregistrée : importez des fichiers ou lancez une sortie en direct.' : 'Aucune sortie ne correspond à ce filtre.');
      else say('');
    } catch (e) { console.error('sorties-ui | affichage', e); say('Affichage impossible : ' + (e instanceof Error ? e.message : String(e)), true); }
  }

  /** @param {typeof rows[0]} r */
  function rowEl(r) {
    const li = document.createElement('li'); li.className = 'srow'; li.dataset.id = r.id;
    const top = document.createElement('div'); top.className = 'stop';
    const d = document.createElement('span');
    d.textContent = r.startTime ? new Date(r.startTime * 1000).toLocaleString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Date inconnue';
    const src = document.createElement('span'); src.className = 'src'; src.textContent = /** @type {any} */ (SRC)[r.source] ?? r.source;
    top.append(d, src);
    const sub = document.createElement('div'); sub.className = 'ssub';
    const eff = r.modeOverride ?? r.modeAuto;
    const parts = [fmtKm(r.distanceM)];
    const dur = fmtDurHm(r.durationS); if (dur) parts.push(dur);
    sub.textContent = parts.join(' · ') + ' · ';
    const b1 = document.createElement('span'); b1.className = 'badge' + (eff !== 'humain' ? ' veh' : ''); b1.textContent = /** @type {any} */ (MODE)[eff] ?? eff;
    sub.appendChild(b1);
    sub.appendChild(document.createTextNode(` détecté : ${/** @type {any} */ (MODE)[r.modeAuto] ?? r.modeAuto} (${fmtPct(r.share)} en véhicule)`));
    if (r.modeOverride) { const f = document.createElement('span'); f.className = 'badge forced'; f.textContent = 'corrigé à la main'; sub.append(' ', f); }
    const nm = document.createElement('div'); nm.className = 'ssub'; nm.textContent = r.fileName;
    const btns = document.createElement('div'); btns.className = 'sbtns';
    for (const [val, label] of /** @type {[string|null,string][]} */ ([[null, 'Auto'], ['humain', 'À pied / vélo'], ['vehicule', 'Véhicule']])) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'btn' + (r.modeOverride === val ? ' on' : '');
      b.textContent = label; b.dataset.mode = val ?? 'auto';
      b.setAttribute('aria-pressed', String(r.modeOverride === val));
      btns.appendChild(b);
    }
    li.append(top, sub, nm, btns);
    return li;
  }

  /**
   * Force le mode d'une sortie puis recalcule la découverte.
   * @param {string} id @param {'humain'|'vehicule'|null} mode
   */
  async function setOverride(id, mode) {
    try {
      if (working) return;
      const why = ctx.blockReason();
      if (why) { say(why, true); return; }
      const st = ctx.getStore();
      if (!st) { say('Stockage local indisponible.', true); return; }
      const g = await st.getSortie(id);
      if (!g.ok || !g.data) { say('Sortie introuvable : ' + (g.ok ? id : g.error), true); return; }
      if ((g.data.modeOverride ?? null) === mode) return;
      working = true;
      const updated = { ...g.data, modeOverride: mode };
      const label = mode === 'vehicule' ? 'véhicule' : mode === 'humain' ? 'à pied / vélo' : 'automatique';
      await runRecomputeFlow({
        busy: ctx.busy, store: st, planes: ctx.planes, cfg: ctx.cfg, changed: [updated],
        title: 'Recalcul de la découverte', text: `Mode « ${label} » pour cette sortie : reconstruction du brouillard à partir des traces conservées…`,
        onSuccess: async (r) => {
          const row = rows.find((x) => x.id === id); if (row) row.modeOverride = mode;
          const fog = ctx.getFog(); if (fog) fog.invalidate();
          await ctx.onChanged();
          render();
          const d = r.data;
          const sg = (/** @type {number} */ n) => (n > 0 ? '+' : n < 0 ? '−' : '±') + fmtInt(Math.abs(n));
          say(`Mode « ${label} » appliqué. Découverte recalculée (${d.total} sortie${d.total > 1 ? 's' : ''}, ${(d.ms / 1000).toFixed(1).replace('.', ',')} s) : explorée ${fmtInt(d.before.explored)} → ${fmtInt(d.after.explored)} cellules (${sg(d.after.explored - d.before.explored)}), aperçu ${fmtInt(d.before.glimpse)} → ${fmtInt(d.after.glimpse)} (${sg(d.after.glimpse - d.before.glimpse)}).` + (d.errors.length ? ` ${d.errors.length} sortie(s) n'ont pas pu être recalculées.` : ''));
        },
      });
    } catch (e) {
      console.error('sorties-ui | correction du mode impossible', e);
      say('Correction impossible : ' + (e instanceof Error ? e.message : String(e)), true);
    } finally { working = false; }
  }

  function open() {
    try { ctx.onOpen(); } catch (e) { console.error('sorties-ui | onOpen', e); }
    panel.hidden = false; shown = PAGE;
    say('Chargement…');
    void reload();
  }
  function close() { panel.hidden = true; }

  $('btn-sorties').addEventListener('click', () => { if (panel.hidden) open(); else close(); });
  $('sorties-close').addEventListener('click', close);
  sortEl.addEventListener('change', () => { shown = PAGE; render(); });
  filterEl.addEventListener('change', () => { shown = PAGE; render(); });
  moreBtn.addEventListener('click', () => { shown += PAGE; render(); });
  listEl.addEventListener('click', (ev) => {
    const t = /** @type {HTMLElement} */ (ev.target);
    const btn = t && t.closest ? /** @type {HTMLElement|null} */ (t.closest('button[data-mode]')) : null;
    const li = t && t.closest ? /** @type {HTMLElement|null} */ (t.closest('li.srow')) : null;
    if (!btn || !li || !li.dataset.id) return;
    const m = btn.dataset.mode;
    void setOverride(li.dataset.id, m === 'humain' ? 'humain' : m === 'vehicule' ? 'vehicule' : null);
  });

  return { open, close, reload };
}
