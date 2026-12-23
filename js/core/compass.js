// @ts-check
/**
 * compass.js — « boussole d'exploration » (Lot 3 C, étape G0 ; docs/SPEC_LOT3_PHOTOS_DIRECT_ITINERAIRES.md §C.1 et §C.8).
 * Cœur pur : aucun DOM, aucun réseau, aucune horloge, aucun stockage. Ne lève jamais : {ok, error, data}.
 *
 * Rôle : à partir d'une position, trouver les blocs de 400 m (16x16 cellules de 25 m) qui contiennent le plus de cellules
 * ACCESSIBLES (plan accessible.bin : voies ouvertes et leur couloir, jamais la mer ni les zones sans voie) mais NON EXPLORÉES, et
 * dire où est la plus proche. C'est une SUGGESTION, jamais un itinéraire : aucun tracé, aucun routage, aucun graphe. Le joueur décide.
 *
 * Règles :
 *  - « non exploré » = cellule accessible absente du plan exploré (une liste de plans est acceptée : plan principal + superposition de la
 *    sortie en direct). L'aperçu (véhicule), le halo et les épingles ne comptent pas : l'appelant ne les passe pas ;
 *  - un bloc compte s'il a au moins `minCells` cellules accessibles non explorées (réglage compass.minCells) ;
 *  - la zone « la plus proche » = le bloc qualifiant dont le centre est le plus proche (distance à vol d'oiseau, pas à pied) ;
 *  - les blocs proposés (cercles) = les mieux classés par `non explorées / (1 + distance / 1 km)`, espacés d'au moins 600 m ;
 *  - rien n'est mémorisé : la fonction est pure, la position fournie n'est jamais conservée ici.
 *
 * Coût : on lit les blocs de 64x64 cellules (512 octets) des plans, 32 octets par bloc de 400 m et par plan, et on compte les bits
 * (aucune boucle cellule par cellule sauf pour les blocs retenus, <= maxPatches + 1). Rayon 5 km : ~625 blocs candidats, ~0,5 ms (mesuré en G0).
 */

import { isBandGrid, bandOf, BAND_COUNT, cellCenter as bandCenter } from './grid-bands.js';
import { toXY, fromXY } from './grid.js';
import { chunkKeyOf as sparseKey } from './sparse-plane.js';
import { chunkKeyOf as denseKey } from './bitplane.js';
import { bearingDeg, bearingLabel } from './live-poi.js';

/** Côté d'un bloc, en cellules (16 x 25 m = 400 m). Divise la taille d'un bloc de plan (64) : un bloc de 400 m ne chevauche jamais deux blocs. */
export const PATCH_CELLS = 16;
/** Plafond du rayon de recherche (m) : borne le coût quel que soit l'appelant. */
export const MAX_RADIUS_M = 50000;
/** Distance minimale (m) entre deux blocs proposés (le bloc voisin d'un bloc riche n'apporte rien de plus). */
const SPACING_M = 600;
/** Échelle (m) de la décote de distance du classement. */
const SCORE_SCALE_M = 1000;
/** En dessous de cette distance (m), la zone est « juste ici » : la direction n'a plus de sens. */
export const HERE_M = 150;

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/** Nombre de bits à 1 d'un octet. */
const POP8 = new Uint8Array(256);
for (let i = 1; i < 256; i++) POP8[i] = POP8[i >> 1] + (i & 1);
/** @param {number} v mot de 16 bits */
function pop16(v) { return POP8[v & 255] + POP8[(v >> 8) & 255]; }

/**
 * Bloc d'un plan contenant la cellule (cx, cy), sans copie (lecture seule) ; null si le plan n'a pas ce bloc.
 * @param {any} p plan creux (bandes) ou dense (grille locale) @param {number} cx @param {number} cy ligne globale
 * @returns {Uint8Array|null}
 */
function blockOf(p, cx, cy) {
  if (!p) return null;
  if (p.kind === 'sparse') { const k = sparseKey(p, cx, cy); return k < 0 ? null : (p.blocks.get(k) ?? null); }
  const k = denseKey(p, cx, cy);
  if (k < 0) return null;
  const bpc = p.bytesPerChunk;
  return p.data.subarray(k * bpc, k * bpc + bpc);
}

