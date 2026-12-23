// @ts-check
/**
 * ui2/home-marks.js — repères de l'accueil sur la carte : un point pour la position, un rond de 200 m de rayon pour la destination, un
 * trait entre les deux quand ils sont éloignés à l'écran. Décoratifs : ils ne prennent aucun toucher. Aucun nom, aucun lieu.
 * Appelé par ui2/home.js, qui décide quand les montrer. Aucune exception ne sort.
 */

/** Rayon (m) du rond de destination (celui des zones de la boussole). */
const DEST_R_M = 200;
/** Distance à l'écran (px) au-delà de laquelle un trait relie la position à la destination. */
const LINE_MIN_PX = 40;
/** Diamètres extrêmes (px) du rond de destination : visible de loin, borné de près. */
const DEST_MIN_PX = 14;
const DEST_MAX_PX = 900;

/** @typedef {{lat:number, lon:number}} Point */

/**
 * Crée la couche des repères juste après la carte.
 * @param {{map:any}} ctx
 * @returns {{ok:boolean, error:string|null, data:{show:(o:{me:Point|null, dest:Point})=>void, clear:()=>void}|null}}
 *   me nul : position inconnue (calcul depuis le centre de la carte), seul le rond de destination est posé.
 */
export function setupHomeMarks(ctx) {
  try {
    const map = ctx && ctx.map;
    const mapEl = document.getElementById('map');
    if (!map || typeof map.project !== 'function' || !mapEl?.parentNode) {
      console.warn('ui2/home-marks | repères indisponibles | carte absente ou sans projection');
      return { ok: false, error: 'carte absente ou sans projection', data: null };
    }
    const layer = document.createElement('div');
    layer.id = 'n2-marks';
    layer.setAttribute('aria-hidden', 'true');
    mapEl.parentNode.insertBefore(layer, mapEl.nextSibling);

    /** Repères affichés. @type {{me:Point|null, dest:Point, meEl:HTMLElement|null, destEl:HTMLElement, lineEl:HTMLElement|null}|null} */
    let shown = null;

    /** Repositionne les repères d'après la carte. */
    function place() {
      try {
        if (!shown) return;
        const { me, dest, meEl, destEl, lineEl } = shown;
        const d = map.project([dest.lon, dest.lat]);
        // Mètres par pixel à la latitude de la destination (tuiles de 512 px).
        const mpp = (78271.517 * Math.cos((dest.lat * Math.PI) / 180)) / Math.pow(2, map.getZoom());
        const size = Math.min(DEST_MAX_PX, Math.max(DEST_MIN_PX, (2 * DEST_R_M) / mpp));
        destEl.style.width = destEl.style.height = `${size}px`;
        destEl.style.transform = `translate(${d.x}px, ${d.y}px) translate(-50%, -50%)`;
        if (!me || !meEl || !lineEl) return;
        const m = map.project([me.lon, me.lat]);
        meEl.style.transform = `translate(${m.x}px, ${m.y}px) translate(-50%, -50%)`;
        const length = Math.hypot(d.x - m.x, d.y - m.y);
        lineEl.hidden = !(length > LINE_MIN_PX);
        lineEl.style.width = `${length}px`;
        lineEl.style.transform = `translate(${m.x}px, ${m.y}px) translate(0, -50%) rotate(${Math.atan2(d.y - m.y, d.x - m.x)}rad)`;
      } catch (e) { console.error('ui2/home-marks | placement impossible', e); }
    }

    /** Retire tous les repères. */
    function clear() {
      try { shown = null; layer.replaceChildren(); } catch (e) { console.error('ui2/home-marks | retrait impossible', e); }
    }

    /**
     * Pose les repères (remplace les précédents).
     * @param {{me:Point|null, dest:Point}} o
     */
    function show(o) {
      try {
        clear();
        const valid = (/** @type {Point|null|undefined} */ p) => !!p && Number.isFinite(p.lat) && Number.isFinite(p.lon);
        if (!o || !valid(o.dest)) { console.error('ui2/home-marks | destination invalide | data=%o', o); return; }
        const make = (/** @type {string} */ id) => { const e = document.createElement('i'); e.id = id; return e; };
        const me = valid(o.me) ? o.me : null;
        const lineEl = me ? make('n2-mark-line') : null, destEl = make('n2-mark-dest'), meEl = me ? make('n2-mark-me') : null;
        // Ordre de la page : le trait dessous, puis le rond, puis la position.
        layer.append(...[lineEl, destEl, meEl].filter((e) => e !== null));
        shown = { me, dest: o.dest, meEl, destEl, lineEl };
        place();
      } catch (e) { console.error('ui2/home-marks | affichage impossible', e); clear(); }
    }

    map.on('move', place); // le zoom émet aussi « move »
    map.on('resize', place);
    return { ok: true, error: null, data: { show, clear } };
  } catch (e) {
    console.error('ui2/home-marks | initialisation impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
