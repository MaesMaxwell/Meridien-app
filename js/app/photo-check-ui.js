// @ts-check
/**
 * photo-check-ui.js — écran « Vérifier mes photos » (docs/SPEC_SOUVENIRS.md, étape 0 / S3).
 *
 * But : savoir, AVANT de bâtir la fonction « souvenirs », si les photos que Safari transmet à l'appli contiennent encore leur
 * position GPS (sur iPhone, on ne sait pas : c'est précisément ce que ce test mesure).
 *
 * Règles (vie privée) :
 *  - l'écran n'ENREGISTRE RIEN : pas d'IndexedDB, pas de localStorage, pas de cache, aucun nom de fichier ni position conservés ;
 *    fermer l'écran efface le résultat ; ce module n'importe aucune couche de stockage ;
 *  - aucune image n'est décodée ni affichée : le Worker `photo-worker.js` lit au plus 64 Kio d'en-tête par fichier ;
 *  - aucun réseau ;
 *  - tout texte affiché passe par textContent ; aucune exception ne sort de ce module (erreur loguée, message affiché).
 *
 * Les fonctions pures (`isPhotoFile`, `splitPhotos`, `describeSummary`) sont exportées pour être testées sans navigateur.
 */
import { fmtInt } from './format.js';

/** Extensions d'image acceptées quand le navigateur ne renseigne pas le type MIME (fréquent pour HEIC). */
const IMAGE_EXT = /\.(jpe?g|heic|heif|png|webp|avif|tiff?|gif|dng|jfif)$/i;

/** Drapeau anti-bruit : un seul log (appelé pour chaque fichier). */
let imageTestLogged = false;

/**
 * Un fichier choisi est-il une photo à examiner ? (type MIME image/* ou extension d'image connue ; le reste est « ignoré »).
 * @param {{name?:string, type?:string}} f
 * @returns {boolean}
 */
export function isPhotoFile(f) {
  try {
    if (!f) return false;
    if (typeof f.type === 'string' && f.type.startsWith('image/')) return true;
    return typeof f.name === 'string' && IMAGE_EXT.test(f.name);
  } catch (e) {
    if (!imageTestLogged) { imageTestLogged = true; console.error('photo-check-ui | test du type de fichier en échec | ' + (e instanceof Error ? e.message : String(e))); }
    return false;
  }
}

/**
 * Sépare la sélection en photos à examiner et fichiers ignorés (autres types, ex. vidéos d'une Live Photo ou fichiers .xmp).
 * @param {ArrayLike<any>} list FileList ou tableau
 * @returns {{files:any[], ignored:number}}
 */
export function splitPhotos(list) {
  /** @type {any[]} */ const files = [];
  let ignored = 0;
  const arr = Array.from(list || []);
  for (const f of arr) { if (isPhotoFile(f)) files.push(f); else ignored++; }
  return { files, ignored };
}

/** @param {number} n @param {string} one @param {string} many @returns {string} accord français : 0 et 1 au singulier */
const plural = (n, one, many) => (n > 1 ? many : one);

/**
 * Transforme le résumé du lot (summarizePhotoResults) en textes d'écran.
 * @param {{total:number, withLocation:number, withoutLocation:number, withDate:number, errors:number,
 *   byFormat:Record<string,number>, verdict:'empty'|'none'|'partial'|'all'}} d
 * @returns {{sentence:string, kind:'empty'|'none'|'partial'|'all', title:string, text:string, rows:[string,string][], showHelp:boolean}}
 */
