// @ts-check
/**
 * live-recorder.js — enregistreur de sortie en direct (étape 24). Logique PURE : aucun DOM, aucune API du navigateur
 * (la géolocalisation, le Wake Lock et la base sont gérés par live-ui.js) ; testable sous Node avec des positions simulées.
 *
 * Principe : la sortie en cours est une suite de positions (lat, lon, t en secondes Unix, précision). Le brouillard doit se
 * dissiper en temps réel, mais la détection véhicule ne peut conclure qu'après coup (60 s de vitesse soutenue + 30 s
 * d'extension) : un trajet en train ne doit PAS dissiper la ligne en « exploré » avant d'être reconnu. D'où deux parties :
 *   - le « passé réglé » (segments dont le milieu a plus de TAIL_S = 240 s), rastérisé UNE fois dans les plans SP ;
 *   - la « queue » (240 dernières secondes), reclassée à chaque mise à jour sur une fenêtre glissante de WINDOW_S = 360 s
 *     (classify du cœur) et rastérisée à chaque fois dans une copie de SP : la superposition (`overlay`) que le brouillard
 *     affiche EN PLUS des plans principaux. Quand un trajet bascule en véhicule, la queue passe d'« exploré » à « aperçu »
 *     d'elle-même, sans rien à défaire dans les plans principaux.
 * Les plans principaux ne sont jamais modifiés par l'enregistreur : à l'arrêt, `finalize()` produit la sortie complète
 * (classification sur toute la trace, simplification, trous) que live-ui.js enregistre puis applique comme un import.
 *
 * Trous : un segment est marqué « trou » (jamais dissipé en ligne droite) si (a) un trou forcé a été posé (`markGap` : retour
 * d'une page masquée, reprise après fermeture de l'onglet), ou (b) la règle du cœur (distance > maxInterpM, ou durée >
 * maxGapS avec distance > gapMinDistM).
 *
 * Contrat : les méthodes publiques ne lèvent jamais ; {ok, error, data}.
 */
import { classify } from '../core/vehicle.js';
import { applyGaps, rasterizeTrack } from '../core/discover.js';
import { newPlanes, planeClear, replaceChunks, planeChunks } from '../core/world.js';
import { encodeTrack } from '../core/track-codec.js';
import { contentHash } from '../core/dedup.js';
import { haversineM } from '../core/geo.js';

/** Fenêtre de reclassification (s). */
export const WINDOW_S = 360;
/** Durée pendant laquelle les segments restent « provisoires » (s). */
export const TAIL_S = 240;
/** Version du format du tampon sauvegardé. */
export const BUFFER_VERSION = 1;

/** @param {string} error @returns {{ok:false,error:string,data:null}} */
function bad(error) { return { ok: false, error, data: null }; }
/** @param {unknown} e */
function msg(e) { return e instanceof Error ? e.message : String(e); }

/**
 * @typedef {{lat:number, lon:number, t:number, acc?:number|null}} Fix  t en secondes Unix
 * @typedef {{explored:import('../core/world.js').AnyPlane, glimpse:import('../core/world.js').AnyPlane}} Planes
 * @typedef {Object} LiveBuffer
 * @property {number} version
 * @property {number} startedAt  secondes Unix du premier point accepté
 * @property {number} savedAt    millisecondes (Date.now) de la sauvegarde
 * @property {Float64Array} lat
 * @property {Float64Array} lon
 * @property {Float64Array} t
 * @property {Float32Array} acc
 * @property {Int32Array} gaps   indices i de points dont le segment (i-1 -> i) est un trou forcé
 * @property {{accuracy:number, invalid:number, old:number}} rejected
 */

export class LiveRecorder {
  /**
   * @param {{cfg:import('../core/config.js').Config, grid:import('../core/grid.js').Grid}} o
   */
  constructor(o) {
    this.cfg = o.cfg;
    this.grid = o.grid;
    /** @type {number[]} */ this.lat = [];
    /** @type {number[]} */ this.lon = [];
    /** @type {number[]} */ this.t = [];
    /** @type {number[]} */ this.acc = [];
    /** @type {Set<number>} */ this.gaps = new Set();
    this.pendingGap = false;
    /** Classe provisoire de chaque segment (0 humain, 1 véhicule, 2 trou). @type {number[]} */
    this.segCls = [];
    /** Nombre de segments déjà « réglés » (rastérisés dans `sp`). */
    this.settled = 0;
    this.rejected = { accuracy: 0, invalid: 0, old: 0 };
    this.distanceM = 0;
    this.vehicleNow = false;
    /** @type {Planes|null} */ this.sp = null;
    /** @type {Planes|null} */ this.overlay = null;
    this.startedAt = 0;
  }