/**
 * @typedef {Object} Sector zone de recherche dans UN repère de grille (une bande de 1° pour la grille par bandes, la grille entière sinon)
 * @property {number} cx0 @property {number} cx1 colonnes (incluses)
 * @property {number} cy0 @property {number} cy1 lignes LOCALES à la bande (incluses)
 * @property {number} rowBase ligne globale = rowBase + ligne locale (0 pour la grille locale)
 * @property {number} xPos @property {number} yPos position dans le repère du secteur (m)
 * @property {(x:number,y:number)=>{lat:number,lon:number}} fromXY repère du secteur (m) -> lat/lon
 */

/**
 * Secteurs couverts par le cercle de recherche. Grille par bandes : une bande de 1° a sa propre échelle en longitude, donc ses propres
 * numéros de colonne ; on fouille chaque bande touchée séparément (sinon une zone au-delà du parallèle entier serait ignorée).
 * @param {any} grid @param {number} lat @param {number} lon @param {number} R rayon (m)
 * @returns {Sector[]}
 */
function sectorsOf(grid, lat, lon, R) {
  /** @type {Sector[]} */
  const out = [];
  const cell = grid.cellM;
  if (isBandGrid(grid)) {
    const dLat = R / grid.mPerDeg;
    const b0 = Math.max(0, bandOf(lat - dLat)), b1 = Math.min(BAND_COUNT - 1, bandOf(lat + dLat));
    if (b0 < 0 || b1 < 0) return out;
    for (let b = b0; b <= b1; b++) {
      const kx = grid.kx[b];
      const xPos = (lon + 180) * kx, yPos = (lat - (b - 90)) * grid.mPerDeg;
      const cx0 = Math.max(0, Math.floor((xPos - R) / cell)), cx1 = Math.min(grid.cols[b] - 1, Math.floor((xPos + R) / cell));
      const cy0 = Math.max(0, Math.floor((yPos - R) / cell)), cy1 = Math.min(grid.rows - 1, Math.floor((yPos + R) / cell));
      if (cx1 < cx0 || cy1 < cy0) continue;
      out.push({ cx0, cx1, cy0, cy1, rowBase: b * grid.rowStride, xPos, yPos, fromXY: (x, y) => ({ lat: b - 90 + y / grid.mPerDeg, lon: x / kx - 180 }) });
    }
  } else {
    const { x, y } = toXY(grid, lat, lon);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return out;
    const cx0 = Math.max(0, Math.floor((x - R) / cell)), cx1 = Math.min(grid.nx - 1, Math.floor((x + R) / cell));
    const cy0 = Math.max(0, Math.floor((y - R) / cell)), cy1 = Math.min(grid.ny - 1, Math.floor((y + R) / cell));
    if (cx1 < cx0 || cy1 < cy0) return out;
    out.push({ cx0, cx1, cy0, cy1, rowBase: 0, xPos: x, yPos: y, fromXY: (px, py) => fromXY(grid, px, py) });
  }
  return out;
}

/**
 * Distance approchée (m) entre deux points (projection équirectangulaire locale : exacte à quelques pour mille sur quelques km).
 * @param {number} lat1 @param {number} lon1 @param {number} lat2 @param {number} lon2 @param {number} [mPerDeg]
 */
function distM(lat1, lon1, lat2, lon2, mPerDeg = 111320) {
  const dy = (lat2 - lat1) * mPerDeg, dx = (lon2 - lon1) * mPerDeg * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  return Math.hypot(dx, dy);
}

/**
 * @typedef {Object} Patch un bloc de 400 m à découvrir
 * @property {number} lat @property {number} lon point d'ancrage : la cellule accessible non explorée la plus proche du centre de gravité du bloc
 * @property {number} distM distance à vol d'oiseau de la position (m)
 * @property {number} bearingDeg direction de la position vers le bloc (0 = nord, sens horaire)
 * @property {number} cells cellules accessibles non explorées du bloc
 * @property {number} accessible cellules accessibles du bloc
 * @property {number} share part non explorée du bloc (0..1)
 * @property {number} cx @property {number} cy cellule d'ancrage (colonne, ligne globale)
 * @property {boolean} nearest vrai pour LE bloc le plus proche
 */

