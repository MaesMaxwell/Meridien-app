// @ts-check
/**
 * import-ui.js — écran d'import (étape 21).
 *
 * Rôle : choisir des fichiers (GPX, TCX, .gz, ZIP Strava / Apple Santé ; dossier sur ordinateur), lancer le Worker
 * `import-worker.js`, afficher la progression puis le compte final, et — pour chaque lot reçu — enregistrer dans la base
 * (couche `store-idb.js`) puis mettre à jour les plans en mémoire et le brouillard.
 *
 * Règles :
 *  - un lot n'est appliqué en mémoire QU'APRÈS son enregistrement réussi (plans et base ne divergent jamais) ;
 *  - tout texte venant d'un fichier (noms, messages d'erreur) est inséré avec textContent, jamais en HTML ;
 *  - aucune exception ne sort de ce module : l'erreur est affichée et loguée, l'appli continue.
 */
import { fmtBytes } from './format.js';
import { validKey, blockBits, setBlock } from '../core/world.js';

/** Extensions de fichiers envoyées au Worker (le reste est compté « ignoré » sans être lu). */
const TRACE_EXT = /\.(gpx|tcx|fit|gz|zip)$/i;

/**
 * @typedef {Object} ImportCtx
 * @property {any} cfg Config validée
 * @property {()=>any} getStore  renvoie le Store ouvert ou null (mode démo / base indisponible)
 * @property {{explored:any, glimpse:any}} planes plans en mémoire (modifiés en place)
 * @property {()=>{invalidate:()=>void}|null} getFog
 * @property {()=>any} getMap
 * @property {()=>Promise<void>} onChanged  appelé après chaque enregistrement (rafraîchit la ligne d'état)
 * @property {string} [unavailableReason] texte à afficher si l'import est impossible
 * @property {()=>void} [onOpen] appelé à l'ouverture du panneau (ferme les autres panneaux)
 */

/**
 * Branche l'écran d'import sur le DOM existant (index.html).
 * @param {ImportCtx} ctx
 * @returns {{open:()=>void, close:()=>void, run:(files:{name:string,file:File}[])=>Promise<void>}}
 */