export function describeSummary(d) {
  const n = d.total, m = d.withLocation, k = d.withoutLocation, e = d.errors;
  let sentence = `Sur ${fmtInt(n)} ${plural(n, 'photo choisie', 'photos choisies')}, ${fmtInt(m)} ${plural(m, 'a', 'ont')} une position, ${fmtInt(k)} n'en ${plural(k, 'a', 'ont')} pas`;
  if (e > 0) sentence += `, ${fmtInt(e)} ${plural(e, "n'a pas pu être lue", "n'ont pas pu être lues")}`;
  sentence += '.';
  /** @type {{title:string,text:string,showHelp:boolean}} */
  let v;
  switch (d.verdict) {
    case 'all':
      v = { title: 'Toutes les photos ont une position', text: 'Votre appareil transmet bien la position avec les photos : la future fonction « souvenirs » pourra les utiliser avec ce mode de sélection.', showHelp: false };
      break;
    case 'partial':
      v = { title: 'Une partie des photos a une position', text: 'Les photos sans position sont souvent des captures d\'écran, des images reçues par messagerie ou des photos prises avec la localisation de l\'appareil photo désactivée. Si vous en attendiez davantage, regardez l\'aide ci-dessous.', showHelp: true };
      break;
    case 'none':
      v = { title: 'Aucune position trouvée', text: 'Deux explications possibles : ces photos ont été prises sans localisation, ou votre appareil a retiré la position au moment où vous les avez choisies (c\'est ce que fait parfois Safari sur iPhone). Si vos photos sont bien géolocalisées dans l\'app Photos, essayez les réglages ci-dessous, puis recommencez.', showHelp: true };
      break;
    default:
      v = { title: 'Aucune photo vérifiée', text: 'Choisissez quelques photos pour lancer le test.', showHelp: false };
  }
  /** @type {[string,string][]} */
  const rows = [
    ['Photos choisies', fmtInt(n)],
    ['Avec position', fmtInt(m)],
    ['Sans position', fmtInt(k)],
    ['Avec date de prise de vue', fmtInt(d.withDate)],
  ];
  if (e > 0) rows.push(['Illisibles', fmtInt(e)]);
  const f = d.byFormat || {};
  const fmts = /** @type {[string,string][]} */ ([['JPEG', 'jpeg'], ['HEIC', 'heic'], ['PNG', 'png'], ['Autre format', 'unknown']]);
  for (const [label, key] of fmts) if ((f[key] || 0) > 0) rows.push([label, fmtInt(f[key])]);
  return { sentence, kind: d.verdict, title: v.title, text: v.text, rows, showHelp: v.showHelp };
}

/**
 * @typedef {Object} PhotoCheckCtx
 * @property {()=>void} [onOpen] appelé à l'ouverture du panneau (ferme les autres panneaux)
 */

/**
 * Branche l'écran sur le DOM existant (index.html).
 * @param {PhotoCheckCtx} ctx
 * @returns {{open:()=>void, close:()=>void, isRunning:()=>boolean, run:(files:any[], ignored?:number)=>Promise<void>}}
 */
