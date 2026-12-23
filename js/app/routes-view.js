// @ts-check
/**
 * routes-view.js — bascule « Itinéraires » de la feuille Zones : liste puis fiche d'un itinéraire et de ses portions
 * (docs/CONCEPTION_ITINERAIRES_GPX.md §6.3, étape T9). Couche d'AFFICHAGE : ne lit ni base ni fichier ; l'état vient de routes-state.js.
 * L'état d'une portion est toujours écrit en toutes lettres et porte une forme. Tout texte passe par `textContent`.
 * Aucune exception ne sort : erreurs loguées, message affiché.
 */
import { fmtBytes, fmtDay, fmtInt } from './format.js';
import { dayKey } from '../core/progress.js';

/**
 * @typedef {Object} RoutesViewCtx
 * @property {()=>import('./routes-state.js').RoutesSnapshot|null} getSnapshot
 * @property {()=>Promise<any>} getData          noms et géométries de la copie locale
 * @property {()=>void} download                 télécharger ou mettre à jour
 * @property {()=>void} retry                    relancer le calcul
 * @property {number} doneRatio                  part d'une portion à parcourir (config routes.portionDoneRatio)
 * @property {(bbox:number[])=>void} fitBBox
 * @property {(ext:number[])=>string|null} [missingRegion]  nom de la région à installer pour avoir le fond de carte, sinon null
 * @property {()=>void} ensureHalf
 * @property {(f:{routeId:string|null, off?:boolean})=>void} [onFocus]  carte : itinéraire ouvert, null = tous, off = vue fermée
 */

/** Familles d'un itinéraire en toutes lettres. @param {string[]} f */
const famText = (f) => (f.length > 1 ? 'à pied et à vélo' : f[0] === 'velo' ? 'à vélo' : 'à pied');
/** Kilomètres lisibles (une décimale sous 100 km). @param {number} m */
export const routeKm = (m) => (m < 100000 ? (m / 1000).toFixed(1).replace('.', ',') : fmtInt(Math.round(m / 1000))) + ' km';
/** Pourcentage entier, jamais arrondi vers le haut (100 % seulement si tout est fait). @param {number} r 0..1 */
const pct = (r) => Math.floor(Math.max(0, Math.min(1, r)) * 100 + 1e-9);
/** Jour d'une date en secondes. @param {number|null} t */
const day = (t) => fmtDay(dayKey(t));
/** « 2 portions » / « 1 portion ». */
const portionsText = (/** @type {number} */ done, /** @type {number} */ total) => `${done} / ${total} portion${total > 1 ? 's' : ''}`;

/**
 * Liste triée : itinéraires commencés d'abord, puis par nom. Pure.
 * @param {any} data données chargées @param {any} result résultat du cumul (ou null)
 */
export function routeRows(data, result) {
  const byId = new Map((result && result.routes ? result.routes : []).map((/** @type {any} */ r) => [r.id, r]));
  return data.routes.map((/** @type {any} */ route) => {
    const res = /** @type {any} */ (byId.get(route.id)) ?? null;
    const started = !!res && res.portions.some((/** @type {any} */ p) => p.ratio > 0);
    return { route, res, started };
  }).sort((/** @type {any} */ a, /** @type {any} */ b) => Number(b.started) - Number(a.started) || a.route.name.localeCompare(b.route.name, 'fr'));
}

