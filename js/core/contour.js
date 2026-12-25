// @ts-check
/**
 * contour.js — zones dessinées point par point (docs/PLAN_ZONES_DESSINEES.md, lot Z1) : contrôle d'un contour, conversion en
 * plages de cases par ligne (le format `ZoneRaster` de zones.js, lu par `zoneOf`) et part de chaque commune couverte.
 * Cœur pur : aucun DOM, aucun réseau, aucune base. Contrat : {ok, error, data}, jamais d'exception.
 *
 * Un contour est une liste de points [lat, lon] (degrés), non refermée (le dernier point rejoint le premier). Les côtés sont
 * droits en latitude / longitude. Le passage de l'antiméridien n'est pas géré (contour refusé).
 */
import { cellOf, splitRow } from './grid-bands.js';

/** Nombre de points d'un contour. */
export const CONTOUR_MIN_POINTS = 3, CONTOUR_MAX_POINTS = 500;
/** Au-delà de cette surface (km², ordre d'un département), on avertit. */
export const CONTOUR_GRAND_KM2 = 6000;
/** Étendue maximale (degrés) en latitude comme en longitude : au-delà, erreur de saisie (et mémoire déraisonnable). */
const ETENDUE_MAX_DEG = 10;
const M_PAR_DEG = 111320;
/** Zone « dehors » d'un raster de zones (même valeur que zones.js). */
const DEHORS = 0xffff;

/** @param {string} error */
const fail = (error) => /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null });
/** @template T @param {T} data */
const okr = (data) => ({ ok: /** @type {true} */ (true), error: /** @type {null} */ (null), data });
/** Refus constaté ici : journalisé une seule fois, à l'origine. @param {string} error */
const refuser = (error) => { console.error('contour | refus | %s', error); return fail(error); };
/** @param {unknown} e */
const emsg = (e) => (e instanceof Error ? e.message : String(e));

/** Signe de l'orientation du triplet (0 : alignés). @param {number[]} a @param {number[]} b @param {number[]} c */
const sens = (a, b, c) => Math.sign((b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]));
/** c, aligné avec [a, b], est-il sur le segment ? @param {number[]} a @param {number[]} b @param {number[]} c */
const dessus = (a, b, c) => c[0] >= Math.min(a[0], b[0]) && c[0] <= Math.max(a[0], b[0]) && c[1] >= Math.min(a[1], b[1]) && c[1] <= Math.max(a[1], b[1]);

/** Deux segments se touchent-ils (croisement ou contact) ? @param {number[]} a @param {number[]} b @param {number[]} c @param {number[]} d */
function seTouchent(a, b, c, d) {
  const o1 = sens(a, b, c), o2 = sens(a, b, d), o3 = sens(c, d, a), o4 = sens(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  return (o1 === 0 && dessus(a, b, c)) || (o2 === 0 && dessus(a, b, d)) || (o3 === 0 && dessus(c, d, a)) || (o4 === 0 && dessus(c, d, b));
}

/**
 * Contrôle un contour et le normalise (5 décimales, point de fermeture répété retiré). Refuse : moins de 3 points, plus de 500,
 * coordonnées hors du monde, points voisins confondus, lignes qui se croisent ou se touchent, surface nulle.
 * @param {unknown} brut liste de [lat, lon]
 * @returns {{ok:true,error:null,data:{contour:number[][], surfaceKm2:number, avertissements:string[]}}|{ok:false,error:string,data:null}}
 */
export function validerContour(brut) {
  try {
    if (!Array.isArray(brut)) return refuser('contour : une liste de points est attendue');
    // Plafond contrôlé avant toute copie (un point de fermeture répété est toléré).
    if (brut.length > CONTOUR_MAX_POINTS + 1) return refuser(`contour : ${CONTOUR_MAX_POINTS} points au plus`);
    /** @type {number[][]} */ const pts = [];
    for (const p of brut) {
      if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[0]) >= 85 || Math.abs(p[1]) > 180) return refuser('contour : chaque point est [latitude, longitude] en degrés');
      pts.push([Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5]);
    }
    const n0 = pts.length;
    if (n0 > 1 && pts[0][0] === pts[n0 - 1][0] && pts[0][1] === pts[n0 - 1][1]) pts.pop();
    const n = pts.length;
    if (n < CONTOUR_MIN_POINTS) return refuser(`contour : au moins ${CONTOUR_MIN_POINTS} points`);
    if (n > CONTOUR_MAX_POINTS) return refuser(`contour : ${CONTOUR_MAX_POINTS} points au plus`);
    const lats = pts.map((p) => p[0]), lons = pts.map((p) => p[1]);
    const lat0 = Math.min(...lats), lat1 = Math.max(...lats);
    if (lat1 - lat0 > ETENDUE_MAX_DEG || Math.max(...lons) - Math.min(...lons) > ETENDUE_MAX_DEG) return refuser(`contour : plus de ${ETENDUE_MAX_DEG}° d'étendue`);
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      if (a[0] === b[0] && a[1] === b[1]) return refuser('contour : deux points voisins sont confondus');
      // Côté suivant replié sur celui-ci (alignés et de même côté du point commun).
      const c = pts[(i + 2) % n];
      if (sens(a, b, c) === 0 && (a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1]) > 0) return refuser('contour : des lignes se chevauchent');
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue; // côtés voisins par la fermeture
        if (seTouchent(a, b, pts[j], pts[(j + 1) % n])) return refuser('contour : des lignes se croisent');
      }
    }
    // Surface plane approchée (lacet), au cosinus de la latitude moyenne.
    const kx = M_PAR_DEG * Math.cos((((lat0 + lat1) / 2) * Math.PI) / 180);
    let aire = 0;
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      aire += (a[1] - pts[0][1]) * kx * ((b[0] - pts[0][0]) * M_PAR_DEG) - (b[1] - pts[0][1]) * kx * ((a[0] - pts[0][0]) * M_PAR_DEG);
    }
    const surfaceKm2 = Math.abs(aire) / 2 / 1e6;
    if (!(surfaceKm2 > 0)) return refuser('contour : surface nulle');
    const avertissements = surfaceKm2 > CONTOUR_GRAND_KM2 ? [`zone très grande (${Math.round(surfaceKm2)} km², au-delà de ${CONTOUR_GRAND_KM2} km²)`] : [];
    return okr({ contour: pts, surfaceKm2, avertissements });
  } catch (e) {
    console.error('contour | validerContour | %s', emsg(e), e);
    return fail('contour : ' + emsg(e));
  }
}

