// @ts-check
/**
 * ui2/destination.js — ce que Partir et la sortie en cours partagent (lot L5) : la destination choisie (en mémoire seulement, rien
 * n'est enregistré et l'enregistrement de la sortie ne change pas), l'itinéraire à suivre, le repère sur la carte, et le
 * déplacement des commandes de l'ancien panneau du direct (mêmes nœuds, mêmes écouteurs, rendus à leur place ensuite).
 * Aucune exception ne sort.
 */
import { setupHomeMarks } from './home-marks.js';
import { cadrer } from './ecrans/l4.js';
import { findBlanks } from '../../core/blanks.js';
import { haversineM } from '../../core/geo.js';
import { bearingLabel } from '../../core/live-poi.js';
import { showToast } from '../toast.js';

/** @typedef {{lat:number, lon:number, nom:string}} Destination */

/** @type {WeakMap<object, {dest:Destination|null, sans:boolean, itineraire:string|null, repere:any}>} état par application */
const memoires = new WeakMap();

/** @param {object} app */
export function memoire(app) {
  let m = memoires.get(app);
  if (!m) memoires.set(app, m = { dest: null, sans: false, itineraire: null, repere: null });
  return m;
}

/** Destination transmise par « Y aller ». Elle remplace l'itinéraire choisi. @param {any} app @param {any} d */
export function retenir(app, d) {
  if (!d || !Number.isFinite(d.lat) || !Number.isFinite(d.lon)) { console.error('ui2/destination | destination invalide | data=%o', d); return; }
  const m = memoire(app);
  m.dest = { lat: d.lat, lon: d.lon, nom: String(d.nom || 'ma destination') };
  m.sans = false;
  m.itineraire = null;
  choisirItineraire('');
}

/** Position connue sans rien demander à l'appareil : celle de la sortie, sinon la dernière de l'accueil. @param {any} app */
export function position(app) {
  try { return app.liveUi?.getLastPos() || app.n2Home?.position?.() || null; } catch (e) { console.error('ui2/destination | position illisible', e); return null; }
}

/** Le blanc jamais vu le plus proche, quand « Y aller » n'a rien transmis ; null sans position ou sans zones. @param {any} app @returns {Destination|null} */
export function prochaine(app) {
  try {
    const pos = position(app), model = app.zones;
    if (!pos || !model) return null;
    // Les communes offertes par une récompense ne sont pas suggérées.
    const r = findBlanks({ grid: model.grid, accessible: model.accessible, explored: model.planOffert ? [model.planes.explored, model.planOffert] : model.planes.explored, pos,
      zoneAt: (lat, lon) => model.zoneAt(lat, lon), zoneName: (z) => model.zones[z]?.name ?? null, minCells: app.cfg.compass.minCells });
    if (!r.ok) { console.error('ui2/destination | blancs illisibles | %s', r.error); return null; }
    const b = r.data.blanks[0];
    return b ? { lat: b.lat, lon: b.lon, nom: b.name } : null;
  } catch (e) { console.error('ui2/destination | destination proposée impossible', e); return null; }
}