/** @param {RoutesViewCtx} ctx */
export function setupRoutesView(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const box = $('routes-box'), msgEl = $('routes-msg'), listEl = $('routes-list'), cardEl = $('route-card');
  const actEl = /** @type {HTMLButtonElement} */ ($('routes-action'));
  const barEl = /** @type {HTMLProgressElement} */ ($('routes-progress'));
  const summaryEl = $('zones-summary');
  const scrollEl = $('zones-scroll');

  let shown = false;
  /** @type {string|null} itinéraire dont la fiche est ouverte */
  let selected = null;
  /** @type {any|null} */ let data = null;
  /** version de la copie dont `data` provient */
  let dataSha = '';
  let dataLoading = false, dataError = '';
  /** @type {'download'|'retry'} */ let action = 'download';

  /** N'écrit que si le texte change (évite de répéter les annonces au lecteur d'écran). */
  function say(/** @type {string} */ t, err = false) {
    if (msgEl.textContent !== t) msgEl.textContent = t;
    msgEl.className = err ? 'err' : ''; msgEl.hidden = !t;
  }

  /** Charge (une fois par version) les noms et géométries. @param {string} sha */
  function loadData(sha) {
    if (dataLoading || (dataSha === sha && (data || dataError))) return;
    dataLoading = true; dataSha = sha; dataError = '';
    ctx.getData().then((r) => {
      if (r.ok) data = r.data; else { data = null; dataError = r.error; console.error('routes-view | itinéraires illisibles | %s', r.error); }
    }, (e) => { data = null; dataError = 'lecture impossible'; console.error('routes-view | itinéraires illisibles', e); })
      .finally(() => { dataLoading = false; if (shown) { render(); if (ctx.onFocus) ctx.onFocus({ routeId: selected }); } });
  }

  /** Message, barre et bouton selon l'état. @param {import('./routes-state.js').RoutesSnapshot} s */
  function status(s) {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    let text = '', err = false;
    /** @type {string} */ let btn = '';
    /** @type {{v:number,max:number}|null} */ let prog = null;
    action = 'download';
    if (s.download) {
      text = `Téléchargement des itinéraires… ${fmtBytes(s.download.loaded)} sur ${fmtBytes(s.download.total)}`;
      prog = { v: s.download.loaded, max: s.download.total || 1 };
    } else if (s.status === 'absent') {
      if (s.downloadError) { text = 'Téléchargement impossible : ' + s.downloadError; err = true; btn = 'Réessayer'; }
      else { text = 'Les itinéraires ne sont pas encore sur ce téléphone. Une fois téléchargés, ils marchent hors ligne.'; btn = `Télécharger les itinéraires (${fmtBytes(s.bytes)})`; }
      if (offline) text += ' Vous êtes hors ligne : connectez-vous pour les télécharger.';
    } else {
      if (s.deferred) {
        // Calcul reporté : dire pourquoi, sans laisser croire qu'il tourne.
        text = `${s.result ? 'La progression sera mise à jour' : 'La progression n\'est pas encore calculée : elle le sera'} plus tard (${s.deferred}).`;
      } else if (s.status === 'loading') {
        text = s.progress ? `Calcul… ${fmtInt(s.progress.done)} / ${fmtInt(s.progress.total)} sorties` : 'Calcul en cours…';
        if (s.progress) prog = { v: s.progress.done, max: s.progress.total || 1 };
      } else if (s.status === 'error') { text = 'Calcul des itinéraires impossible : ' + s.error; err = true; btn = 'Réessayer'; action = 'retry'; }
      if (s.updateAvailable && s.status !== 'error') {
        if (s.downloadError) { text = `Mise à jour impossible (${s.downloadError}). La version précédente reste utilisée.`; err = true; }
        else text = (text ? text + ' ' : '') + 'Une nouvelle version des itinéraires est disponible.';
        if (offline) text += ' Vous êtes hors ligne.';
        btn = `Mettre à jour (${fmtBytes(s.bytes)})`;
      }
    }
    if (dataError && !err) { text = 'Itinéraires illisibles : ' + dataError; err = true; btn = 'Réessayer'; action = 'retry'; }
    say(text, err);
    barEl.hidden = !prog;
    if (prog) { barEl.max = prog.max; barEl.value = prog.v; }
    actEl.hidden = !btn; actEl.textContent = btn;
  }

  /** Barre de progression (réutilise `.pbar`). @param {number} r 0..1 */
  function bar(r) {
    const b = document.createElement('div'); b.className = 'pbar';
    const i = document.createElement('i'); i.style.width = (Math.max(r > 0 ? 0.01 : 0, Math.min(1, r)) * 100).toFixed(1) + '%';
    b.appendChild(i);
    return b;
  }

  /** @param {string} tag @param {string} cls @param {string} text */
  function el(tag, cls, text) { const n = document.createElement(tag); n.className = cls; n.textContent = text; return n; }

  /** Ligne de la liste. @param {{route:any, res:any}} row */
  function routeRow({ route, res }) {
    const li = document.createElement('li');
    const b = /** @type {HTMLButtonElement} */ (el('button', 'zrow drow', '')); b.type = 'button'; b.dataset.route = route.id;
    const total = route.portions.length, done = res ? res.portionsDone : 0, ratio = res ? res.ratio : 0;
    const sub = `${portionsText(done, total)} · ${pct(ratio)} %${res && res.done ? ' · terminé' : ''}`;
    const top = el('div', 'ztop', '');
    const go = el('span', 'zgo', '›'); go.setAttribute('aria-hidden', 'true');
    top.append(el('span', 'zname', route.name), go);
    b.append(top, el('div', 'rfam', `${route.ref} · ${famText(route.families)} · ${routeKm(route.lenM)}`), bar(ratio), el('div', 'zsub', sub));
    b.setAttribute('aria-label', `${route.name}, ${famText(route.families)}, ${routeKm(route.lenM)}, ${sub}`);
    b.addEventListener('click', () => openRoute(route.id));
    li.appendChild(b);
    return li;
  }

  /** Ligne d'une portion. @param {any} portion @param {any} res */
  function portionRow(portion, res) {
    const li = document.createElement('li');
    const b = /** @type {HTMLButtonElement} */ (el('button', 'zrow drow', '')); b.type = 'button'; b.dataset.portion = portion.id;
    const [cls, state] = res && res.done ? ['s-habitue', `Validée${res.doneAt === null ? '' : ' le ' + day(res.doneAt)}`]
      : res && res.ratio > 0 ? ['s-entame', `Commencée : ${pct(res.ratio)} % sur ${pct(ctx.doneRatio)} % requis`] : ['s-inconnu', 'À faire'];
    const chip = el('span', 'dstate ' + cls, '');
    const mark = el('i', 'dmark', ''); mark.setAttribute('aria-hidden', 'true');
    chip.append(mark, state);
    b.append(el('div', 'zname', portion.name), chip, el('div', 'zsub', routeKm(portion.lenM)));
    b.setAttribute('aria-label', `${portion.name}, ${routeKm(portion.lenM)}, ${state}. Toucher pour la voir sur la carte.`);
    b.addEventListener('click', () => { ctx.ensureHalf(); ctx.fitBBox(portion.ext); });
    li.appendChild(b);
    return li;
  }

  /** Fiche de l'itinéraire ouvert. @param {any} route @param {any} res */
  function renderCard(route, res) {
    const head = el('div', 'card-head', '');
    const h = el('h3', '', route.name); h.id = 'route-card-title'; h.tabIndex = -1;
    const back = /** @type {HTMLButtonElement} */ (el('button', 'btn small', 'Retour à la liste')); back.type = 'button';
    back.addEventListener('click', closeRoute);
    head.append(h, back);
    const ratio = res ? res.ratio : 0;
    const lines = el('div', 'lines', `${routeKm(res ? res.doneM : 0)} validés sur ${routeKm(route.lenM)} · ${pct(ratio)} %`);
    cardEl.setAttribute('role', 'region'); cardEl.setAttribute('aria-labelledby', 'route-card-title');
    cardEl.append(head);
    const missing = ctx.missingRegion ? ctx.missingRegion(route.ext) : null;
    if (missing) {
      // Le tracé s'affiche quand même ; le bouton ouvre l'écran Régions existant.
      const note = el('p', 'note', `Pas de fond de carte ici : installez la région ${missing}. `);
      const b = /** @type {HTMLButtonElement} */ (el('button', 'btn small', 'Voir les régions')); b.type = 'button';
      b.addEventListener('click', () => $('btn-regions').click());
      note.appendChild(b); cardEl.append(note);
    }
    cardEl.append(el('div', 'sub', `${route.ref} · ${famText(route.families)}`), bar(ratio), lines, el('div', 'lines', portionsText(res ? res.portionsDone : 0, route.portions.length)));
    if (res && res.done) cardEl.appendChild(el('div', 'mastery-line mastered', res.doneAt === null ? 'Terminé' : `Terminé le ${day(res.doneAt)}`));
    const ul = el('ul', 'rportions', '');
    route.portions.forEach((/** @type {any} */ p, /** @type {number} */ i) => ul.appendChild(portionRow(p, res ? res.portions[i] : null)));
    const src = route.source;
    const foot = el('p', 'note rsource', `Origine : ${src.origine} · Licence : ${src.licence}`);
    // L'adresse vient du fichier publié, déjà limitée à http(s) par loadRoutes ; ouverte seulement si l'utilisateur la touche.
    if (src.url) {
      const a = /** @type {HTMLAnchorElement} */ (el('a', '', 'Voir la source')); a.href = src.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      foot.append(' · ', a);
    }
    cardEl.append(ul, foot);
  }

  /** Redessine la vue (le focus clavier reste sur le même itinéraire ou la même portion). */
  function render() {
    try {
      if (!shown) return;
      const s = ctx.getSnapshot();
      if (!s || s.status === 'off') { listEl.replaceChildren(); cardEl.replaceChildren(); cardEl.hidden = true; actEl.hidden = true; barEl.hidden = true; say(''); return; }
      if (s.sha256) loadData(s.sha256); else { data = null; dataSha = ''; dataError = ''; selected = null; }
      status(s);
      const active = /** @type {any} */ (document.activeElement);
      const keep = active && active.dataset && box.contains(active) ? (active.dataset.route ? ['route', active.dataset.route] : active.dataset.portion ? ['portion', active.dataset.portion] : null) : null;
      listEl.replaceChildren(); cardEl.replaceChildren();
      const rows = data && s.sha256 ? routeRows(data, s.result) : [];
      const cur = rows.find((r) => r.route.id === selected) ?? null;
      if (selected && data && !cur) selected = null; // itinéraire retiré par une mise à jour
      listEl.hidden = !!cur; cardEl.hidden = !cur;
      if (cur) {
        renderCard(cur.route, cur.res);
        summaryEl.textContent = `${cur.route.name} : ${pct(cur.res ? cur.res.ratio : 0)} %`;
      } else {
        for (const r of rows) listEl.appendChild(routeRow(r));
        const started = rows.filter((r) => r.started).length;
        summaryEl.textContent = rows.length ? `${rows.length} itinéraire${rows.length > 1 ? 's' : ''} · ${started} commencé${started > 1 ? 's' : ''}` : s.status === 'absent' ? 'Itinéraires : à télécharger' : 'Itinéraires';
      }
      summaryEl.removeAttribute('title');
      if (keep) {
        const t = /** @type {any} */ (Array.from(box.querySelectorAll(`[data-${keep[0]}]`)).find((x) => /** @type {any} */ (x).dataset[keep[0]] === keep[1]));
        if (t) t.focus({ preventScroll: true });
      }
    } catch (e) {
      console.error('routes-view | affichage impossible', e);
      say('Affichage impossible : ' + (e instanceof Error ? e.message : String(e)), true);
    }
  }

  /** Ouvre la fiche d'un itinéraire : carte recadrée, feuille à mi-hauteur, focus sur le titre. @param {string} id */
  function openRoute(id) {
    try {
      selected = id;
      ctx.ensureHalf();
      render();
      scrollEl.scrollTop = 0;
      const h = cardEl.querySelector('h3'); if (h) /** @type {HTMLElement} */ (h).focus({ preventScroll: true });
      if (ctx.onFocus) ctx.onFocus({ routeId: id });
      const i = data ? data.routes.findIndex((/** @type {any} */ r) => r.id === id) : -1;
      if (i >= 0) ctx.fitBBox(data.routes[i].ext);
    } catch (e) { console.error('routes-view | ouverture de la fiche impossible', e); }
  }

  /** Revient à la liste (le focus retrouve la ligne ouverte). */
  function closeRoute() {
    try {
      const was = selected;
      selected = null;
      if (ctx.onFocus) ctx.onFocus({ routeId: null });
      render();
      scrollEl.scrollTop = 0;
      const r = /** @type {any} */ (Array.from(listEl.querySelectorAll('[data-route]')).find((x) => /** @type {any} */ (x).dataset.route === was));
      if (r) r.focus();
    } catch (e) { console.error('routes-view | fermeture de la fiche impossible', e); }
  }

  try {
    actEl.addEventListener('click', () => { if (action === 'retry') { dataError = ''; dataSha = ''; ctx.retry(); render(); } else ctx.download(); });
    if (typeof window !== 'undefined') { window.addEventListener('online', () => render()); window.addEventListener('offline', () => render()); }
  } catch (e) { console.error('routes-view | boutons indisponibles', e); }

  return {
    /** Affiche la vue ; la carte montre les tracés. */
    show() { shown = true; box.hidden = false; render(); if (ctx.onFocus) ctx.onFocus({ routeId: selected }); },
    /** Masque la vue ; la carte retire les tracés. */
    hide() { shown = false; box.hidden = true; if (ctx.onFocus) ctx.onFocus({ routeId: null, off: true }); },
    /** Nouvel état du contrôleur. */
    update() { if (shown) render(); },
  };
}
