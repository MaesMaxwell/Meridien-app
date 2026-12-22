// @ts-check
/**
 * routes-worker.js — Web Worker (module ES) : comparaison des sorties aux itinéraires hors du fil de l'interface
 * (docs/CONCEPTION_ITINERAIRES_GPX.md §5 et §6.2, étape T8). Aucun accès base ni réseau.
 *
 * Protocole (une réponse par message reçu) :
 *   UI -> worker  {type:'load', text}                 -> {type:'loaded'}
 *   UI -> worker  {type:'match', cfg, sorties}        -> {type:'matched', results:[{ok, error, data}]}  (même ordre que les sorties)
 *   UI -> worker  {type:'cumul', cfg, resultats}      -> {type:'cumulated', result:{ok, error, data}}
 *   échec         {type:'fatal', error}
 */
import { loadRoutes } from '../core/routes-data.js';
import { matchRoutes, cumulerRoutes } from '../core/routes.js';

/** @param {any} m */
function send(m) { /** @type {any} */ (self).postMessage(m); }

/** @type {import('../core/routes-data.js').RoutesData|null} données du dernier « load » */
let data = null;

self.onmessage = (ev) => {
  const m = ev.data;
  if (!m) return;
  try {
    if (m.type === 'load') {
      const d = loadRoutes(JSON.parse(m.text));
      if (!d.ok) { send({ type: 'fatal', error: d.error }); return; }
      data = d.data;
      send({ type: 'loaded' });
      return;
    }
    if (!data) { send({ type: 'fatal', error: 'données d\'itinéraires non chargées' }); return; }
    if (m.type === 'match') { const d = data; send({ type: 'matched', results: m.sorties.map((/** @type {any} */ s) => matchRoutes(s, d, m.cfg)) }); }
    else if (m.type === 'cumul') send({ type: 'cumulated', result: cumulerRoutes(m.resultats, data, m.cfg) });
  } catch (e) {
    console.error('routes-worker | échec inattendu', e);
    send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
  }
};
