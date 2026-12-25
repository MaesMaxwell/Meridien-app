// @ts-check
/**
 * ui2/recompense.js — la fête d'une récompense d'itinéraire (docs/PLAN_RECOMPENSE_ITINERAIRE.md, lot R7, nouvelle interface seulement) :
 * fenêtre « Vous avez réussi <itinéraire> », puis, sur « Dévoiler », tremblement, dézoom et voile qui s'ouvre en fondu.
 *  - L'ouverture est ENREGISTRÉE avant l'animation ; fermer sans appuyer n'enregistre rien, la fête reste dans la fiche de l'itinéraire.
 *  - La fenêtre ne s'ouvre seule que sur l'accueil, hors sortie, import, recalcul et chargement : une fois pour tout ce qui attend
 *    (une fenêtre par itinéraire, portions regroupées), puis à nouveau seulement pour une réussite nouvelle.
 *  - « Réduire les animations » : ni tremblement, ni vibration, ni vol de carte ; cadrage direct et fondu très court.
 * Règles et base : recompenses-state.js. Aucune exception ne sort.
 */
import { showToast, reducedMotion } from '../toast.js';
import { missingRegionName } from '../../core/territories.js';
import { bonusRecompenses } from '../../core/recompenses.js';

/** Surcouches et panneaux sous lesquels la fenêtre ne s'ouvre pas seule. */
const COUVERTS = ['loading', 'fatal', 'welcome', 'regions-invite', 'busy', 'reveal', 'pin-bar', 'compass-card', 'zone-sheet', 'poi-sheet', 'poi-legend', 'live-bar', 'attrib-pop'];
/** Période (ms) des essais tant qu'une réussite attend. */
const PERIODE = 1000;
/** Durées (ms) : pause sur la zone voilée, tremblement, dézoom, fondu, fondu avec animations réduites. */
const PAUSE = 450, SECOUSSE = 600, DEZOOM = 1400, FONDU = 1600, FONDU_COURT = 250;

/** @param {string} id */
const $ = (id) => document.getElementById(id);
/** @param {number} n @param {string} mot */
const pluriel = (n, mot) => `${n} ${mot}${n > 1 ? 's' : ''}`;

/**
 * @typedef {Object} Groupe une fenêtre : un itinéraire (ses portions) ou un parc
 * @property {string} id identifiant d'itinéraire ou 'parc:<id>'
 * @property {string[]} routes itinéraires concernés @property {string|null} parc nom du parc
 * @property {any[]} pretes récompenses ouvrables @property {any[]} attente récompenses dont la région manque
 * @property {string[]} communes communes à dévoiler (pas encore offertes) @property {number} xp
 * @property {number[][][]} contours zones dessinées à dévoiler
 */

/**
 * Regroupe les récompenses à fêter. Les ouvrables d'abord, un parc avant les portions, puis le plus de communes.
 * Entrée illisible : liste vide ; récompense mal formée : ignorée seule. Toujours un tableau, jamais d'exception.
 * @param {any[]} aFeter @param {any} table @param {{xpPortion:number, xpParc:number}} cfg
 * @param {any[]} [actives] récompenses déjà actives : l'XP annoncée est ce que l'ouverture ajoute réellement
 * @returns {Groupe[]}
 */
