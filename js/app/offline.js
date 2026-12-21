// @ts-check
/**
 * offline.js — côté page du mode hors ligne (étape 27) : enregistre le Service Worker (sw.js), suit le préchargement et
 * signale les mises à jour.
 *
 * Premier lancement : le Service Worker télécharge le précache (precache.json : socle + Île-de-France + catalogue ; les morceaux de région
 * ne sont plus préchargés depuis le lot R1e, ils se téléchargent sur geste dans l'écran Régions) ; la page attend qu'il ait pris la main pour
 * charger ses données depuis ce cache (aucun téléchargement en double). Lancements suivants : la page démarre aussitôt,
 * depuis le cache, sans réseau ; une nouvelle version est préparée en arrière-plan puis proposée (« Recharger »).
 *
 * Contrat : ne lève jamais ; si le Service Worker est indisponible (navigateur, contexte non sécurisé, installation en
 * échec), l'appli continue EN LIGNE et le résultat l'explique : {ok:false, error, data:{mode:'online'}}.
 */

/**
 * @typedef {Object} OfflineHooks
 * @property {(loaded:number, total:number, file:string)=>void} onFirstProgress  préchargement du premier lancement
 * @property {(loaded:number, total:number)=>void} [onUpdateProgress]            préparation d'une mise à jour en arrière-plan
 * @property {()=>void} onUpdateReady                                            nouvelle version prête (attend « Recharger »)
 * @property {(message:string)=>void} [onUpdateDeferred]                         mise à jour REPORTÉE pour ne pas perdre les Alpes hors ligne (lot R1e) : la page propose la sortie de secours
 */

/** @param {string} error @returns {{ok:false,error:string,data:{mode:'online'}}} */
function online(error) { return { ok: false, error, data: { mode: 'online' } }; }

/**
 * Enregistre le Service Worker. Résout quand l'appli peut charger ses données : immédiatement si une version est déjà
 * installée, sinon après le préchargement complet du premier lancement.
 * @param {OfflineHooks} h
 * @returns {Promise<{ok:true,error:null,data:{mode:'offline'|'update-pending'}}|{ok:false,error:string,data:{mode:'online'}}>}
 */
export async function setupOffline(h) {
  try {
    if (!('serviceWorker' in navigator)) return online('Mode hors ligne indisponible : ce navigateur ne gère pas les Service Workers.');
    if (!window.isSecureContext) return online('Mode hors ligne indisponible : la page doit être servie en HTTPS.');
    const sw = navigator.serviceWorker;
    const hadController = !!sw.controller;

    /** @type {(r:{ok:boolean,error:string|null})=>void} */
    let firstDone = () => {};
    const first = new Promise((resolve) => { firstDone = resolve; });

    sw.addEventListener('message', (ev) => {
      try {
        const m = ev.data;
        if (!m || typeof m !== 'object') return;
        if (m.type === 'precache-progress') {
          if (hadController) { if (h.onUpdateProgress) h.onUpdateProgress(m.loaded, m.total); } else h.onFirstProgress(m.loaded, m.total, m.file || '');
        } else if (m.type === 'precache-error') {
          console.error('offline | préchargement en échec | %s', m.error);
          if (!hadController) firstDone({ ok: false, error: m.error });
          else if (m.code === 'migration-reportee' && h.onUpdateDeferred) h.onUpdateDeferred(String(m.error)); // l'ancienne version reste active, Alpes intactes
        }
      } catch (e) { console.error('offline | message du Service Worker illisible', e); }
    });

    sw.startMessages(); // les messages du Service Worker arrivent même avant que la page soit contrôlée
    const reg = await sw.register('sw.js', { updateViaCache: 'none' });

    // Suivi des mises à jour (nouvelle version installée pendant que l'ancienne contrôle la page).
    const watch = (/** @type {ServiceWorker|null} */ w) => {
      if (!w) return;
      w.addEventListener('statechange', () => {
        try { if (w.state === 'installed' && sw.controller) h.onUpdateReady(); } catch (e) { console.error('offline | mise à jour', e); }
      });
    };
    reg.addEventListener('updatefound', () => watch(reg.installing));
    if (reg.waiting && sw.controller) h.onUpdateReady();
    watch(reg.installing);

    if (hadController) {
      // Déjà installé : on vérifie en arrière-plan s'il existe une version plus récente (réseau facultatif).
      reg.update().catch((e) => console.error('offline | vérification de mise à jour impossible (hors ligne ?)', e && e.message));
      return { ok: true, error: null, data: { mode: 'offline' } };
    }
    if (reg.active) return { ok: true, error: null, data: { mode: 'offline' } }; // actif mais pas encore contrôleur (rechargement forcé) : on charge normalement

    // Premier lancement : attendre que le Service Worker ait fini le préchargement ET pris le contrôle.
    sw.addEventListener('controllerchange', () => firstDone({ ok: true, error: null }));
    const w = reg.installing || reg.waiting;
    if (w) w.addEventListener('statechange', () => { if (w.state === 'redundant') firstDone({ ok: false, error: 'installation du mode hors ligne abandonnée par le navigateur' }); });
    const r = await first;
    if (!r.ok) return online('Préchargement hors ligne impossible : ' + r.error);
    return { ok: true, error: null, data: { mode: 'offline' } };
  } catch (e) {
    console.error('offline | enregistrement impossible', e);
    return online('Mode hors ligne indisponible : ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Active la version en attente puis recharge la page quand elle a pris la main.
 * @returns {Promise<void>}
 */
export async function applyUpdate() {
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || !reg.waiting) { location.reload(); return; }
    let done = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!done) { done = true; location.reload(); } });
    reg.waiting.postMessage({ type: 'skip-waiting' });
    setTimeout(() => { if (!done) { done = true; location.reload(); } }, 4000); // filet de sécurité
  } catch (e) { console.error('offline | mise à jour impossible', e); location.reload(); }
}