/**
 * Blocs de 400 m les plus riches en cellules accessibles non explorées autour d'une position.
 * @param {any} grid grille (par bandes ou locale)
 * @param {any} accessible plan des cellules accessibles
 * @param {any|any[]} explored plan exploré, ou liste de plans (plan principal + superposition de la sortie en direct)
 * @param {{lat:number, lon:number}} pos position
 * @param {number} radiusM rayon de recherche (m, borné à MAX_RADIUS_M)
 * @param {{minCells?:number, maxPatches?:number, visit?:(p:Patch)=>number}} [opts]
 *   visit : parcours exhaustif (accueil, core/blanks.js) à la place du classement. TOUS les blocs qualifiants sont détaillés, par centre
 *   croissant, sans espacement ni plafond ; visit renvoie la distance (m) au-delà de laquelle plus rien ne l'intéresse (Infinity : tout).
 *   `patches` est alors vide et `nearest` nul.
 * @returns {{ok:true,error:null,data:{patches:Patch[], nearest:Patch|null, accessibleSeen:number, candidates:number}}|{ok:false,error:string,data:null}}
 *   `patches` est trié par distance croissante et contient toujours `nearest` s'il existe ; `accessibleSeen` = cellules accessibles dans
 *   le rayon (0 : aucune donnée de voies ici, ce qui n'est pas la même chose que « tout est exploré »).
 */
