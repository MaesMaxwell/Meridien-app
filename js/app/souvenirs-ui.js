// @ts-check
/**
 * souvenirs-ui.js — écran « Souvenirs » (onglet Sorties, bascule « Sorties | Souvenirs ») : import de photos avec revue,
 * ajout d'un lieu à la main (épingle sur la carte ou latitude / longitude), Carnet (année > mois > jour) avec suppressions, zones
 * d'exclusion mémorisées, réglages d'affichage (Profil > Données). docs/SPEC_SOUVENIRS.md, étapes S9 à S14.
 *
 * Règles :
 *  - cet écran n'appelle QUE `souvenir-service.js` (via ce module) et lit l'état par `souvenir-state.js` ; jamais le Store,
 *    jamais un Worker directement ; aucun accès réseau ;
 *  - RIEN n'est enregistré avant la confirmation de la revue ; annuler, fermer l'écran ou recharger ne laisse aucune trace ;
 *  - les groupes denses (domicile, travail…) sont seulement PROPOSÉS : cases décochées par défaut ;
 *  - un souvenir n'apporte ni XP, ni lieu, ni maîtrise : ce module n'importe aucun module de progression ;
 *  - tout texte affiché passe par textContent ; aucune exception ne sort : erreurs loguées, message affiché.
 */
import { splitPhotos } from './photo-check-ui.js';
import {
  startPhotoRead, prepareImport, commitImport, declareSouvenir, deleteSouvenirs, listExclusionZones, removeExclusionZone, timelineOf,
} from './souvenir-service.js';
import { fmtInt, fmtPct, MONTHS_FR, gainText, scopeOfText } from './format.js';
import { showToast } from './toast.js';

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
/** Crée un élément avec classe et texte (textContent : jamais d'HTML interprété). */
function el(/** @type {string} */ tag, /** @type {string} */ cls = '', /** @type {string} */ text = '') {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many) => (n > 1 ? many : one);
const msgOf = (/** @type {unknown} */ e) => (e instanceof Error ? e.message : String(e));

/** Texte « 2019 » ou « 2019-2024 » pour une plage de dates Unix (null si aucune date). @param {number|null} a @param {number|null} b */
function yearsText(a, b) {
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) return 'sans date';
  const ya = new Date(a * 1000).getUTCFullYear(), yb = new Date(b * 1000).getUTCFullYear();
  return ya === yb ? String(ya) : `${ya}-${yb}`;
}
/** « 14 nov. 2023 » à partir de 'AAAA-MM-JJ'. @param {string} key */
function dayLabel(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  return m ? `${Number(m[3])} ${MONTHS_FR[Number(m[2]) - 1]} ${m[1]}` : 'Sans date';
}
/**
 * Texte « 14 photos · 1 déclaré · hors carte » d'un groupe de points.
 * Lot 3 : avec `asTraces` (photos comptées comme des traces) : « 14 photos (comptées) · 1 lieu ajouté à la main ».
 * @param {{photos:number, declared:number, outside:number}} d @param {boolean} [asTraces]
 */
export function countsText(d, asTraces = false) {
  const parts = [];
  if (d.photos > 0) parts.push(`${fmtInt(d.photos)} photo${plural(d.photos, '', 's')}${asTraces ? ' (comptée' + plural(d.photos, '', 's') + ')' : ''}`);
  if (d.declared > 0) parts.push(asTraces ? `${fmtInt(d.declared)} lieu${plural(d.declared, '', 'x')} ajouté${plural(d.declared, '', 's')} à la main` : `${fmtInt(d.declared)} déclaré${plural(d.declared, '', 's')}`);
  const total = d.photos + d.declared;
  if (d.outside > 0) parts.push(d.outside === total ? 'hors carte' : `${fmtInt(d.outside)} hors carte`);
  return parts.join(' · ');
}
/** Nombre décimal saisi avec virgule ou point ; NaN si invalide. @param {string} s */
export function parseDeg(s) {
  const t = String(s ?? '').trim().replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}
/** 'AAAA-MM-JJ' (champ date) -> midi UTC en secondes Unix (reste le même jour civil à Paris) ; null si vide ou invalide. @param {string} v */
export function dateInputToUnix(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || '');
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d, 12);
  if (!Number.isFinite(ms)) return null;
  // Date.UTC « corrige » les dates impossibles (30 février -> 1er mars) : on reconstruit et on exige année, mois, jour inchangés.
  const chk = new Date(ms);
  if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) return null;
  return ms / 1000;
}

/**
 * @typedef {Object} SouvenirsUiCtx
 * @property {any} cfg
 * @property {ReturnType<import('./souvenir-state.js').createSouvenirState>} state
 * @property {()=>any} getStore
 * @property {()=>any} getMap
 * @property {()=>any} [getModel]                  ZonesModel (ou null) : sert au libellé « de tes régions installées » (voir format.js scopeOfText)
 * @property {boolean} demo                       mode démo : l'enregistrement est désactivé
 * @property {()=>void} openSorties               ouvre le panneau Sorties (ferme les autres)
 * @property {()=>void} closeAll                  ferme tous les panneaux (carte visible)
 * @property {()=>void} [onOpen]
 * @property {(o:{basePhotos:any[], addPhotos:any[]})=>Promise<any>} [estimateGain]  Lot 3 : rejeu à blanc du gain des photos (revue d'import)
 * @property {()=>Promise<void>} [afterPhotosChanged]   Lot 3 : remet les plans en phase après un import / une suppression de photos
 * @property {(on:boolean)=>Promise<{ok:boolean,error:string|null}>} [setPhotosAsTraces]  Lot 3 : interrupteur Profil › Données
 * @property {()=>Promise<void>} [remindPhotos]         Lot 3 : rappel « Plus tard » à l'ouverture de l'écran Souvenirs
 */

/**
 * @param {SouvenirsUiCtx} ctx
 */