/** « 190 m, nord-est » depuis la position, ou '' si elle est inconnue. @param {any} app @param {Destination} d */
export function ecart(app, d) {
  try {
    const p = position(app);
    if (!p) return '';
    const m = haversineM(p.lat, p.lon, d.lat, d.lon);
    const rad = Math.PI / 180;
    const cap = Math.atan2(Math.sin((d.lon - p.lon) * rad) * Math.cos(d.lat * rad),
      Math.cos(p.lat * rad) * Math.sin(d.lat * rad) - Math.sin(p.lat * rad) * Math.cos(d.lat * rad) * Math.cos((d.lon - p.lon) * rad)) / rad;
    const dist = m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`;
    return `${dist}, ${bearingLabel((cap + 360) % 360)}`;
  } catch (e) { console.error('ui2/destination | écart illisible', e); return ''; }
}

/**
 * Pose ou retire le repère de la destination. @param {any} app @param {Destination|null} d
 * @param {boolean} [avecMoi] dessine aussi la position (hors enregistrement : le point du direct n'existe pas encore)
 */
export function repere(app, d, avecMoi = false) {
  try {
    const m = memoire(app);
    if (!d) { m.repere?.clear(); return; }
    if (!m.repere) m.repere = setupHomeMarks({ map: app.map }).data;
    m.repere?.show({ me: avecMoi ? position(app) : null, dest: d });
  } catch (e) { console.error('ui2/destination | repère impossible', e); }
}

/** Cadre la position et la destination au-dessus de la feuille. @param {any} app @param {Destination} d */
export function cadrerDestination(app, d) {
  const p = position(app) || d;
  cadrer(app, [Math.min(p.lon, d.lon), Math.min(p.lat, d.lat), Math.max(p.lon, d.lon), Math.max(p.lat, d.lat)]);
}

/** Choisit dans la liste du direct ('' : aucun). Faux : absent de la liste. @param {string} id */
export function choisirItineraire(id) {
  try {
    const s = /** @type {HTMLSelectElement|null} */ (document.getElementById('live-route'));
    if (!s) return false;
    if (s.value === id) return true;
    const avant = s.value;
    s.value = id;
    if (s.value !== id) { s.value = avant; return false; }
    s.dispatchEvent(new Event('change'));
    return true;
  } catch (e) { console.error('ui2/destination | choix de l\'itinéraire impossible | id=%s', id, e); return false; }
}

/**
 * « Suivre » : attend la liste du direct puis choisit l'itinéraire. Absent (pas encore téléchargé) : il reste demandé, et sera
 * repris quand la liste changera. @param {any} app @param {string} id
 */
export async function suivre(app, id) {
  const m = memoire(app);
  m.itineraire = id;
  try {
    await app.followRoute?.refresh();
    if (m.itineraire === id) reprendre(app);
  } catch (e) {
    console.error('ui2/destination | suivi impossible | id=%s', id, e);
    showToast('Impossible de choisir cet itinéraire : choisis-le dans la liste.', { ms: 6000 });
  }
}

/** Applique l'itinéraire encore demandé, et le montre si la sortie n'a pas démarré. @param {any} app */
export function reprendre(app) {
  const m = memoire(app);
  if (!m.itineraire || !choisirItineraire(m.itineraire)) return;
  m.itineraire = null;
  montrerTrace(app);
}

/** Cadre le tracé choisi au-dessus de la feuille (hors enregistrement : la carte suit alors le marcheur). @param {any} app */
export function montrerTrace(app) {
  try {
    const ext = app.followRoute?.extents()[0];
    if (ext && app.liveUi?.state() === 'idle') cadrer(app, ext);
  } catch (e) { console.error('ui2/destination | tracé non cadré', e); }
}

/**
 * Déplace des nœuds de l'ancien panneau sans les recréer, et les rend à leur place exacte.
 */
export function deplaceur() {
  /** @type {[any, any][]} */ const places = [];
  return {
    /** @param {any} noeud @returns {any} le même nœud, ou null s'il manque */
    prendre(noeud) {
      if (!noeud) { console.error('ui2/destination | commande du direct absente'); return null; }
      const marque = document.createComment('n2');
      noeud.before(marque);
      places.push([noeud, marque]);
      return noeud;
    },
    rendre() {
      while (places.length) {
        const [noeud, marque] = /** @type {[any, any]} */ (places.pop());
        try { marque.replaceWith(noeud); } catch (e) { console.error('ui2/destination | commande non rendue | id=%s', noeud.id, e); }
      }
    },
  };
}

/**
 * Redessine quand l'ancien panneau change d'état (boutons montrés ou cachés par live-ui.js, liste des itinéraires remplie).
 * @param {()=>any[]} lire signature de ce qui est affiché @param {()=>void} dessiner @returns {()=>void} arrêt
 */
export function observerDirect(lire, dessiner) {
  try {
    let avant = String(lire());
    const mo = new MutationObserver(() => {
      try { const neuf = String(lire()); if (neuf !== avant) { avant = neuf; dessiner(); } } catch (e) { console.error('ui2/destination | mise à jour impossible', e); }
    });
    for (const id of ['live-start', 'live-stop', 'live-retry', 'live-resume', 'live-route-box', 'live-route-get', 'live-route']) {
      const el = document.getElementById(id);
      if (el) mo.observe(el, { attributes: true, attributeFilter: ['hidden', 'disabled'], childList: id === 'live-route' });
    }
    // Le message passe en tête quand il devient une erreur.
    const msg = document.getElementById('live-msg');
    if (msg) mo.observe(msg, { attributes: true, attributeFilter: ['class'] });
    return () => mo.disconnect();
  } catch (e) { console.error('ui2/destination | suivi du direct impossible', e); return () => {}; }
}
