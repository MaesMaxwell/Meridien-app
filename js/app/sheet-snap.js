// @ts-check
/**
 * sheet-snap.js — feuille basse à TROIS hauteurs (réduite, mi-hauteur, pleine) qu'on tire du doigt ou qu'on replie d'un bouton.
 *
 * Deux parties :
 *  - fonctions PURES (snapHeights, pickSnap, nextSnap) : calcul des hauteurs et choix de la hauteur retenue au relâchement ;
 *  - `setupSnapSheet` : branchement DOM (gestes Pointer Events sur la poignée et l'en-tête uniquement, bouton, clavier).
 *
 * La feuille ne couvre jamais l'écran entier : la hauteur pleine laisse toujours `topGap` px de carte visibles, et les gestes
 * ne sont écoutés QUE sur la poignée / l'en-tête de la feuille (le contenu défile normalement, la carte au-dessus reste libre).
 * Aucune exception ne sort : erreurs loguées.
 */

/** Noms des hauteurs, de la plus basse à la plus haute. */
export const SNAPS = /** @type {const} */ (['peek', 'half', 'full']);

/**
 * Hauteurs (px) des trois positions pour un espace disponible `avail` (px entre le haut de l'écran et le bas de la feuille).
 * peek < half < full est toujours respecté ; full laisse `topGap` px de carte (sauf écran minuscule).
 * @param {number} avail
 * @param {{peek?:number, topGap?:number}} [o]
 * @returns {{peek:number, half:number, full:number}}
 */
export function snapHeights(avail, o = {}) {
  const peek = o.peek ?? 180, topGap = o.topGap ?? 116;
  const a = Number.isFinite(avail) && avail > 0 ? avail : 600;
  const full = Math.max(peek + 160, Math.round(a - topGap));
  const half = Math.min(full - 80, Math.max(peek + 80, Math.round(a * 0.5)));
  return { peek, half, full };
}

/**
 * Hauteur retenue au relâchement : la plus proche de la hauteur « projetée » (hauteur actuelle + élan), pour qu'un geste vif
 * saute à la position suivante même s'il n'a pas franchi la moitié du chemin.
 * @param {number} h hauteur courante (px)
 * @param {{peek:number,half:number,full:number}} heights
 * @param {number} [velocity] px/ms, POSITIF = la feuille monte (hauteur qui augmente)
 * @returns {'peek'|'half'|'full'}
 */
export function pickSnap(h, heights, velocity = 0) {
  const v = Number.isFinite(velocity) ? velocity : 0;
  const target = h + v * 160; // projection sur ~160 ms
  let best = /** @type {'peek'|'half'|'full'} */ ('half'), bd = Infinity;
  for (const k of SNAPS) {
    const d = Math.abs(heights[k] - target);
    if (d < bd) { bd = d; best = k; }
  }
  return best;
}

/**
 * Position suivante d'un appui sur la poignée : réduite -> mi-hauteur -> pleine -> réduite.
 * @param {'peek'|'half'|'full'} cur
 * @returns {'peek'|'half'|'full'}
 */
export function nextSnap(cur) { return cur === 'peek' ? 'half' : cur === 'half' ? 'full' : 'peek'; }

/**
 * Branche une feuille à trois hauteurs sur le DOM.
 * @param {{panel:HTMLElement, grip:HTMLElement, head:HTMLElement, toggle?:HTMLElement|null, isDesktop?:()=>boolean, topGap?:number, peek?:number, onChange?:(snap:'peek'|'half'|'full')=>void}} o
 *   panel : la feuille (position absolue, `bottom` fixé en CSS) ; grip / head : zones de glisser ; toggle : bouton replier / déplier
 * @returns {{get:()=>'peek'|'half'|'full', set:(s:'peek'|'half'|'full', animate?:boolean)=>void, top:()=>number, refresh:()=>void, heights:()=>{peek:number,half:number,full:number}}}
 */
