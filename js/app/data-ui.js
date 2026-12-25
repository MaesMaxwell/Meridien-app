// @ts-check
/**
 * data-ui.js — panneau « Données » (étape 26) : sauvegarde complète, réimport sans doublons, suppression totale,
 * avertissement Safari, et réglage local des seuils de détection du véhicule.
 *
 * Tout reste sur l'appareil : l'export est un fichier téléchargé, le réimport lit un fichier choisi, aucune requête réseau.
 * Aucune exception ne sort de ce module : erreurs loguées, message affiché.
 */
import { downloadJson, backupFileName, decodeBackup, noteBackup } from './backup.js';
import { runRecomputeFlow } from './recompute-flow.js';
import { fingerprint, createIndex, addToIndex, isDuplicate } from '../core/dedup.js';
import { validateConfig } from '../core/config.js';
import { fmtBytes, fmtInt } from './format.js';
import { restoreSouvenirs } from './souvenir-service.js';
import { outsideCoverage, coveredNames } from '../core/coverage.js';

/**
 * Restaure les récompenses d'une sauvegarde (union avec celles de l'appareil).
 * @param {any} store @param {any} etat état lu dans la sauvegarde, ou null
 * @returns {Promise<{ok:true,error:null,data:{added:number}}|{ok:false,error:string,data:null}>}
 */
