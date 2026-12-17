// @ts-check
/**
 * nav-ui.js — barre de navigation du bas (Carte, Zones, Sorties, Profil).
 *
 * Ce module ne rouvre ni ne ferme rien lui-même, sauf « Carte » qui referme tous les panneaux : chaque panneau garde sa propre
 * logique d'ouverture (boutons #btn-zones, #btn-sorties, #btn-profile branchés par leurs modules). Il se contente d'OBSERVER
 * l'attribut `hidden` des panneaux pour :
 *  - marquer l'onglet correspondant (aria-current) ; import -> Sorties, données, régions et vérification des photos -> Profil, sortie en direct -> Carte ;
 *  - poser `body.panel-open` quand un panneau est ouvert (la feuille de zone et l'accueil s'effacent alors, voir app.css).
 * Aucune exception ne sort : erreurs loguées, la navigation reste utilisable.
 */

/** Panneau -> onglet qui doit être marqué quand il est ouvert. */
const PANEL_TAB = /** @type {const} */ ([
  ['zones-panel', 'btn-zones'],
  ['sorties-panel', 'btn-sorties'],
  ['import-panel', 'btn-sorties'],
  ['profile-panel', 'btn-profile'],
  ['data-panel', 'btn-profile'],
  ['photos-panel', 'btn-profile'],
  ['regions-panel', 'btn-profile'],
  ['live-panel', 'btn-map'],
]);
const TABS = ['btn-map', 'btn-zones', 'btn-sorties', 'btn-profile'];

/**
 * Branche la barre de navigation.
 * @param {{closeAll:()=>void}} ctx closeAll : referme tous les panneaux ouverts
 * @returns {{refresh:()=>void}}
 */
export function setupNav(ctx) {
  /** Recalcule l'onglet actif et l'état « panneau ouvert ». */
  function refresh() {
    try {
      let activeTab = 'btn-map', anyOpen = false;
      for (const [panelId, tabId] of PANEL_TAB) {
        const p = document.getElementById(panelId);
        if (p && !p.hidden) { anyOpen = true; activeTab = tabId; break; }
      }
      for (const id of TABS) {
        const t = document.getElementById(id);
        if (!t) continue;
        if (id === activeTab) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
      }
      document.body.classList.toggle('panel-open', anyOpen);
    } catch (e) { console.error('nav-ui | mise à jour de la navigation impossible', e); }
  }

  try {
    const mo = new MutationObserver(refresh);
    for (const [panelId] of PANEL_TAB) {
      const p = document.getElementById(panelId);
      if (p) mo.observe(p, { attributes: true, attributeFilter: ['hidden'] });
    }
    const map = document.getElementById('btn-map');
    if (map) map.addEventListener('click', () => { try { ctx.closeAll(); } catch (e) { console.error('nav-ui | fermeture des panneaux impossible', e); } refresh(); });
  } catch (e) { console.error('nav-ui | branchement impossible', e); }
  refresh();
  return { refresh };
}