export function setupSnapSheet(o) {
  const { panel, grip, head, toggle } = o;
  const desktop = o.isDesktop ?? (() => window.innerWidth >= 700);
  /** @type {'peek'|'half'|'full'} */
  let snap = 'half';
  let dragging = false;
  let startY = 0, startH = 0, lastY = 0, lastT = 0, vel = 0, moved = 0, startTarget = /** @type {EventTarget|null} */ (null);

  /** Espace disponible : du haut de l'écran au bas de la feuille. */
  function avail() {
    const bottom = parseFloat(getComputedStyle(panel).bottom) || 0;
    return window.innerHeight - bottom;
  }
  function heights() { return snapHeights(avail(), { peek: o.peek, topGap: o.topGap }); }

  /** Applique la hauteur d'une position (px) sans changer l'état. */
  function applyHeight(/** @type {number} */ px) { panel.style.setProperty('--zh', Math.round(px) + 'px'); }

  /** @param {'peek'|'half'|'full'} s @param {boolean} [animate] */
  function set(s, animate = true) {
    try {
      snap = s;
      panel.dataset.snap = s;
      panel.classList.toggle('dragging', !animate);
      if (desktop()) { panel.style.removeProperty('--zh'); } else applyHeight(heights()[s]);
      if (toggle) {
        toggle.setAttribute('aria-expanded', s === 'peek' ? 'false' : 'true');
        // Bouton icône (contient un <svg>) : on ne touche pas à son contenu, seulement à son nom accessible et à `data-state`
        // (le CSS retourne le chevron) ; bouton texte : libellé « Déplier » / « Réduire » comme avant.
        const label = s === 'peek' ? 'Déplier' : 'Réduire';
        toggle.dataset.state = s === 'peek' ? 'peek' : 'open';
        if (toggle.querySelector('svg')) { toggle.setAttribute('aria-label', label + ' la feuille'); toggle.title = label + ' la feuille'; }
        else toggle.textContent = label;
      }
      grip.setAttribute('aria-valuenow', String(SNAPS.indexOf(s)));
      grip.setAttribute('aria-valuetext', s === 'peek' ? 'réduite' : s === 'half' ? 'mi-hauteur' : 'pleine');
      if (o.onChange) o.onChange(s);
    } catch (e) { console.error('sheet-snap | position impossible', e); }
  }

  let topLogged = false; // un seul log d'erreur pour top() (appelé pendant les glissements)
  /** Haut visuel (px écran) de la feuille à sa position CIBLE (la transition de hauteur n'a pas besoin d'être finie). */
  function top() {
    try { return desktop() ? panel.getBoundingClientRect().top : avail() - heights()[snap]; } catch (e) {
      if (!topLogged) { topLogged = true; console.error('sheet-snap | calcul du haut de feuille en échec, repli sur la mesure DOM | ' + (e instanceof Error ? e.message : String(e))); }
      return panel.getBoundingClientRect().top;
    }
  }

  /** @param {PointerEvent} ev */
  function down(ev) {
    try {
      if (desktop()) return;
      const t = /** @type {HTMLElement} */ (ev.target);
      // Dans l'en-tête, les boutons gardent leur clic ; seule la poignée ou le vide de l'en-tête démarre un glisser.
      if (t && t.closest && t.closest('button, input, select, a') && !grip.contains(t)) return;
      dragging = true; moved = 0; vel = 0; startTarget = ev.target;
      startY = lastY = ev.clientY; lastT = ev.timeStamp;
      startH = heights()[snap];
      panel.classList.add('dragging');
      try { /** @type {HTMLElement} */ (ev.currentTarget).setPointerCapture(ev.pointerId); } catch (e2) { console.debug('sheet-snap | capture du pointeur impossible (facultative) | ' + (e2 instanceof Error ? e2.message : String(e2))); }
    } catch (e) { console.error('sheet-snap | début de glissement impossible', e); }
  }
  /** @param {PointerEvent} ev */
  function move(ev) {
    try {
      if (!dragging) return;
      const hs = heights();
      const h = Math.max(hs.peek - 24, Math.min(hs.full, startH - (ev.clientY - startY)));
      applyHeight(h);
      const dt = ev.timeStamp - lastT;
      if (dt > 0) vel = 0.7 * vel + 0.3 * (-(ev.clientY - lastY) / dt); // px/ms, positif = vers le haut
      lastY = ev.clientY; lastT = ev.timeStamp; moved = Math.max(moved, Math.abs(ev.clientY - startY));
    } catch (e) { console.error('sheet-snap | glissement impossible', e); }
  }
  /** @param {PointerEvent} ev */
  function up(ev) {
    try {
      if (!dragging) return;
      dragging = false;
      try { /** @type {HTMLElement} */ (ev.currentTarget).releasePointerCapture(ev.pointerId); } catch (e2) { console.debug('sheet-snap | relâche du pointeur (déjà relâché) | ' + (e2 instanceof Error ? e2.message : String(e2))); }
      panel.classList.remove('dragging');
      if (moved < 6) { // simple appui sur la poignée : position suivante
        if (grip.contains(/** @type {Node} */ (startTarget))) set(nextSnap(snap)); else set(snap);
        return;
      }
      const hs = heights();
      const h = Math.max(hs.peek, Math.min(hs.full, startH - (ev.clientY - startY)));
      set(pickSnap(h, hs, vel));
    } catch (e) { console.error('sheet-snap | fin de glissement impossible', e); set(snap); }
  }

  try {
    for (const el of [grip, head]) {
      el.addEventListener('pointerdown', down);
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', (ev) => { dragging = false; panel.classList.remove('dragging'); set(snap); void ev; });
    }
    grip.addEventListener('keydown', (ev) => {
      try {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); set(nextSnap(snap)); }
        else if (ev.key === 'ArrowUp') { ev.preventDefault(); set(snap === 'peek' ? 'half' : 'full'); }
        else if (ev.key === 'ArrowDown') { ev.preventDefault(); set(snap === 'full' ? 'half' : 'peek'); }
      } catch (e) { console.error('sheet-snap | clavier impossible', e); }
    });
    if (toggle) toggle.addEventListener('click', () => set(snap === 'peek' ? 'half' : 'peek'));
    window.addEventListener('resize', () => set(snap, false));
  } catch (e) { console.error('sheet-snap | branchement impossible', e); }
  set(snap, false);
  return { get: () => snap, set, top, refresh: () => set(snap, false), heights };
}