export function grouper(aFeter, table, cfg, actives = []) {
  try {
    if (!Array.isArray(aFeter) || !Number.isFinite(cfg?.xpPortion) || !Number.isFinite(cfg?.xpParc)) {
      console.error('ui2/recompense | regroupement impossible | entrée invalide | liste=%s cfg=%s', Array.isArray(aFeter), JSON.stringify(cfg));
      return [];
    }
    /** @type {Map<string, Groupe>} */ const m = new Map();
    for (const x of aFeter) {
      const parc = x?.type === 'parc';
      const cible = parc ? x.parc : x?.route;
      // Une récompense en attente de région ne dévoile encore rien : ses communes ne sont pas exigées.
      if (typeof cible !== 'string' || !cible || (!x.enAttente && !Array.isArray(x.nouvelles))) {
        console.error('ui2/recompense | récompense ignorée | mal formée | data=%s', JSON.stringify(x));
        continue;
      }
      const id = parc ? 'parc:' + cible : cible;
      let g = m.get(id);
      if (!g) {
        const routes = parc ? table?.parcs?.find((/** @type {any} */ p) => p.id === cible)?.exploits ?? [] : [cible];
        m.set(id, g = { id, routes, parc: parc ? x.nom : null, pretes: [], attente: [], communes: [], contours: [], xp: 0 });
      }
      if (x.enAttente) { g.attente.push(x); continue; }
      g.pretes.push(x);
      g.communes = [...new Set([...g.communes, ...x.nouvelles])];
      g.contours = [...g.contours, ...(x.contours ?? [])];
    }
    // XP = bonus après moins bonus avant (règle unique du cœur : zone 300, rien de plus si le parc est déjà ouvert).
    const somme = (/** @type {any[]} */ liste) => { const b = bonusRecompenses(liste, { recompenses: cfg }); return b.ok ? b.data.xp : 0; };
    const avant = somme(actives);
    const date = Date.now();
    for (const g of m.values()) if (g.pretes.length) g.xp = somme([...actives, ...g.pretes.map((x) => ({ ...x, date }))]) - avant;
    return [...m.values()].sort((a, b) => Number(b.pretes.length > 0) - Number(a.pretes.length > 0)
      || Number(b.parc !== null) - Number(a.parc !== null) || b.communes.length - a.communes.length);
  } catch (e) {
    console.error('ui2/recompense | regroupement impossible', e);
    return [];
  }
}

/**
 * @param {{app:{[k:string]:any}, n2:any, busyReason:()=>(string|null)}} ctx
 * @returns {{ok:boolean, error:string|null, data:{proposer:(id:string)=>void, revoir:(routeId:string)=>Promise<void>,
 *   etatDe:(routeId:string)=>{groupes:Groupe[], revoir:string[], zoneOuverte?:boolean, restants:number, sortie:boolean}}|null}}
 */