export function setupImportUi(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = $('import-panel');
  const fileInput = /** @type {HTMLInputElement} */ ($('file-input'));
  const dirInput = /** @type {HTMLInputElement} */ ($('dir-input'));
  const progressBox = $('import-progress');
  const bar = /** @type {HTMLProgressElement} */ ($('import-bar'));
  const lineEl = $('import-line');
  const currentEl = $('import-current');
  const resultEl = $('import-result');
  const storageEl = $('storage-line');
  const pickers = [$('pick-files'), $('pick-dir'), $('drop')];

  /** @type {Worker|null} */
  let worker = null;
  let running = false;
  /** @type {(()=>void)|null} interrompt l'import en cours (bouton « Interrompre ») */
  let cancelCurrent = null;
  /** @type {number[]|null} emprise cumulée des nouvelles sorties [minLon,minLat,maxLon,maxLat] */
  let bounds = null;

  // La sélection d'un dossier n'a de sens que sur ordinateur (pointeur précis) ; sur téléphone on masque le bouton.
  const fine = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (!fine || !('webkitdirectory' in dirInput)) $('pick-dir').hidden = true;

  /** @param {boolean} on */
  function setBusy(on) {
    running = on;
    for (const p of pickers) p.classList.toggle('disabled', on);
    fileInput.disabled = on; dirInput.disabled = on;
  }

  async function refreshStorageLine() {
    try {
      const st = ctx.getStore();
      if (!st) { storageEl.textContent = ''; return; }
      const est = await st.estimate();
      const info = st.info().data;
      const n = await st.countSorties();
      let t = n.ok ? `${n.data} sortie${n.data > 1 ? 's' : ''} enregistrée${n.data > 1 ? 's' : ''}` : '';
      if (est.ok && est.data) t += ` · stockage utilisé ${fmtBytes(est.data.usage)} sur ${fmtBytes(est.data.quota)} disponibles`;
      t += info.persistGranted === true ? ' · stockage persistant accordé' : info.persistGranted === false ? ' · stockage persistant non accordé par le navigateur' : '';
      storageEl.textContent = t;
    } catch (e) { console.error('import-ui | ligne de stockage impossible', e); }
  }

  function open() {
    try { if (ctx.onOpen) ctx.onOpen(); } catch (e) { console.error('import-ui | onOpen', e); }
    panel.hidden = false;
    const store = ctx.getStore();
    const warn = $('import-unavailable');
    warn.hidden = !!store;
    if (!store) warn.textContent = ctx.unavailableReason || 'Import indisponible : stockage local inaccessible.';
    for (const p of pickers) p.classList.toggle('disabled', !store || running);
    fileInput.disabled = !store || running; dirInput.disabled = !store || running;
    void refreshStorageLine();
  }
  function close() { panel.hidden = true; }

  /**
   * Prépare la liste à envoyer au Worker : seuls les types utiles sont transmis.
   * @param {FileList|File[]} list
   * @returns {{files:{name:string,file:File}[], ignored:number}}
   */
  function prepare(list) {
    /** @type {{name:string,file:File}[]} */
    const files = [];
    let ignored = 0;
    for (const f of Array.from(list)) {
      const name = /** @type {any} */ (f).webkitRelativePath || f.name;
      if (TRACE_EXT.test(f.name)) files.push({ name, file: f }); else ignored++;
    }
    return { files, ignored };
  }

  /**
   * Lance l'import d'une liste de fichiers (appelable aussi depuis les tests).
   * @param {{name:string,file:File}[]} files
   * @param {number} [ignoredLocal] fichiers écartés avant envoi (autres types)
   * @returns {Promise<void>}
   */
  async function run(files, ignoredLocal = 0) {
    try {
      if (running) return;
      const store = ctx.getStore();
      if (!store) { showMessage(ctx.unavailableReason || 'Import indisponible : stockage local inaccessible.', true); return; }
      if (files.length === 0) {
        showMessage(ignoredLocal > 0 ? 'Aucun fichier GPX, TCX, GZ ou ZIP dans la sélection.' : 'Aucun fichier sélectionné.', true);
        return;
      }
      setBusy(true);
      resultEl.hidden = true; resultEl.replaceChildren();
      progressBox.hidden = false;
      bar.removeAttribute('value'); // barre indéterminée tant qu'on ne connaît pas l'avancement
      lineEl.textContent = 'Préparation…'; currentEl.textContent = '';
      bounds = null;
      const t0 = performance.now();

      // 1er import : demande de stockage persistant (ARCHITECTURE §6) ; un refus n'empêche rien.
      const pr = await store.requestPersist();
      if (!pr.ok) console.error('import-ui | persist | %s', pr.error);
      const idx = await store.loadDedupIndex();
      if (!idx.ok) { finish({ error: 'Lecture de l\'index de doublons impossible : ' + idx.error }); return; }

      /** @type {{traces:number,imported:number,duplicates:number,unsupported:number,fit:number,empty:number,errors:number,ignored:number,archives:number}} */
      const tot = { traces: 0, imported: 0, duplicates: 0, unsupported: 0, fit: 0, empty: 0, errors: 0, ignored: ignoredLocal, archives: 0 };
      /** @type {{name:string,detail:string}[]} */ const dupList = [];
      /** @type {{name:string,detail:string}[]} */ const unsList = [];
      /** @type {{name:string,error:string}[]} */ const errList = [];
      let fatal = '';

      worker = new Worker(new URL('./import-worker.js', import.meta.url), { type: 'module' });
      const w = worker;
      await new Promise((resolve) => {
        // Interruption : le Worker est arrêté après la fin de cette attente ; un lot déjà reçu finit d'être enregistré.
        cancelCurrent = () => { fatal = 'Import interrompu.'; resolve(undefined); };
        w.onerror = (ev) => {
          console.error('import-ui | erreur du worker', ev.message || ev);
          fatal = 'Le module d\'import n\'a pas pu démarrer ou s\'est arrêté : ' + (ev.message || 'erreur inconnue');
          resolve(undefined);
        };
        w.onmessageerror = () => { fatal = 'Message illisible reçu du module d\'import'; resolve(undefined); };
        w.onmessage = async (ev) => {
          const m = ev.data;
          try {
            if (m.type === 'progress') {
              if (m.fileCount > 1) bar.value = m.fileIndex / m.fileCount * 100; else bar.removeAttribute('value');
              lineEl.textContent = `Fichier ${m.fileIndex + 1} sur ${m.fileCount} · ${m.processed} trace${m.processed > 1 ? 's' : ''} analysée${m.processed > 1 ? 's' : ''} · ${m.imported} importée${m.imported > 1 ? 's' : ''} · ${m.duplicates} doublon${m.duplicates > 1 ? 's' : ''} · ${m.errors} erreur${m.errors > 1 ? 's' : ''}`;
              currentEl.textContent = m.current || m.fileName || '';
            } else if (m.type === 'batch') {
              const r = await applyBatch(store, m);
              if (!r.ok) { fatal = 'Enregistrement impossible : ' + r.error; w.postMessage({ type: 'ack', seq: m.seq, ok: false }); return; }
              for (const k of /** @type {const} */ (['traces', 'imported', 'duplicates', 'unsupported', 'empty', 'errors', 'ignored', 'archives'])) tot[k] += (m.stats && m.stats[k]) || 0;
              tot.fit += m.fitCount || 0;
              for (const s of m.skipped) {
                if (s.reason === 'duplicate' && dupList.length < 200) dupList.push({ name: s.name, detail: s.detail });
                else if (s.reason === 'unsupported' && unsList.length < 200) unsList.push({ name: s.name, detail: s.detail });
              }
              for (const e of m.errors) if (errList.length < 200) errList.push(e);
              if (m.bounds) bounds = bounds ? [Math.min(bounds[0], m.bounds[0]), Math.min(bounds[1], m.bounds[1]), Math.max(bounds[2], m.bounds[2]), Math.max(bounds[3], m.bounds[3])] : m.bounds;
              w.postMessage({ type: 'ack', seq: m.seq, ok: true });
            } else if (m.type === 'done') {
              resolve(undefined);
            } else if (m.type === 'fatal') {
              fatal = m.error; resolve(undefined);
            }
          } catch (e) {
            console.error('import-ui | traitement d\'un message du worker', e);
            fatal = 'Erreur interne pendant l\'import : ' + (e instanceof Error ? e.message : String(e));
            try { w.postMessage({ type: 'ack', seq: m && m.seq, ok: false }); } catch (e2) { console.debug('import-ui | ack au worker impossible (déjà arrêté) | ' + (e2 instanceof Error ? e2.message : String(e2))); }
            resolve(undefined);
          }
        };
        try { w.postMessage({ type: 'start', cfg: ctx.cfg, index: idx.data, files }); } catch (e) {
          console.error('import-ui | envoi au worker impossible', e);
          fatal = 'Envoi des fichiers au module d\'import impossible : ' + (e instanceof Error ? e.message : String(e));
          resolve(undefined);
        }
      });
      cancelCurrent = null;
      try { w.terminate(); } catch (e) { console.debug('import-ui | arrêt du worker (déjà arrêté) | ' + (e instanceof Error ? e.message : String(e))); }
      if (worker === w) worker = null;
      finish({ tot, dupList, unsList, errList, fatal, seconds: (performance.now() - t0) / 1000 });
    } catch (e) {
      console.error('import-ui | import interrompu par une erreur', e);
      finish({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Enregistre un lot puis l'applique aux plans en mémoire et au brouillard.
   * @param {any} store @param {any} m message 'batch'
   * @returns {Promise<{ok:boolean,error:string|null}>}
   */
  async function applyBatch(store, m) {
    try {
      const live = ctx.planes;
      const bpc = live.explored.bytesPerChunk;
      /** @type {Map<number,Uint8Array>} */ const dx = new Map();
      /** @type {Map<number,Uint8Array>} */ const dg = new Map();
      for (const c of m.delta.explored) if (validKey(live.explored, c.key) && c.bits.length === bpc) dx.set(c.key, c.bits);
      for (const c of m.delta.glimpse) if (validKey(live.glimpse, c.key) && c.bits.length === bpc) dg.set(c.key, c.bits);
      const keys = new Set([...dx.keys(), ...dg.keys()]);
      // Valeurs fusionnées calculées SANS toucher aux plans : ils ne changent qu'après un enregistrement réussi.
      const chunks = [];
      for (const key of keys) {
        const e = blockBits(live.explored, key), g = blockBits(live.glimpse, key);
        const be = dx.get(key), bg = dg.get(key);
        if (be) for (let i = 0; i < bpc; i++) e[i] |= be[i];
        if (bg) for (let i = 0; i < bpc; i++) g[i] |= bg[i];
        chunks.push({ key, explored: e, glimpse: g });
      }
      const r = await store.saveBatch({ sorties: m.sorties, fingerprints: m.fingerprints, chunks });
      if (!r.ok) return { ok: false, error: r.error };
      for (const c of chunks) { setBlock(live.explored, c.key, c.explored); setBlock(live.glimpse, c.key, c.glimpse); }
      const fog = ctx.getFog();
      if (fog) fog.invalidate();
      await ctx.onChanged();
      return { ok: true, error: null };
    } catch (e) {
      console.error('import-ui | application d\'un lot impossible', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** @param {string} text @param {boolean} [isErr] */
  function showMessage(text, isErr = false) {
    resultEl.hidden = false; resultEl.replaceChildren();
    const p = document.createElement('p');
    if (isErr) p.className = 'err';
    p.textContent = text;
    resultEl.appendChild(p);
  }

  /**
   * Affiche le compte final.
   * @param {{tot?:any, dupList?:any[], unsList?:any[], errList?:any[], fatal?:string, seconds?:number, error?:string}} o
   */
  function finish(o) {
    try {
      try { if (worker) worker.terminate(); } catch (e) { console.debug('import-ui | arrêt du worker (déjà arrêté) | ' + (e instanceof Error ? e.message : String(e))); }
      worker = null;
      setBusy(false);
      progressBox.hidden = true;
      resultEl.hidden = false; resultEl.replaceChildren();
      const h = document.createElement('h3'); h.textContent = 'Résultat de l\'import'; resultEl.appendChild(h);
      if (o.error) { showMessage('Import interrompu : ' + o.error, true); return; }
      if (o.fatal) {
        const p = document.createElement('p'); p.className = 'err';
        p.textContent = o.fatal + ' Ce qui a déjà été enregistré est conservé.';
        resultEl.appendChild(p);
      }
      const t = o.tot;
      const dl = document.createElement('dl'); dl.className = 'counts';
      /** @param {string} label @param {number} v @param {boolean} [sub] */
      const row = (label, v, sub = false) => {
        const dt = document.createElement('dt'); dt.textContent = label; if (sub) dt.className = 'sub';
        const dd = document.createElement('dd'); dd.textContent = String(v);
        dl.append(dt, dd);
      };
      row('Importées', t.imported);
      row('Doublons (déjà connues)', t.duplicates);
      row('Non supportées', t.unsupported);
      row('dont FIT', t.fit, true);
      row('Erreurs', t.errors);
      if (t.empty > 0) row('Trop courtes (moins de 2 points)', t.empty);
      if (t.ignored > 0) row('Autres fichiers ignorés', t.ignored);
      if (t.archives > 0) row('Archives ouvertes', t.archives);
      resultEl.appendChild(dl);
      if (typeof o.seconds === 'number') {
        const p = document.createElement('p'); p.textContent = `Durée : ${o.seconds < 10 ? o.seconds.toFixed(1).replace('.', ',') : Math.round(o.seconds)} s.`; resultEl.appendChild(p);
      }
      if (t.fit > 0) {
        const n = document.createElement('p'); n.className = 'note';
        n.textContent = 'Les fichiers FIT ne sont pas encore lus : exportez ces sorties en GPX ou TCX.';
        resultEl.appendChild(n);
      }
      /** @param {string} title @param {{name:string,detail?:string,error?:string}[]} list @param {boolean} [open] */
      const details = (title, list, open = false) => {
        if (!list || list.length === 0) return;
        const d = document.createElement('details'); d.open = open;
        const s = document.createElement('summary'); s.textContent = `${title} (${list.length}${list.length >= 200 ? ' premiers' : ''})`;
        const ul = document.createElement('ul');
        for (const it of list) { const li = document.createElement('li'); li.textContent = `${it.name} : ${it.detail ?? it.error ?? ''}`; ul.appendChild(li); }
        d.append(s, ul); resultEl.appendChild(d);
      };
      details('Erreurs', o.errList ?? [], true);
      details('Non supportées', o.unsList ?? []);
      details('Doublons', o.dupList ?? []);
      if (bounds && t.imported > 0) {
        const row2 = document.createElement('div'); row2.className = 'btn-row';
        const b = document.createElement('button'); b.type = 'button'; b.className = 'btn primary'; b.textContent = 'Voir sur la carte';
        const bb = bounds;
        b.addEventListener('click', () => {
          try { close(); const map = ctx.getMap(); if (map) map.fitBounds([[bb[0], bb[1]], [bb[2], bb[3]]], { padding: 40, maxZoom: 15, duration: 0 }); } catch (e) { console.error('import-ui | recadrage impossible', e); }
        });
        row2.appendChild(b); resultEl.appendChild(row2);
      }
      void refreshStorageLine();
    } catch (e) { console.error('import-ui | affichage du résultat impossible', e); }
  }

  // --- Branchements des contrôles ---
  $('btn-import').addEventListener('click', open);
  $('import-close').addEventListener('click', close);
  $('import-cancel').addEventListener('click', () => {
    if (running && cancelCurrent) cancelCurrent();
  });
  for (const inp of [fileInput, dirInput]) {
    inp.addEventListener('change', () => {
      const { files, ignored } = prepare(inp.files ?? []);
      inp.value = ''; // permet de re-sélectionner le même fichier
      void run(files, ignored);
    });
  }
  const drop = $('drop');
  drop.addEventListener('dragover', (ev) => { ev.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (ev) => {
    ev.preventDefault(); drop.classList.remove('over');
    const { files, ignored } = prepare(ev.dataTransfer ? ev.dataTransfer.files : []);
    void run(files, ignored);
  });

  return { open, close, run: (files) => run(files, 0) };
}