export function unexploredPatches(grid, accessible, explored, pos, radiusM, opts = {}) {
  try {
    if (!grid || !accessible) return fail('unexploredPatches: grille et plan accessible requis');
    if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon)) return fail('unexploredPatches: position invalide');
    if (!Number.isFinite(radiusM) || !(radiusM > 0)) return fail('unexploredPatches: rayon invalide');
    const R = Math.min(radiusM, MAX_RADIUS_M);
    const minCells = Number.isInteger(opts.minCells) && /** @type {number} */ (opts.minCells) > 0 ? /** @type {number} */ (opts.minCells) : 60;
    const maxPatches = Number.isInteger(opts.maxPatches) && /** @type {number} */ (opts.maxPatches) > 0 ? /** @type {number} */ (opts.maxPatches) : 5;
    const ch = accessible.chunk;
    if (!Number.isInteger(ch) || ch < PATCH_CELLS || (ch % PATCH_CELLS) !== 0) return fail('unexploredPatches: taille de bloc de plan incompatible');
    const exps = (Array.isArray(explored) ? explored : [explored]).filter((p) => !!p);
    for (const p of exps) if (p.chunk !== ch) return fail('unexploredPatches: plans de formes différentes');
    const cell = grid.cellM, half = (PATCH_CELLS * cell) / 2;
    const sectors = sectorsOf(grid, pos.lat, pos.lon, R);
    const P = PATCH_CELLS;

    /** Compte les bits d'un bloc de 400 m : [accessibles, non explorées]. Écrit dans `cnt`. */
    const cnt = [0, 0];
    /**
     * @param {Uint8Array} A @param {Uint8Array[]} E blocs de plans explorés (possiblement vide) @param {number} lx0 @param {number} ly0 coin dans le bloc de plan
     */
    function countPatch(A, E, lx0, ly0) {
      let a = 0, u = 0;
      for (let r = 0; r < P; r++) {
        const byte = ((ly0 + r) * ch + lx0) >> 3; // lx0 multiple de 16 : début d'octet
        const av = A[byte] | (A[byte + 1] << 8);
        if (av === 0) continue;
        let ev = 0;
        for (let k = 0; k < E.length; k++) ev |= E[k][byte] | (E[k][byte + 1] << 8);
        a += pop16(av); u += pop16(av & ~ev & 0xffff);
      }
      cnt[0] = a; cnt[1] = u;
    }

    /** @type {{si:number, px:number, py:number, u:number, a:number, d:number, score:number}[]} */
    const cands = [];
    let accessibleSeen = 0;
    for (let si = 0; si < sectors.length; si++) {
      const s = sectors[si];
      const gy0 = s.rowBase + s.cy0, gy1 = s.rowBase + s.cy1;
      for (let py = gy0 >> 4; py <= gy1 >> 4; py++) {
        for (let px = s.cx0 >> 4; px <= s.cx1 >> 4; px++) {
          const cx = px * P, cy = py * P;
          const A = blockOf(accessible, cx, cy);
          if (!A) continue;
          // Centre du bloc dans le repère du secteur, distance au cercle de recherche.
          const x = cx * cell + half, y = (cy - s.rowBase) * cell + half;
          const d = Math.hypot(x - s.xPos, y - s.yPos);
          if (d > R) continue;
          const E = [];
          for (const p of exps) { const b = blockOf(p, cx, cy); if (b) E.push(b); }
          countPatch(A, E, cx & (ch - 1), cy & (ch - 1));
          if (cnt[0] === 0) continue;
          accessibleSeen += cnt[0];
          if (cnt[1] >= minCells) cands.push({ si, px, py, u: cnt[1], a: cnt[0], d, score: cnt[1] / (1 + d / SCORE_SCALE_M) });
        }
      }
    }
    if (cands.length === 0) return { ok: true, error: null, data: { patches: [], nearest: null, accessibleSeen, candidates: 0 } };

    /**
     * Détail d'un bloc retenu : cellule d'ancrage (non explorée, la plus proche du centre de gravité), distance et direction.
     * @param {typeof cands[0]} c @returns {Patch|null}
     */
    const detail = (c) => {
      const s = sectors[c.si];
      const cx = c.px * P, cy = c.py * P;
      const A = /** @type {Uint8Array} */ (blockOf(accessible, cx, cy));
      const E = [];
      for (const p of exps) { const b = blockOf(p, cx, cy); if (b) E.push(b); }
      const lx0 = cx & (ch - 1), ly0 = cy & (ch - 1);
      /** @type {number[]} */ const cells = [];
      let sx = 0, sy = 0;
      for (let r = 0; r < P; r++) {
        for (let q = 0; q < P; q++) {
          const bit = (ly0 + r) * ch + lx0 + q, byte = bit >> 3, m = 1 << (bit & 7);
          if (!(A[byte] & m)) continue;
          let e = false;
          for (let k = 0; k < E.length; k++) if (E[k][byte] & m) { e = true; break; }
          if (e) continue;
          cells.push(q, r); sx += q; sy += r;
        }
      }
      const n = cells.length / 2;
      if (n === 0) return null; // ne peut pas arriver (c.u >= minCells), garde-fou
      const mx = sx / n, my = sy / n;
      let best = 0, bd = Infinity;
      for (let i = 0; i < cells.length; i += 2) { const dd = (cells[i] - mx) ** 2 + (cells[i + 1] - my) ** 2; if (dd < bd) { bd = dd; best = i; } }
      const acx = cx + cells[best], acy = cy + cells[best + 1];
      const ll = s.fromXY((acx + 0.5) * cell, (acy - s.rowBase + 0.5) * cell);
      if (!Number.isFinite(ll.lat) || !Number.isFinite(ll.lon)) return null;
      return {
        lat: ll.lat, lon: ll.lon, distM: distM(pos.lat, pos.lon, ll.lat, ll.lon, grid.mPerDeg), bearingDeg: bearingDeg(pos.lat, pos.lon, ll.lat, ll.lon),
        cells: n, accessible: c.a, share: c.a > 0 ? n / c.a : 0, cx: acx, cy: acy, nearest: false,
      };
    };

    if (typeof opts.visit === 'function') {
      let limit = Infinity;
      for (const c of cands.slice().sort((x, y) => x.d - y.d)) {
        // L'ancrage reste dans le bloc (moins d'un côté de son centre) ; 3 % couvrent l'écart entre l'échelle de la bande et distM.
        if (c.d * 0.97 - PATCH_CELLS * cell > limit) break;
        const p = detail(c);
        if (p) limit = opts.visit(p);
      }
      return { ok: true, error: null, data: { patches: [], nearest: null, accessibleSeen, candidates: cands.length } };
    }

    // Le plus proche (distance au centre du bloc), puis les mieux classés espacés d'au moins SPACING_M.
    // Les trois plus proches par le centre sont détaillés : l'ancrage peut s'écarter du centre de quelques centaines de mètres, le vrai
    // plus proche se décide sur la distance à l'ancrage.
    const byDist = cands.slice().sort((x, y) => x.d - y.d).slice(0, 3);
    const byScore = cands.slice().sort((x, y) => y.score - x.score || x.d - y.d);
    /** @type {typeof cands} */ const picks = [];
    /** @type {{lat:number,lon:number}[]} */ const pickPos = [];
    /** @param {typeof cands[0]} c */
    const centerOf = (c) => { const s = sectors[c.si]; return s.fromXY((c.px * P) * cell + half, (c.py * P - s.rowBase) * cell + half); };
    for (const c of byScore) {
      if (picks.length >= maxPatches) break;
      const ll = centerOf(c);
      let near_ = false;
      for (const q of pickPos) if (distM(ll.lat, ll.lon, q.lat, q.lon, grid.mPerDeg) < SPACING_M) { near_ = true; break; }
      if (near_) continue;
      picks.push(c); pickPos.push(ll);
    }
    for (const c of byDist) if (!picks.includes(c)) picks.push(c); // les plus proches sont toujours détaillées (au plus maxPatches + 3)

    /** @type {Patch[]} */ const patches = [];
    for (const c of picks) { const p = detail(c); if (p) patches.push(p); }
    patches.sort((a, b) => a.distM - b.distM);
    // Le plus proche = le plus petit écart à l'ancrage ; on ne garde que maxPatches blocs (le plus proche y est toujours) pour l'affichage.
    const nearest = patches[0] ?? null;
    if (nearest) nearest.nearest = true;
    if (patches.length > maxPatches) { const best = new Set(patches.slice().sort((a, b) => (b.cells / (1 + b.distM / SCORE_SCALE_M)) - (a.cells / (1 + a.distM / SCORE_SCALE_M))).slice(0, maxPatches)); best.add(/** @type {Patch} */ (nearest)); patches.splice(0, patches.length, ...patches.filter((p) => best.has(p))); }
    return { ok: true, error: null, data: { patches, nearest, accessibleSeen, candidates: cands.length } };
  } catch (e) {
    console.error('compass | calcul impossible', e);
    return fail('unexploredPatches: ' + msg(e));
  }
}

