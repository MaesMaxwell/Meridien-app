/*
 * ui-mode.js — choisit l'interface AVANT le premier affichage (docs/CONCEPTION_INTERFACE_PLAQUE.md §4).
 *
 * Script classique (pas un module) chargé dans <head> : il pose data-ui (« ancienne » par défaut, « nouvelle ») et data-skin sur <html>.
 * Filet de sécurité : chaque démarrage en nouvelle interface est compté ; js/app/ui-switch.js remet le compteur à zéro quand la coquille
 * est prête. Après deux démarrages inachevés de suite, l'ancienne interface revient. « ?ui=ancienne » force aussi le retour.
 * Valeur inconnue ou stockage illisible : ancienne interface. Aucune exception ne sort.
 */
(function () {
  var root = document.documentElement;
  var ui = 'ancienne';
  try {
    var s = window.localStorage;
    if (new URLSearchParams(window.location.search).get('ui') === 'ancienne') {
      s.setItem('meridien.ui', 'ancienne');
      s.setItem('meridien.ui.essais', '0');
    } else if (s.getItem('meridien.ui') === 'nouvelle') {
      var essais = parseInt(s.getItem('meridien.ui.essais'), 10) || 0;
      if (essais >= 2) {
        // Deux démarrages inachevés : retour durable, et message au prochain affichage.
        s.setItem('meridien.ui', 'ancienne');
        s.setItem('meridien.ui.essais', '0');
        s.setItem('meridien.ui.retour', '1');
        console.error('ui-mode | retour à l\'ancienne interface | deux démarrages inachevés');
      } else {
        // Écrit AVANT d'activer : un stockage en panne laisse l'ancienne interface (pas de filet possible sans compteur).
        s.setItem('meridien.ui.essais', String(essais + 1));
        ui = 'nouvelle';
      }
    }
  } catch (e) {
    console.error('ui-mode | choix de l\'interface illisible, ancienne interface', e);
    ui = 'ancienne';
  }
  root.setAttribute('data-ui', ui);
  if (ui === 'nouvelle') {
    root.setAttribute('data-skin', 'surimpression'); // un seul habillage à l'écran (plaque.css reste en place, inactif)
    // Couleur du navigateur accordée au fond blanc. Essai séparé, APRÈS les attributs : un échec ne change jamais l'interface choisie.
    try {
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', '#FFFFFF');
    } catch (e) {
      console.error('ui-mode | couleur du navigateur non changée', e);
    }
  }
})();
