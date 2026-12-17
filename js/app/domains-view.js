// @ts-check
/**
 * domains-view.js — bascule « Domaines skiables » de la feuille Zones : liste des domaines puis fiche d'un domaine
 * (docs/SPEC_DOMAINE_SKI.md §6, étape D7). Couche d'AFFICHAGE : ne lit ni base ni fichier ; l'état vient de domains-state.js (résultat de
 * `replayDomains`, déjà calculé hors du fil principal) et le détail (noms, difficultés, géométries) de `getData()` (domaines.json parsé,
 * chargé seulement quand on ouvre une fiche ou le tri « près du centre »).
 *
 * Liste : une ligne par domaine (nom, %, barre, état EN TOUTES LETTRES inconnu / entamé / habitué / maîtrisé, pistes a/b, remontées c/d,
 * médailles m/n, « partie française » si partiel) ; tri (%, état, reste à faire, nom, près du centre de la carte) et filtre (état) comme les
 * communes ; mini-domaines en fin de liste (domains-model.js).
 *
 * Fiche : % en grand, état, barre ; secteurs (Chamonix) cliquables = filtre des listes + recadrage ; « Pistes à faire » groupées par couleur de
 * difficulté (couleur + nom + forme : jamais la couleur seule), « Pistes faites », « Remontées », « Médailles » (le NOM d'une médaille n'apparaît
 * qu'après sa validation) ; étapes franchies datées ; mention honnête : seuils non calibrés sur de vraies sorties.
 *
 * Aucune XP, aucun badge de domaine. Tout texte passe par `textContent`. Aucune exception ne sort : erreurs loguées, message affiché.
 */
import { fmtPct, fmtInt, fmtDay, fmtKm } from './format.js';
import { DIFF_GROUPS, stateLabel, filterDomains, sortDomains, groupPistes } from './domains-model.js';

/** Libellés des types de remontée (valeurs `kind` de domaines.json). */
const LIFT_KINDS = /** @type {Record<string,string>} */ ({
  cable_car: 'téléphérique', gondola: 'télécabine', mixed_lift: 'télésiège-télécabine', chair_lift: 'télésiège',
  drag_lift: 'téléski', 't-bar': 'téléski à ancre', 'j-bar': 'téléski', platter: 'téléski à assiette', funicular: 'funiculaire',
});
/** Plafond des lignes affichées par liste d'une fiche (la hauteur du défilement reste bornée) ; le reste est annoncé en une ligne. */
const CAP = 30;

/** Pourcentage 0..100 -> texte. @param {number} p */
const pctTxt = (p) => fmtPct(p / 100);

/**
 * @typedef {Object} DomainsViewCtx
 * @property {()=>import('./domains-state.js').DomainsSnapshot|null} getSnapshot
 * @property {()=>Promise<{ok:true,error:null,data:any}|{ok:false,error:string,data:null}>} getData  domaines.json parsé (à la demande)
 * @property {(bbox:number[])=>void} fitBBox   recadre la carte sur [minLon, minLat, maxLon, maxLat] (marges de la feuille comprises)
 * @property {()=>void} ensureHalf             feuille réduite ou pleine : la ramène à mi-hauteur (la fiche et la carte restent visibles)
 * @property {()=>{lat:number,lon:number}} getCenter  centre de la carte (tri « près du centre »)
 * @property {(f:{domainId:string|null, sectorId:string|null, off?:boolean})=>void} [onFocus]  domaine / secteur affiché en fiche (carte, D8) ; nulls = aucun (vue d'ensemble) ; `off` : la bascule n'est plus affichée (la carte retire les tracés)
 */

/**
 * @param {DomainsViewCtx} ctx
 * @returns {{show:()=>void, hide:()=>void, update:()=>void, isShown:()=>boolean, openDomain:(id:string)=>void, closeDomain:()=>void}}
 */
