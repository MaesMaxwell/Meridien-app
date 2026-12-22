// @ts-check
/**
 * poi-ui.js — interface des lieux : légende des icônes et feuille d'un lieu touché (découvert ou repère « ? »).
 *
 * Légende : bouton « Légende » (haut de la carte) qui ouvre une petite carte listant chaque icône avec son libellé (texte lisible
 * par un lecteur d'écran, icône décorative).
 * Feuille : posée dans le bas d'écran (#poi-sheet, au-dessus de la feuille de zone) ; ne montre
 *  - pour un lieu DÉCOUVERT : icône, nom, catégorie, commune, et la date de découverte quand elle est connue ;
 *  - pour un repère « ? » : « Lieu à découvrir » et la distance indicative à la trace la plus proche. JAMAIS le nom ni la
 *    catégorie (la couche de rendu ne les détient pas : voir poi-layer.js).
 * Tout texte passe par `textContent`. Aucune exception ne sort : erreurs loguées.
 */
import { POI_CATS, HINT_CAT, HINT_LABEL, poiCatLabel, makePoiCanvas, drawPoiIcon } from './poi-icons.js';
import { fmtDay, fmtKm, poiDesc } from './format.js';
import { replierDescription } from './desc-clamp.js';

/**
 * @typedef {import('./poi-layer.js').PoiItem} PoiItem
 * @typedef {Object} PoiUiCtx
 * @property {any} map
 * @property {any} cfg
 * @property {{onPick:(fn:(it:PoiItem,x:number,y:number)=>void)=>void, onMiss:(fn:()=>void)=>void}} layer
 * @property {()=>import('./zones-data.js').ZonesModel|null} getModel
 * @property {()=>Promise<{ok:boolean,error?:string|null,data:Map<string,{date:string|null,startTime:number|null,km:number|null,sortieId:string}>|null}|null>} [getDiscoveries]
 *           date de première découverte de chaque lieu (rejeu de la progression, hors fil principal)
 */

const $ = (/** @type {string} */ id) => document.getElementById(id);

/** Drapeau anti-bruit : un seul log (appelé à chaque rendu). */
let clockLogged = false;

/** « 09:15 » (heure de Paris) d'un horodatage Unix en secondes ; '' si inconnu. @param {number|null|undefined} t */
export function fmtClock(t) {
  try {
    if (typeof t !== 'number' || !Number.isFinite(t)) return '';
    return new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date(t * 1000));
  } catch (e) {
    if (!clockLogged) { clockLogged = true; console.error('poi-ui | formatage de l\'heure en échec | ' + (e instanceof Error ? e.message : String(e))); }
    return '';
  }
}

/**
 * Distance indicative en mots : arrondie à 10 m (« environ 120 m »), « tout près » sous 15 m.
 * @param {number} distM
 * @returns {string}
 */
export function fmtHintDistance(distM) {
  if (!Number.isFinite(distM)) return 'à proximité';
  if (distM < 15) return 'tout près';
  if (distM < 1000) return `à environ ${Math.round(distM / 10) * 10} m`;
  return `à environ ${(distM / 1000).toFixed(1).replace('.', ',')} km`;
}

/**
 * @param {PoiUiCtx} ctx
 * @returns {{show:(it:PoiItem, y?:number)=>void, hide:()=>void, isOpen:()=>boolean, buildLegend:()=>void}}
 */