export function setupRecompense(ctx) {
  const { app, n2 } = ctx;
  const rec = app.recompenses;
  if (!rec) return { ok: false, error: 'récompenses indisponibles', data: null };

  /** Clés déjà proposées pendant cette ouverture de l'appli : la fenêtre ne revient pas seule pour elles. */
  const proposees = new Set();
  /** @type {HTMLElement|null} */ let fenetre = null;
  /** @type {any} */ let focusAvant = null;
  let enCours = false; // fête ou revue en train de se jouer
  /** @type {ReturnType<typeof setInterval>|null} */ let minuteur = null;
  let libre = 0; // essais consécutifs où l'écran était libre

  const groupes = () => grouper(rec.evaluation()?.aFeter ?? [], rec.table(), app.cfg.recompenses, rec.evaluation()?.actives ?? []);
  /** @param {Groupe} g */
  const nomDe = (g) => g.routes.map((/** @type {string} */ id) => rec.nom(id)).filter(Boolean).join(', ') || g.parc || 'un itinéraire';

  /** Région à installer pour une réussite en attente, sinon une formule générale. @param {Groupe} g */
  async function regionDe(g) {
    try {
      const d = await app.routes?.getData();
      for (const r of d?.ok && d.data ? d.data.routes : []) {
        const nom = g.routes.includes(r.id) ? missingRegionName(app.catalog, app.territories, r.ext) : null;
        if (nom) return 'la région ' + nom;
      }
    } catch (e) { console.error('ui2/recompense | région manquante illisible', e); }
    return 'la région de cet itinéraire';
  }

  /** Une sortie en direct est-elle en cours ? Illisible : oui, la fête attend plutôt que de jouer par-dessus. */
  function enSortie() {
    try { return !!app.liveUi && app.liveUi.state() !== 'idle'; }
    catch (e) { console.error('ui2/recompense | état de la sortie illisible', e); return true; }
  }
  const ATTEND = 'Ta récompense attend l\'arrêt de la sortie.';

  /** L'accueil est-il seul à l'écran, sans rien en cours ? */
  function disponible() {
    try {
      if (document.documentElement.getAttribute('data-ui') !== 'nouvelle' || document.visibilityState === 'hidden') return false;
      if (!app.zones || n2.courant() !== null || ctx.busyReason() || document.body.classList.contains('panel-open')) return false;
      return !COUVERTS.some((id) => { const e = $(id); return !!e && !e.hidden; });
    } catch (e) { console.error('ui2/recompense | état de l\'écran illisible', e); return false; }
  }

  /** Essaie d'ouvrir la fenêtre seule ; arrête la minuterie quand plus rien de neuf n'attend. */
  function essayer() {
    try {
      const gs = groupes();
      const neuf = gs.find((g) => [...g.pretes, ...g.attente].some((x) => !proposees.has(x.cle)));
      if (!neuf) { if (minuteur) clearInterval(minuteur); minuteur = null; return; }
      if (!minuteur) minuteur = setInterval(essayer, PERIODE);
      if (fenetre || enCours) return;
      libre = disponible() ? libre + 1 : 0;
      if (libre < 2) return; // deux essais de suite : rien ne s'ouvre pendant un enchaînement d'écrans
      libre = 0;
      for (const g of gs) for (const x of [...g.pretes, ...g.attente]) proposees.add(x.cle);
      void montrer(neuf);
    } catch (e) { console.error('ui2/recompense | proposition impossible', e); }
  }

  function fermerFenetre() {
    if (!fenetre) return;
    fenetre.remove();
    fenetre = null;
    try { if (focusAvant?.isConnected) focusAvant.focus(); } catch (e) { console.error('ui2/recompense | focus non rendu', e); }
  }

  /** @param {string} tag @param {string} id @param {string} [texte] */
  function el(tag, id, texte) {
    const e = document.createElement(tag);
    e.id = id;
    if (texte) e.textContent = texte;
    if (tag === 'button') /** @type {HTMLButtonElement} */ (e).type = 'button';
    return e;
  }

  /** La fenêtre d'un groupe. Fermer (bouton, Échap, toucher à côté) n'enregistre rien. @param {Groupe} g */
  async function montrer(g) {
    try {
      const attente = g.pretes.length === 0;
      const region = attente ? await regionDe(g) : '';
      if (fenetre || enCours) return;
      focusAvant = document.activeElement;
      const fond = el('div', 'n2-fete');
      const boite = el('div', 'n2-fete-boite');
      boite.setAttribute('role', 'dialog');
      boite.setAttribute('aria-modal', 'true');
      boite.setAttribute('aria-labelledby', 'n2-fete-kicker n2-fete-titre');
      boite.setAttribute('aria-describedby', 'n2-fete-texte');
      const nPortions = [...g.pretes, ...g.attente].filter((x) => x.type === 'portion').length;
      const zone = g.pretes.some((x) => x.type === 'zone');
      const validees = `${pluriel(nPortions, 'portion')} validée${nPortions > 1 ? 's' : ''}`;
      const quoi = g.parc ? `Exploit : la zone « ${g.parc} » s'ouvre.`
        : zone ? `Tout l'itinéraire est réussi : sa zone s'ouvre.${nPortions > 1 ? ` ${validees}.` : ''}`
          : nPortions ? `${validees}.` : 'Tout l\'itinéraire est réussi.';
      const gain = attente ? `Installe ${region} pour lever le voile.`
        : [g.communes.length ? `${pluriel(g.communes.length, 'commune')} à dévoiler` : g.contours.length ? 'Une zone à dévoiler' : '', g.xp > 0 ? `+${g.xp} XP` : '']
          .filter(Boolean).join(' · ') || 'Déjà dévoilé : rien de plus à ouvrir.';
      const enAttente = g.attente.filter((x) => x.type === 'portion').length;
      const texte = el('div', 'n2-fete-texte');
      texte.append(el('p', 'n2-fete-quoi', quoi), el('p', 'n2-fete-gain', gain));
      // Une partie seulement attend une région : le dire, sinon le compte de portions et l'XP ne concordent pas.
      if (!attente && g.attente.length) {
        texte.append(el('p', 'n2-fete-reste', enAttente ? `Dont ${pluriel(enAttente, 'portion')} en attente d'une région à installer.` : 'La zone attend une région à installer.'));
      }
      const message = el('p', 'n2-fete-message');
      message.setAttribute('role', 'alert');
      const oui = el('button', 'n2-fete-go', attente ? 'Voir les régions' : g.communes.length || g.contours.length ? 'Dévoiler' : 'Continuer');
      const non = el('button', 'n2-fete-plus', 'Plus tard');
      const actions = el('div', 'n2-fete-actions');
      actions.append(oui, non);
      boite.append(el('p', 'n2-fete-kicker', 'Vous avez réussi'), el('h2', 'n2-fete-titre', nomDe(g)), texte, message, actions);
      fond.append(boite);
      non.addEventListener('click', fermerFenetre);
      fond.addEventListener('click', (ev) => { if (ev.target === fond) fermerFenetre(); });
      fond.addEventListener('keydown', (ev) => {
        const k = /** @type {KeyboardEvent} */ (ev);
        if (k.key === 'Escape') { k.stopPropagation(); fermerFenetre(); return; }
        if (k.key !== 'Tab') return;
        k.preventDefault(); // le clavier reste dans la fenêtre : deux boutons
        (document.activeElement === oui ? non : oui).focus();
      });
      oui.addEventListener('click', () => {
        if (attente) { fermerFenetre(); $('btn-regions')?.click(); return; }
        void devoiler(g, /** @type {HTMLButtonElement} */ (oui), message);
      });
      document.body.append(fond);
      fenetre = fond;
      oui.focus();
    } catch (e) { console.error('ui2/recompense | fenêtre impossible | id=%s', g.id, e); fermerFenetre(); }
  }

  /** « Dévoiler » : enregistre, puis anime. @param {Groupe} g @param {HTMLButtonElement} bouton @param {HTMLElement} message */
  async function devoiler(g, bouton, message) {
    if (enCours) return;
    if (enSortie()) { message.textContent = ATTEND; return; } // sortie lancée alors que la fenêtre était ouverte
    enCours = true;
    bouton.disabled = true;
    try {
      rec.suspendre(); // l'écran ne change qu'au moment du fondu
      const r = await rec.ouvrir(g.pretes.map((x) => x.cle));
      if (!r.ok) {
        console.error('ui2/recompense | ouverture non enregistrée | id=%s | %s', g.id, r.error);
        message.textContent = 'Impossible d\'enregistrer pour l\'instant. Rien n\'est perdu : réessaie plus tard.';
        bouton.disabled = false;
        return;
      }
      fermerFenetre();
      const contours = r.data.contours ?? [];
      const n = r.data.communes.length;
      if (n === 0 && contours.length === 0) { rec.reprendre(); return; } // rien à dévoiler : l'XP seule, annoncée par la progression
      if (n2.courant() !== null) n2.fermer(); // fête lancée depuis une fiche : retour à l'accueil
      await spectacle(r.data.communes, () => rec.reprendre(), contours);
      showToast(n ? `${pluriel(n, 'commune')} dévoilée${n > 1 ? 's' : ''}` : 'Zone dévoilée', { kind: 'mastery', ms: 6000 });
    } catch (e) {
      console.error('ui2/recompense | fête interrompue | id=%s', g.id, e);
    } finally {
      rec.reprendre(); // quoi qu'il arrive, ce qui est enregistré est affiché
      enCours = false;
    }
  }

  /**
   * Voile et villes dorées sans les communes `sans` (indices) ni les contours `sansContours` (texte) : l'état « d'avant », pour
   * « Revoir ». Ensembles vides : état réel.
   * @param {Set<number>} sans @param {Set<string>} [sansContours]
   */
  function voile(sans, sansContours = new Set()) {
    const model = app.zones;
    const off = new Uint8Array(model.zones.length), dorees = new Uint8Array(model.zones.length);
    for (const z of model.offertes) if (!sans.has(z)) off[z] = 1;
    for (const s of app.mastery?.states() ?? []) if (s.state === 'mastered' && !sans.has(s.zone)) dorees[s.zone] = 1;
    app.fog?.setMastered(model.raster, dorees);
    const contours = (rec.evaluation()?.actives ?? []).flatMap((/** @type {any} */ a) => a.contours ?? []).filter((/** @type {any} */ c) => !sansContours.has(JSON.stringify(c)));
    app.fog?.setOffertes(model.raster, off, model.plagesDe?.(contours) ?? []);
  }

  /** Emprise [[o, s], [e, n]] des communes et des contours ([lat, lon]), ou null. @param {Set<number>} zones @param {number[][][]} contours */
  function emprise(zones, contours) {
    let o = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const c of contours) for (const [lat, lon] of c) { o = Math.min(o, lon); s = Math.min(s, lat); e = Math.max(e, lon); n = Math.max(n, lat); }
    for (const z of zones) {
      const b = app.zones.zones[z]?.bbox;
      if (!b) continue;
      o = Math.min(o, b[0]); s = Math.min(s, b[1]); e = Math.max(e, b[2]); n = Math.max(n, b[3]);
    }
    return Number.isFinite(o) ? [[o, s], [e, n]] : null;
  }

  /**
   * Tremblement, dézoom sur les communes, puis `appliquer` sous le fondu. Un toucher passe à la fin. `appliquer` est toujours
   * appelé, une fois. @param {string[]} codes communes dévoilées @param {()=>void} appliquer @param {number[][][]} [contours] zones
   */
  async function spectacle(codes, appliquer, contours = []) {
    let fait = false;
    const unefois = () => { if (!fait) { fait = true; appliquer(); } };
    /** @type {HTMLElement|null} */ let passeur = null;
    /** @type {any} */ let secousse = null, fondu = null;
    let passe = false;
    /** @type {()=>void} */ let debloquer = () => {};
    const saut = new Promise((res) => { debloquer = () => res(undefined); });
    /** Attend `ms`, ou le toucher qui passe l'animation. @param {number} ms */
    const pause = (ms) => (passe ? Promise.resolve() : Promise.race([saut, new Promise((res) => setTimeout(res, ms))]));
    try {
      const voulus = new Set(codes);
      const zones = new Set(app.zones.zones.filter((/** @type {any} */ z) => z && voulus.has(z.code)).map((/** @type {any} */ z) => z.i));
      const b = emprise(zones, contours);
      const map = app.map;
      if (!b) return;
      const dock = $('dock')?.getBoundingClientRect(); // mesuré avec l'accueil : la zone reste visible quand il revient
      const bas = dock ? Math.max(0, window.innerHeight - dock.top) : 0;
      document.documentElement.classList.add('n2-fete');
      passeur = el('button', 'n2-fete-passer', 'Toucher pour passer');
      passeur.addEventListener('click', () => {
        passe = true;
        debloquer();
        secousse?.cancel();
        fondu?.terminer();
      });
      document.body.append(passeur);
      passeur.focus({ preventScroll: true });
      map.stop();
      const cam = map.cameraForBounds(b, { padding: { top: 90, bottom: Math.min(bas + 16, Math.round(window.innerHeight * 0.45)), left: 30, right: 30 }, maxZoom: 12 });
      if (!cam) throw new Error('cadrage impossible');
      // cameraForBounds rend le centre et le zoom qui tiennent compte des marges.
      const fin = { center: cam.center, zoom: cam.zoom };
      if (reducedMotion()) {
        map.jumpTo(fin);
        await pause(300);
        fondu = app.fog ? app.fog.fondu(unefois, FONDU_COURT) : null;
        if (fondu) await fondu.fin;
        return;
      }
      map.jumpTo({ center: fin.center, zoom: Math.min(fin.zoom + 1.6, 14) }); // de près, encore voilé
      await pause(PAUSE);
      if (!passe) {
        const carte = $('map');
        secousse = carte?.animate?.([0, -9, 8, -7, 6, -4, 3, 0].map((x, i) => ({ transform: `translate(${x}px, ${i % 2 ? 3 : -2}px) scale(1.06)` })).concat([{ transform: 'none' }]),
          { duration: SECOUSSE, easing: 'linear' });
        try { navigator.vibrate?.([60, 40, 90]); } catch (e) { console.warn('ui2/recompense | vibration refusée | %s', e instanceof Error ? e.message : String(e)); }
        await pause(SECOUSSE);
      }
      if (!passe) {
        const arrive = new Promise((res) => map.once('moveend', () => res(undefined)));
        map.easeTo({ ...fin, duration: DEZOOM, essential: true });
        await Promise.race([arrive, pause(DEZOOM + 600)]);
        await pause(200);
      }
      if (passe) { map.stop(); map.jumpTo(fin); return; } // le voile est levé par le `finally`
      fondu = app.fog ? app.fog.fondu(unefois, FONDU) : null;
      if (fondu) await fondu.fin;
    } catch (e) {
      console.error('ui2/recompense | animation impossible, voile levé sans elle', e);
    } finally {
      try { unefois(); } catch (e) { console.error('ui2/recompense | voile non levé', e); }
      passeur?.remove();
      document.documentElement.classList.remove('n2-fete');
      try { if (focusAvant?.isConnected) focusAvant.focus({ preventScroll: true }); } catch (e) { console.error('ui2/recompense | focus non rendu', e); }
    }
  }

  /** Communes des récompenses actives liées à un itinéraire. @param {string} routeId */
  function actives(routeId) {
    const parcs = rec.table()?.parcs ?? [];
    return (rec.evaluation()?.actives ?? []).filter((/** @type {any} */ a) => (a.parc !== null
      ? !!parcs.find((/** @type {any} */ p) => p.id === a.parc)?.exploits.includes(routeId) : a.route === routeId));
  }

  /** « Revoir » : rejoue l'ouverture, sans rien écrire. @param {string} routeId */
  async function revoir(routeId) {
    if (enCours || fenetre || !app.zones || enSortie()) return;
    enCours = true;
    try {
      const codes = [...new Set(actives(routeId).flatMap((/** @type {any} */ a) => a.communes))];
      const voulus = new Set(codes);
      const zones = new Set([...app.zones.offertes].filter((z) => voulus.has(app.zones.zones[z].code)));
      const contours = actives(routeId).flatMap((/** @type {any} */ a) => a.contours ?? []);
      if (zones.size === 0 && contours.length === 0) return;
      n2.fermer();
      voile(zones, new Set(contours.map((/** @type {any} */ c) => JSON.stringify(c))));
      await spectacle(codes, () => voile(new Set()), contours);
    } catch (e) {
      console.error('ui2/recompense | revue impossible | id=%s', routeId, e);
    } finally {
      try { if (app.zones) voile(new Set()); } catch (e) { console.error('ui2/recompense | voile non rétabli', e); }
      enCours = false;
    }
  }

  const prises = {
    /** Fenêtre demandée depuis la fiche d'un itinéraire. @param {string} id identifiant du groupe */
    proposer(id) {
      try {
        if (enSortie()) { showToast(ATTEND); return; } // la fiche peut avoir été dessinée avant le départ
        const g = groupes().find((x) => x.id === id);
        if (g) void montrer(g);
      } catch (e) { console.error('ui2/recompense | proposition impossible | id=%s', id, e); }
    },
    revoir,
    /** Ce que la fiche d'un itinéraire doit montrer. @param {string} routeId */
    etatDe(routeId) {
      try {
        const parc = rec.evaluation()?.exploitsRestants.find((/** @type {any} */ x) => x.total > 1 && rec.table()?.parcs.find((/** @type {any} */ p) => p.id === x.parc)?.exploits.includes(routeId));
        return {
          groupes: groupes().filter((g) => g.routes.includes(routeId)),
          revoir: actives(routeId).flatMap((/** @type {any} */ a) => a.communes),
          zoneOuverte: actives(routeId).some((/** @type {any} */ a) => a.type === 'zone'),
          restants: parc ? parc.restants.length : 0,
          sortie: enSortie(),
        };
      } catch (e) { console.error('ui2/recompense | fiche sans récompense | id=%s', routeId, e); return { groupes: [], revoir: [], restants: 0, sortie: false }; }
    },
  };
  rec.abonner(essayer);
  essayer();
  return { ok: true, error: null, data: prises };
}