/**
 * Cases dont le CENTRE est dans le contour, en plages par ligne : un `ZoneRaster` à une seule zone (0 dedans, 0xFFFF dehors),
 * lisible par `zoneOf`. Chaque bande de 1° de latitude a ses propres colonnes ; le rectangle est leur union.
 * @param {import('./grid-bands.js').BandGrid} grille @param {unknown} contour
 * @returns {{ok:true,error:null,data:import('./zones.js').ZoneRaster & {cases:number}}|{ok:false,error:string,data:null}}
 */
export function plagesDeContour(grille, contour) {
  try {
    if (!grille || grille.kind !== 'bands') return refuser('plagesDeContour : grille par bandes attendue');
    const v = validerContour(contour);
    if (!v.ok) return fail(v.error);
    const pts = v.data.contour, n = pts.length;
    const lats = pts.map((p) => p[0]);
    const bas = cellOf(grille, Math.min(...lats), pts[0][1]), haut = cellOf(grille, Math.max(...lats), pts[0][1]);
    if (!bas.ok || !haut.ok) return refuser('plagesDeContour : contour hors de la grille');
    const cy0 = bas.cy, ny = haut.cy - bas.cy + 1;
    /** @type {number[][]} une liste [début, fin, début, fin…] par ligne, en colonnes absolues */ const lignes = [];
    let cxMin = Infinity, cxMax = -Infinity, cases = 0;
    for (let y = 0; y < ny; y++) {
      /** @type {number[]} */ const plages = [];
      lignes.push(plages);
      const { band, cyl } = splitRow(grille, cy0 + y);
      if (band < 0) continue; // lignes de remplissage entre deux bandes
      const lat = band - 90 + ((cyl + 0.5) * grille.cellM) / grille.mPerDeg;
      /** @type {number[]} */ const lons = [];
      for (let i = 0; i < n; i++) {
        const a = pts[i], b = pts[(i + 1) % n];
        if ((a[0] <= lat) !== (b[0] <= lat)) lons.push(a[1] + ((lat - a[0]) * (b[1] - a[1])) / (b[0] - a[0]));
      }
      lons.sort((p, q) => p - q);
      for (let k = 0; k + 1 < lons.length; k += 2) {
        const borne = (/** @type {number} */ lon) => Math.ceil(((lon + 180) * grille.kx[band]) / grille.cellM - 0.5);
        const de = borne(lons[k]), a = borne(lons[k + 1]);
        if (a <= de) continue;
        plages.push(de, a);
        cases += a - de;
        cxMin = Math.min(cxMin, de); cxMax = Math.max(cxMax, a);
      }
    }
    if (cases === 0) return refuser('plagesDeContour : contour trop petit, aucune case dedans');
    const nx = cxMax - cxMin;
    const rowOffset = new Uint32Array(ny + 1);
    /** @type {number[]} */ const fins = [];
    /** @type {number[]} */ const zones = [];
    for (let y = 0; y < ny; y++) {
      rowOffset[y] = fins.length;
      let x = cxMin;
      const plages = lignes[y];
      for (let k = 0; k < plages.length; k += 2) {
        if (plages[k] > x) { fins.push(plages[k]); zones.push(DEHORS); }
        fins.push(plages[k + 1]); zones.push(0);
        x = plages[k + 1];
      }
      if (x < cxMax) { fins.push(cxMax); zones.push(DEHORS); }
    }
    rowOffset[ny] = fins.length;
    return okr({ nx, ny, cx0: cxMin, cy0, rowOffset, xEnd: Uint32Array.from(fins), zone: Uint16Array.from(zones), cases });
  } catch (e) {
    console.error('contour | plagesDeContour | %s', emsg(e), e);
    return fail('plagesDeContour : ' + emsg(e));
  }
}

