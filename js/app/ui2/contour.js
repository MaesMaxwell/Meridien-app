// @ts-check
/**
 * ui2/contour.js — contour de la commune choisie, dessiné AU-DESSUS du brouillard (le contour du style est caché sous l'ardoise opaque).
 * Un trait seul : ni nom, ni fond de carte. La forme vient des tuiles déjà chargées (couche des communes), sans aucun réseau.
 * Les tuiles découpent la commune en morceaux : on trace épais puis on efface l'intérieur de tous les morceaux, ce qui ne laisse que le
 * tour extérieur, sans les coupures de tuiles. Aucune exception ne sort.
 */

/** Largeur visible du trait (px). */
const TRAIT = 3;
const COULEUR = '#42104F';

/**
 * Anneaux ([lon, lat]) des morceaux de la commune dans les tuiles chargées.
 * @param {any} map @param {string} code code INSEE @returns {number[][][][]} un tableau d'anneaux par polygone
 */
function morceaux(map, code) {
  /** @type {number[][][][]} */ const out = [];
  const vus = new Set();
  // Les couches de sélection désignent toutes les sources de communes chargées, morceaux régionaux compris.
  for (const l of map.getStyle().layers) {
    if (!l.id.startsWith('zones-sel-') || vus.has(l.source + '|' + l['source-layer'])) continue;
    vus.add(l.source + '|' + l['source-layer']);
    try {
      for (const f of map.querySourceFeatures(l.source, { sourceLayer: l['source-layer'], filter: ['==', ['get', 'code'], code] })) {
        const g = f.geometry;
        if (g.type === 'Polygon') out.push(g.coordinates);
        else if (g.type === 'MultiPolygon') out.push(...g.coordinates);
      }
    } catch (e) { console.error('ui2/contour | source illisible | source=%s', l.source, e); }
  }
  return out;
}

/**
 * Affiche le contour d'une commune et le suit avec la carte jusqu'à `retirer()`.
 * @param {any} map @param {string} code
 * @returns {{ok:boolean, error:string|null, data:{retirer:()=>void}|null}}
 */
export function montrerContour(map, code) {
  try {
    if (!code) return { ok: false, error: 'commune sans code', data: null };
    const boite = map.getContainer();
    const canvas = document.createElement('canvas');
    canvas.className = 'n2-contour';
    canvas.setAttribute('aria-hidden', 'true');
    const g = canvas.getContext('2d');
    if (!g) return { ok: false, error: 'dessin indisponible', data: null };
    boite.appendChild(canvas); // après le brouillard, sous les lieux (z-index dans la feuille de style)
    /** @type {number[][][][]} */ let formes = [];

    function dessiner() {
      try {
        const w = boite.clientWidth, h = boite.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 3);
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
        const c = /** @type {CanvasRenderingContext2D} */ (g);
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        c.clearRect(0, 0, w, h);
        const chemins = formes.map((anneaux) => {
          const p = new Path2D();
          for (const a of anneaux) {
            a.forEach((pt, i) => { const q = map.project(pt); if (i) p.lineTo(q.x, q.y); else p.moveTo(q.x, q.y); });
            p.closePath();
          }
          return p;
        });
        c.globalCompositeOperation = 'source-over';
        c.strokeStyle = COULEUR; c.lineWidth = 2 * TRAIT; c.lineJoin = 'round';
        for (const p of chemins) c.stroke(p);
        c.globalCompositeOperation = 'destination-out';
        for (const p of chemins) c.fill(p, 'evenodd');
      } catch (e) { console.error('ui2/contour | dessin impossible | code=%s', code, e); }
    }

    /** Relit les tuiles (arrivées après un déplacement) puis redessine. */
    function relire() {
      try {
        const neuf = morceaux(map, code);
        if (neuf.length) formes = neuf;
        dessiner();
      } catch (e) { console.error('ui2/contour | lecture impossible | code=%s', code, e); }
    }

    map.on('move', dessiner);
    map.on('resize', dessiner);
    map.on('idle', relire);
    relire();
    return { ok: true, error: null, data: {
      retirer() {
        try { map.off('move', dessiner); map.off('resize', dessiner); map.off('idle', relire); canvas.remove(); } catch (e) { console.error('ui2/contour | retrait impossible', e); }
      },
    } };
  } catch (e) {
    console.error('ui2/contour | contour indisponible | code=%s', code, e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
