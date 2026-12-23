// @ts-check
/**
 * maj-rappel.js — lot B6 : petit rappel, au démarrage, qu'une région installée a une mise à jour. Il mène à Profil > Régions.
 *
 * Ni réseau ni cache : il lit le catalogue et le registre déjà chargés par main.js. Rien hors ligne, rien sans mise à jour.
 * Une même mise à jour n'est rappelée qu'une fois (mémorisée dans localStorage dès qu'elle est visible, fermée ou touchée).
 * Contrat : fonctions publiques {ok, error, data}, aucune exception ne sort, erreurs loguées.
 */
import { describeRegion, catalogueAvecFonds } from './regions-ui.js';
import { pendingFiles } from '../core/catalog.js';

/** Clé localStorage : liste des mises à jour déjà rappelées. */
export const SEEN_KEY = 'meridien-maj-rappelee';

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));

/**
 * Mises à jour en attente sur l'appareil. Un « jeton » par morceau identifie le contenu proposé (version + empreintes visées) :
 * une nouvelle publication donne un nouveau jeton. PUR.
 * @param {any} cat catalogue validé
 * @param {{pieces?:Record<string,any>}|null|undefined} registry
 * @returns {{ok:true,error:null,data:{jetons:string[],group:string|null}}|{ok:false,error:string,data:null}}
 */
export function majEnAttente(cat, registry) {
  try {
    if (!cat || !Array.isArray(cat.regions) || !Array.isArray(cat.pieces)) return { ok: false, error: 'majEnAttente : catalogue invalide', data: null };
    cat = catalogueAvecFonds(cat); // les fonds frontaliers installés sont rappelés comme les régions
    /** @type {string[]} */ const jetons = [], groups = [];
    for (const region of cat.regions) {
      const d = describeRegion(cat, region, registry);
      if (!d.ok) { console.error('maj-rappel | région ignorée | region=%s reason=%s', region?.id, d.error); continue; }
      for (const view of d.data.pieces) {
        const entry = registry?.pieces?.[view.id];
        // Mise à jour proposée, ou recopie d'une mise à jour interrompue.
        if (view.state !== 'update' && !(view.state === 'incomplete' && entry?.maj)) continue;
        const piece = cat.pieces.find((/** @type {any} */ p) => p.id === view.id);
        const pf = pendingFiles(piece, entry);
        const cible = pf.ok ? pf.data.names.map((n) => String(piece.files[n].sha256).slice(0, 12)).join(',') : '';
        jetons.push(`${view.id}@${piece.version}:${cible}`);
        groups.push(region.group);
      }
    }
    // Onglet à ouvrir : outre-mer (ou frontières) seulement si toutes les mises à jour y sont.
    const only = ['outre-mer', 'frontieres'].find((o) => groups.every((g) => g === o));
    const group = groups.length ? only ?? 'metropole' : null;
    return { ok: true, error: null, data: { jetons, group } };
  } catch (e) {
    console.error('maj-rappel | majEnAttente | reason=%s', msg(e), e);
    return { ok: false, error: 'majEnAttente : ' + msg(e), data: null };
  }
}

/**
 * Affiche le rappel s'il y a une mise à jour jamais signalée et que l'appareil est en ligne.
 * @param {{catalog:any, registry:any, onOpen:(group:string)=>void, storage?:any, online?:boolean}} ctx
 * @returns {{ok:true,error:null,data:{shown:boolean}}|{ok:false,error:string,data:null}}
 */
export function setupMajRappel(ctx) {
  try {
    const none = /** @type {const} */ ({ ok: true, error: null, data: { shown: false } });
    const online = ctx.online ?? !(typeof navigator !== 'undefined' && navigator.onLine === false);
    if (!online) return none;
    const maj = majEnAttente(ctx.catalog, ctx.registry);
    if (!maj.ok) return { ok: false, error: maj.error, data: null };
    if (!maj.data.jetons.length) return none;

    // Mémoire illisible (navigation privée…) : le rappel s'affiche quand même, il reste fermable.
    let storage = null;
    /** @type {string[]} */ let seen = [];
    try {
      storage = ctx.storage ?? globalThis.localStorage;
      const v = JSON.parse(storage.getItem(SEEN_KEY) ?? '[]');
      if (Array.isArray(v)) seen = v;
    } catch (e) { console.error('maj-rappel | mémoire du rappel illisible | reason=%s', msg(e), e); }
    if (maj.data.jetons.every((j) => seen.includes(j))) return none;

    const box = document.getElementById('maj-rappel'), go = document.getElementById('maj-rappel-go'), close = document.getElementById('maj-rappel-close');
    if (!box || !go || !close) return { ok: false, error: 'maj-rappel : éléments absents de la page', data: null };
    const group = maj.data.group ?? 'metropole';
    const memoriser = () => {
      try { storage?.setItem(SEEN_KEY, JSON.stringify(maj.data.jetons)); }
      catch (e) { console.error('maj-rappel | rappel non mémorisé | reason=%s', msg(e), e); }
    };
    close.addEventListener('click', () => { box.hidden = true; memoriser(); });
    go.addEventListener('click', () => {
      box.hidden = true; memoriser();
      try { ctx.onOpen(group); } catch (e) { console.error('maj-rappel | ouverture de l\'écran Régions impossible | reason=%s', msg(e), e); }
    });
    box.hidden = false;
    // Masqué par la feuille de style (accueil, direct…) : pas considéré comme vu, il sera reproposé au prochain démarrage.
    if (box.getClientRects?.().length !== 0) memoriser();
    return { ok: true, error: null, data: { shown: true } };
  } catch (e) {
    console.error('maj-rappel | initialisation impossible | reason=%s', msg(e), e);
    return { ok: false, error: 'maj-rappel : ' + msg(e), data: null };
  }
}
