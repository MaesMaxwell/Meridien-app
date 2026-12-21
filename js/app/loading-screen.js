// @ts-check
/**
 * loading-screen.js — écran de chargement à barre 0 à 100 % (lot A1, docs/PLAN_RETOURS_IPHONE_DZ.md).
 *
 * L'écran reste jusqu'à ce que le NIVEAU soit prêt (premier résultat de progression, cache ou rejeu), avec un plafond de sécurité
 * (`maxMs`, 20 s) : au-delà l'écran se ferme et l'appli reste utilisable. Aucun bouton « Ouvrir la carte » (décision de Yanis).
 *
 * Le pourcentage reflète les VRAIES étapes du démarrage : chaque étape pèse une part fixe de la barre (STAGES, somme = 100) et
 * avance de 0 à 1 quand l'étape fournit une vraie progression (octets des cartes, téléchargement hors ligne) ; sinon elle saute à 1
 * à sa fin. Aucune animation factice. La barre ne recule jamais.
 *
 * Étape « zones » : le chargement des 28 morceaux n'expose pas de progression fine ; l'API `report(id, fraction, detail)` permet à
 * un lot ultérieur (A3 : « 12 / 27 régions ») de la fournir sans rien changer ici (callback optionnel, `detail` = phrase complète).
 *
 * Contrat d'erreur : aucune exception ne sort ; erreurs loguées (`loading-screen | …`). Lecture seule de l'état, aucun calcul métier,
 * aucun réseau. Le texte passe toujours par `textContent`.
 */

/**
 * Étapes du démarrage, dans l'ordre, avec leur poids dans la barre (somme = 100) et leur phrase par défaut.
 * Poids : la lecture des cartes (octets réellement lus) et le chargement des zones sont les plus longs sur iPhone avec toutes les
 * régions ; le calcul du niveau pèse lourd ; configuration et lecture des régions sont quasi instantanées.
 * @type {ReadonlyArray<{id:string, weight:number, text:string}>}
 */
export const STAGES = Object.freeze([
  { id: 'prepare', weight: 4, text: 'Préparation du mode hors ligne' },
  { id: 'config', weight: 4, text: 'Lecture de la configuration' },
  { id: 'regions', weight: 4, text: 'Lecture de tes régions installées' },
  { id: 'maps', weight: 30, text: 'Chargement des cartes' },
  { id: 'map', weight: 10, text: 'Préparation de la carte' },
  { id: 'zones', weight: 22, text: 'Chargement des zones' },
  { id: 'zonesCalc', weight: 8, text: 'Calcul de tes zones' },
  { id: 'level', weight: 18, text: 'Calcul de ton niveau' },
]);

/** Plafond de sécurité par défaut (ms) : au-delà, l'écran se ferme même si le niveau n'est pas prêt. */
export const MAX_MS_DEFAULT = 20000;

/**
 * Pourcentage global (0 à 100) pour une étape en cours et sa fraction d'avancement.
 * Les étapes précédentes comptent pour leur poids entier. Pure.
 * @param {string} id identifiant d'étape (STAGES)
 * @param {number} fraction avancement de l'étape (0 à 1, borné)
 * @returns {{ok:boolean, error:string|null, data:number|null}}
 */
export function percentFor(id, fraction) {
  try {
    const i = STAGES.findIndex((s) => s.id === id);
    if (i < 0) return { ok: false, error: 'étape inconnue : ' + String(id), data: null };
    const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
    let p = 0;
    for (let k = 0; k < i; k++) p += STAGES[k].weight;
    p += STAGES[i].weight * f;
    return { ok: true, error: null, data: Math.min(100, p) };
  } catch (e) {
    console.error('loading-screen | calcul du pourcentage impossible | id=%s', id, e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}

/**
 * Crée le contrôleur de l'écran de chargement.
 * @param {{root:HTMLElement, bar:HTMLProgressElement, text:HTMLElement, pct?:HTMLElement|null, maxMs?:number,
 *          setTimer?:(fn:()=>void, ms:number)=>any, clearTimer?:(h:any)=>void}} o éléments DOM (+ minuterie injectable pour les tests)
 * @returns {{ok:boolean, error:string|null, data:{
 *   report:(id:string, fraction?:number, detail?:string)=>void,
 *   finish:(reason?:string)=>void,
 *   isOpen:()=>boolean,
 *   percent:()=>number}|null}}
 */
export function createLoadingScreen(o) {
  try {
    if (!o || !o.root || !o.bar || !o.text) return { ok: false, error: 'éléments de l\'écran de chargement manquants', data: null };
    const maxMs = Number.isFinite(o.maxMs) && /** @type {number} */ (o.maxMs) > 0 ? /** @type {number} */ (o.maxMs) : MAX_MS_DEFAULT;
    const setT = o.setTimer || ((fn, ms) => setTimeout(fn, ms));
    const clrT = o.clearTimer || ((h) => clearTimeout(h));
    let open = !o.root.hidden;
    let pct = 0;
    /** @type {any} */ let cap = null;

    /** Ferme l'écran (idempotent) et désarme le plafond. @param {string} [reason] cause de fermeture (journal) */
    function finish(reason) {
      try {
        if (!open) return;
        open = false;
        if (cap !== null) { clrT(cap); cap = null; }
        if (reason) console.info('loading-screen | fermeture | raison=%s', reason);
        pct = 100; o.bar.value = 100; if (o.pct) o.pct.textContent = '100 %';
        o.root.hidden = true;
      } catch (e) { console.error('loading-screen | fermeture impossible', e); }
    }

    /**
     * Signale l'étape en cours. Le premier appel hors « prepare » arme le plafond (le premier téléchargement hors ligne, réel et
     * parfois long, ne compte pas dans les 20 s). Ne lève jamais.
     * @param {string} id
     * @param {number} [fraction] avancement de l'étape (0 à 1)
     * @param {string} [detail] phrase complète sous la barre (sinon phrase par défaut de l'étape)
     */
    function report(id, fraction = 0, detail) {
      try {
        if (!open) return;
        const p = percentFor(id, fraction);
        if (!p.ok || p.data === null) { console.error('loading-screen | étape ignorée | %s', p.error); return; }
        if (id !== 'prepare' && cap === null) cap = setT(() => { cap = null; finish('plafond'); }, maxMs);
        if (p.data > pct) pct = p.data; // la barre ne recule jamais
        o.bar.value = pct;
        if (o.pct) o.pct.textContent = Math.round(pct) + ' %';
        const st = STAGES.find((s) => s.id === id);
        o.text.textContent = detail || ((st ? st.text : '') + '…');
      } catch (e) { console.error('loading-screen | mise à jour impossible | id=%s', id, e); }
    }

    return { ok: true, error: null, data: { report, finish, isOpen: () => open, percent: () => pct } };
  } catch (e) {
    console.error('loading-screen | création impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