  /** Alloue les plans (au premier besoin). @returns {boolean} */
  ensurePlanes() {
    if (this.sp && this.overlay) return true;
    const g = this.grid;
    // Plans denses (grille locale) ou creux (bandes) selon la grille : voir core/world.js.
    const a = newPlanes(g), b = newPlanes(g);
    if (!a.ok || !b.ok) return false;
    this.sp = a.data;
    this.overlay = b.data;
    return true;
  }

  /** Libère les plans (fin de sortie). */
  dispose() { this.sp = null; this.overlay = null; }

  /** @returns {number} nombre de positions retenues */
  get count() { return this.lat.length; }

  /**
   * Pose un trou forcé : le prochain point accepté n'est PAS relié au précédent (retour d'une page masquée, reprise).
   */
  markGap() { this.pendingGap = true; }

  /**
   * Propose une position. Rejetée si invalide, de précision > maxAccuracyM, ou pas strictement postérieure à la précédente.
   * @param {Fix} f
   * @returns {{ok:true,error:null,data:{accepted:boolean, reason:string|null}}|{ok:false,error:string,data:null}}
   */
  addFix(f) {
    try {
      if (!f || !Number.isFinite(f.lat) || !Number.isFinite(f.lon) || !Number.isFinite(f.t) || Math.abs(f.lat) > 90 || Math.abs(f.lon) > 180) {
        this.rejected.invalid++;
        return { ok: true, error: null, data: { accepted: false, reason: 'invalid' } };
      }
      // Précision inconnue (null/NaN) : on ne peut pas la juger, le point est gardé ; > maxAccuracyM : rejeté.
      if (f.acc !== null && f.acc !== undefined && Number.isFinite(f.acc) && f.acc > this.cfg.discovery.maxAccuracyM) {
        this.rejected.accuracy++;
        return { ok: true, error: null, data: { accepted: false, reason: 'accuracy' } };
      }
      const n = this.lat.length;
      if (n > 0 && !(f.t > this.t[n - 1])) {
        this.rejected.old++;
        return { ok: true, error: null, data: { accepted: false, reason: 'old' } };
      }
      if (n === 0) this.startedAt = f.t;
      if (n > 0 && this.pendingGap) this.gaps.add(n);
      const forced = n > 0 && this.pendingGap;
      this.pendingGap = false;
      if (n > 0 && !forced) {
        const d = haversineM(this.lat[n - 1], this.lon[n - 1], f.lat, f.lon);
        if (Number.isFinite(d) && d <= this.cfg.discovery.maxInterpM) this.distanceM += d;
      }
      this.lat.push(f.lat); this.lon.push(f.lon); this.t.push(f.t);
      this.acc.push(f.acc !== null && f.acc !== undefined && Number.isFinite(f.acc) ? f.acc : NaN);
      this.segCls.push(0); // segment n-1 -> n (provisoire ; ignoré tant que n == 0)
      if (n === 0) this.segCls.length = 0;
      return { ok: true, error: null, data: { accepted: true, reason: null } };
    } catch (e) {
      console.error('live-recorder | position illisible', e);
      return bad('addFix: ' + msg(e));
    }
  }

