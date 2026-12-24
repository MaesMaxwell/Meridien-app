// @ts-check
/**
 * ui-switch.js — service et réglage de l'interrupteur « Nouvelle interface (essai) » (docs/CONCEPTION_INTERFACE_PLAQUE.md §4).
 *
 * Seul module à écrire les clés « meridien.ui* » (avec ui-mode.js, qui s'exécute avant lui). Changer d'interface recharge la page :
 * aucune donnée n'est convertie ni déplacée, la base n'est pas touchée. Aucune exception ne sort : {ok, error, data}.
 */
import { showToast } from './toast.js';

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));

/**
 * Enregistre l'interface voulue et remet à zéro le compteur du filet de sécurité.
 * @param {'ancienne'|'nouvelle'} mode
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function writeUiMode(mode) {
  try {
    if (mode !== 'ancienne' && mode !== 'nouvelle') {
      console.error('ui-switch | choix refusé, interface inconnue | mode=%s', mode);
      return { ok: false, error: 'interface inconnue : ' + mode, data: null };
    }
    window.localStorage.setItem('meridien.ui.essais', '0');
    window.localStorage.setItem('meridien.ui', mode);
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('ui-switch | écriture du choix impossible | mode=%s', mode, e);
    return { ok: false, error: msg(e), data: null };
  }
}

/**
 * La coquille est prête : le démarrage en cours est terminé.
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function markBootOk() {
  try {
    window.localStorage.setItem('meridien.ui.essais', '0');
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('ui-switch | démarrage réussi non noté', e);
    return { ok: false, error: msg(e), data: null };
  }
}

/** Recharge la page sans le paramètre « ui » (qui, sinon, forcerait de nouveau l'ancienne interface). */
function reload() {
  const u = new URL(window.location.href);
  if (!u.searchParams.has('ui')) { window.location.reload(); return; }
  u.searchParams.delete('ui');
  window.location.replace(u.href);
}

/**
 * Change d'interface, sauf pendant un direct, un import ou un recalcul.
 * @param {'ancienne'|'nouvelle'} mode
 * @param {()=>(string|null)} busyReason raison du refus, ou null
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function switchUi(mode, busyReason) {
  try {
    const why = busyReason();
    if (why) return { ok: false, error: 'Impossible de changer maintenant : ' + why + '.', data: null };
    const w = writeUiMode(mode);
    if (!w.ok) return { ok: false, error: 'Choix non enregistré : le stockage du navigateur est indisponible.', data: null };
    reload();
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('ui-switch | bascule impossible | mode=%s', mode, e);
    return { ok: false, error: 'Changement d\'interface impossible : ' + msg(e), data: null };
  }
}

/**
 * Branche la case de l'écran Données et annonce un retour automatique à l'ancienne interface.
 * @param {{busyReason:()=>(string|null)}} ctx
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function setupUiSwitch(ctx) {
  try {
    const box = /** @type {HTMLInputElement|null} */ (document.getElementById('ui-new'));
    const note = document.getElementById('ui-msg');
    if (!box || !note) return { ok: false, error: 'case de l\'interrupteur absente', data: null };
    box.checked = document.documentElement.getAttribute('data-ui') === 'nouvelle';
    box.addEventListener('change', () => {
      const r = switchUi(box.checked ? 'nouvelle' : 'ancienne', ctx.busyReason);
      if (!r.ok) box.checked = !box.checked; // refus : la case revient à l'état réel
      note.textContent = r.ok ? '' : String(r.error);
      note.hidden = r.ok;
    });
    try {
      if (window.localStorage.getItem('meridien.ui.retour')) {
        window.localStorage.removeItem('meridien.ui.retour');
        showToast('La nouvelle interface n\'a pas démarré : retour à l\'ancienne.', { ms: 9000 });
      }
    } catch (e) { console.error('ui-switch | message de retour illisible', e); }
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('ui-switch | interrupteur indisponible', e);
    return { ok: false, error: msg(e), data: null };
  }
}

/**
 * La coquille a échoué : retour immédiat à l'ancienne interface pour CETTE ouverture (le compteur, lui, reste entamé).
 * @returns {{ok:boolean, error:string|null, data:null}}
 */
export function fallbackToOldUi() {
  try {
    const root = document.documentElement;
    root.setAttribute('data-ui', 'ancienne'); // toutes les règles de la nouvelle interface dépendent de cet attribut
    root.removeAttribute('data-skin');
    root.classList.remove('n2-pret');
    for (const el of document.querySelectorAll('[id^="n2-"]')) el.remove();
    for (const el of document.querySelectorAll('.n2-remplace')) el.classList.remove('n2-remplace'); // anciens panneaux rendus
    const box = /** @type {HTMLInputElement|null} */ (document.getElementById('ui-new'));
    if (box) box.checked = false;
    // Couleur du navigateur de l'ancienne interface (celle d'index.html), changée par ui-mode.js. Son échec n'arrête pas le retour.
    try {
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#F2E8D0');
    } catch (e) { console.error('ui-switch | couleur du navigateur non rétablie', e); }
    showToast('La nouvelle interface n\'a pas démarré : retour à l\'ancienne.', { ms: 9000 });
    return { ok: true, error: null, data: null };
  } catch (e) {
    console.error('ui-switch | retour à l\'ancienne interface impossible', e);
    return { ok: false, error: msg(e), data: null };
  }
}