async function restoreRecompenses(store, etat) {
  try {
    if (!etat || Object.keys(etat.ouvertes).length === 0) return { ok: true, error: null, data: { added: 0 } };
    const avant = await store.getRecompenses();
    if (!avant.ok) return { ok: false, error: avant.error, data: null };
    const apres = await store.mergeRecompenses(etat);
    if (!apres.ok) return { ok: false, error: apres.error, data: null };
    return { ok: true, error: null, data: { added: Object.keys(apres.data.ouvertes).length - Object.keys(avant.data.ouvertes).length } };
  } catch (e) {
    console.error('data-ui | restauration des récompenses impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}

/** Seuils de détection du véhicule modifiables : [clé, libellé, unité, pas]. */
const VEH_FIELDS = /** @type {const} */ ([
  ['vehicleKmh', 'Vitesse « véhicule »', 'km/h', 1],
  ['sustainS', 'Durée de maintien de cette vitesse', 's', 1],
  ['peakKmh', 'Vitesse de pointe', 'km/h', 1],
  ['peakS', 'Durée de la pointe', 's', 1],
  ['footVehicleKmh', 'Vitesse max. à pied / vélo', 'km/h', 1],
  ['lowVarKmh', 'Vitesse mini. du critère « vitesse régulière »', 'km/h', 1],
  ['lowVarCv', 'Variation max. de vitesse régulière (coefficient)', '', 0.01],
  ['lowVarWindowS', 'Fenêtre du critère « vitesse régulière »', 's', 1],
  ['smoothWindowS', 'Fenêtre de lissage de la vitesse', 's', 1],
  ['mergeStopS', 'Arrêt fusionné dans un trajet véhicule jusqu\'à', 's', 1],
  ['extendS', 'Marge ajoutée autour d\'un trajet véhicule', 's', 1],
  ['vehicleShare', 'Part véhicule à partir de laquelle la sortie est « véhicule »', '0 à 1', 0.05],
]);

/**
 * Applique des seuils de véhicule validés à `cfg.vehicle` EN PLACE (tous les modules partagent le même objet).
 * @param {any} cfg @param {Record<string, number>} values
 */
function applyVehicle(cfg, values) { Object.assign(cfg.vehicle, values); }

/**
 * Lit les seuils personnalisés enregistrés, les valide et les applique. Appelée au démarrage par main.js.
 * Un réglage invalide est ignoré (et loggé) : on retombe sur les valeurs par défaut du fichier de configuration.
 * @param {any} store @param {any} cfg
 * @returns {Promise<{ok:true,error:null,data:{applied:string[]}}|{ok:false,error:string,data:null}>}
 */
export async function applyStoredVehicleSettings(store, cfg) {
  try {
    const r = await store.getSettings();
    if (!r.ok) return { ok: false, error: r.error, data: null };
    const v = r.data && r.data.vehicle;
    if (!v || typeof v !== 'object') return { ok: true, error: null, data: { applied: [] } };
    const cand = validateConfig({ ...cfg, vehicle: { ...cfg.vehicle, ...v } });
    if (!cand.ok) { console.error('data-ui | seuils enregistrés invalides, ignorés | %s', cand.error); return { ok: false, error: 'seuils enregistrés invalides : ' + cand.error, data: null }; }
    applyVehicle(cfg, cand.data.vehicle);
    return { ok: true, error: null, data: { applied: Object.keys(v) } };
  } catch (e) {
    console.error('data-ui | lecture des seuils impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}

/**
 * @typedef {Object} DataCtx
 * @property {any} cfg
 * @property {Record<string, number>} defaults       seuils véhicule par défaut (copie intacte du fichier de config)
 * @property {()=>any} getStore
 * @property {()=>any} [getModel]            ZonesModel (zoneAt, tree) : requis pour l'indicateur « sorties hors des régions couvertes » (lot 4b)
 * @property {{explored:any, glimpse:any}} planes
 * @property {import('./busy.js').BusyApi} busy
 * @property {()=>{invalidate:()=>void}|null} getFog
 * @property {()=>Promise<void>} onChanged
 * @property {()=>Promise<void>} [afterPhotosChanged]  Lot 3 : remet les plans en phase avec les photos après un réimport de souvenirs seuls
 * @property {()=>string|null} blockReason
 * @property {()=>void} onOpen
 * @property {boolean} demo
 */

/**
 * @param {DataCtx} ctx
 * @returns {{open:()=>void, close:()=>void}}
 */
export function setupDataUi(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = $('data-panel'), msgEl = $('data-msg'), infoEl = $('data-info');
  const fileInput = /** @type {HTMLInputElement} */ ($('backup-input'));
  const vehForm = $('veh-form'), vehMsg = $('veh-msg');
  const delBox = $('del-box'), delInput = /** @type {HTMLInputElement} */ ($('del-input')), delGo = /** @type {HTMLButtonElement} */ ($('del-go'));
  let working = false;
  const covLine = $('cov-line'), covBtn = $('cov-btn'), covList = $('cov-list');
  let covToken = 0; // le dernier calcul demandé gagne (le panneau peut être rouvert pendant un calcul)

  /** @param {string} t @param {boolean} [err] */
  function say(t, err = false) { msgEl.textContent = t; msgEl.className = err ? 'err' : ''; msgEl.hidden = !t; }
  /** @param {string} t @param {boolean} [err] */
  function sayVeh(t, err = false) { vehMsg.textContent = t; vehMsg.className = err ? 'err' : ''; vehMsg.hidden = !t; }

  async function refreshInfo() {
    try {
      const st = ctx.getStore();
      if (!st) { infoEl.textContent = ctx.demo ? 'Mode démo : aucune donnée réelle.' : 'Stockage local indisponible.'; return; }
      const n = await st.countSorties(), est = await st.estimate();
      const info = st.info().data;
      let t = n.ok ? `${fmtInt(n.data)} sortie${n.data > 1 ? 's' : ''} enregistrée${n.data > 1 ? 's' : ''}` : '';
      if (est.ok && est.data) t += ` · stockage ${fmtBytes(est.data.usage)} / ${fmtBytes(est.data.quota)}`;
      t += info.persistGranted === true ? ' · persistant' : ' · non garanti par le navigateur';
      infoEl.textContent = t;
    } catch (e) { console.error('data-ui | informations impossibles', e); }
  }

  // --- Couverture : sorties hors des régions chargées (lot 4b) -------------------------------------------------------
  /** @param {number|null} t secondes Unix @returns {string} */
  function covDate(t) { try { return t === null ? 'date inconnue' : new Date(t * 1000).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' }); } catch (e) { console.warn('data-ui | date illisible | ' + (e instanceof Error ? e.message : String(e))); return 'date inconnue'; } }

  /**
   * Compte, sans réseau, les sorties dont la trace est (presque) entièrement hors de toute commune chargée et l'écrit dans le panneau.
   * Tout reste local : positions arrondies à 0,1°, affichées ici seulement. Une erreur n'empêche jamais le reste du panneau de s'afficher.
   */
  async function refreshCoverage() {
    const token = ++covToken;
    try {
      covBtn.hidden = true; covBtn.setAttribute('aria-expanded', 'false'); covBtn.textContent = 'Voir lesquelles'; covList.hidden = true; covList.textContent = '';
      const st = ctx.getStore(), model = ctx.getModel ? ctx.getModel() : null;
      if (!st || !model) { covLine.textContent = ctx.demo ? 'Mode démo : pas de couverture à vérifier.' : 'Couverture indisponible (données de zones non chargées).'; return; }
      covLine.textContent = 'Calcul en cours…';
      const l = await st.listSorties({ withTrack: true });
      if (token !== covToken) return;
      if (!l.ok) { console.error('data-ui | couverture : lecture des sorties impossible | %s', l.error); covLine.textContent = 'Couverture indisponible (lecture des sorties impossible).'; return; }
      const r = outsideCoverage(l.data, (lat, lon) => model.zoneAt(lat, lon));
      if (!r.ok) { console.error('data-ui | couverture : calcul impossible | %s', r.error); covLine.textContent = 'Couverture indisponible.'; return; }
      const names = coveredNames(model.tree).join(', ');
      const where = names ? ` (${names})` : '';
      const n = r.data.outside.length;
      if (n === 0) { covLine.textContent = `Toutes vos sorties sont dans les régions couvertes${where}.`; return; }
      covLine.textContent = `${fmtInt(n)} sortie${n > 1 ? 's' : ''} hors des régions couvertes${where}. Le brouillard est levé, mais ${n > 1 ? 'elles ne comptent' : 'elle ne compte'} dans aucune commune, aucun lieu ni aucun domaine.`;
      for (const o of r.data.outside) {
        const li = document.createElement('li');
        li.textContent = `${covDate(o.startTime)} · ${o.type ?? o.fileName ?? 'sortie'} · près de ${o.where}`;
        covList.appendChild(li);
      }
      covBtn.hidden = false;
    } catch (e) {
      console.error('data-ui | couverture impossible', e);
      if (token === covToken) covLine.textContent = 'Couverture indisponible.';
    }
  }

  // --- Export ---------------------------------------------------------------------------------------------
  async function doExport() {
    try {
      if (working) return;
      const st = ctx.getStore();
      if (!st) { say('Stockage local indisponible : rien à exporter.', true); return; }
      working = true; say('Préparation de la sauvegarde…');
      const r = await st.exportAll();
      if (!r.ok) { say('Export impossible : ' + r.error, true); return; }
      const d = downloadJson(r.data, backupFileName());
      if (!d.ok) { say('Export impossible : ' + d.error, true); return; }
      noteBackup(); // échec journalisé par noteBackup : au pire le rappel du Carnet reste affiché
      const nSv = Array.isArray(r.data.souvenirs) ? r.data.souvenirs.length : 0; // souvenirs (sauvegarde v2)
      say(`Sauvegarde téléchargée : ${r.data.sorties.length} sortie${r.data.sorties.length > 1 ? 's' : ''}${nSv > 0 ? `, ${fmtInt(nSv)} souvenir${nSv > 1 ? 's' : ''}` : ''}, ${fmtBytes(d.data.bytes)}. Conservez ce fichier hors de l'appareil (iCloud Drive, ordinateur…).`);
    } catch (e) { console.error('data-ui | export', e); say('Export impossible : ' + (e instanceof Error ? e.message : String(e)), true); } finally { working = false; }
  }

  // --- Réimport --------------------------------------------------------------------------------------------
  /** @param {File} file */
  async function doImport(file) {
    try {
      if (working) return;
      const why = ctx.blockReason();
      if (why) { say(why, true); return; }
      const st = ctx.getStore();
      if (!st) { say('Stockage local indisponible : réimport impossible.', true); return; }
      working = true; say('Lecture de la sauvegarde…');
      let text;
      try { text = await file.text(); } catch (e) { say('Fichier illisible : ' + (e instanceof Error ? e.message : String(e)), true); return; }
      const dec = decodeBackup(text);
      if (!dec.ok) { say(dec.error, true); return; }
      const idx = await st.loadDedupIndex();
      if (!idx.ok) { say('Lecture de l\'index de doublons impossible : ' + idx.error, true); return; }
      const index = idx.data;
      /** @type {any[]} */ const added = [];
      /** @type {{id:string,fp:any}[]} */ const fps = [];
      let dups = 0, fpErr = 0;
      for (const s of dec.data.sorties) {
        const fp = fingerprint(s);
        if (!fp.ok) { fpErr++; continue; }
        const d = isDuplicate(fp.data, index, ctx.cfg.dedup);
        if (!d.ok) { fpErr++; continue; }
        if (d.data.id !== null) { dups++; continue; }
        added.push(s); fps.push({ id: s.id, fp: fp.data });
        addToIndex(index, s.id, fp.data); // doublons à l'intérieur du fichier lui-même
      }
      // Souvenirs d'une sauvegarde v2 (liste vide pour une v1) : restaurés AVANT le recalcul des sorties, car indépendants d'elles ;
      // seuls les points absents sont écrits (idempotent : un réimport interrompu puis relancé ne crée aucun doublon).
      const rs = await restoreSouvenirs(st, dec.data.souvenirs);
      if (!rs.ok) { say('Réimport impossible : ' + rs.error, true); return; }
      const nSv = rs.data.added;
      // Récompenses d'itinéraire : union avec celles déjà ouvertes. Un échec n'empêche jamais le réimport des sorties (il est dit).
      const rc = await restoreRecompenses(st, dec.data.recompenses);
      if (!rc.ok) console.error('data-ui | récompenses non restaurées | %s', rc.error);
      const nRc = rc.ok ? rc.data.added : 0;
      const bad = dec.data.invalid.length + fpErr + dec.data.invalidSouvenirs.length + dec.data.invalidRecompenses;
      const summary = `${added.length} nouvelle${added.length > 1 ? 's' : ''} sortie${added.length > 1 ? 's' : ''}, ${dups} déjà présente${dups > 1 ? 's' : ''} (ignorée${dups > 1 ? 's' : ''})`
        + (dec.data.souvenirs.length > 0 ? `, ${nSv} nouveau${nSv > 1 ? 'x' : ''} souvenir${nSv > 1 ? 's' : ''}` : '')
        + (nRc > 0 ? `, ${nRc} récompense${nRc > 1 ? 's' : ''}` : '')
        + (bad ? `, ${bad} illisible${bad > 1 ? 's' : ''}` : '')
        + (rc.ok ? '' : ', récompenses non restaurées (relancez le réimport)') + '.';
      if (bad) console.error('data-ui | éléments illisibles | sorties=%o souvenirs=%o', dec.data.invalid.slice(0, 20), dec.data.invalidSouvenirs.slice(0, 20));
      if (added.length === 0) {
        if (nSv > 0) {
          const fog = ctx.getFog(); if (fog) fog.invalidate(); await ctx.onChanged(); await refreshInfo();
          // Lot 3 : des photos restaurées peuvent changer l'exploré quand elles comptent comme des traces (plans remis en phase).
          try { if (ctx.afterPhotosChanged) await ctx.afterPhotosChanged(); } catch (e) { console.error('data-ui | remise en phase des photos', e); }
          say('Réimport terminé : ' + summary); return;
        }
        if (nRc > 0) { await ctx.onChanged(); say('Réimport terminé : ' + summary); return; }
        say('Rien à ajouter : ' + summary, bad > 0 && dups === 0); return;
      }
      say('');
      await runRecomputeFlow({
        busy: ctx.busy, store: st, planes: ctx.planes, cfg: ctx.cfg, added, fingerprints: fps,
        title: 'Réimport de la sauvegarde', text: `${summary}\nReconstruction du brouillard…`,
        onSuccess: async () => {
          const fog = ctx.getFog(); if (fog) fog.invalidate();
          await ctx.onChanged(); await refreshInfo();
          say('Réimport terminé : ' + summary);
        },
      });
    } catch (e) { console.error('data-ui | réimport', e); say('Réimport impossible : ' + (e instanceof Error ? e.message : String(e)), true); } finally { working = false; }
  }

  // --- Suppression totale ------------------------------------------------------------------------------------
  function openDelete() {
    delBox.hidden = false; delInput.value = ''; delGo.disabled = true; delInput.focus();
  }
  async function doDelete() {
    try {
      if (working) return;
      if (delInput.value.trim().toUpperCase() !== 'SUPPRIMER') return;
      const why = ctx.blockReason();
      if (why) { say(why, true); return; }
      const st = ctx.getStore();
      if (!st) { say('Stockage local indisponible.', true); return; }
      working = true; delGo.disabled = true;
      const r = await st.deleteAll();
      if (!r.ok) { say('Suppression impossible : ' + r.error + ' Rien n\'a été supprimé si le message parle de blocage.', true); return; }
      location.reload(); // repart d'une appli vide, connexion rouverte
    } catch (e) { console.error('data-ui | suppression', e); say('Suppression impossible : ' + (e instanceof Error ? e.message : String(e)), true); } finally { working = false; }
  }

  // --- Seuils véhicule ------------------------------------------------------------------------------------------
  /** @type {Record<string, HTMLInputElement>} */
  const inputs = {};
  for (const [key, label, unit, step] of VEH_FIELDS) {
    const row = document.createElement('label'); row.className = 'field vrow';
    const t = document.createElement('span'); t.textContent = label + (unit ? ` (${unit})` : '');
    const inp = document.createElement('input'); inp.type = 'number'; inp.step = String(step); inp.inputMode = 'decimal'; inp.dataset.key = key;
    const dflt = document.createElement('span'); dflt.className = 'dflt'; dflt.dataset.dflt = key;
    row.append(t, inp, dflt); vehForm.appendChild(row); inputs[key] = inp;
  }
  function fillVeh() {
    for (const [key] of VEH_FIELDS) {
      inputs[key].value = String(ctx.cfg.vehicle[key]);
      const d = vehForm.querySelector(`[data-dflt="${key}"]`);
      if (d) d.textContent = ctx.cfg.vehicle[key] === ctx.defaults[key] ? 'valeur par défaut' : `modifié (défaut : ${ctx.defaults[key]})`;
    }
  }
  /** @param {Record<string, any>|null} vehicle valeurs à enregistrer ; null = retour aux valeurs par défaut */
  async function saveVehicle(vehicle) {
    try {
      const st = ctx.getStore();
      const next = { ...ctx.cfg.vehicle, ...(vehicle ?? ctx.defaults) };
      const cand = validateConfig({ ...ctx.cfg, vehicle: next });
      if (!cand.ok) { sayVeh('Valeurs refusées : ' + cand.error.replace(/^config invalide: /, ''), true); return; }
      if (st) {
        const cur = await st.getSettings();
        const base = cur.ok ? { ...cur.data } : {};
        if (vehicle === null) delete base.vehicle; else base.vehicle = cand.data.vehicle;
        const w = await st.setSettings(base);
        if (!w.ok) { sayVeh('Enregistrement impossible : ' + w.error, true); return; }
      }
      applyVehicle(ctx.cfg, cand.data.vehicle);
      fillVeh();
      sayVeh((vehicle === null ? 'Valeurs par défaut rétablies.' : 'Seuils enregistrés.') + ' Ils s\'appliquent aux PROCHAINS imports et sorties en direct ; les sorties déjà enregistrées gardent leur détection (utilisez « Sorties » pour corriger une sortie).');
    } catch (e) { console.error('data-ui | seuils', e); sayVeh('Enregistrement impossible : ' + (e instanceof Error ? e.message : String(e)), true); }
  }

  function open() {
    try { ctx.onOpen(); } catch (e) { console.error('data-ui | onOpen', e); }
    panel.hidden = false; say(''); sayVeh(''); delBox.hidden = true;
    fillVeh(); void refreshInfo(); void refreshCoverage();
  }
  function close() { panel.hidden = true; }

  $('btn-data').addEventListener('click', () => { if (panel.hidden) open(); else close(); });
  $('data-close').addEventListener('click', close);
  covBtn.addEventListener('click', () => { const o = covList.hidden; covList.hidden = !o; covBtn.setAttribute('aria-expanded', String(o)); covBtn.textContent = o ? 'Masquer la liste' : 'Voir lesquelles'; });
  $('data-export').addEventListener('click', () => { void doExport(); });
  $('data-import').addEventListener('click', () => { fileInput.click(); });
  fileInput.addEventListener('change', () => { const f = fileInput.files && fileInput.files[0]; fileInput.value = ''; if (f) void doImport(f); });
  $('data-delete').addEventListener('click', openDelete);
  $('del-cancel').addEventListener('click', () => { delBox.hidden = true; });
  delInput.addEventListener('input', () => { delGo.disabled = delInput.value.trim().toUpperCase() !== 'SUPPRIMER'; });
  delGo.addEventListener('click', () => { void doDelete(); });
  $('veh-save').addEventListener('click', () => {
    /** @type {Record<string, number>} */ const v = {};
    for (const [key] of VEH_FIELDS) {
      const n = Number(inputs[key].value.replace(',', '.'));
      if (inputs[key].value.trim() === '' || !Number.isFinite(n)) { sayVeh(`« ${key} » : nombre attendu.`, true); return; }
      v[key] = n;
    }
    void saveVehicle(v);
  });
  $('veh-reset').addEventListener('click', () => { void saveVehicle(null); });

  return { open, close };
}