  /** Premier indice de point dont t >= tmin (recherche dichotomique ; t est croissant). @param {number} tmin */
  _lowerBound(tmin) {
    let lo = 0, hi = this.t.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.t[mid] < tmin) lo = mid + 1; else hi = mid; }
    return lo;
  }

  /** Points {lat,lon,t} d'un intervalle d'indices [a, b] inclus. @param {number} a @param {number} b */
  _points(a, b) {
    const out = [];
    for (let i = a; i <= b; i++) out.push({ lat: this.lat[i], lon: this.lon[i], t: this.t[i] });
    return out;
  }

  /**
   * Reclasse la fenêtre récente, règle le passé, reconstruit la superposition.
   * @param {{full?:boolean}} [opts] full : reclasse TOUTE la trace et reconstruit tout (après une reprise)
   * @returns {{ok:true,error:null,data:{settled:number, tail:number, vehicleNow:boolean}}|{ok:false,error:string,data:null}}
   */
  update(opts = {}) {
    try {
      const n = this.lat.length;
      if (n === 0) return { ok: true, error: null, data: { settled: 0, tail: 0, vehicleNow: false } };
      if (!this.ensurePlanes()) return bad('plans de la sortie en direct impossibles à créer');
      const sp = /** @type {Planes} */ (this.sp), ov = /** @type {Planes} */ (this.overlay);
      const full = !!opts.full;
      if (full) { planeClear(sp.explored); planeClear(sp.glimpse); this.settled = 0; }
      const tLast = this.t[n - 1];
      const w0 = full ? 0 : this._lowerBound(tLast - WINDOW_S);
      const wLast = n - 1;
      // 1. Classification de la fenêtre [w0, n-1] (>= 3 points pour avoir une vitesse lissée ; sinon tout « humain »).
      if (wLast - w0 >= 1) {
        const pts = this._points(w0, wLast);
        let cls = new Uint8Array(pts.length - 1);
        if (pts.length >= 3) {
          const c = classify(pts, null, this.cfg);
          if (c.ok) cls = c.data.cls.slice(); else console.error('live-recorder | classification impossible | %s', c.error);
        }
        for (const g of this.gaps) { const k = g - 1 - w0; if (k >= 0 && k < cls.length) cls[k] = 2; }
        const ag = applyGaps(this.grid, pts, cls, this.cfg.discovery);
        if (ag.ok) cls = ag.data;
        for (let k = 0; k < cls.length; k++) this.segCls[w0 + k] = cls[k];
      }
      this.vehicleNow = n >= 2 && this.segCls[n - 2] === 1;

      // 2. Règle le passé : segments dont le milieu est plus ancien que TAIL_S.
      let s1 = this.settled;
      while (s1 < n - 1 && (this.t[s1] + this.t[s1 + 1]) / 2 < tLast - TAIL_S) s1++;
      if (s1 > this.settled) {
        const a = this.settled, b = s1; // segments [a, b) -> points [a, b]
        const tr = encodeTrack(this._points(a, b), Uint8Array.from(this.segCls.slice(a, b)));
        if (!tr.ok) return bad(tr.error);
        const r = rasterizeTrack(this.grid, tr.data.track, this.cfg, sp);
        if (!r.ok) return bad(r.error);
        this.settled = s1;
      }

      // 3. Superposition = passé réglé + queue (reclassée à chaque fois).
      // Copie du passé réglé dans la superposition (blocs non vides seulement : plan creux ou dense).
      replaceChunks(ov.explored, planeChunks(sp.explored));
      replaceChunks(ov.glimpse, planeChunks(sp.glimpse));
      const tailPts = this._points(this.settled, n - 1);
      const tr = encodeTrack(tailPts, Uint8Array.from(this.segCls.slice(this.settled, n - 1)));
      if (!tr.ok) return bad(tr.error);
      const rr = rasterizeTrack(this.grid, tr.data.track, this.cfg, ov);
      if (!rr.ok) return bad(rr.error);
      return { ok: true, error: null, data: { settled: this.settled, tail: n - 1 - this.settled, vehicleNow: this.vehicleNow } };
    } catch (e) {
      console.error('live-recorder | mise à jour impossible', e);
      return bad('update: ' + msg(e));
    }
  }

  /**
   * Statistiques d'affichage.
   * @returns {{points:number, distanceM:number, durationS:number, rejected:{accuracy:number,invalid:number,old:number}, vehicleNow:boolean, lastT:number|null}}
   */
  stats() {
    const n = this.lat.length;
    return { points: n, distanceM: this.distanceM, durationS: n > 0 ? this.t[n - 1] - this.t[0] : 0, rejected: { ...this.rejected }, vehicleNow: this.vehicleNow, lastT: n > 0 ? this.t[n - 1] : null };
  }

  /** Emprise [minLon, minLat, maxLon, maxLat] des points retenus, ou null. @returns {number[]|null} */
  bounds() {
    if (this.lat.length === 0) return null;
    return [Math.min(...this.lon), Math.min(...this.lat), Math.max(...this.lon), Math.max(...this.lat)];
  }

  /**
   * Tampon sérialisable (tableaux typés, clonables par IndexedDB).
   * @returns {LiveBuffer}
   */
  snapshot() {
    return {
      version: BUFFER_VERSION, startedAt: this.startedAt, savedAt: Date.now(),
      lat: Float64Array.from(this.lat), lon: Float64Array.from(this.lon), t: Float64Array.from(this.t), acc: Float32Array.from(this.acc),
      gaps: Int32Array.from([...this.gaps].sort((a, b) => a - b)), rejected: { ...this.rejected },
    };
  }

  /**
   * Reconstruit un enregistreur depuis un tampon sauvegardé (reprise après fermeture de l'onglet). Valide le tampon ;
   * un trou forcé est posé : la reprise n'est pas reliée au dernier point d'avant l'interruption.
   * @param {any} buf
   * @param {{cfg:import('../core/config.js').Config, grid:import('../core/grid.js').Grid}} o
   * @returns {{ok:true,error:null,data:LiveRecorder}|{ok:false,error:string,data:null}}
   */
  static fromSnapshot(buf, o) {
    try {
      if (!buf || buf.version !== BUFFER_VERSION) return bad('tampon de sortie en direct illisible (version inconnue)');
      const { lat, lon, t, acc } = buf;
      if (!(lat instanceof Float64Array) || !(lon instanceof Float64Array) || !(t instanceof Float64Array)) return bad('tampon de sortie en direct illisible (tableaux manquants)');
      const n = lat.length;
      if (lon.length !== n || t.length !== n || (acc && acc.length !== n)) return bad('tampon de sortie en direct incohérent (longueurs différentes)');
      const r = new LiveRecorder(o);
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(lat[i]) || !Number.isFinite(lon[i]) || !Number.isFinite(t[i])) return bad(`tampon de sortie en direct corrompu (point ${i})`);
        if (i > 0 && !(t[i] > t[i - 1])) return bad(`tampon de sortie en direct corrompu (temps non croissant au point ${i})`);
        r.lat.push(lat[i]); r.lon.push(lon[i]); r.t.push(t[i]); r.acc.push(acc ? acc[i] : NaN);
        if (i > 0) { r.segCls.push(0); }
      }
      r.startedAt = Number.isFinite(buf.startedAt) ? buf.startedAt : (n > 0 ? t[0] : 0);
      if (buf.gaps) for (const g of buf.gaps) if (g >= 1 && g < n) r.gaps.add(g);
      if (buf.rejected) r.rejected = { accuracy: buf.rejected.accuracy | 0, invalid: buf.rejected.invalid | 0, old: buf.rejected.old | 0 };
      for (let i = 1; i < n; i++) if (!r.gaps.has(i)) { const d = haversineM(r.lat[i - 1], r.lon[i - 1], r.lat[i], r.lon[i]); if (Number.isFinite(d) && d <= o.cfg.discovery.maxInterpM) r.distanceM += d; }
      r.pendingGap = true; // la reprise n'est pas reliée au dernier point d'avant l'interruption
      return { ok: true, error: null, data: r };
    } catch (e) {
      console.error('live-recorder | restauration impossible', e);
      return bad('restauration du tampon impossible : ' + msg(e));
    }
  }

  /**
   * Produit la sortie complète (même chaîne qu'un import : classification sur TOUTE la trace, trous, simplification, codage).
   * @returns {Promise<{ok:true,error:null,data:any}|{ok:false,error:string,data:null,code?:string}>}
   */
  async finalize() {
    try {
      const n = this.lat.length;
      if (n < 2) return { ...bad('Sortie trop courte : moins de 2 positions retenues, rien n\'est enregistré.'), code: 'empty' };
      const points = this._points(0, n - 1);
      const key = JSON.stringify({ s: this.startedAt, lat: this.lat, lon: this.lon, t: this.t, g: [...this.gaps] });
      const h = await contentHash(new TextEncoder().encode(key));
      if (!h.ok) return bad(h.error);
      const { makeSortie } = await import('../core/import.js');
      const d = new Date(this.startedAt * 1000);
      const when = d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      const r = makeSortie(
        { points, segmentStarts: [...this.gaps].sort((a, b) => a - b), activityTypeRaw: null },
        { source: 'live', fileName: 'Sortie en direct du ' + when, contentHash: h.data, activityTypeRaw: null },
        this.cfg, this.grid,
      );
      return r;
    } catch (e) {
      console.error('live-recorder | finalisation impossible', e);
      return bad('finalisation impossible : ' + msg(e));
    }
  }
}