/**
 * Distance en français : « 350 m » (arrondie à 10 m) ou « 1,2 km » (une décimale sous 10 km, entière au-delà).
 * @param {number} m
 * @returns {string}
 */
export function fmtDistance(m) {
  if (!Number.isFinite(m) || m < 0) return '—';
  if (m < 950) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  const km = m / 1000;
  return (km < 10 ? km.toFixed(1) : String(Math.round(km))).replace('.', ',') + ' km';
}

/**
 * Distance et direction (0 = nord, sens horaire) d'une position vers un point. Sert à rafraîchir l'affichage à chaque position GPS sans
 * refaire la recherche (cellule d'ancrage déjà connue).
 * @param {{lat:number, lon:number}} pos @param {number} lat @param {number} lon
 * @returns {{distM:number, bearingDeg:number}}
 */
export function toward(pos, lat, lon) {
  return { distM: distM(pos.lat, pos.lon, lat, lon), bearingDeg: bearingDeg(pos.lat, pos.lon, lat, lon) };
}

/**
 * Ligne COURTE pour l'affichage discret en direct : « À découvrir : 1,2 km vers le nord-est · 23 % · Montreuil ».
 * @param {{distM:number, bearingDeg:number}} p
 * @param {{name?:string|null, pct?:number|null}} [zone]
 * @returns {string}
 */
export function compassLine(p, zone = {}) {
  const dir = bearingLabel(p.bearingDeg);
  let t = p.distM < HERE_M ? 'À découvrir : juste ici' : `À découvrir : ${fmtDistance(p.distM)} vers ${/^[eo]/.test(dir) ? "l'" : 'le '}${dir}`;
  // Le % avant le nom : sur un petit écran la ligne est tronquée par la fin, et le nom d'une commune peut être long.
  if (zone && typeof zone.pct === 'number' && Number.isFinite(zone.pct)) t += ` · ${Math.round(zone.pct * 100)} %`;
  if (zone && zone.name) t += ` · ${zone.name}`;
  return t;
}

/**
 * Libellé d'une suggestion : « Zone non explorée à 1,2 km vers le nord-est » (ou « juste ici »). Le nom de la commune et le % exploré
 * viennent de l'appelant (zones.json) ; `null` : on les omet (jamais inventés).
 * @param {{distM:number, bearingDeg:number}} p
 * @param {{name?:string|null, pct?:number|null}} [zone]
 * @returns {{main:string, detail:string}} main = distance + direction ; detail = « Montreuil · 23 % exploré » (vide si rien)
 */
export function describePatch(p, zone = {}) {
  const here = p.distM < HERE_M;
  const dir = bearingLabel(p.bearingDeg);
  const main = here ? 'Zone non explorée juste ici' : `Zone non explorée à ${fmtDistance(p.distM)} vers ${/^[eo]/.test(dir) ? "l'" : 'le '}${dir}`;
  /** @type {string[]} */ const parts = [];
  if (zone && zone.name) parts.push(zone.name);
  if (zone && typeof zone.pct === 'number' && Number.isFinite(zone.pct)) parts.push(`${Math.round(zone.pct * 100)} % exploré`);
  return { main, detail: parts.join(' · ') };
}