export function setupDomainsView(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const box = $('domains-box'), listEl = $('domains-list'), cardEl = $('domain-card'), msgEl = $('domains-msg'), ctlEl = $('domains-controls');
  const sortEl = /** @type {HTMLSelectElement} */ ($('domains-sort'));
  const filterEl = /** @type {HTMLSelectElement} */ ($('domains-filter'));
  const searchEl = /** @type {HTMLInputElement} */ ($('domains-search'));
  const summaryEl = $('zones-summary');
  const scrollEl = $('zones-scroll');

  let shown = false;
  /** @type {string|null} domaine dont la fiche est ouverte */
  let selected = null;
  /** @type {string|null} secteur filtré dans la fiche */
  let sectorId = null;
  /** @type {any|null} données parsées de domaines.json (null tant qu'elles ne sont pas chargées) */
  let data = null;
  /** @type {Promise<any>|null} */
  let dataLoading = null;
  let dataError = '';
  /** À l'ouverture d'une fiche, le focus va au titre (lecteur d'écran, clavier) ; il y reste même si la fiche est redessinée à l'arrivée des données. */
  let focusTitle = false;
  const warned = new Set();
  /** @param {string} what @param {unknown} e */
  function warnOnce(what, e) { if (!warned.has(what)) { warned.add(what); console.error('domains-view | %s', what, e); } }

  /** @param {string} t @param {boolean} [err] */
  function say(t, err = false) { msgEl.textContent = t; msgEl.className = err ? 'err' : ''; msgEl.hidden = !t; }

  /** Charge (une fois) le détail de domaines.json ; relance l'affichage à l'arrivée. @returns {Promise<void>} */
  function loadData() {
    if (data || dataLoading) return dataLoading ?? Promise.resolve();
    dataLoading = ctx.getData().then((r) => {
      if (r.ok) { data = r.data; dataError = ''; } else { dataError = r.error; console.error('domains-view | détail des domaines indisponible | %s', r.error); }
    }, (e) => { dataError = 'chargement impossible'; console.error('domains-view | détail des domaines indisponible', e); })
      .finally(() => { dataLoading = null; if (shown) render(); });
    return dataLoading;
  }

  /** Barre de progression (réutilise `.pbar`). @param {number} pct 0..100 */
  function bar(pct) {
    const b = document.createElement('div'); b.className = 'pbar';
    const i = document.createElement('i'); i.style.width = Math.max(pct > 0 ? 1 : 0, Math.min(100, pct)).toFixed(1) + '%';
    b.appendChild(i);
    return b;
  }

  /**
   * Pastille d'état : mot en toutes lettres + forme (cercle vide, demi, plein, médaille dorée) : l'état n'est jamais porté par la couleur seule.
   * @param {string} state
   */
  function chip(state) {
    const s = document.createElement('span'); s.className = 'dstate s-' + state;
    const m = document.createElement('i'); m.className = 'dmark'; m.setAttribute('aria-hidden', 'true');
    s.append(m, stateLabel(state));
    return s;
  }

  /** Marque de difficulté : forme + couleur (la forme suffit en niveaux de gris). @param {(typeof DIFF_GROUPS)[number]} g */
  function diffMark(g) {
    const m = document.createElement('i'); m.className = 'dg dg-' + g.shape; m.style.setProperty('--dgc', g.color); m.setAttribute('aria-hidden', 'true');
    return m;
  }

  /** @param {{done:number,total:number}} c */
  const frac = (c) => `${c.done}/${c.total}`;

  /** Ligne de texte secondaire d'un domaine. @param {any} d */
  function counts(d) {
    return `pistes ${frac(d.pistes)} · remontées ${frac(d.lifts)} · médailles ${frac(d.medals)}`;
  }

  /** Distance (km) du centre de la carte au centre de l'emprise d'un domaine (tri « près du centre »). */
  function distFn() {
    const c = ctx.getCenter();
    return (/** @type {any} */ d) => {
      const i = data ? data.domainById.get(d.id) : undefined;
      if (i === undefined) return Infinity;
      const e = data.domains[i].ext;
      const lat = (e[1] + e[3]) / 2, lon = (e[0] + e[2]) / 2;
      const dy = (lat - c.lat) * 111.32, dx = (lon - c.lon) * 111.32 * Math.cos((c.lat * Math.PI) / 180);
      return Math.hypot(dx, dy);
    };
  }

  /** Ligne de la liste. @param {any} d */
  function row(d) {
    const li = document.createElement('li');
    const b = document.createElement('button'); b.type = 'button'; b.className = 'zrow drow'; b.dataset.domain = d.id;
    b.setAttribute('aria-label', `${d.name}, ${pctTxt(d.pct)}, ${stateLabel(d.state)}. ${counts(d)}${d.partial ? ', partie française' : ''}`);
    const top = document.createElement('div'); top.className = 'ztop';
    const nm = document.createElement('span'); nm.className = 'zname'; nm.textContent = d.name;
    const pc = document.createElement('span'); pc.className = 'zpct'; pc.textContent = pctTxt(d.pct);
    const go = document.createElement('span'); go.className = 'zgo'; go.setAttribute('aria-hidden', 'true'); go.textContent = '›';
    top.append(nm, pc, go);
    const mid = document.createElement('div'); mid.className = 'dmid'; mid.appendChild(chip(d.state));
    if (d.partial) { const p = document.createElement('span'); p.className = 'dpartial'; p.textContent = 'partie française'; mid.appendChild(p); }
    const sub = document.createElement('div'); sub.className = 'zsub'; sub.textContent = counts(d);
    b.append(top, bar(d.pct), mid, sub);
    b.addEventListener('click', () => openDomain(d.id));
    li.appendChild(b);
    return li;
  }

  /** Affichage de la liste (ou de la fiche si un domaine est ouvert). */
  function render() {
    try {
      if (!shown) return;
      const snap = ctx.getSnapshot();
      if (selected) { renderCard(); return; } // fiche ouverte : elle se réaffiche avec le nouvel état
      cardEl.hidden = true; cardEl.replaceChildren();
      ctlEl.hidden = false; listEl.hidden = false;
      if (!snap || snap.status === 'none' || snap.status === 'off') {
        listEl.replaceChildren(); summaryEl.textContent = 'Domaines skiables : aucune sortie de ski'; summaryEl.removeAttribute('title');
        say('Aucune sortie de ski enregistrée : importez une sortie de ski pour voir les domaines.');
        return;
      }
      if (snap.status === 'unavailable') {
        // Paquet Alpes non installé : invitation, pas une erreur.
        listEl.replaceChildren(); summaryEl.textContent = 'Domaines skiables : région non installée'; summaryEl.removeAttribute('title');
        say(snap.error || 'Installe Auvergne-Rhône-Alpes dans Régions.');
        return;
      }
      if (snap.status === 'error' && !snap.result) {
        listEl.replaceChildren(); summaryEl.textContent = 'Domaines skiables : indisponibles';
        say('Calcul des domaines impossible : ' + snap.error + ' Les communes restent disponibles.', true);
        return;
      }
      if (!snap.result) {
        listEl.replaceChildren(); summaryEl.textContent = 'Domaines skiables : calcul en cours…';
        say('Calcul des domaines en cours…');
        return;
      }
      const all = /** @type {any[]} */ (snap.result.domains);
      const nStarted = all.filter((d) => d.state === 'entame').length, nHab = all.filter((d) => d.state === 'habitue').length, nMas = all.filter((d) => d.state === 'maitrise').length;
      summaryEl.textContent = `${all.length} domaines · ${nStarted} entamé${nStarted > 1 ? 's' : ''} · ${nHab} habitué${nHab > 1 ? 's' : ''} · ${nMas} maîtrisé${nMas > 1 ? 's' : ''}`;
      summaryEl.title = 'Pourcentage = (pistes validées + remontées prises) / (pistes + remontées) ; seuils non calibrés sur de vraies sorties.';
      const key = /** @type {any} */ (sortEl.value);
      if (key === 'near' && !data) void loadData(); // la position des domaines vient de domaines.json
      const items = sortDomains(filterDomains(all, /** @type {any} */ (filterEl.value), searchEl.value), key === 'near' && !data ? 'pctDesc' : key, { distKm: distFn() });
      const frag = document.createDocumentFragment();
      const h = document.createElement('li'); h.className = 'zlevel';
      h.textContent = `Domaines skiables · ${items.length}${items.length !== all.length ? ' sur ' + all.length : ''}`;
      frag.appendChild(h);
      for (const d of items) frag.appendChild(row(d));
      const note = document.createElement('li'); note.className = 'dnote note';
      note.textContent = "Les domaines viennent d'OpenStreetMap. Les seuils de validation ne sont pas encore calibrés sur de vraies sorties de ski : les pourcentages peuvent évoluer.";
      frag.appendChild(note);
      listEl.replaceChildren(frag);
      const parts = [];
      if (key === 'near' && !data) parts.push(dataError ? 'Tri « près du centre » indisponible (' + dataError + ').' : 'Distances en cours de chargement…');
      if (key === 'near' && data) parts.push('Autour du centre de la carte.');
      if (snap.status === 'loading') parts.push('Mise à jour en cours…');
      if (snap.status === 'error') parts.push('Dernière mise à jour impossible : ' + snap.error);
      if (items.length === 0) parts.push(searchEl.value.trim() ? 'Aucun domaine ne correspond à la recherche.' : 'Aucun domaine à ce filtre.');
      say(parts.join(' '), snap.status === 'error');
    } catch (e) {
      console.error('domains-view | affichage de la liste impossible', e);
      say('Affichage impossible : ' + (e instanceof Error ? e.message : String(e)), true);
    }
  }

  /** Emprise [minLon, minLat, maxLon, maxLat] des éléments d'un secteur. @param {any} d domaine (parsé) @param {string} sid */
  function sectorBBox(d, sid) {
    let a = Infinity, b = Infinity, c = -Infinity, e = -Infinity;
    const grow = (/** @type {number[][]} */ pts) => { for (const p of pts) { if (p[1] < a) a = p[1]; if (p[1] > c) c = p[1]; if (p[0] < b) b = p[0]; if (p[0] > e) e = p[0]; } };
    for (const gi of d.pistes) { const p = data.pistes[gi]; if (p.sector === sid) for (const part of p.parts) grow(part); }
    for (const gi of d.lifts) { const l = data.lifts[gi]; if (l.sector === sid) grow(l.pts); }
    return Number.isFinite(a) ? [a, b, c, e] : d.ext;
  }

  /**
   * Bloc dépliable (`<details>`) avec titre et contenu.
   * @param {string} title @param {HTMLElement[]} body @param {boolean} [open]
   */
  function section(title, body, open = false) {
    const det = document.createElement('details'); det.className = 'dsec'; det.open = open;
    const sum = document.createElement('summary'); sum.textContent = title;
    det.append(sum, ...body);
    return det;
  }

  /** Liste à puces plafonnée. @param {{text:string, sub?:string}[]} items @param {string} [cls] */
  function ul(items, cls = '') {
    const u = document.createElement('ul'); u.className = 'dlist ' + cls;
    for (const it of items.slice(0, CAP)) {
      const li = document.createElement('li');
      const t = document.createElement('span'); t.className = 'dl-t'; t.textContent = it.text; li.appendChild(t);
      if (it.sub) { const s = document.createElement('span'); s.className = 'dl-s'; s.textContent = it.sub; li.appendChild(s); }
      u.appendChild(li);
    }
    if (items.length > CAP) { const li = document.createElement('li'); li.className = 'dl-more'; li.textContent = `… et ${items.length - CAP} autres.`; u.appendChild(li); }
    return u;
  }

  /** Fiche du domaine sélectionné. */
  function renderCard() {
    try {
      const snap = ctx.getSnapshot();
      const res = snap && snap.result ? /** @type {any[]} */ (snap.result.domains).find((x) => x.id === selected) : null;
      ctlEl.hidden = true; listEl.hidden = true; msgEl.hidden = true;
      cardEl.replaceChildren(); cardEl.hidden = false;
      if (!res) { closeDomain(); return; }
      const head = document.createElement('div'); head.className = 'card-head';
      const h = document.createElement('h3'); h.textContent = res.name; h.tabIndex = -1; h.id = 'domain-card-title';
      const back = document.createElement('button'); back.type = 'button'; back.className = 'btn small'; back.textContent = 'Retour à la liste';
      back.addEventListener('click', closeDomain);
      head.append(h, back);
      cardEl.setAttribute('role', 'region'); cardEl.setAttribute('aria-labelledby', 'domain-card-title');
      const sub = document.createElement('div'); sub.className = 'sub';
      sub.textContent = "Domaine skiable d'après OpenStreetMap" + (res.partial ? ' · partie française seulement : 100 % porte sur les pistes et remontées françaises' : '');
      const bigRow = document.createElement('div'); bigRow.className = 'dbig';
      const big = document.createElement('div'); big.className = 'big'; big.textContent = pctTxt(res.pct);
      bigRow.append(big, chip(res.state));
      const lines = document.createElement('div'); lines.className = 'lines';
      for (const t of [`Pistes validées : ${frac(res.pistes)}`, `Remontées prises : ${frac(res.lifts)}`, `Médailles : ${frac(res.medals)}`]) { const d = document.createElement('div'); d.textContent = t; lines.appendChild(d); }
      cardEl.append(head, sub, bigRow, bar(res.pct), lines);
      if (res.masteredAt && res.masteredAt.date) { const m = document.createElement('div'); m.className = 'mastery-line mastered'; m.textContent = `Maîtrisé le ${fmtDay(res.masteredAt.date)}`; cardEl.appendChild(m); }
      if (res.tiers && res.tiers.length) {
        const t = document.createElement('div'); t.className = 'dtiers';
        t.textContent = 'Étapes franchies : ' + res.tiers.map((/** @type {any} */ x) => `${x.pct} %${x.date ? ' (' + fmtDay(x.date) + ')' : ''}`).join(' · ');
        cardEl.appendChild(t);
      }
      if (!data) {
        const w = document.createElement('p'); w.className = 'note'; w.setAttribute('role', 'status');
        w.textContent = dataError ? 'Détail des pistes indisponible : ' + dataError : 'Chargement du détail des pistes…';
        cardEl.appendChild(w);
        if (!dataError) void loadData();
      } else renderDetail(res);
      const act = document.createElement('div'); act.className = 'btn-row';
      const fit = document.createElement('button'); fit.type = 'button'; fit.className = 'btn small'; fit.textContent = 'Recadrer sur le domaine';
      fit.addEventListener('click', () => { const i = data ? data.domainById.get(res.id) : undefined; if (i !== undefined) ctx.fitBBox(data.domains[i].ext); });
      const back2 = document.createElement('button'); back2.type = 'button'; back2.className = 'btn small'; back2.textContent = 'Retour à la liste'; back2.addEventListener('click', closeDomain);
      act.append(fit, back2);
      const honest = document.createElement('p'); honest.className = 'note'; honest.textContent = "Les seuils de validation (tolérance de 42 m, 80 % d'une piste, remontée de gare à gare) ne sont pas encore calibrés sur de vraies sorties de ski.";
      cardEl.append(honest, act);
      summaryEl.textContent = `${res.name} : ${pctTxt(res.pct)} · ${stateLabel(res.state)}`;
      if (focusTitle) { h.focus({ preventScroll: true }); if (data || dataError) focusTitle = false; }
    } catch (e) {
      console.error('domains-view | fiche impossible', e);
      cardEl.replaceChildren(); const m = document.createElement('p'); m.className = 'err'; m.textContent = 'Fiche impossible : ' + (e instanceof Error ? e.message : String(e)); cardEl.appendChild(m);
    }
  }

  /** Secteurs, pistes, remontées et médailles (données parsées nécessaires). @param {any} res */
  function renderDetail(res) {
    const di = data.domainById.get(res.id);
    if (di === undefined) { const m = document.createElement('p'); m.className = 'note'; m.textContent = 'Ce domaine est absent des données chargées.'; cardEl.appendChild(m); return; }
    const d = data.domains[di];
    // --- Secteurs (Chamonix) : toucher = filtre des listes + recadrage ; retoucher = tout le domaine.
    if (res.sectors.length > 0) {
      const wrap = document.createElement('div'); wrap.className = 'dsectors'; wrap.setAttribute('role', 'group'); wrap.setAttribute('aria-label', 'Secteurs du domaine');
      const t = document.createElement('div'); t.className = 'dsec-title'; t.textContent = `Secteurs · ${res.sectors.length}`; wrap.appendChild(t);
      for (const s of res.sectors) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'dsector'; b.dataset.sector = s.id; b.setAttribute('aria-pressed', String(sectorId === s.id));
        const tot = s.pistes.total + s.lifts.total, done = s.pistes.done + s.lifts.done;
        const st = tot > 0 && done >= tot ? 'Terminé' : done > 0 ? 'En cours' : 'Pas commencé';
        const top = document.createElement('div'); top.className = 'ztop';
        const nm = document.createElement('span'); nm.className = 'zname'; nm.textContent = s.name;
        const pc = document.createElement('span'); pc.className = 'zpct'; pc.textContent = pctTxt(s.pct);
        top.append(nm, pc);
        const sb = document.createElement('div'); sb.className = 'zsub'; sb.textContent = `${st} · pistes ${frac(s.pistes)} · remontées ${frac(s.lifts)}${s.doneAt && s.doneAt.date ? ' · terminé le ' + fmtDay(s.doneAt.date) : ''}`;
        b.append(top, bar(s.pct), sb);
        b.setAttribute('aria-label', `Secteur ${s.name}, ${pctTxt(s.pct)}, ${st}. ${sectorId === s.id ? 'Filtre actif : toucher pour revenir à tout le domaine.' : 'Toucher pour filtrer les listes et recadrer.'}`);
        b.addEventListener('click', () => {
          sectorId = sectorId === s.id ? null : s.id;
          if (ctx.onFocus) ctx.onFocus({ domainId: res.id, sectorId });
          ctx.fitBBox(sectorId ? sectorBBox(d, sectorId) : d.ext);
          renderCard();
          const again = Array.from(cardEl.querySelectorAll('.dsector')).find((x) => /** @type {HTMLElement} */ (x).dataset.sector === s.id); // le focus reste sur le secteur touché
          if (again) /** @type {HTMLElement} */ (again).focus();
        });
        wrap.appendChild(b);
      }
      cardEl.appendChild(wrap);
    }
    const scope = sectorId ? res.sectors.find((/** @type {any} */ s) => s.id === sectorId) : null;
    if (scope) { const n = document.createElement('p'); n.className = 'note'; n.textContent = `Listes limitées au secteur « ${scope.name} ».`; cardEl.appendChild(n); }
    // --- Pistes à faire (par couleur) et pistes faites.
    const groups = groupPistes(data, res, sectorId ?? undefined);
    for (const g of groups) {
      if (g.todo.length === 0) continue;
      const sec = section(`${g.group.label} à faire : ${g.todo.length}${g.done.length ? ' (faites : ' + g.done.length + ')' : ''}`, [ul(g.todo.map((p) => ({
        text: p.name || 'Piste sans nom', sub: [p.cov > 0 ? `commencée ${Math.round(p.cov * 100)} %` : '', p.lenM ? fmtKm(p.lenM) : ''].filter(Boolean).join(' · '),
      })), 'todo')], g.todo.length <= 12 && groups.length <= 2);
      const sm = sec.querySelector('summary'); if (sm) sm.prepend(diffMark(g.group));
      cardEl.appendChild(sec);
    }
    const doneAll = groups.flatMap((g) => g.done.map((p) => ({ g: g.group, p })));
    if (doneAll.length > 0) {
      cardEl.appendChild(section(`Pistes faites : ${doneAll.length}`, [ul(doneAll.map((x) => ({ text: (x.p.name || 'Piste sans nom') + ' (' + x.g.single + ')', sub: x.p.date ? 'le ' + fmtDay(x.p.date) : '' })), 'done')]));
    }
    if (groups.length === 0) { const n = document.createElement('p'); n.className = 'note'; n.textContent = 'Aucune piste dans ce secteur.'; cardEl.appendChild(n); }
    // --- Remontées.
    const lt = new Map(res.touched.lifts.map((/** @type {any} */ x) => [x.id, x.at]));
    /** @type {{text:string, sub:string}[]} */ const liftsDone = [];
    /** @type {{text:string, sub:string}[]} */ const liftsTodo = [];
    for (const gi of d.lifts) {
      const l = data.lifts[gi];
      if (sectorId && l.sector !== sectorId) continue;
      const kind = LIFT_KINDS[l.kind] ?? 'remontée';
      const at = /** @type {any} */ (lt.get(l.id));
      if (at) liftsDone.push({ text: l.name || 'Remontée sans nom', sub: kind + (at.date ? ' · le ' + fmtDay(at.date) : '') });
      else liftsTodo.push({ text: l.name || 'Remontée sans nom', sub: kind });
    }
    const byName = (/** @type {{text:string}} */ a, /** @type {{text:string}} */ b) => a.text.localeCompare(b.text, 'fr');
    liftsDone.sort(byName); liftsTodo.sort(byName);
    if (liftsDone.length + liftsTodo.length > 0) {
      const body = [];
      if (liftsTodo.length) { const t = document.createElement('div'); t.className = 'dsub-t'; t.textContent = `À prendre : ${liftsTodo.length}`; body.push(t, ul(liftsTodo, 'todo')); }
      if (liftsDone.length) { const t = document.createElement('div'); t.className = 'dsub-t'; t.textContent = `Prises : ${liftsDone.length}`; body.push(t, ul(liftsDone, 'done')); }
      cardEl.appendChild(section(`Remontées : ${liftsDone.length} prises sur ${liftsDone.length + liftsTodo.length}`, body));
    }
    // --- Médailles : le nom n'apparaît qu'après la validation.
    const mt = new Map(res.touched.medals.map((/** @type {any} */ x) => [x.id, x]));
    /** @type {{text:string, sub:string}[]} */ const medDone = [];
    let medTodo = 0;
    for (const gi of d.medals) {
      const m = data.medals[gi];
      if (sectorId && m.sector !== sectorId) continue;
      const x = /** @type {any} */ (mt.get(m.id));
      if (x) medDone.push({ text: m.name || (m.cat === 'peak' ? 'Sommet sans nom' : 'Point de vue sans nom'), sub: (m.cat === 'peak' ? 'sommet' : 'point de vue') + (x.via === 'remontee' ? " · atteint à l'arrivée d'une remontée" : ' · sur votre trace') + (x.at && x.at.date ? ' · le ' + fmtDay(x.at.date) : '') });
      else medTodo++;
    }
    if (medDone.length + medTodo > 0) {
      const body = [];
      if (medDone.length) body.push(ul(medDone, 'done'));
      if (medTodo > 0) { const r = document.createElement('p'); r.className = 'poi-rest'; r.textContent = `${medTodo} médaille${medTodo > 1 ? 's' : ''} à découvrir : le nom n'apparaît qu'après votre passage.`; body.push(r); }
      cardEl.appendChild(section(`Médailles : ${medDone.length} sur ${medDone.length + medTodo}`, body, medDone.length + medTodo <= 8));
    }
  }

  /**
   * Ouvre la fiche d'un domaine (carte recadrée, feuille à mi-hauteur).
   * @param {string} id
   */
  function openDomain(id) {
    try {
      selected = id; sectorId = null; focusTitle = true;
      ctx.ensureHalf();
      renderCard();
      scrollEl.scrollTop = 0;
      if (ctx.onFocus) ctx.onFocus({ domainId: id, sectorId: null });
      // Recadrage dès que les emprises sont connues.
      void loadData().then(() => {
        try { if (selected === id && data) { const i = data.domainById.get(id); if (i !== undefined) ctx.fitBBox(data.domains[i].ext); } } catch (e) { warnOnce('recadrage', e); }
      });
    } catch (e) { console.error('domains-view | ouverture de la fiche impossible', e); }
  }

  /** Ferme la fiche et revient à la liste (le focus retrouve la ligne ouverte). */
  function closeDomain() {
    try {
      const was = selected;
      selected = null; sectorId = null; focusTitle = false;
      if (ctx.onFocus) ctx.onFocus({ domainId: null, sectorId: null });
      render();
      scrollEl.scrollTop = 0;
      if (was) { const r = listEl.querySelector(`.drow[data-domain="${was.replace(/"/g, '')}"]`); if (r) /** @type {HTMLElement} */ (r).focus({ preventScroll: false }); }
    } catch (e) { console.error('domains-view | fermeture de la fiche impossible', e); }
  }

  let searchTimer = /** @type {ReturnType<typeof setTimeout>|null} */ (null);
  searchEl.addEventListener('input', () => { if (searchTimer) clearTimeout(searchTimer); searchTimer = setTimeout(() => render(), 150); });
  sortEl.addEventListener('change', () => render());
  filterEl.addEventListener('change', () => render());

  return {
    /** Affiche la bascule Domaines (liste ou fiche en cours). */
    show() { shown = true; box.hidden = false; render(); if (ctx.onFocus) ctx.onFocus({ domainId: selected, sectorId }); },
    /** Masque la bascule ; la carte retire les tracés de domaine. */
    hide() { shown = false; box.hidden = true; if (ctx.onFocus) ctx.onFocus({ domainId: null, sectorId: null, off: true }); },
    /** Nouvel état du contrôleur : réaffiche si visible. */
    update() { if (shown) render(); },
    isShown: () => shown,
    openDomain, closeDomain,
  };
}
