// @ts-check
/**
 * domains-worker.js — Web Worker (module ES) : rejeu de la maîtrise des domaines skiables hors du fil de l'interface
 * (docs/SPEC_DOMAINE_SKI.md §5). Appelle `loadDomains` puis `replayDomains` du cœur ; aucun accès base ni réseau, ne conserve rien.
 *
 * Protocole :
 *   UI -> worker  {type:'start', cfg:{domains, ski, vehicle}, domainsText:string (contenu de domaines.json),
 *                  sorties:[{id, startTime, track:{lat,lon,t,cls}, modeOverride, activityTypeRaw}]}   (sorties de SKI seulement)
 *   worker -> UI  {type:'done', result, ms}   |   {type:'fatal', error}
 */
import { loadDomains } from '../core/domains-data.js';
import { replayDomains } from '../core/domains.js';

/** @param {any} m */
function send(m) { /** @type {any} */ (self).postMessage(m); }

self.onmessage = (ev) => {
  const m = ev.data;
  if (!m || m.type !== 'start') return;
  try {
    const t0 = performance.now();
    /** @type {any} */ let json;
    try { json = JSON.parse(m.domainsText); } catch (e) { send({ type: 'fatal', error: 'domaines.json illisible : ' + (e instanceof Error ? e.message : String(e)) }); return; }
    const d = loadDomains(json);
    if (!d.ok) { send({ type: 'fatal', error: d.error }); return; }
    const r = replayDomains(m.sorties, d.data, m.cfg);
    if (!r.ok) { send({ type: 'fatal', error: r.error }); return; }
    send({ type: 'done', result: r.data, ms: performance.now() - t0 });
  } catch (e) {
    console.error('domains-worker | échec inattendu', e);
    send({ type: 'fatal', error: 'erreur inattendue : ' + (e instanceof Error ? e.message : String(e)) });
  }
};