export function setupPoiUi(ctx) {
  const sheet = $('poi-sheet'), legend = $('poi-legend'), legendBtn = $('poi-legend-btn');
  let open = false;
  let token = 0;

  /** Remplit la légende (une ligne par catégorie + le repère « ? »). */
  function buildLegend() {
    try {
      const list = $('poi-legend-list');
      if (!list) return;
      const frag = document.createDocumentFragment();
      /** @param {string} cat @param {string} label */
      const add = (cat, label) => {
        const li = document.createElement('li');
        const c = makePoiCanvas(cat, 64);
        if (c) { c.className = 'pl-icon'; c.setAttribute('aria-hidden', 'true'); li.appendChild(c); }
        const t = document.createElement('span'); t.textContent = label; li.appendChild(t);
        frag.appendChild(li);
      };
      for (const c of POI_CATS) add(c.cat, c.label);
      add(HINT_CAT, HINT_LABEL);
      list.replaceChildren(frag);
      const note = $('poi-legend-note');
      if (note) {
        const r = ctx.cfg && ctx.cfg.ui ? ctx.cfg.ui.poiHintRadiusM : 0;
        note.textContent = r > 0 ? `Un repère « ? » signale un lieu encore inconnu à moins de ${Math.round(r)} m d'une de vos traces : le nom et la catégorie ne se révèlent qu'à votre passage.` : '';
      }
    } catch (e) { console.error('poi-ui | légende impossible', e); }
  }

  function setLegend(/** @type {boolean} */ on) {
    try {
      if (!legend || !legendBtn) return;
      legend.hidden = !on;
      legendBtn.setAttribute('aria-expanded', on ? 'true' : 'false');
    } catch (e) { console.error('poi-ui | légende impossible', e); }
  }

  function hide() {
    try { open = false; token++; if (sheet) sheet.hidden = true; setDesc(''); } catch (e) { console.error('poi-ui | fermeture impossible', e); }
  }

  /** Pose (ou vide et masque) la description de la feuille, en texte brut. @param {string} t */
  function setDesc(t) {
    const d = $('ps-desc');
    if (!d) return;
    d.textContent = t; d.hidden = !t; d.scrollTop = 0;
    const more = $('ps-desc-more');
    if (more) replierDescription(d, more); // 3 lignes au plus tant que « Lire la suite » n'est pas touché
  }

  /**
   * Affiche la feuille d'un lieu.
   * @param {PoiItem} it
   * @param {number} [y] position verticale écran du repère (px), pour le garder visible au-dessus de la feuille
   */
  function show(it, y = 0) {
    try {
      if (!sheet) return;
      const my = ++token;
      const icon = /** @type {HTMLCanvasElement|null} */ ($('ps-icon'));
      if (icon) { const g = icon.getContext('2d'); if (g) { g.clearRect(0, 0, icon.width, icon.height); drawPoiIcon(g, it.kind === 'h' ? HINT_CAT : it.cat, icon.width / 2, icon.height / 2, icon.width); } }
      const name = $('ps-name'), sub = $('ps-sub'), state = $('ps-state');
      if (!name || !sub || !state) return;
      setLegend(false);
      setDesc(''); // jamais le texte du lieu précédent sous un repère « ? »
      if (it.kind === 'h') {
        // Repère « ? » : aucun nom, aucune catégorie, aucune commune (indice volontairement vague).
        name.textContent = 'Lieu à découvrir';
        sub.textContent = 'Un lieu se cache ici.';
        state.textContent = `Il se trouve ${fmtHintDistance(it.distM)} de votre trace la plus proche. Passez à proximité pour le révéler.`;
      } else {
        const model = ctx.getModel();
        const zone = model && model.zones[it.zone] ? model.zones[it.zone].name : '';
        name.textContent = it.name;
        setDesc(poiDesc(model?.pois?.find((p) => p.id === it.id)));
        sub.textContent = poiCatLabel(it.cat) + (zone ? ' · ' + zone : '');
        state.textContent = 'Découvert. Recherche de la date…';
        // Date de première découverte : rejeu de la progression (hors fil principal) ; « inconnue » sinon.
        const gd = ctx.getDiscoveries;
        if (gd) {
          void gd().then((r) => {
            if (my !== token) return; // une autre feuille s'est ouverte entre-temps
            const info = r && r.ok && r.data ? r.data.get(it.id) : null;
            if (!info) { state.textContent = 'Découvert (date inconnue).'; return; }
            const clock = fmtClock(info.startTime);
            state.textContent = `Découvert le ${fmtDay(info.date)}`
              + (clock || info.km !== null ? ` par la sortie${clock ? ' de ' + clock : ''}${info.km !== null ? ' (' + fmtKm(info.km * 1000) + ')' : ''}` : '') + '.';
          }).catch((e) => { console.error('poi-ui | date de découverte indisponible', e); if (my === token) state.textContent = 'Découvert (date inconnue).'; });
        } else state.textContent = 'Découvert (date inconnue).';
      }
      sheet.hidden = false; open = true;
      // Le repère touché ne doit pas rester caché derrière la feuille : léger recadrage vers le haut si besoin.
      try {
        const top = sheet.getBoundingClientRect().top;
        if (Number.isFinite(top) && y > top - 56) ctx.map.panBy([0, Math.round(y - (top - 120))], { duration: 300 });
      } catch (e) { console.error('poi-ui | recadrage impossible', e); }
    } catch (e) { console.error('poi-ui | feuille impossible', e); }
  }

  try {
    buildLegend();
    if (legendBtn) legendBtn.addEventListener('click', () => { if (legend) setLegend(legend.hidden); });
    const lc = $('poi-legend-close'); if (lc) lc.addEventListener('click', () => setLegend(false));
    const pc = $('ps-close'); if (pc) pc.addEventListener('click', hide);
    // Un panneau plein écran (Zones, Sorties, Profil…) est ouvert : sa propre interface prime, la feuille d'un lieu ne s'ouvre pas.
    ctx.layer.onPick((it, _x, y) => { if (document.body.classList.contains('panel-open')) return; show(it, y); });
    ctx.layer.onMiss(() => { hide(); setLegend(false); });
  } catch (e) { console.error('poi-ui | branchement impossible', e); }

  return { show, hide, isOpen: () => open, buildLegend };
}
