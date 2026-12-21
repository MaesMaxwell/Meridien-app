// @ts-check
/**
 * coverage.js — « sorties hors des régions couvertes » (lot 4b, SPEC_LOT4 §E2.7). Cœur PUR : aucune dépendance au navigateur, aucun réseau.
 *
 * Une sortie est « hors couverture » si au moins `minShare` (défaut 0,9) de ses points HUMAINS tombent hors de toute commune chargée
 * (`zoneAt` = -1 : raster IDF + paquets). Le brouillard de ces sorties est quand même levé (la grille couvre le monde), mais elles ne comptent
 * dans aucune commune, aucun lieu, aucun domaine : l'indicateur évite qu'une trace hors couverture ressemble à un bug.
 *
 * Coût borné : au plus `maxSamples` points humains par sortie (échantillon régulier), soit ~360 000 consultations de raster pour 1 500 sorties.
 * Confidentialité : le libellé de position est arrondi à 0,1° ; il n'est affiché que localement et jamais envoyé.
 * Contrat : jamais d'exception, {ok, error, data}.
 */

/**
 * @typedef {{id:string, startTime:number|null, source?:string, fileName?:string, activityTypeRaw?:string|null, track:{lat:Int32Array, lon:Int32Array, cls:Uint8Array}}} CovSortie
 * @typedef {{id:string, startTime:number|null, type:string|null, fileName:string|null, share:number, humanPoints:number, where:string}} CovOutside
 */

/** Part minimale de points humains hors couverture pour qu'une sortie soit comptée (0..1). */
export const DEFAULT_MIN_SHARE = 0.9;
/** Nombre maximal de points humains examinés par sortie. */
export const DEFAULT_MAX_SAMPLES = 240;

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }

/**
 * Libellé de position arrondi à 0,1° (« 45,1° N · 6,1° E »), pour reconnaître la sortie sans exposer de point précis.
 * @param {number} lat @param {number} lon
 * @returns {string}
 */
export function roughWhere(lat, lon) {
  const f = (/** @type {number} */ v, /** @type {string} */ pos, /** @type {string} */ neg) => `${Math.abs(v).toFixed(1).replace('.', ',')}° ${v >= 0 ? pos : neg}`;
  return `${f(lat, 'N', 'S')} · ${f(lon, 'E', 'O')}`;
}

/**
 * Compte les sorties hors des régions couvertes.
 * @param {CovSortie[]} sorties sorties avec trace (Track : lat/lon en micro-degrés, classes de segment 0 humain / 1 véhicule / 2 trou)
 * @param {(lat:number, lon:number)=>number} zoneAt indice de zone du point, ou -1 (hors zone)
 * @param {{minShare?:number, maxSamples?:number}} [opts]
 * @returns {{ok:true,error:null,data:{total:number, counted:number, outside:CovOutside[]}}|{ok:false,error:string,data:null}}
 */
export function outsideCoverage(sorties, zoneAt, opts = {}) {
  try {
    if (!Array.isArray(sorties)) return bad('outsideCoverage: sorties doit être un tableau');
    if (typeof zoneAt !== 'function') return bad('outsideCoverage: zoneAt doit être une fonction');
    const minShare = opts.minShare ?? DEFAULT_MIN_SHARE, maxSamples = opts.maxSamples ?? DEFAULT_MAX_SAMPLES;
    if (!(minShare > 0 && minShare <= 1)) return bad('outsideCoverage: minShare doit être dans ]0, 1]');
    if (!Number.isInteger(maxSamples) || maxSamples < 1) return bad('outsideCoverage: maxSamples doit être un entier >= 1');
    /** @type {CovOutside[]} */ const outside = [];
    let counted = 0;
    for (const s of sorties) {
      try {
        const t = s && s.track;
        if (!t || !(t.lat instanceof Int32Array) || !(t.lon instanceof Int32Array) || !(t.cls instanceof Uint8Array)) continue; // sortie sans trace exploitable : ignorée
        const n = t.lat.length;
        if (n < 1 || t.lon.length !== n) continue;
        // Points humains : un point est humain si le segment qui le suit (ou, pour le dernier, qui le précède) est de classe 0.
        /** @type {number[]} */ const human = [];
        for (let i = 0; i < n; i++) { const c = i < n - 1 ? t.cls[i] : (n > 1 ? t.cls[n - 2] : 0); if (c === 0) human.push(i); }
        if (human.length === 0) continue; // sortie entièrement « véhicule » : ne compte pas pour le jeu, donc pas non plus pour cet indicateur
        counted++;
        const step = Math.max(1, Math.ceil(human.length / maxSamples));
        let seen = 0, out = 0, sumLat = 0, sumLon = 0;
        for (let k = 0; k < human.length; k += step) {
          const i = human[k], lat = t.lat[i] / 1e6, lon = t.lon[i] / 1e6;
          seen++; sumLat += lat; sumLon += lon;
          if (zoneAt(lat, lon) < 0) out++;
        }
        const share = out / seen;
        if (share >= minShare) outside.push({ id: s.id, startTime: s.startTime ?? null, type: s.activityTypeRaw ?? null, fileName: s.fileName ?? null, share, humanPoints: human.length, where: roughWhere(sumLat / seen, sumLon / seen) });
      } catch (e) {
        console.error('coverage | sortie ignorée | id=%s', s && s.id, e);
      }
    }
    outside.sort((a, b) => (b.startTime ?? 0) - (a.startTime ?? 0) || (a.id < b.id ? -1 : 1)); // plus récentes d'abord
    return { ok: true, error: null, data: { total: sorties.length, counted, outside } };
  } catch (e) {
    console.error('coverage | calcul impossible', e);
    return bad('outsideCoverage: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/**
 * Noms des régions couvertes, pour la phrase affichée (« Île-de-France, Isère, Savoie, Haute-Savoie »). Une racine qui a quatre départements au plus est
 * détaillée par département ; sinon on donne le nom de la racine.
 * @param {{nodes:Map<string,{id:string,level:number,name:string,parent:string|null,children:string[]}>, roots:string[]}|null|undefined} tree
 * @returns {string[]}
 */
export function coveredNames(tree) {
  try {
    if (!tree || !tree.nodes || !Array.isArray(tree.roots)) return [];
    /** @type {string[]} */ const out = [];
    for (const rid of tree.roots) {
      const r = tree.nodes.get(rid);
      if (!r) continue;
      const depts = r.children.map((c) => tree.nodes.get(c)).filter((n) => !!n && n.level === 1);
      if (depts.length > 0 && depts.length <= 4) for (const d of depts) out.push(/** @type {any} */ (d).name); else out.push(r.name);
    }
    return out;
  } catch (e) {
    console.error('coverage | noms des régions impossibles', e);
    return [];
  }
}
