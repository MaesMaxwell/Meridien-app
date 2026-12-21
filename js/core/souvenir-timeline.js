// @ts-check
/**
 * souvenir-timeline.js — frise du Carnet des souvenirs (docs/SPEC_SOUVENIRS.md §5, étape S12) : regroupe les points par année,
 * mois puis jour, et par lot d'import. Cœur pur : aucun DOM, aucune base ; ne modifie jamais ses entrées.
 *
 * Le jour est le jour civil en Europe/Paris (fuseau fixe, indépendant de l'appareil : même frise sur un PC et sur un iPhone).
 * Une période déclarée (tEnd) est rattachée à son jour de DÉBUT. Les points sans date sont regroupés à part (`undated`).
 * « Hors carte » = aucune zone installée sous le point (même règle que le Profil) ; le localisateur est injecté.
 *
 * Contrat : ne lève jamais ; {ok, error, data}.
 */

/** @typedef {import('./souvenirs.js').Souvenir} Souvenir */
/**
 * @typedef {Object} DayGroup
 * @property {string} key       'AAAA-MM-JJ'
 * @property {number} photos    points de provenance photo
 * @property {number} declared  points déclarés à la main
 * @property {number} outside   points hors carte
 * @property {string[]} ids     identifiants des points du jour (suppression, recadrage)
 * @property {{lat:number, lon:number}|null} center  centre (degrés) des points situés dans la carte, null si aucun
 *
 * @typedef {{key:string, count:number, days:DayGroup[]}} MonthGroup  key 'AAAA-MM'
 * @typedef {{year:number, count:number, months:MonthGroup[]}} YearGroup
 * @typedef {{batch:string, count:number, addedAt:number, photos:number, declared:number}} BatchGroup
 * @typedef {{years:YearGroup[], undated:DayGroup|null, batches:BatchGroup[], total:number}} Timeline
 */

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function fail(error) { return { ok: false, error, data: null }; }

/** Formateur de jour civil Paris ('en-CA' donne AAAA-MM-JJ) ; créé une fois (coûteux à instancier). @type {Intl.DateTimeFormat|null} */
let dayFmt = null;

/**
 * Jour civil Europe/Paris d'un instant Unix.
 * @param {number} t secondes Unix
 * @returns {string} 'AAAA-MM-JJ'
 */
export function parisDayKey(t) {
  if (!dayFmt) dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
  return dayFmt.format(new Date(t * 1000));
}

/**
 * Construit la frise (récent d'abord à tous les niveaux).
 * @param {Souvenir[]} points
 * @param {{locate?:(latMicro:number, lonMicro:number)=>boolean}} [o] locate : le point est-il dans une zone installée ? (absent : tout est « hors carte »)
 * @returns {{ok:true,error:null,data:Timeline}|{ok:false,error:string,data:null}}
 */
export function buildTimeline(points, o = {}) {
  try {
    if (!Array.isArray(points)) return fail('buildTimeline: tableau de points attendu');
    const locate = o.locate ?? (() => false);
    /** @type {Map<string, {photos:number, declared:number, outside:number, ids:string[], sLat:number, sLon:number, nIn:number}>} */
    const days = new Map();
    const UND = '';
    /** @type {Map<string, BatchGroup>} */
    const batches = new Map();
    for (const p of points) {
      const key = typeof p.t === 'number' && Number.isFinite(p.t) ? parisDayKey(p.t) : UND;
      let d = days.get(key);
      if (!d) { d = { photos: 0, declared: 0, outside: 0, ids: [], sLat: 0, sLon: 0, nIn: 0 }; days.set(key, d); }
      const isPhoto = p.prov === 'photo';
      if (isPhoto) d.photos++; else d.declared++;
      d.ids.push(p.id);
      if (locate(p.lat, p.lon)) { d.nIn++; d.sLat += p.lat; d.sLon += p.lon; } else d.outside++;
      let b = batches.get(p.batch);
      if (!b) { b = { batch: p.batch, count: 0, addedAt: p.addedAt, photos: 0, declared: 0 }; batches.set(p.batch, b); }
      b.count++;
      if (isPhoto) b.photos++; else b.declared++;
    }
    /** @param {string} key @param {NonNullable<ReturnType<typeof days.get>>} d @returns {DayGroup} */
    const toDay = (key, d) => ({ key, photos: d.photos, declared: d.declared, outside: d.outside, ids: d.ids, center: d.nIn > 0 ? { lat: d.sLat / d.nIn / 1e6, lon: d.sLon / d.nIn / 1e6 } : null });
    /** @type {Map<number, Map<string, DayGroup[]>>} */
    const tree = new Map();
    for (const [key, d] of days) {
      if (key === UND) continue;
      const y = Number(key.slice(0, 4)), m = key.slice(0, 7);
      let ym = tree.get(y); if (!ym) { ym = new Map(); tree.set(y, ym); }
      let dl = ym.get(m); if (!dl) { dl = []; ym.set(m, dl); }
      dl.push(toDay(key, d));
    }
    /** @type {YearGroup[]} */
    const years = [];
    for (const y of [...tree.keys()].sort((a, b) => b - a)) {
      const ym = /** @type {Map<string, DayGroup[]>} */ (tree.get(y));
      /** @type {MonthGroup[]} */
      const months = [];
      let yc = 0;
      for (const m of [...ym.keys()].sort().reverse()) {
        const dl = /** @type {DayGroup[]} */ (ym.get(m)).sort((a, b) => (a.key < b.key ? 1 : -1));
        const c = dl.reduce((s, x) => s + x.photos + x.declared, 0);
        yc += c;
        months.push({ key: m, count: c, days: dl });
      }
      years.push({ year: y, count: yc, months });
    }
    const ud = days.get(UND);
    return {
      ok: true, error: null,
      data: { years, undated: ud ? toDay(UND, ud) : null, batches: [...batches.values()].sort((a, b) => b.addedAt - a.addedAt), total: points.length },
    };
  } catch (e) {
    return fail('buildTimeline: ' + (e instanceof Error ? e.message : String(e)));
  }
}
