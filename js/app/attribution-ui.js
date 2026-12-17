// @ts-check
/**
 * attribution-ui.js — mentions de la carte repliées derrière un bouton « i » (barre du bas).
 *
 * Les mentions « © contributeurs OpenStreetMap (ODbL) · IGN – ADMIN EXPRESS · MapLibre » sont une OBLIGATION de licence : elles
 * restent accessibles en un toucher (bouton #info-btn, cible 44 px), sur la carte d'accueil comme dans la vue « Zones »
 * (le bouton est dans la barre d'onglets, jamais recouvert par une feuille). Le panneau #attrib-pop porte exactement le texte et
 * le lien de l'ancien bandeau. Il se referme : au toucher du bouton, de « Fermer », d'un toucher ailleurs, de la touche Échap.
 *
 * Le module est indépendant de la carte (il ne lit ni MapLibre ni les données) : une panne ailleurs ne le désactive pas.
 * Aucune exception ne sort : erreurs loguées, les mentions restent lisibles (le panneau est du HTML statique).
 */

/**
 * Branche le bouton « i » et le panneau de mentions.
 * @param {Document} [doc] document (injectable pour les essais)
 * @returns {{ok:boolean, error:string|null, data:{open:()=>void, close:()=>void, isOpen:()=>boolean}|null}}
 */
export function setupAttribution(doc = document) {
  try {
    const btn = doc.getElementById('info-btn');
    const pop = doc.getElementById('attrib-pop');
    const closeBtn = doc.getElementById('attrib-close');
    if (!btn || !pop || !closeBtn) return { ok: false, error: 'setupAttribution: éléments #info-btn / #attrib-pop / #attrib-close absents', data: null };

    const isOpen = () => !pop.hidden;

    /** Ouvre le panneau (focus sur « Fermer » pour le clavier et les lecteurs d'écran). */
    function open() {
      try {
        pop.hidden = false;
        btn.setAttribute('aria-expanded', 'true');
        closeBtn.focus({ preventScroll: true });
      } catch (e) { console.error('attribution-ui | ouverture impossible', e); }
    }

    /** Ferme le panneau ; `giveFocus` rend le focus au bouton « i » (fermeture au clavier ou par « Fermer »). */
    function close(giveFocus = false) {
      try {
        pop.hidden = true;
        btn.setAttribute('aria-expanded', 'false');
        if (giveFocus) btn.focus({ preventScroll: true });
      } catch (e) { console.error('attribution-ui | fermeture impossible', e); }
    }

    btn.addEventListener('click', () => { if (isOpen()) close(true); else open(); });
    closeBtn.addEventListener('click', () => close(true));
    // Un toucher hors du panneau (et hors du bouton) le referme ; le lien OSM, dans le panneau, ne le referme pas.
    doc.addEventListener('pointerdown', (ev) => {
      try {
        if (!isOpen()) return;
        const t = /** @type {Node} */ (ev.target);
        if (pop.contains(t) || btn.contains(t)) return;
        close(false);
      } catch (e) { console.error('attribution-ui | toucher hors du panneau', e); }
    }, true);
    doc.addEventListener('keydown', (ev) => {
      try { if (ev.key === 'Escape' && isOpen()) close(true); } catch (e) { console.error('attribution-ui | touche Échap', e); }
    });
    return { ok: true, error: null, data: { open, close: () => close(false), isOpen } };
  } catch (e) {
    console.error('attribution-ui | initialisation impossible', e);
    return { ok: false, error: 'setupAttribution: ' + (e instanceof Error ? e.message : String(e)), data: null };
  }
}