export function setupSouvenirsUi(ctx) {
  const state = ctx.state;
  const panel = $('sorties-panel'), sortiesView = $('sorties-view'), souvView = $('souvenirs-view');
  const segS = $('seg-sorties'), segV = $('seg-souvenirs');
  const homeEl = $('souv-home'), reviewEl = $('souv-review'), addForm = /** @type {HTMLFormElement} */ ($('souv-add'));
  const summaryEl = $('souv-summary'), msgEl = $('souv-msg'), carnetEl = $('souv-carnet');
  const progressBox = $('souv-progress'), bar = /** @type {HTMLProgressElement} */ ($('souv-bar')), lineEl = $('souv-line'), cancelBtn = /** @type {HTMLButtonElement} */ ($('souv-cancel'));
  const fileInput = /** @type {HTMLInputElement} */ ($('souv-input')), dirInput = /** @type {HTMLInputElement} */ ($('souv-dir-input'));
  const pickers = [$('souv-pick'), $('souv-pick-dir'), $('souv-add-btn')];

  /** @type {'sorties'|'souvenirs'} */ let view = 'sorties';
  /** @type {'home'|'review'|'add'} */ let sub = 'home';
  let running = false, committing = false;
  /** @type {ReturnType<typeof startPhotoRead>|null} */ let reading = null;
  /** @type {import('../core/souvenir-import.js').ImportReview|null} */ let review = null;
  /** Choix de la revue par groupe : exclure / mémoriser (décochés par défaut, jamais d'exclusion automatique). @type {Map<string,{exclude:boolean, remember:boolean}>} */
  const picks = new Map();

  // Le choix d'un dossier n'a de sens que sur ordinateur (pointeur précis) ; masqué sur téléphone, comme « Vérifier mes photos ».
  const fine = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (!fine || !('webkitdirectory' in dirInput)) $('souv-pick-dir').hidden = true;

  /** @param {string} t @param {boolean} [err] */
  function say(t, err = false) { msgEl.textContent = t; msgEl.className = err ? 'err' : 'note'; msgEl.hidden = !t; }
  /** @param {boolean} on */
  function setBusy(on) {
    for (const p of pickers) { p.classList.toggle('disabled', on); if (p instanceof HTMLButtonElement) p.disabled = on; }
    fileInput.disabled = on; dirInput.disabled = on;
  }
  /** @returns {number} secondes Unix */
  const nowS = () => Math.floor(Date.now() / 1000);

  // ------------------------------------------------------------------ bascule et sous-écrans
  /** @param {'home'|'review'|'add'} s */
  function setSub(s) {
    sub = s;
    homeEl.hidden = s !== 'home'; reviewEl.hidden = s !== 'review'; addForm.hidden = s !== 'add';
    try { panel.scrollTop = 0; } catch (e) { console.debug('souvenirs-ui | remise en haut du panneau impossible | ' + (e instanceof Error ? e.message : String(e))); }
  }
  /** @param {'sorties'|'souvenirs'} v */
  function setView(v) {
    view = v;
    sortiesView.hidden = v !== 'sorties'; souvView.hidden = v !== 'souvenirs';
    segS.classList.toggle('on', v === 'sorties'); segV.classList.toggle('on', v === 'souvenirs');
    segS.setAttribute('aria-pressed', String(v === 'sorties')); segV.setAttribute('aria-pressed', String(v === 'souvenirs'));
    if (v === 'souvenirs') refresh();
  }

  // ------------------------------------------------------------------ accueil : synthèse + Carnet
  /** Synthèse en tête de l'écran : « 1 240 points · 18 communes · +0,4 % de l'IDF · 3 120 hors carte ». */
  function renderSummary() {
    const s = state.summary();
    const store = ctx.getStore();
    if (!store) { summaryEl.textContent = ctx.demo ? 'Mode démo : les souvenirs sont désactivés.' : 'Stockage local indisponible : les souvenirs ne peuvent pas être enregistrés.'; return; }
    if (!state.isLoaded()) { summaryEl.textContent = 'Chargement des souvenirs…'; return; }
    const asT = state.prefs().photosAsTraces === true;
    if (!s || s.points === 0) { summaryEl.textContent = asT ? 'Aucun souvenir pour l\'instant. Les photos comptent comme des traces (cases dévoilées, XP, lieux) ; les lieux ajoutés à la main restent en sépia, sans effet.' : 'Aucun souvenir pour l\'instant. Ils éclaircissent la carte d\'un lavis sépia et comptent à part : jamais dans l\'exploré, l\'XP ni la maîtrise.'; return; }
    if (asT) {
      // Photos comptées comme des traces : les % et communes « en souvenir » ne portent plus que les lieux ajoutés à la main.
      const pins = state.points().filter((p) => p.prov !== 'photo').length, ph = s.points - pins;
      const b = [];
      if (ph > 0) b.push(`${fmtInt(ph)} photo${plural(ph, '', 's')} (comptée${plural(ph, '', 's')} comme des traces)`);
      if (pins > 0) b.push(`${fmtInt(pins)} lieu${plural(pins, '', 'x')} ajouté${plural(pins, '', 's')} à la main (sans effet)`, `${fmtInt(s.communes)} commune${plural(s.communes, '', 's')} en souvenir`, `+${fmtPct(s.pctTotal)} ${scopeOfText(ctx.getModel ? ctx.getModel() : null)}`);
      if (s.outside > 0) b.push(`${fmtInt(s.outside)} hors carte`);
      summaryEl.textContent = 'Souvenirs : ' + b.join(' · ');
      return;
    }
    const bits = [`${fmtInt(s.points)} point${plural(s.points, '', 's')}`, `${fmtInt(s.communes)} commune${plural(s.communes, '', 's')} en souvenir`, `+${fmtPct(s.pctTotal)} ${scopeOfText(ctx.getModel ? ctx.getModel() : null)}`];
    if (s.outside > 0) bits.push(`${fmtInt(s.outside)} hors carte`);
    summaryEl.textContent = 'Souvenirs : ' + bits.join(' · ');
  }

  /** Remet l'accueil à jour (synthèse, Carnet, zones mémorisées) si l'écran est visible. */
  function refresh() {
    try {
      if (panel.hidden || view !== 'souvenirs') return;
      renderSummary();
      if (sub === 'home') { renderCarnet(); void renderExclusions(); }
    } catch (e) { console.error('souvenirs-ui | rafraîchissement', e); say('Affichage impossible : ' + msgOf(e), true); }
  }

  /**
   * Confirmation en ligne (jamais d'effacement sur un seul toucher).
   * @param {HTMLElement} host élément (li) où poser la confirmation
   * @param {string} question @param {()=>Promise<void>} action
   */
  function askConfirm(host, question, action) {
    const old = host.querySelector('.souv-confirm');
    if (old) { old.remove(); return; }
    const box = el('div', 'souv-confirm');
    box.setAttribute('role', 'alertdialog');
    box.appendChild(el('p', '', question));
    const row = el('div', 'btn-row');
    const ok = /** @type {HTMLButtonElement} */ (el('button', 'btn danger', 'Supprimer')); ok.type = 'button';
    const no = /** @type {HTMLButtonElement} */ (el('button', 'btn', 'Annuler')); no.type = 'button';
    ok.addEventListener('click', async () => { ok.disabled = true; no.disabled = true; try { await action(); } catch (e) { console.error('souvenirs-ui | suppression', e); say('Suppression impossible : ' + msgOf(e), true); } });
    no.addEventListener('click', () => box.remove());
    row.append(ok, no); box.appendChild(row); host.appendChild(box);
    ok.focus();
  }

  /**
   * Supprime des souvenirs puis recharge tout (plan recalculé depuis les points restants).
   * @param {{all?:true, ids?:string[], batch?:string}} filter @param {string} done
   */
  async function doDelete(filter, done) {
    const r = await deleteSouvenirs(ctx.getStore(), filter);
    if (!r.ok) { say(r.error, true); console.error('souvenirs-ui | suppression refusée | %s', r.error); return; }
    await state.reload();
    // Lot 3 : si des photos comptent comme des traces, supprimer des photos change l'exploré : plans recalculés (écran d'attente).
    try { if (ctx.afterPhotosChanged) await ctx.afterPhotosChanged(); } catch (e) { console.error('souvenirs-ui | remise en phase des photos', e); }
    say(`${done} (${fmtInt(r.data.deleted)} point${plural(r.data.deleted, '', 's')} supprimé${plural(r.data.deleted, '', 's')}).`);
    showToast(`${fmtInt(r.data.deleted)} souvenir${plural(r.data.deleted, '', 's')} supprimé${plural(r.data.deleted, '', 's')}`, { kind: 'info' });
  }

  /** @param {number} lat @param {number} lon degrés */
  function flyTo(lat, lon) {
    try { const m = ctx.getMap(); ctx.closeAll(); if (m) m.flyTo({ center: [lon, lat], zoom: Math.max(m.getZoom(), 13), duration: 600 }); } catch (e) { console.error('souvenirs-ui | recadrage', e); }
  }

  /** Phrase ajoutée aux confirmations de suppression quand des photos comptées comme des traces vont disparaître (recalcul complet). @param {number} nPhotos */
  function recomputeNote(nPhotos) {
    return nPhotos > 0 && state.prefs().photosAsTraces === true ? ' Vos photos étant comptées comme des traces, le brouillard sera recalculé en entier (quelques secondes).' : '';
  }

  /** Ligne d'un jour du Carnet. @param {import('../core/souvenir-timeline.js').DayGroup} d @param {string} label */
  function dayRow(d, label) {
    const li = el('li');
    const what = el('div', 'what');
    what.append(el('strong', '', label), el('div', '', countsText(d, state.prefs().photosAsTraces === true)));
    li.appendChild(what);
    if (d.center) {
      const c = d.center;
      const b = /** @type {HTMLButtonElement} */ (el('button', 'btn', 'Voir')); b.type = 'button'; b.setAttribute('aria-label', `Voir ${label} sur la carte`);
      b.addEventListener('click', () => flyTo(c.lat, c.lon)); li.appendChild(b);
    }
    const del = /** @type {HTMLButtonElement} */ (el('button', 'btn', 'Supprimer')); del.type = 'button'; del.setAttribute('aria-label', `Supprimer les souvenirs de ${label}`);
    const n = d.photos + d.declared;
    del.addEventListener('click', () => askConfirm(li, `Supprimer les ${fmtInt(n)} souvenir${plural(n, '', 's')} de ce jour ? Cela ne touche ni vos photos ni vos sorties.${recomputeNote(d.photos)}`, () => doDelete({ ids: d.ids }, 'Jour supprimé')));
    li.appendChild(del);
    // Détail point par point (supprimer UN point) : seulement pour les petits jours, construit à la demande.
    if (n <= 40) {
      const det = /** @type {HTMLDetailsElement} */ (el('details', 'opts')); det.style.flex = '1 1 100%';
      det.appendChild(el('summary', '', 'Détail des points'));
      det.addEventListener('toggle', () => {
        if (!det.open || det.dataset.done) return;
        det.dataset.done = '1';
        const byId = new Map(state.points().map((p) => [p.id, p]));
        const ul = el('ul', 'souv-list');
        for (const id of d.ids) {
          const p = byId.get(id); if (!p) continue;
          const pl = el('li');
          const when = p.t !== null ? new Date(p.t * 1000).toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }) : 'heure inconnue';
          pl.appendChild(el('span', 'what', `${p.prov === 'photo' ? 'Photo' : 'Déclaré'} · ${when}${p.r ? ' · rayon ' + p.r + ' m' : ''}`));
          const pd = /** @type {HTMLButtonElement} */ (el('button', 'btn', 'Supprimer ce point')); pd.type = 'button';
          pd.addEventListener('click', () => askConfirm(pl, 'Supprimer ce point ?', () => doDelete({ ids: [p.id] }, 'Point supprimé')));
          pl.appendChild(pd); ul.appendChild(pl);
        }
        det.appendChild(ul);
      });
      li.appendChild(det);
    }
    return li;
  }

  /** Carnet : frise année > mois > jour (construite à la demande à l'ouverture de chaque niveau), lots d'import, tout supprimer. */
  function renderCarnet() {
    carnetEl.replaceChildren();
    const pts = state.points();
    if (pts.length === 0) { carnetEl.appendChild(el('p', 'empty', 'Le Carnet est vide. Ajoutez des photos ou un lieu pour voir apparaître vos voyages ici.')); return; }
    const t = timelineOf(pts, state.locate());
    if (!t.ok) { carnetEl.appendChild(el('p', 'err', 'Carnet indisponible : ' + t.error)); console.error('souvenirs-ui | frise impossible | %s', t.error); return; }
    const tl = /** @type {import('../core/souvenir-timeline.js').Timeline} */ (t.data);
    tl.years.forEach((y, yi) => {
      const dy = /** @type {HTMLDetailsElement} */ (el('details', 'souv-y')); dy.open = yi === 0 && tl.years.length <= 3;
      dy.appendChild(el('summary', '', `${y.year} · ${fmtInt(y.count)} souvenir${plural(y.count, '', 's')}`));
      for (const m of y.months) {
        const dm = /** @type {HTMLDetailsElement} */ (el('details', 'souv-m'));
        dm.appendChild(el('summary', '', `${MONTHS_FR[Number(m.key.slice(5)) - 1]} ${y.year} · ${fmtInt(m.count)}`));
        const fill = () => {
          if (dm.dataset.done) return; dm.dataset.done = '1';
          const ul = el('ul', 'souv-list');
          for (const d of m.days) ul.appendChild(dayRow(d, dayLabel(d.key)));
          dm.appendChild(ul);
        };
        dm.addEventListener('toggle', () => { if (dm.open) fill(); });
        if (yi === 0 && y.months.length === 1) dm.open = true;
        dy.appendChild(dm);
      }
      carnetEl.appendChild(dy);
    });
    if (tl.undated) { const ul = el('ul', 'souv-list'); ul.appendChild(dayRow(tl.undated, 'Sans date')); carnetEl.appendChild(ul); }
    // Lots d'import (suppression d'un import entier, en cas d'erreur de dossier).
    if (tl.batches.length > 0) {
      const det = el('details', 'opts'); det.appendChild(el('summary', '', `Imports (${tl.batches.length})`));
      const ul = el('ul', 'souv-list');
      for (const b of tl.batches.slice(0, 200)) {
        const li = el('li');
        const dt = new Date(b.addedAt * 1000).toLocaleString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        li.appendChild(el('span', 'what', `Ajouté le ${dt} · ${countsText({ photos: b.photos, declared: b.declared, outside: 0 }, state.prefs().photosAsTraces === true)}`));
        const del = /** @type {HTMLButtonElement} */ (el('button', 'btn', 'Supprimer ce lot')); del.type = 'button';
        del.addEventListener('click', () => askConfirm(li, `Supprimer les ${fmtInt(b.count)} souvenirs de cet import ?${recomputeNote(b.photos)}`, () => doDelete({ batch: b.batch }, 'Import supprimé')));
        li.appendChild(del); ul.appendChild(li);
      }
      det.appendChild(ul); carnetEl.appendChild(det);
    }
    const all = el('div', 'btn-row');
    const ab = /** @type {HTMLButtonElement} */ (el('button', 'btn danger', 'Supprimer tous mes souvenirs…')); ab.type = 'button';
    const holder = el('div'); holder.style.flex = '1 1 100%';
    ab.addEventListener('click', () => askConfirm(holder, state.prefs().photosAsTraces === true && pts.some((p) => p.prov === 'photo') ? `Supprimer les ${fmtInt(pts.length)} souvenirs ? Vos photos étant comptées comme des traces, le brouillard sera recalculé en entier : les cases dévoilées par vos photos seront reperdues.` : `Supprimer les ${fmtInt(pts.length)} souvenirs ? Vos sorties et votre exploration ne sont pas touchées.`, () => doDelete({ all: true }, 'Tous les souvenirs ont été supprimés')));
    all.append(ab, holder); carnetEl.appendChild(all);
  }

  /** Zones d'exclusion mémorisées (domicile, travail) : liste et oubli d'une zone. */
  async function renderExclusions() {
    try {
      const box = $('souv-excl-box'), ul = $('souv-excl');
      const r = await listExclusionZones(ctx.getStore());
      if (!r.ok) { console.error('souvenirs-ui | zones mémorisées illisibles | %s', r.error); box.hidden = true; return; }
      box.hidden = r.data.length === 0;
      ul.replaceChildren();
      r.data.forEach((/** @type {any} */ z, /** @type {number} */ i) => {
        const li = el('li');
        li.appendChild(el('span', 'what', `Zone n° ${i + 1} · rayon ${z.r} m · ${z.lat / 1e6 > 0 ? 'lat. ' : 'lat. '}${(z.lat / 1e6).toFixed(2).replace('.', ',')}, lon. ${(z.lon / 1e6).toFixed(2).replace('.', ',')}`));
        const b = /** @type {HTMLButtonElement} */ (el('button', 'btn', 'Oublier cette zone')); b.type = 'button';
        b.addEventListener('click', () => askConfirm(li, 'Oublier cette zone ? Les prochains imports ne l\'ignoreront plus.', async () => {
          const d = await removeExclusionZone(ctx.getStore(), z.id);
          if (!d.ok) { say(d.error, true); return; }
          say('Zone oubliée.'); void renderExclusions();
        }));
        li.appendChild(b); ul.appendChild(li);
      });
    } catch (e) { console.error('souvenirs-ui | zones mémorisées', e); }
  }

  // ------------------------------------------------------------------ import de photos
  /**
   * Lit des photos (Worker, par lots, annulable) puis affiche la revue. N'ÉCRIT RIEN. Appelable aussi par les essais.
   * @param {ArrayLike<any>} list
   * @returns {Promise<void>}
   */
  async function importFiles(list) {
    try {
      if (running || committing) return;
      const store = ctx.getStore();
      if (!store || ctx.demo) { say(ctx.demo ? 'Mode démo : les souvenirs ne sont pas enregistrés.' : 'Stockage local indisponible : import impossible.', true); return; }
      const { files, ignored } = splitPhotos(list);
      if (files.length === 0) { say(ignored > 0 ? 'Aucune image dans la sélection : rien à lire.' : 'Aucune photo choisie.', ignored > 0); return; }
      say(''); setSub('home');
      running = true; setBusy(true);
      progressBox.hidden = false; cancelBtn.disabled = false; bar.value = 0; lineEl.textContent = 'Préparation…';
      const t0 = performance.now();
      reading = startPhotoRead(files, {
        cfg: ctx.cfg,
        onProgress: (p) => {
          bar.value = p.total > 0 ? (p.processed / p.total) * 100 : 0;
          lineEl.textContent = `Photo ${fmtInt(Math.min(p.processed + 1, p.total))} sur ${fmtInt(p.total)} · ${fmtInt(p.withLocation)} avec position · ${fmtInt(p.withoutLocation)} sans`;
        },
      });
      const r = await reading.result;
      reading = null;
      progressBox.hidden = true;
      if (!r.ok) { say('Lecture interrompue : ' + r.error, true); console.error('souvenirs-ui | lecture | %s', r.error); return; }
      if (r.data.cancelled) { say(`Lecture annulée après ${fmtInt(r.data.counts.processed)} photo${plural(r.data.counts.processed, '', 's')}. Rien n'a été enregistré.`); return; }
      const rv = await prepareImport(store, r.data, { cfg: ctx.cfg, nowS: nowS(), locate: state.locate() });
      if (!rv.ok) { say('Préparation de la revue impossible : ' + rv.error, true); console.error('souvenirs-ui | revue | %s', rv.error); return; }
      review = rv.data; picks.clear();
      for (const c of review.clusters) picks.set(c.id, { exclude: false, remember: false }); // jamais cochés d'office
      lastReadMs = performance.now() - t0; lastIgnored = ignored; lastReadError = r.data.stats && r.data.stats.firstError ? String(r.data.stats.firstError) : '';
      renderReview();
      setSub('review');
    } catch (e) {
      console.error('souvenirs-ui | import interrompu', e);
      progressBox.hidden = true; say('Import interrompu : ' + msgOf(e), true);
    } finally { running = false; reading = null; setBusy(false); }
  }
  let lastReadMs = 0, lastIgnored = 0, lastReadError = '';

  /** Nombre de points qui seraient jetés d'après les cases cochées. */
  function droppedCount() {
    if (!review) return 0;
    let n = 0;
    for (const c of review.clusters) if (picks.get(c.id)?.exclude) n += c.indices.length;
    return n;
  }

  /** Revue avant enregistrement : comptes, groupes denses PROPOSÉS (cases décochées), hors carte, confirmer / annuler. */
  function renderReview() {
    reviewEl.replaceChildren();
    const rv = review; if (!rv) return;
    reviewEl.appendChild(el('h3', '', 'Vérifier avant d\'enregistrer'));
    reviewEl.appendChild(el('p', 'note', 'Rien n\'est enregistré pour l\'instant. Méridien ne gardera que la position et la date de chaque photo : jamais l\'image, ni son nom.'));
    const dl = el('dl', 'counts');
    /** @param {string} k @param {string} v */
    const row = (k, v) => { dl.append(el('dt', '', k), el('dd', '', v)); };
    row('Photos lues', fmtInt(rv.counts.files));
    row('Avec position', fmtInt(rv.counts.withPosition));
    row('Sans position (ignorées)', fmtInt(rv.counts.withoutPosition));
    if (rv.counts.errors > 0) row('Illisibles', fmtInt(rv.counts.errors) + (lastReadError ? ` (cause : ${lastReadError})` : ''));
    if (lastIgnored > 0) row('Fichiers ignorés (pas des images)', fmtInt(lastIgnored));
    const dup = rv.inBatch + rv.alreadyStored;
    if (dup > 0) row('Doublons (même lieu et même seconde)', fmtInt(dup));
    if (rv.excludedByZones > 0) row('Dans une zone mémorisée (ignorées)', fmtInt(rv.excludedByZones));
    const total = el('dd', '', ''); total.id = 'souv-rev-total';
    dl.append(el('dt', '', 'Nouveaux souvenirs à enregistrer'), total);
    reviewEl.appendChild(dl);
    if (rv.placement && rv.placement.outside > 0) {
      reviewEl.appendChild(el('p', 'note', `${fmtInt(rv.placement.outside)} point${plural(rv.placement.outside, '', 's')} ${plural(rv.placement.outside, 'est', 'sont')} hors de la carte installée : ${plural(rv.placement.outside, 'il est conservé', 'ils sont conservés')} et ${plural(rv.placement.outside, 'sera affiché', 'seront affichés')} quand la carte du monde sera installée.`));
    }
    if (rv.clusters.length > 0) {
      reviewEl.appendChild(el('h3', '', 'Groupes très denses'));
      reviewEl.appendChild(el('p', '', 'Beaucoup de photos au même endroit : souvent le domicile ou le travail. Cochez un groupe pour l\'ignorer. Rien n\'est exclu sans votre accord.'));
      rv.clusters.forEach((c, i) => {
        const g = el('div', 'souv-group');
        const l1 = el('label', 'check'); const cb = /** @type {HTMLInputElement} */ (el('input')); cb.type = 'checkbox'; cb.checked = false; cb.dataset.cluster = c.id;
        // c.lat / c.lon sont en micro-degrés entiers.
        const where = c.inMap ? `autour de ${(c.lat / 1e6).toFixed(3).replace('.', ',')}, ${(c.lon / 1e6).toFixed(3).replace('.', ',')}` : 'hors carte';
        l1.append(cb, document.createTextNode(` Ignorer le groupe n° ${i + 1} : ${fmtInt(c.count)} photos, ${where}, ${yearsText(c.tMin, c.tMax)}`));
        g.appendChild(l1);
        const l2 = el('label', 'check'); l2.style.marginLeft = '30px';
        const cb2 = /** @type {HTMLInputElement} */ (el('input')); cb2.type = 'checkbox'; cb2.disabled = true; cb2.dataset.remember = c.id;
        l2.append(cb2, document.createTextNode(' Se souvenir de cette zone pour les prochains imports'));
        g.appendChild(l2);
        g.appendChild(el('p', 'sub', 'La zone mémorisée reste sur cet appareil, n\'est jamais exportée, et peut être oubliée dans le Carnet.'));
        cb.addEventListener('change', () => {
          const p = /** @type {{exclude:boolean, remember:boolean}} */ (picks.get(c.id));
          p.exclude = cb.checked; cb2.disabled = !cb.checked; if (!cb.checked) { cb2.checked = false; p.remember = false; }
          updateReviewTotals(); void refreshGain();
        });
        cb2.addEventListener('change', () => { /** @type {{exclude:boolean, remember:boolean}} */ (picks.get(c.id)).remember = cb2.checked; });
        reviewEl.appendChild(g);
      });
    }
    // Lot 3 : effet estimé sur la progression AVANT d'enregistrer (rejeu à blanc, aucune écriture) ; réglage coupé : simple note.
    const gain = el('p', 'note', ''); gain.id = 'souv-rev-gain'; gain.hidden = true; reviewEl.appendChild(gain);
    void refreshGain();
    const act = el('div', 'btn-row');
    const ok = /** @type {HTMLButtonElement} */ (el('button', 'btn primary', 'Enregistrer')); ok.type = 'button'; ok.id = 'souv-rev-ok';
    const no = /** @type {HTMLButtonElement} */ (el('button', 'btn', 'Annuler')); no.type = 'button'; no.id = 'souv-rev-cancel';
    ok.addEventListener('click', () => void confirmReview());
    no.addEventListener('click', () => { review = null; reviewEl.replaceChildren(); setSub('home'); say('Import annulé : rien n\'a été enregistré.'); });
    act.append(ok, no); reviewEl.appendChild(act);
    const prog = el('div'); prog.id = 'souv-rev-prog'; prog.hidden = true;
    const pb = /** @type {HTMLProgressElement} */ (el('progress')); pb.max = 100; pb.value = 0; pb.id = 'souv-rev-bar'; pb.setAttribute('aria-label', 'Avancement de l\'enregistrement');
    prog.append(pb, el('div', '', '')); reviewEl.appendChild(prog);
    if (lastReadMs > 0) reviewEl.appendChild(el('p', 'note', `Lecture : ${(lastReadMs / 1000).toFixed(1).replace('.', ',')} s.`));
    updateReviewTotals();
  }

  /** Jeton : seule la dernière estimation demandée est affichée (les cases cochées changent pendant le calcul). */
  let gainToken = 0;
  /**
   * Affiche l'effet estimé de l'import sur l'exploration (cases dévoilées, XP, niveau avant / après, lieux, communes) d'après les points qui
   * seraient enregistrés (groupes cochés exclus). Aucun plafond d'XP : on informe, le joueur garde le bouton Annuler. Ne lève jamais.
   */
  async function refreshGain() {
    const my = ++gainToken;
    try {
      const rv = review; const box = document.getElementById('souv-rev-gain');
      if (!rv || !box) return;
      const p = state.prefs();
      if (rv.fresh.length === 0) { box.hidden = true; return; }
      if (p.photosAsTraces !== true) {
        box.hidden = false;
        box.textContent = 'Réglage actuel : les photos ne comptent pas comme des traces (Profil › Données). Elles resteront un souvenir sépia, sans effet sur l\'XP ni l\'exploré.';
        return;
      }
      if (!ctx.estimateGain) { box.hidden = true; return; }
      box.hidden = false; box.textContent = 'Calcul de l\'effet sur ta progression…';
      const drop = new Set(); for (const c of rv.clusters) if (picks.get(c.id)?.exclude) for (const i of c.indices) drop.add(i);
      const add = rv.fresh.filter((_, i) => !drop.has(i)).filter((q) => q.prov === 'photo');
      const base = state.points().filter((q) => q.prov === 'photo');
      if (add.length === 0) { box.hidden = true; return; }
      const r = await ctx.estimateGain({ basePhotos: base, addPhotos: add });
      if (my !== gainToken || !review) return; // une estimation plus récente a pris la suite, ou la revue est fermée
      if (!r.ok) { console.error('souvenirs-ui | estimation impossible | %s', r.error); box.textContent = 'Effet sur la progression non calculable (' + r.error + '). Vous pouvez quand même enregistrer ou annuler.'; return; }
      box.textContent = 'Effet estimé de cet import : ' + gainText(r.data.gain) + '. Rien n\'est enregistré tant que vous n\'avez pas confirmé.';
    } catch (e) {
      console.error('souvenirs-ui | estimation du gain', e);
      try { const b = document.getElementById('souv-rev-gain'); if (b) { b.hidden = false; b.textContent = 'Effet sur la progression non calculable.'; } } catch (e2) { console.error('souvenirs-ui | affichage de l\'erreur d\'estimation', e2); }
    }
  }

  /** Met à jour le total à enregistrer et le libellé du bouton. */
  function updateReviewTotals() {
    if (!review) return;
    const n = review.fresh.length - droppedCount();
    const t = document.getElementById('souv-rev-total'); if (t) t.textContent = fmtInt(n);
    const ok = /** @type {HTMLButtonElement|null} */ (document.getElementById('souv-rev-ok'));
    if (ok) { ok.textContent = n > 0 ? `Enregistrer ${fmtInt(n)} souvenir${plural(n, '', 's')}` : 'Rien à enregistrer'; ok.disabled = n === 0 && droppedCount() === 0; }
  }

  /** Confirmation : écrit par tranches (service), puis recharge. */
  async function confirmReview() {
    try {
      if (!review || committing) return;
      committing = true;
      const rv = review;
      const ok = /** @type {HTMLButtonElement} */ ($('souv-rev-ok')), no = /** @type {HTMLButtonElement} */ ($('souv-rev-cancel'));
      ok.disabled = true; no.disabled = true;
      const prog = $('souv-rev-prog'); prog.hidden = false;
      const pb = /** @type {HTMLProgressElement} */ ($('souv-rev-bar')), pl = /** @type {HTMLElement} */ (prog.lastElementChild);
      const exclude = [], remember = [];
      for (const c of rv.clusters) { const p = picks.get(c.id); if (p && p.exclude) { exclude.push(c.id); if (p.remember) remember.push(c.id); } }
      const r = await commitImport(ctx.getStore(), rv, { exclude, remember }, {
        nowS: nowS(),
        onProgress: (p) => { pb.value = p.total > 0 ? (p.written / p.total) * 100 : 100; pl.textContent = `${fmtInt(p.written)} / ${fmtInt(p.total)} points enregistrés`; },
      });
      if (!r.ok) {
        console.error('souvenirs-ui | écriture | %s', r.error);
        ok.disabled = false; no.disabled = false;
        const m = el('p', 'err', r.error); reviewEl.appendChild(m);
        return;
      }
      review = null; reviewEl.replaceChildren(); setSub('home');
      await state.reload();
      // Lot 3 : photos comptées comme des traces => les plans sont recalculés avec les nouvelles photos (écran d'attente).
      try { if (ctx.afterPhotosChanged) await ctx.afterPhotosChanged(); } catch (e) { console.error('souvenirs-ui | remise en phase des photos', e); }
      const d = r.data;
      say(`${fmtInt(d.written)} souvenir${plural(d.written, '', 's')} enregistré${plural(d.written, '', 's')}` + (d.excluded > 0 ? `, ${fmtInt(d.excluded)} ignoré${plural(d.excluded, '', 's')}` : '') + '.' + (d.warnings.length ? ' ' + d.warnings.join(' ') : ''), d.warnings.length > 0);
      showToast(`${fmtInt(d.written)} souvenir${plural(d.written, '', 's')} ajouté${plural(d.written, '', 's')}`, { kind: 'info' });
    } catch (e) {
      console.error('souvenirs-ui | confirmation', e);
      say('Enregistrement impossible : ' + msgOf(e), true);
    } finally { committing = false; }
  }

  /** Annule une lecture en cours (le Worker s'arrête entre deux fichiers ; rien n'a été écrit). */
  function cancelReading() {
    try { if (reading) { cancelBtn.disabled = true; lineEl.textContent = 'Annulation…'; reading.cancel(); } } catch (e) { console.error('souvenirs-ui | annulation', e); }
  }

  // ------------------------------------------------------------------ ajout d'un lieu à la main
  const latEl = /** @type {HTMLInputElement} */ ($('souv-lat')), lonEl = /** @type {HTMLInputElement} */ ($('souv-lon'));
  const radEl = /** @type {HTMLInputElement} */ ($('souv-radius'));
  const d1 = /** @type {HTMLInputElement} */ ($('souv-d1')), d2 = /** @type {HTMLInputElement} */ ($('souv-d2'));
  const addMsg = $('souv-add-msg');
  /** @param {string} t @param {boolean} [err] */
  function addSay(t, err = false) { addMsg.textContent = t; addMsg.className = err ? 'err' : 'note'; addMsg.hidden = !t; }
  const whenValue = () => /** @type {string} */ ((/** @type {HTMLInputElement|null} */ (addForm.querySelector('input[name="souv-when"]:checked')))?.value ?? 'day');
  function syncWhen() { const w = whenValue(); $('souv-d1-l').hidden = w === 'none'; $('souv-d2-l').hidden = w !== 'range'; $('souv-d1-l').firstChild && ($('souv-d1-l').firstChild.textContent = w === 'range' ? 'Du ' : 'Jour '); }
  for (const r of addForm.querySelectorAll('input[name="souv-when"]')) r.addEventListener('change', syncWhen);

  /** Ouvre le formulaire (valeurs éventuelles : épingle posée sur la carte). @param {{lat?:number, lon?:number}} [at] */
  function openAdd(at) {
    view = 'souvenirs'; setView('souvenirs');
    if (at && Number.isFinite(at.lat) && Number.isFinite(at.lon)) { latEl.value = String(Number((/** @type {number} */ (at.lat)).toFixed(5))).replace('.', ','); lonEl.value = String(Number((/** @type {number} */ (at.lon)).toFixed(5))).replace('.', ','); }
    addSay(''); syncWhen(); setSub('add');
  }

  async function saveAdd() {
    try {
      const store = ctx.getStore();
      if (!store || ctx.demo) { addSay(ctx.demo ? 'Mode démo : les souvenirs ne sont pas enregistrés.' : 'Stockage local indisponible.', true); return; }
      const lat = parseDeg(latEl.value), lon = parseDeg(lonEl.value);
      if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) { addSay('Position invalide : latitude entre -90 et 90, longitude entre -180 et 180 (par exemple 48,8566 et 2,3522).', true); return; }
      const rad = Number(radEl.value);
      if (!Number.isFinite(rad) || rad < 100 || rad > 1000) { addSay('Le rayon doit être compris entre 100 et 1 000 m.', true); return; }
      const w = whenValue();
      let t = null, tEnd = null;
      if (w !== 'none') {
        t = dateInputToUnix(d1.value);
        if (t === null) { addSay(w === 'range' ? 'Choisissez la date de début.' : 'Choisissez le jour, ou « Sans date ».', true); return; }
        if (w === 'range') {
          tEnd = dateInputToUnix(d2.value);
          if (tEnd === null) { addSay('Choisissez la date de fin de la période.', true); return; }
          if (tEnd < t) { addSay('La fin de la période est avant son début.', true); return; }
          if (tEnd === t) tEnd = null; // une période d'un seul jour = un jour
        }
      }
      ($('souv-add-save')).setAttribute('disabled', '');
      const r = await declareSouvenir(store, { latDeg: lat, lonDeg: lon, radiusM: Math.round(rad), t, tEnd }, { nowS: nowS() });
      $('souv-add-save').removeAttribute('disabled');
      if (!r.ok) { addSay('Enregistrement impossible : ' + r.error, true); console.error('souvenirs-ui | déclaration | %s', r.error); return; }
      await state.reload();
      const p = r.data.point;
      const inMap = state.locate()(p.lat, p.lon);
      setSub('home');
      say((r.data.added ? 'Souvenir enregistré.' : 'Ce souvenir existait déjà : rien n\'a changé.') + (inMap ? '' : ' Ce lieu est hors de la carte installée : il sera affiché quand la carte du monde sera installée.'));
      showToast(r.data.added ? 'Souvenir ajouté' : 'Souvenir déjà présent', { kind: 'info' });
    } catch (e) {
      console.error('souvenirs-ui | ajout', e);
      $('souv-add-save').removeAttribute('disabled');
      addSay('Enregistrement impossible : ' + msgOf(e), true);
    }
  }

  // Placement sur la carte : le panneau se ferme, un repère central s'affiche ; « Placer ici » reprend le centre de la carte.
  const pinBar = $('pin-bar'), pinCross = $('pin-cross');
  function startPin() {
    try { ctx.closeAll(); pinBar.hidden = false; pinCross.hidden = false; } catch (e) { console.error('souvenirs-ui | placement', e); }
  }
  function endPin(/** @type {boolean} */ accept) {
    try {
      const m = ctx.getMap();
      const c = m ? m.getCenter() : null;
      pinBar.hidden = true; pinCross.hidden = true;
      ctx.openSorties(); openAdd(accept && c ? { lat: c.lat, lon: c.lng } : undefined);
    } catch (e) { console.error('souvenirs-ui | fin du placement', e); }
  }

  // ------------------------------------------------------------------ branchements
  segS.addEventListener('click', () => setView('sorties'));
  segV.addEventListener('click', () => setView('souvenirs'));
  cancelBtn.addEventListener('click', cancelReading);
  for (const inp of [fileInput, dirInput]) {
    inp.addEventListener('change', () => {
      try {
        // Les File sont copiés dans un tableau, mais le champ n'est vidé qu'APRÈS la lecture : sur iPhone, les fichiers de la
        // photothèque sont des copies temporaires liées à la sélection ; vider le champ avant de les lire pourrait les rendre illisibles.
        const list = Array.from(inp.files ?? []);
        void importFiles(list).finally(() => { try { inp.value = ''; } catch (e) { console.error('souvenirs-ui | remise à zéro du sélecteur impossible', e); } });
      } catch (e) { console.error('souvenirs-ui | sélection', e); say('Sélection illisible : ' + msgOf(e), true); }
    });
  }
  $('souv-add-btn').addEventListener('click', () => openAdd());
  $('souv-add-cancel').addEventListener('click', () => { addSay(''); setSub('home'); });
  addForm.addEventListener('submit', (ev) => { ev.preventDefault(); void saveAdd(); });
  $('souv-pin').addEventListener('click', startPin);
  $('souv-center').addEventListener('click', () => { const m = ctx.getMap(); if (m) { const c = m.getCenter(); openAdd({ lat: c.lat, lon: c.lng }); } });
  $('pin-ok').addEventListener('click', () => endPin(true));
  $('pin-cancel').addEventListener('click', () => endPin(false));
  // Réglages (Profil > Données) : « Afficher les souvenirs » (rendu seulement) et mode libre (% et couleurs AFFICHÉS seulement).
  const showEl = /** @type {HTMLInputElement} */ ($('souv-show')), freeEl = /** @type {HTMLInputElement} */ ($('souv-free')), prefMsg = $('souv-pref-msg');
  const photosEl = /** @type {HTMLInputElement|null} */ (document.getElementById('photos-as-traces'));
  /** @param {string} t @param {boolean} [err] */
  function prefSay(t, err = false) { prefMsg.textContent = t; prefMsg.className = err ? 'err' : 'note'; prefMsg.hidden = !t; }
  /** Recopie les réglages courants dans les cases (appelé à chaque mise à jour de l'état). */
  function syncPrefs() {
    try {
      const p = state.prefs();
      showEl.checked = p.showOnMap; freeEl.checked = p.freeMode;
      const off = !ctx.getStore();
      showEl.disabled = off; freeEl.disabled = off;
      if (photosEl) { photosEl.checked = p.photosAsTraces === true; photosEl.disabled = off || !ctx.setPhotosAsTraces; }
      const fn = document.getElementById('souv-free-note');
      if (fn) fn.textContent = p.photosAsTraces === true ? 'Réglage personnel : compter mes lieux ajoutés à la main dans les % affichés. Les photos comptent déjà comme des traces. Sans effet dans la future version ; jamais l\'XP, le niveau, les lieux, la maîtrise ni les titres.' : 'Réglage personnel. N\'aura aucun effet dans la future version (seule la distance mesurée comptera). Il ne change que les pourcentages et les couleurs de la vue Zones : jamais l\'XP, le niveau, les lieux, la maîtrise ni les titres.';
    } catch (e) { console.error('souvenirs-ui | réglages', e); }
  }
  showEl.addEventListener('change', async () => {
    try { const r = await state.setShowOnMap(showEl.checked); if (!r.ok) { prefSay('Réglage non enregistré : ' + r.error, true); syncPrefs(); } else prefSay(showEl.checked ? 'Souvenirs affichés sur la carte.' : 'Souvenirs masqués : la carte est rendue comme avant.'); } catch (e) { console.error('souvenirs-ui | affichage', e); prefSay('Réglage impossible : ' + msgOf(e), true); }
  });
  if (photosEl) photosEl.addEventListener('change', async () => {
    const want = photosEl.checked;
    try {
      if (!ctx.setPhotosAsTraces) { prefSay('Réglage indisponible.', true); syncPrefs(); return; }
      photosEl.disabled = true;
      const r = await ctx.setPhotosAsTraces(want);
      await state.reload();
      if (!r.ok) prefSay('Réglage non appliqué : ' + r.error, true); else prefSay(want ? 'Réglage enregistré.' : 'Les photos ne comptent plus comme des traces : le brouillard est revenu à celui de vos traces.');
    } catch (e) { console.error('souvenirs-ui | photos comptées', e); prefSay('Réglage impossible : ' + msgOf(e), true); } finally { syncPrefs(); refresh(); }
  });
  freeEl.addEventListener('change', async () => {
    try { const r = await state.setFree(freeEl.checked); if (!r.ok) { prefSay('Réglage non enregistré : ' + r.error, true); syncPrefs(); } else prefSay(freeEl.checked ? 'Mode libre activé : les pourcentages de la vue Zones comptent aussi vos souvenirs (réglage personnel, sans effet en V2).' : 'Mode libre désactivé.'); } catch (e) { console.error('souvenirs-ui | mode libre', e); prefSay('Réglage impossible : ' + msgOf(e), true); }
  });

  // Quand le panneau Sorties devient visible sur la vue Souvenirs : l'accueil est mis à jour.
  try { new MutationObserver(() => { if (!panel.hidden && view === 'souvenirs') refresh(); }).observe(panel, { attributes: true, attributeFilter: ['hidden'] }); } catch (e) { console.error('souvenirs-ui | observation du panneau', e); }

  return {
    /** Ouvre l'écran Souvenirs (panneau Sorties, vue Souvenirs). */
    open() { try { ctx.openSorties(); setView('souvenirs'); setSub('home'); if (ctx.remindPhotos) void ctx.remindPhotos(); } catch (e) { console.error('souvenirs-ui | ouverture', e); } },
    /** Ouvre le formulaire d'ajout d'un lieu. @param {{lat?:number, lon?:number}} [at] */
    openAdd(at) { try { ctx.openSorties(); openAdd(at); } catch (e) { console.error('souvenirs-ui | ouverture de l\'ajout', e); } },
    /** Ferme l'écran : lecture en cours annulée, revue abandonnée (rien n'a été écrit). */
    close() { try { cancelReading(); if (!committing) { review = null; reviewEl.replaceChildren(); if (sub !== 'home') setSub('home'); } } catch (e) { console.error('souvenirs-ui | fermeture', e); } },
    refresh, syncPrefs, importFiles,
    isRunning: () => running || committing,
    view: () => view,
  };
}
