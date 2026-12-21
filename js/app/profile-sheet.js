// @ts-check
/**
 * profile-sheet.js — feuille basse du Profil (P3-1). Une seule hauteur : elle monte du bas, couvre au plus ~80 % de l'écran,
 * et se ferme (1) au toucher hors feuille, (2) par le bouton « Retour » placé en bas sous le pouce, (3) par un geste vers le
 * bas sur la poignée, (4) par Échap. Le CONTENU est construit par l'appelant, seulement à l'ouverture (`open(title, build)`) :
 * tant que la feuille est fermée, elle ne contient aucun nœud.
 *
 * Tout texte passe par `textContent`. Aucune exception ne sort : erreurs loguées, résultat `{ok, error}`.
 * Un seul niveau de hauteur : les fonctions pures de sheet-snap.js (trois hauteurs) ne servent pas ici.
 */

/** Distance de glissement vers le bas (px) au-delà de laquelle la poignée referme la feuille. */
export const DRAG_CLOSE_PX = 60;

/**
 * @typedef {Object} ProfileSheetEls
 * @property {HTMLElement} root       #profile-sheet (conteneur, `hidden` quand fermée)
 * @property {HTMLElement} back       zone sombre hors feuille (toucher = fermer)
 * @property {HTMLElement} grip       poignée (geste vers le bas = fermer)
 * @property {HTMLElement} title      titre de la feuille
 * @property {HTMLElement} body       contenu (défile)
 * @property {HTMLElement} closeBtn   bouton « Retour »
 */

/**
 * Branche la feuille sur ses éléments.
 * @param {ProfileSheetEls} els
 * @param {{onClose?:()=>void}} [opts]  onClose : appelé après chaque fermeture
 * @returns {{open:(title:string, build:(body:HTMLElement)=>void)=>{ok:boolean,error:string|null}, refresh:(build:(body:HTMLElement)=>void)=>{ok:boolean,error:string|null}, close:()=>void, isOpen:()=>boolean}}
 */
export function setupProfileSheet(els, opts = {}) {
  const { root, back, grip, title, body, closeBtn } = els;
  let isOpenFlag = false;
  /** @type {HTMLElement|null} élément qui avait le focus avant l'ouverture (rendu à la fermeture) */
  let opener = null;

  /**
   * Ferme la feuille et vide son contenu (la frise n'existe plus dans le DOM une fois fermée).
   * @returns {void}
   */
  function close() {
    try {
      if (!isOpenFlag) return;
      isOpenFlag = false;
      root.hidden = true;
      body.replaceChildren();
      title.textContent = '';
      document.removeEventListener('keydown', onKey);
      const o = opener; opener = null;
      if (o && typeof o.focus === 'function') o.focus();
      if (opts.onClose) opts.onClose();
    } catch (e) { console.error('profile-sheet | fermeture impossible', e); }
  }

  /** Échap ferme la feuille. @param {KeyboardEvent} ev */
  function onKey(ev) { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } }

  /**
   * Remplit le corps avec le contenu fourni ; une erreur de construction est affichée, jamais propagée.
   * @param {(body:HTMLElement)=>void} build
   * @returns {{ok:boolean,error:string|null}}
   */
  function fill(build) {
    try {
      body.replaceChildren();
      build(body);
      return { ok: true, error: null };
    } catch (e) {
      console.error('profile-sheet | construction du contenu impossible', e);
      const p = document.createElement('p'); p.className = 'err'; p.textContent = 'Affichage impossible.';
      body.replaceChildren(p);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Ouvre la feuille : le contenu est construit ICI (à la demande).
   * @param {string} t titre
   * @param {(body:HTMLElement)=>void} build
   * @returns {{ok:boolean,error:string|null}}
   */
  function open(t, build) {
    try {
      if (!isOpenFlag) opener = /** @type {HTMLElement|null} */ (document.activeElement);
      title.textContent = t;
      const r = fill(build);
      root.hidden = false;
      if (!isOpenFlag) { isOpenFlag = true; document.addEventListener('keydown', onKey); }
      closeBtn.focus();
      return r;
    } catch (e) {
      console.error('profile-sheet | ouverture impossible', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Reconstruit le contenu d'une feuille déjà ouverte (nouveau résultat, autre filtre). Sans effet si fermée.
   * @param {(body:HTMLElement)=>void} build
   * @returns {{ok:boolean,error:string|null}}
   */
  function refresh(build) {
    if (!isOpenFlag) return { ok: true, error: null };
    const st = body.scrollTop; // on garde la position de lecture (ex. « Mois précédents »)
    const r = fill(build);
    body.scrollTop = st;
    return r;
  }

  // Toucher hors feuille et bouton « Retour ».
  back.addEventListener('click', close);
  closeBtn.addEventListener('click', close);

  // Geste vers le bas sur la poignée : on mesure le glissement vertical, au-delà du seuil la feuille se ferme.
  let startY = /** @type {number|null} */ (null);
  grip.addEventListener('pointerdown', (ev) => { startY = ev.clientY; try { grip.setPointerCapture(ev.pointerId); } catch (e) { console.error('profile-sheet | capture du geste', e); } });
  grip.addEventListener('pointermove', (ev) => { if (startY !== null && ev.clientY - startY > DRAG_CLOSE_PX) { startY = null; close(); } });
  const endDrag = () => { startY = null; };
  grip.addEventListener('pointerup', endDrag);
  grip.addEventListener('pointercancel', endDrag);

  return { open, refresh, close, isOpen: () => isOpenFlag };
}
