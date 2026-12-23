// @ts-check
/**
 * follow-route.js — itinéraire à suivre pendant une sortie en direct : choix (facultatif) dans le panneau du direct, tracé dessiné
 * AU-DESSUS du brouillard (canvas ajouté après le sien), ligne d'état dans le bandeau et détection de l'arrivée sur le tracé.
 *
 * Les itinéraires viennent du contrôleur `routes` (copie locale vérifiée) : aucun accès direct au réseau ni à la base. Le seul
 * téléchargement possible est celui du bouton, sur geste. L'annonce elle-même (bannière, bip) est faite par live-ui.js.
 * Contrat : aucune exception ne sort ; une panne est loguée et la sortie en direct continue sans itinéraire.
 */
import { createFollowTracker, distanceToRoute } from '../core/route-follow.js';
import { PALETTE } from './map-style.js';
import { isSurimpression } from './skin.js';

/** Couleur du tracé suivi (l'accent de l'appli, orange en Surimpression) sur un liseré clair (PALETTE.halo). */
const LINE = isSurimpression() ? '#FF5A1F' : '#b4452c';

/**
 * @param {{map:any, cfg:any, getRoutes:()=>({get:()=>any, getData:()=>Promise<any>, download:()=>Promise<void>}|null)}} o
 * @returns {{ok:true,error:null,data:{refresh:()=>Promise<void>, selected:()=>boolean, onFix:(lat:number,lon:number,t:number)=>{enter:boolean, name:string}, clear:()=>void, extents:()=>number[][]}}|{ok:false,error:string,data:null}}
 */
export function setupFollowRoute(o) {
  try {
    const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
    const box = $('live-route-box'), select = $('live-route'), get = $('live-route-get'), msg = $('live-route-msg'), state = $('live-route-state');
    if (!box || !select || !get || !msg || !state) return { ok: false, error: 'éléments du suivi d\'itinéraire absents', data: null };
    const map = o.map;
    const canvas = document.createElement('canvas');
    canvas.className = 'follow-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = true;
    map.getContainer().appendChild(canvas); // après le brouillard (même z-index) : le tracé reste lisible dessus

    const tracker = createFollowTracker({ enterM: o.cfg.routes.toleranceM });
    /** @type {any[]} itinéraires de la copie locale */ let routes = [];
    /** @type {any} itinéraire choisi */ let route = null;
    let seq = 0;

    /** Redessine le tracé choisi à la vue courante. */
    function draw() {
      try {
        canvas.hidden = !route;
        if (!route) return;
        const el = map.getContainer(), w = el.clientWidth, h = el.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
        const g = canvas.getContext('2d');
        if (!g) return;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, w, h);
        const path = new Path2D();
        for (const p of route.portions) {
          let px = 0, py = 0;
          for (let i = 0; i < p.pts.length; i++) {
            const q = map.project([p.pts[i][1], p.pts[i][0]]);
            // Les points à moins de 2 px du précédent n'apportent rien (long itinéraire vu de loin).
            if (i === 0) path.moveTo(q.x, q.y); else if (i < p.pts.length - 1 && Math.abs(q.x - px) < 2 && Math.abs(q.y - py) < 2) continue; else path.lineTo(q.x, q.y);
            px = q.x; py = q.y;
          }
        }
        g.lineCap = 'round'; g.lineJoin = 'round';
        g.strokeStyle = PALETTE.halo; g.lineWidth = 8; g.stroke(path);
        g.strokeStyle = LINE; g.lineWidth = 4; g.stroke(path);
      } catch (e) { console.error('follow-route | tracé impossible', e); }
    }
    map.on('move', draw);
    map.on('resize', draw);

    /** Cadre la carte sur le tracé choisi, au-dessus du panneau du direct. */
    function frame() {
      try {
        const [w, s, e, n] = route.ext;
        const panel = $('live-panel');
        const bottom = panel && !panel.hidden ? panel.getBoundingClientRect().height : 0;
        map.fitBounds([[w, s], [e, n]], { padding: { top: 80, left: 30, right: 30, bottom: Math.round(bottom) + 30 }, maxZoom: 15, duration: 0 });
      } catch (e) { console.error('follow-route | cadrage impossible', e); }
    }

    /** Oublie le choix : tracé, état et détection. */
    function clear() {
      route = null; tracker.reset(); select.value = '';
      state.hidden = true; state.textContent = '';
      draw();
    }

    /** Remplit la liste d'après les itinéraires disponibles sur l'appareil (bouton de téléchargement s'ils n'y sont pas). */
    async function refresh() {
      const my = ++seq;
      try {
        const r = o.getRoutes();
        const snap = r ? r.get() : null;
        if (!r || !snap || snap.status === 'off') { box.hidden = true; return; }
        box.hidden = false;
        const absent = snap.status === 'absent';
        get.hidden = !absent; get.disabled = !!snap.download;
        msg.textContent = snap.downloadError ? 'Téléchargement impossible : ' + snap.downloadError : snap.download ? 'Téléchargement…' : '';
        select.disabled = absent;
        if (absent) return;
        const d = await r.getData();
        if (my !== seq) return;
        if (!d.ok) { console.error('follow-route | itinéraires illisibles | %s', d.error); return; }
        routes = d.data.routes;
        const keep = route ? route.id : '';
        select.textContent = '';
        for (const it of [{ id: '', name: 'Aucun' }, ...routes]) {
          const opt = document.createElement('option');
          opt.value = it.id; opt.textContent = it.name;
          select.appendChild(opt);
        }
        route = routes.find((x) => x.id === keep) || null;
        select.value = route ? route.id : '';
        draw();
      } catch (e) { console.error('follow-route | liste des itinéraires impossible', e); }
    }

    select.addEventListener('change', () => {
      try {
        route = routes.find((x) => x.id === select.value) || null;
        tracker.reset();
        state.hidden = !route; state.textContent = route ? 'Itinéraire : ' + route.name : '';
        draw();
        // Pendant un enregistrement la carte suit le marcheur : on ne la déplace pas.
        const bar = $('live-bar');
        if (route && (!bar || bar.hidden)) frame();
      } catch (e) { console.error('follow-route | choix impossible', e); }
    });
    get.addEventListener('click', () => {
      const r = o.getRoutes();
      if (r) void r.download().then(refresh).catch((e) => console.error('follow-route | téléchargement', e));
    });

    return {
      ok: true, error: null,
      data: {
        refresh,
        selected: () => route !== null,
        /** Nouvelle position : met à jour la ligne d'état ; `enter` vaut true UNE fois à chaque arrivée sur le tracé. */
        onFix(lat, lon, t) {
          try {
            if (!route) return { enter: false, name: '' };
            const d = distanceToRoute(route, lat, lon);
            const r = tracker.update(d, t);
            state.hidden = false;
            state.textContent = r.on ? 'Sur l\'itinéraire' : d < 1000 ? `Itinéraire à ${Math.round(d / 10) * 10} m` : `Itinéraire à ${(d / 1000).toFixed(1).replace('.', ',')} km`;
            return { enter: r.event === 'enter', name: String(route.name) };
          } catch (e) { console.error('follow-route | position non traitée', e); return { enter: false, name: '' }; }
        },
        clear,
        /** Emprise du tracé choisi (le recentrage de la carte l'autorise, même hors des régions installées). */
        extents: () => (route ? [route.ext] : []),
      },
    };
  } catch (e) {
    console.error('follow-route | démarrage impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