export function setupPhotoCheckUi(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = $('photos-panel');
  const fileInput = /** @type {HTMLInputElement} */ ($('photos-input'));
  const dirInput = /** @type {HTMLInputElement} */ ($('photos-dir-input'));
  const emptyEl = $('photos-empty'), progressBox = $('photos-progress');
  const bar = /** @type {HTMLProgressElement} */ ($('photos-bar'));
  const lineEl = $('photos-line'), resultEl = $('photos-result'), helpEl = /** @type {HTMLDetailsElement} */ ($('photos-help'));
  const cancelBtn = /** @type {HTMLButtonElement} */ ($('photos-cancel'));
  const pickers = [$('photos-pick'), $('photos-pick-dir')];

  /** @type {Worker|null} */ let worker = null;
  let running = false;
  /** Jeton de l'exécution en cours : un message tardif d'un ancien Worker est ignoré. */
  let runId = 0;
  /** @type {ReturnType<typeof setTimeout>|null} */ let cancelTimer = null;

  // Le choix d'un dossier n'a de sens que sur ordinateur (pointeur précis) ; masqué sur téléphone, comme pour l'import.
  const fine = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (!fine || !('webkitdirectory' in dirInput)) $('photos-pick-dir').hidden = true;

  /** @param {boolean} on */
  function setBusy(on) {
    running = on;
    for (const p of pickers) p.classList.toggle('disabled', on);
    fileInput.disabled = on; dirInput.disabled = on;
  }

  /** Remet l'écran à l'état vide (aucun résultat conservé). */
  function resetView() {
    emptyEl.hidden = false; progressBox.hidden = true; resultEl.hidden = true; resultEl.replaceChildren();
    helpEl.open = false;
  }

  /** Arrête le Worker et libère l'exécution en cours. */
  function stopWorker() {
    runId++;
    if (cancelTimer) { clearTimeout(cancelTimer); cancelTimer = null; }
    try { if (worker) worker.terminate(); } catch (e) { console.debug('photo-check-ui | arrêt du worker (déjà arrêté) | ' + (e instanceof Error ? e.message : String(e))); }
    worker = null;
    setBusy(false);
  }

  /** @param {string} text @param {boolean} [isErr] */
  function showMessage(text, isErr = false) {
    emptyEl.hidden = true; progressBox.hidden = true;
    resultEl.hidden = false; resultEl.replaceChildren();
    const p = document.createElement('p'); if (isErr) p.className = 'err'; p.textContent = text;
    resultEl.appendChild(p);
  }

  /**
   * Affiche le résultat final.
   * @param {any} summary data de summarizePhotoResults
   * @param {{ignored:number, ms:number}} extra
   */
  function showResult(summary, extra) {
    emptyEl.hidden = true; progressBox.hidden = true;
    resultEl.hidden = false; resultEl.replaceChildren();
    const t = describeSummary(summary);
    const card = document.createElement('div'); card.className = 'verdict ' + t.kind;
    const h = document.createElement('h3'); h.textContent = t.title;
    const s = document.createElement('p'); s.className = 'verdict-sentence'; s.textContent = t.sentence;
    const x = document.createElement('p'); x.textContent = t.text;
    card.append(h, s, x);
    resultEl.appendChild(card);
    const dl = document.createElement('dl'); dl.className = 'counts';
    for (const [label, v] of t.rows) {
      const dt = document.createElement('dt'); dt.textContent = label;
      const dd = document.createElement('dd'); dd.textContent = v;
      dl.append(dt, dd);
    }
    if (extra.ignored > 0) {
      const dt = document.createElement('dt'); dt.textContent = 'Fichiers ignorés (pas des images)';
      const dd = document.createElement('dd'); dd.textContent = fmtInt(extra.ignored);
      dl.append(dt, dd);
    }
    resultEl.appendChild(dl);
    const dur = document.createElement('p');
    const sec = extra.ms / 1000;
    dur.textContent = sec < 1 ? 'Durée : moins d\'une seconde.' : `Durée : ${sec < 10 ? sec.toFixed(1).replace('.', ',') : Math.round(sec)} s.`;
    resultEl.appendChild(dur);
    const priv = document.createElement('p'); priv.className = 'note';
    priv.textContent = 'Rien n\'a été enregistré : ni photo, ni position, ni nom de fichier. Ce résultat disparaît quand vous fermez cet écran.';
    resultEl.appendChild(priv);
    if (t.showHelp) helpEl.open = true;
  }

  /**
   * Lance la vérification d'une liste de photos (appelable aussi depuis les tests).
   * @param {any[]} files fichiers déjà filtrés
   * @param {number} [ignored] fichiers écartés avant envoi
   * @returns {Promise<void>}
   */
  async function run(files, ignored = 0) {
    try {
      if (running) return;
      if (!files || files.length === 0) {
        showMessage(ignored > 0 ? 'Aucune image dans la sélection : rien à vérifier.' : 'Aucune photo choisie : rien à vérifier.', ignored > 0);
        return;
      }
      if (typeof Worker === 'undefined') { showMessage('Vérification impossible : ce navigateur ne sait pas lire les fichiers en arrière-plan.', true); return; }
      setBusy(true);
      emptyEl.hidden = true; resultEl.hidden = true; resultEl.replaceChildren();
      helpEl.open = false; // l'aide se rouvre seule si le verdict le justifie
      progressBox.hidden = false; cancelBtn.disabled = false;
      bar.max = 100; bar.value = 0;
      lineEl.textContent = 'Préparation…';
      const id = ++runId;
      const w = new Worker(new URL('./photo-worker.js', import.meta.url), { type: 'module' });
      worker = w;
      /** Termine proprement l'exécution `id` puis exécute l'affichage. @param {()=>void} then */
      const end = (then) => { if (id !== runId) return; stopWorker(); try { then(); } catch (e) { console.error('photo-check-ui | affichage impossible', e); } };
      w.onerror = (ev) => {
        console.error('photo-check-ui | erreur du worker | %s', ev.message || 'inconnue');
        end(() => showMessage('Le module de lecture des photos n\'a pas pu démarrer ou s\'est arrêté : ' + (ev.message || 'erreur inconnue'), true));
      };
      w.onmessageerror = () => end(() => showMessage('Message illisible reçu du module de lecture des photos.', true));
      w.onmessage = (ev) => {
        const m = ev.data;
        if (id !== runId) return;
        try {
          if (m.type === 'progress') {
            bar.value = m.total > 0 ? (m.processed / m.total) * 100 : 0;
            lineEl.textContent = `Photo ${fmtInt(Math.min(m.processed + 1, m.total))} sur ${fmtInt(m.total)} · ${fmtInt(m.withLocation)} avec position · ${fmtInt(m.withoutLocation)} sans`;
          } else if (m.type === 'done') {
            end(() => showResult(m.summary, { ignored, ms: m.stats && m.stats.ms ? m.stats.ms : 0 }));
          } else if (m.type === 'cancelled') {
            end(() => showMessage(`Vérification annulée après ${fmtInt(m.processed)} photo${m.processed > 1 ? 's' : ''} sur ${fmtInt(m.total)}. Rien n'a été enregistré.`));
          } else if (m.type === 'fatal') {
            console.error('photo-check-ui | échec du worker | %s', m.error);
            end(() => showMessage('Vérification interrompue : ' + m.error, true));
          }
        } catch (e) {
          console.error('photo-check-ui | traitement d\'un message du worker', e);
          end(() => showMessage('Erreur interne pendant la vérification : ' + (e instanceof Error ? e.message : String(e)), true));
        }
      };
      try { w.postMessage({ type: 'start', files }); } catch (e) {
        console.error('photo-check-ui | envoi au worker impossible', e);
        end(() => showMessage('Envoi des photos au module de lecture impossible : ' + (e instanceof Error ? e.message : String(e)), true));
      }
    } catch (e) {
      console.error('photo-check-ui | vérification interrompue par une erreur', e);
      stopWorker();
      showMessage('Vérification interrompue : ' + (e instanceof Error ? e.message : String(e)), true);
    }
  }

  /** Demande l'arrêt : le Worker s'arrête entre deux fichiers ; repli sur l'arrêt forcé si rien ne répond sous 2 s. */
  function cancel() {
    try {
      if (!running || !worker) return;
      cancelBtn.disabled = true;
      lineEl.textContent = 'Annulation…';
      const id = runId, w = worker;
      try { w.postMessage({ type: 'cancel' }); } catch (e) { console.error('photo-check-ui | annulation impossible à transmettre', e); }
      cancelTimer = setTimeout(() => {
        if (id !== runId) return;
        stopWorker();
        showMessage('Vérification annulée. Rien n\'a été enregistré.');
      }, 2000);
    } catch (e) { console.error('photo-check-ui | annulation', e); }
  }

  function open() {
    try { if (ctx.onOpen) ctx.onOpen(); } catch (e) { console.error('photo-check-ui | onOpen', e); }
    panel.hidden = false;
    if (!running) resetView();
  }
  /** Ferme l'écran : toute vérification en cours est arrêtée et le résultat effacé. */
  function close() {
    try {
      if (panel.hidden && !running) return;
      stopWorker();
      panel.hidden = true;
      resetView();
    } catch (e) { console.error('photo-check-ui | fermeture', e); }
  }

  // --- Branchements des contrôles ---
  $('btn-photos').addEventListener('click', () => { if (panel.hidden) open(); else close(); });
  $('photos-close').addEventListener('click', close);
  cancelBtn.addEventListener('click', cancel);
  for (const inp of [fileInput, dirInput]) {
    inp.addEventListener('change', () => {
      try {
        const { files, ignored } = splitPhotos(inp.files ?? []);
        inp.value = ''; // permet de re-sélectionner les mêmes photos (les File déjà extraits restent valides)
        void run(files, ignored);
      } catch (e) { console.error('photo-check-ui | sélection illisible', e); showMessage('Sélection illisible : ' + (e instanceof Error ? e.message : String(e)), true); }
    });
  }

  return { open, close, isRunning: () => running, run };
}
