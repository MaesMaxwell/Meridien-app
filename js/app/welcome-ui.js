// @ts-check
/**
 * welcome-ui.js — accueil du tout premier lancement (base vide).
 *
 * Deux lignes qui disent ce qu'est l'appli, un bouton « Importer mes sorties » (ouvre l'import existant, sans le dupliquer)
 * et « Plus tard » (masque l'accueil jusqu'au prochain lancement). Visible uniquement s'il n'y a AUCUNE sortie enregistrée ;
 * dès qu'une sortie existe, il disparaît (import, sortie en direct, réimport de sauvegarde). Aucun accès à la base ici :
 * le nombre de sorties est fourni par main.js (refreshStatus).
 * Aucune exception ne sort : erreurs loguées.
 */

/**
 * @returns {{update:(sortieCount:number|null)=>void}} update(null) : nombre inconnu (démo, base indisponible) -> accueil masqué
 */
export function setupWelcome() {
  const el = document.getElementById('welcome');
  let dismissed = false;
  /** @param {number|null} n */
  function update(n) {
    try {
      if (!el) return;
      el.hidden = dismissed || n !== 0;
    } catch (e) { console.error('welcome-ui | affichage impossible', e); }
  }
  try {
    const go = document.getElementById('welcome-import');
    if (go) go.addEventListener('click', () => {
      try { dismissed = true; if (el) el.hidden = true; const b = document.getElementById('btn-import'); if (b) b.click(); } catch (e) { console.error('welcome-ui | ouverture de l\'import impossible', e); }
    });
    const later = document.getElementById('welcome-later');
    if (later) later.addEventListener('click', () => { dismissed = true; if (el) el.hidden = true; });
  } catch (e) { console.error('welcome-ui | branchement impossible', e); }
  return { update };
}