/**
 * Part de chaque commune couverte par la zone (en cases, mer et terrains inaccessibles compris : une part de SURFACE).
 * Seules les communes touchées sont rendues.
 * @param {import('./zones.js').ZoneRaster} zone plages de `plagesDeContour`
 * @param {{raster:import('./zones.js').ZoneRaster, codes:Map<number,string>}[]} morceaux rasters des communes et code de chaque indice
 * @returns {{ok:true,error:null,data:Map<string,{dans:number,total:number,part:number}>}|{ok:false,error:string,data:null}}
 */
export function partsDesCommunes(zone, morceaux) {
  try {
    if (!zone || !zone.rowOffset || !Array.isArray(morceaux)) return refuser('partsDesCommunes : zone et communes attendues');
    /** @type {Map<string,{dans:number,total:number,part:number}>} */ const out = new Map();
    for (const { raster: r, codes } of morceaux) {
      /** @type {Map<number,number>} */ const dans = new Map();
      const yDe = Math.max(zone.cy0, r.cy0), yA = Math.min(zone.cy0 + zone.ny, r.cy0 + r.ny);
      for (let cy = yDe; cy < yA; cy++) {
        let i = r.rowOffset[cy - r.cy0], debutC = r.cx0;
        const finC = r.rowOffset[cy - r.cy0 + 1];
        let debutZ = zone.cx0;
        for (let j = zone.rowOffset[cy - zone.cy0]; j < zone.rowOffset[cy - zone.cy0 + 1]; j++) {
          const finZ = zone.xEnd[j];
          if (zone.zone[j] !== DEHORS) {
            // Les plages des deux côtés avancent ensemble : on saute les communes situées avant la plage de la zone.
            while (i < finC && r.xEnd[i] <= debutZ) { debutC = r.xEnd[i]; i++; }
            let k = i, debut = debutC;
            while (k < finC && debut < finZ) {
              const commun = Math.min(finZ, r.xEnd[k]) - Math.max(debutZ, debut);
              if (commun > 0 && r.zone[k] !== DEHORS) dans.set(r.zone[k], (dans.get(r.zone[k]) ?? 0) + commun);
              debut = r.xEnd[k]; k++;
            }
          }
          debutZ = finZ;
        }
      }
      if (dans.size === 0) continue;
      /** @type {Map<number,number>} */ const total = new Map();
      for (let y = 0; y < r.ny; y++) {
        let x = r.cx0;
        for (let k = r.rowOffset[y]; k < r.rowOffset[y + 1]; k++) {
          if (dans.has(r.zone[k])) total.set(r.zone[k], (total.get(r.zone[k]) ?? 0) + r.xEnd[k] - x);
          x = r.xEnd[k];
        }
      }
      for (const [z, d] of dans) {
        const code = codes.get(z), t = total.get(z) ?? 0;
        if (code === undefined || !(t > 0)) { console.error('contour | partsDesCommunes | commune sans code, ignorée | zone=%s', z); continue; }
        out.set(code, { dans: d, total: t, part: d / t });
      }
    }
    return okr(out);
  } catch (e) {
    console.error('contour | partsDesCommunes | %s', emsg(e), e);
    return fail('partsDesCommunes : ' + emsg(e));
  }
}
