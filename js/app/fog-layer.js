// @ts-check
/**
 * fog-layer.js — brouillard de guerre rendu sur un canvas superposé à la carte (ARCHITECTURE §7 « Brouillard »).
 *
 * Choix : un <canvas> 2D placé au-dessus du canvas WebGL de MapLibre (pointer-events: none), redessiné dans l'événement
 * `render` de la carte, donc dans la MÊME image que la carte (pas de décalage perceptible pendant un pan/zoom).
 * Écart assumé au plan : ce n'est pas une couche interne de MapLibre (source canvas / couche custom) car cela imposerait
 * de renvoyer une texture au GPU à chaque image ; ici le coût est un tableau d'octets + un drawImage.
 *
 * États (3) : inconnu = « vieux papier » quasi opaque (alpha 0,94) ; aperçu = papier plus clair et plus transparent (0,55) ;
 * exploré = clair (0). L'exploré l'emporte sur l'aperçu.
 * Zone MAÎTRISÉE (4e variante, pas un 4e état de découverte) : le brouillard RESTANT dans une commune maîtrisée est atténué
 * (alpha d'inconnu ramené à `alphaMastered`, ~0,35 ; l'aperçu est atténué dans la même proportion) pour qu'on voie la carte à
 * travers et que son liseré doré reste lisible. La commune d'un texel est lue dans le raster de zones (zones.bin, plages par
 * ligne, parcourues avec un curseur : coût ~ nombre de texels) ; la frontière est adoucie comme les bords de trace et légèrement
 * ÉLARGIE vers l'extérieur (le liseré doré, centré sur la frontière, se trouve ainsi entièrement sous le voile atténué).
 * Bords ORGANIQUES : le masque binaire de chaque texel (exploré ; exploré ou aperçu) est flouté (flou de boîte séparable, 2 passes,
 * rayon proportionnel à la taille d'une cellule à l'écran, bornes tronquées par réplication) puis seuillé en douceur
 * (smoothstep) AU NIVEAU DU TEXEL ; la petite image est ensuite agrandie avec lissage. Aucun `ctx.filter` (peu fiable sur Safari),
 * aucune donnée modifiée : seule la présentation des cases de 25 m change. Les coins sont arrondis, les cases voisines fusionnent.
 * Habillage « carnet d'explorateur » : des hachures d'encre à 45 ° (alpha ~0,16) sont posées sur le voile. Le motif est
 * PRÉ-RENDU UNE SEULE FOIS dans une petite tuile (createPattern) ; à chaque image on ne fait qu'un fillRect en
 * « source-atop » (seuls les pixels déjà voilés reçoivent les hachures) et on décale le motif pour qu'il suive la carte.
 *
 * 4e ÉTAT « SOUVENIR » (docs/SPEC_SOUVENIRS.md §4, étape S10) : un plan « souvenir » (lieux vus en photo ou déclarés, dérivé, jamais
 * mélangé aux plans de découverte) est rendu en LAVIS SÉPIA (#A8743F, alpha ~0,45) sans hachures, bord adouci comme les autres
 * (même flou + seuillage doux). Priorité par texel : exploré > (halo, Lot 2 : absent à ce jour) > aperçu > souvenir > inconnu ; le
 * souvenir ne remplace donc que le voile « inconnu » : là où le texel est exploré ou en aperçu, il n'ajoute rien. Le lavis est
 * dessiné dans une 2e texture APRÈS les hachures (pas de hachures dessous) et la part « inconnu » du voile principal est
 * réduite d'autant. Interrupteur éteint (ou aucun plan) : aucun calcul supplémentaire, rendu strictement identique à avant.
 * Grille par bandes uniquement (le plan souvenir est creux).
 *
 * ÉTAT « HALO » (docs/SPEC_EVOLUTIONS_POC2.md §C.2 B2, « vue d'explorateur », Lot 2) : un plan halo (dérivé, creux, = cellules visibles au rayon
 * ÉLARGI mais non explorées au rayon de base ; il ne vient que des segments à pied / à vélo, jamais du véhicule ni des souvenirs) est rendu en
 * BROUILLARD LÉGER : même couleur de papier que le voile, opacité `haloAlpha` (0,30), entre l'exploré (0) et l'aperçu (0,55), SANS hachures
 * (2e texture dessinée après les hachures), bord adouci comme les autres états. Priorité par texel : exploré > halo > aperçu > souvenir > inconnu :
 * le halo remplace la part « aperçu » et « inconnu » du voile principal, et prive le lavis souvenir de la place qu'il prend. Aucune donnée n'est
 * modifiée : le halo ne change ni %, ni XP, ni lieux. Aucun plan halo (ou null) : AUCUN calcul ajouté, rendu octet pour octet identique à avant.
 *
 * COMMUNES OFFERTES (récompenses d'itinéraire) : le voile (et le halo, le lavis souvenir) est levé en entier dans ces communes, bord
 * adouci comme celui des villes maîtrisées. Les ZONES DESSINÉES offertes s'y ajoutent (plages de cases du contour), avec le même bord.
 * Ni commune ni zone offerte : aucun calcul ajouté, rendu identique au pixel. `fondu` pose une
 * image du voile d'avant sur le voile d'après puis l'efface.
 *
 * Rendu adaptatif (ne dessine QUE la vue courante) :
 *  - la vue est échantillonnée en « texels » de `ts` pixels écran (2 à 8 px, au plus ~140 000 texels) ;
 *  - zoom serré : chaque texel lit directement le plan de bits au niveau cellule (25 m) ;
 *  - zoom large : chaque texel lit une pyramide d'agrégats (blocs de 4x4, 16x16, 64x64 cellules, « au moins une
 *    cellule non vide ») construite à partir des plans, pour ne rien rater et ne jamais balayer 33 M de cellules ;
 *  - la petite image obtenue est étirée sur toute la vue avec lissage (bords adoucis, « flou » du brouillard).
 *  - la carte n'est ni pivotable ni inclinable : longitude = f(x écran) et latitude = f(y écran), donc on ne projette
 *    qu'une fois par colonne et par ligne de texels (pas par texel).
 *
 * Contrat : createFogLayer ne lève jamais ({ok,error,data}) ; les méthodes de l'objet renvoyé non plus (une erreur de
 * dessin est loguée une fois par type, la carte continue).
 */

import { isBandGrid, bandOf, KEY_BAND, KEY_ROW } from '../core/grid-bands.js';

/** Niveaux d'agrégation disponibles (en plus du niveau 0 = plans de bits) : bloc = 2^L cellules de côté. */
const MIP_LEVELS = [2, 4, 6];
/** Nombre maximal de texels par image (borne le coût par image sur mobile : masque + flou + composition sont proportionnels). */
const MAX_TEXELS = 50000;
/** Circonférence terrestre WebMercator / 512 px (taille de tuile MapLibre), en mètres par pixel au zoom 0 à l'équateur. */
const MPP_Z0 = 40075016.686 / 512;
/** Côté (px) de la tuile de hachures. */
const HATCH_N = 8;
/** Texels par cellule visés à fort zoom (le texel vaut ~ cellule / TEXELS_PER_CELL, borné à 1..8 px). */
const TEXELS_PER_CELL = 6;
/** Rayon du flou de boîte, en fraction de cellule (par passe), et nombre de passes. */
const BLUR_FRAC = 0.42, BLUR_PASSES = 2;
/** Sous ce nombre de texels par cellule, les cases sont à peine visibles : une seule passe de flou suffit (économie de calcul). */
const TWO_PASS_MIN_TEXELS_PER_CELL = 4;
/** Plage du seuillage doux (smoothstep) sur le masque flouté 0..1 : centre ~0,45 (léger gonflement, les traces fines survivent). */
const SOFT_LO = 0.3, SOFT_HI = 0.6;
/** Élargissement (px) de la frontière d'une zone maîtrisée vers l'extérieur (couvre la largeur du liseré doré). */
const MASTERED_MARGIN_PX = 7;

/**
 * @typedef {import('../core/world.js').AnyPlane} Plane
 * @typedef {import('../core/world.js').AnyGrid} Grid
 * @typedef {{explored:Plane, glimpse:Plane}} Planes
 * @typedef {{level:number, w:number, h:number, data:Uint8Array}} Mip   pyramide dense (grille locale)
 * @typedef {{level:number, tiles:Map<number,Uint8Array>}} SparseMip  pyramide creuse (grille par bandes) : tuiles de 64x64 cellules de niveau
 */

/** Côté (cellules de niveau L) d'une tuile de pyramide creuse, et multiplicateur de la clé de tuile (clé = (my >> 6) * TILE_KEY_ROW + (mx >> 6)). */
const TILE = 64, TILE_SHIFT = 6, TILE_KEY_ROW = 1048576;
/** Point d'ancrage du motif de hachures en grille par bandes : coin sud-ouest de l'ancien rectangle Île-de-France (phase identique à avant). */
const HATCH_ANCHOR_BANDS = [1.4, 48.1];

/** Table smoothstep(SOFT_LO, SOFT_HI) indexée par l'octet du masque flouté. */
const SOFT = (() => {
  const t = new Float32Array(256);
  for (let v = 0; v < 256; v++) {
    const x = Math.min(1, Math.max(0, (v / 255 - SOFT_LO) / (SOFT_HI - SOFT_LO)));
    t[v] = x * x * (3 - 2 * x);
  }
  return t;
})();
/** Plus grand octet encore à 0 après seuillage doux (au plus ce seuil : texel entièrement « hors forme »). */
const SOFT_ZERO = Math.floor(SOFT_LO * 255);

/**
 * Flou de boîte séparable (une passe horizontale puis une verticale) sur les lignes y0..y1 d'un masque w x h, en place
 * (`a` -> `t` -> `a`). Les bornes sont répliquées (un bord de vue ne « mange » pas le terrain exploré qui continue hors écran).
 * Coût : 4 balayages des lignes utiles. Exportée pour les essais de performance.
 * @param {Uint8Array} a masque (entrée et sortie)
 * @param {Uint8Array} t tampon de même taille
 * @param {Int32Array} acc tampon d'au moins w entiers
 * @param {number} w largeur @param {number} r rayon (>= 1) @param {number} y0 @param {number} y1 lignes utiles (incluses)
 */
export function boxBlur(a, t, acc, w, r, y0, y1) {
  const inv = 1 / (2 * r + 1);
  // Horizontal : somme glissante par ligne. Trois zones par ligne (bord gauche, milieu, bord droit) pour ne tester les bornes
  // que là où la fenêtre dépasse de la ligne.
  const xi0 = Math.min(w, r + 1), xi1 = Math.max(xi0, w - r - 1); // milieu : x dans [xi0, xi1) -> fenêtre entièrement dans la ligne
  for (let y = y0; y <= y1; y++) {
    const base = y * w;
    let sum = a[base] * r;
    for (let k = 0; k <= r; k++) sum += a[base + (k < w ? k : w - 1)];
    let x = 0;
    for (; x < xi0; x++) { // bord gauche : on retire la réplication du premier texel
      t[base + x] = (sum * inv) | 0;
      const add = x + r + 1;
      sum += a[base + (add < w ? add : w - 1)] - a[base + (x - r > 0 ? x - r : 0)];
    }
    for (; x < xi1; x++) {
      t[base + x] = (sum * inv) | 0;
      sum += a[base + x + r + 1] - a[base + x - r];
    }
    for (; x < w; x++) { // bord droit : on ajoute la réplication du dernier texel
      t[base + x] = (sum * inv) | 0;
      const add = x + r + 1;
      sum += a[base + (add < w ? add : w - 1)] - a[base + (x - r > 0 ? x - r : 0)];
    }
  }
  // Vertical : une somme glissante par colonne, parcourue ligne par ligne (accès mémoire contigus).
  acc.fill(0, 0, w);
  for (let k = -r; k <= r; k++) {
    // Fenêtre initiale centrée sur la 1re ligne utile y0 (lignes y0-r..y0+r, bornées à [y0, y1]), pas sur la ligne 0.
    const yc = y0 + k, yy = yc < y0 ? y0 : yc > y1 ? y1 : yc, row = yy * w;
    for (let x = 0; x < w; x++) acc[x] += t[row + x];
  }
  for (let y = y0; y <= y1; y++) {
    const out = y * w;
    for (let x = 0; x < w; x++) a[out + x] = (acc[x] * inv) | 0;
    const add = y + r + 1, sub = y - r;
    const ra = (add > y1 ? y1 : add) * w, rs = (sub < y0 ? y0 : sub) * w;
    for (let x = 0; x < w; x++) acc[x] += t[ra + x] - t[rs + x];
  }
}

/**
 * Construit la pyramide d'agrégats (bit 0 = au moins une cellule explorée dans le bloc, bit 1 = aperçu).
 * Ne parcourt que les octets non nuls des blocs persistés : coût proportionnel à la surface découverte.
 * Plans creux (grille par bandes) : pyramide creuse (tuiles), même contenu logique.
 * @param {Planes} planes
 * @returns {(Mip|SparseMip)[]}
 */
export function buildMips(planes) {
  if (/** @type {any} */ (planes.explored).kind === 'sparse') return buildSparseMips(planes);
  /** @type {Mip[]} */
  const mips = MIP_LEVELS.map((level) => {
    const w = Math.ceil(/** @type {any} */ (planes.explored).nx / (1 << level));
    const h = Math.ceil(/** @type {any} */ (planes.explored).ny / (1 << level));
    return { level, w, h, data: new Uint8Array(w * h) };
  });
  const entries = /** @type {[Plane, number][]} */ ([[planes.explored, 1], [planes.glimpse, 2]]);
  for (const [p, flag] of entries) {
    const bpc = p.bytesPerChunk;
    const chunk = p.chunk;
    const nChunks = p.ncx * p.ncy;
    for (let key = 0; key < nChunks; key++) {
      const off = key * bpc;
      const bx = key % p.ncx, by = (key - bx) / p.ncx;
      for (let i = 0; i < bpc; i++) {
        const v = p.data[off + i];
        if (v === 0) continue;
        for (let b = 0; b < 8; b++) {
          if (!((v >> b) & 1)) continue;
          const bit = (i << 3) | b;
          const cx = bx * chunk + (bit % chunk);
          const cy = by * chunk + ((bit / chunk) | 0);
          for (const m of mips) m.data[(cy >> m.level) * m.w + (cx >> m.level)] |= flag;
        }
      }
    }
  }
  return mips;
}

/**
 * Pyramide d'agrégats CREUSE (grille par bandes) : pour chaque niveau L, des tuiles de 64x64 cellules de niveau (clé
 * `(my >> 6) * TILE_KEY_ROW + (mx >> 6)`, octet = bit 0 « au moins une cellule explorée », bit 1 « aperçu »). Une cellule de niveau
 * (mx, my) couvre les cellules (mx << L .. , my << L ..) ; la hauteur de bande (rowStride = 4480) est un multiple de 64 : aucun
 * bloc de niveau ne chevauche deux bandes. Coût proportionnel au nombre d'octets non nuls des blocs, comme la pyramide dense.
 * @param {Planes} planes
 * @returns {SparseMip[]}
 */
function buildSparseMips(planes) {
  /** @type {SparseMip[]} */
  const mips = MIP_LEVELS.map((level) => ({ level, tiles: new Map() }));
  const entries = /** @type {[any, number][]} */ ([[planes.explored, 1], [planes.glimpse, 2]]);
  for (const [p, flag] of entries) {
    const chunk = p.chunk, bpc = p.bytesPerChunk, bpb = p.blocksPerBand;
    for (const [key, blk] of p.blocks) {
      // Clé de bloc -> (bx, ligne de blocs globale) : key = bande * KEY_BAND + by * KEY_ROW + bx.
      const band = Math.floor(key / KEY_BAND), rem = key - band * KEY_BAND;
      const by = Math.floor(rem / KEY_ROW), bx = rem - by * KEY_ROW;
      const x0 = bx * chunk, y0 = (band * bpb + by) * chunk;
      for (let i = 0; i < bpc; i++) {
        const v = blk[i];
        if (v === 0) continue;
        for (let b = 0; b < 8; b++) {
          if (!((v >> b) & 1)) continue;
          const bit = (i << 3) | b;
          const cx = x0 + (bit % chunk), cy = y0 + ((bit / chunk) | 0);
          for (const m of mips) {
            const mx = cx >> m.level, my = cy >> m.level;
            const tk = (my >> TILE_SHIFT) * TILE_KEY_ROW + (mx >> TILE_SHIFT);
            let t = m.tiles.get(tk);
            if (!t) { t = new Uint8Array(TILE * TILE); m.tiles.set(tk, t); }
            t[(my & (TILE - 1)) * TILE + (mx & (TILE - 1))] |= flag;
          }
        }
      }
    }
  }
  return mips;
}

/**
 * Crée la couche de brouillard.
 * @param {{map:any, container:HTMLElement, grid:Grid, planes:Planes, fogRgb:number[], glimpseRgb?:number[], alphaUnknown?:number, alphaGlimpse?:number, alphaMastered?:number, hatch?:{rgb:number[], alpha:number}|null, souvenir?:{rgb:number[], alpha:number}, halo?:{rgb?:number[], alpha:number}}} opts
 *   souvenir : couleur et opacité du lavis « souvenir » (défaut sépia #A8743F, 0,45)
 *   halo : couleur (défaut = voile) et opacité du brouillard léger de la vue d'explorateur (défaut 0,30)
 *   alphaMastered : opacité du voile « inconnu » dans une zone maîtrisée (défaut = alphaUnknown : aucune atténuation)
 * @returns {{ok:true,error:null,data:FogApi}|{ok:false,error:string,data:null}}
 *
 * @typedef {Object} FogApi
 * @property {()=>void} invalidate   à appeler après toute modification des plans (reconstruit la pyramide + redessine)
 * @property {(p:Planes)=>void} setPlanes  remplace les plans (ex. après rechargement) puis invalide
 * @property {(p:Planes|null)=>void} setOverlay  plans de SUPERPOSITION (sortie en direct, étape 24) : affichés en plus des plans
 *           principaux (union), sans jamais les modifier ; null les retire
 * @property {()=>void} invalidateOverlay  à appeler quand les plans de superposition ont changé (redessine)
 * @property {(v:boolean)=>void} setVisible  affiche/masque le brouillard (debug)
 * @property {(fn:((ctx:CanvasRenderingContext2D, w:number, h:number)=>void)|null)=>void} setPainter  fonction appelée à chaque image APRÈS le voile
 *           et les hachures (ex. : trouer le brouillard autour des médailles de maîtrise) ; null la retire
 * @property {(raster:import('../core/zones.js').ZoneRaster|null, flags:Uint8Array|null)=>void} setMastered  zones MAÎTRISÉES : raster cellule -> zone
 *           et indicateur (1 = maîtrisée) par indice de zone ; null (ou aucun indicateur à 1) désactive l'atténuation
 * @property {(raster:import('../core/zones.js').ZoneRaster|null, flags:Uint8Array|null, zones?:import('../core/zones.js').ZoneRaster[])=>void} setOffertes
 *           communes OFFERTES : voile levé en entier (indicateur 1 par indice de zone ; null ou aucun indicateur à 1 : aucune), et
 *           `zones` : plages des zones dessinées (valeur 0 = dedans), levées elles aussi
 * @property {(appliquer:()=>void, ms:number)=>{fin:Promise<void>, terminer:()=>void}} fondu  appelle `appliquer` (qui change le voile) sous une image
 *           du voile d'avant, effacée en `ms` ; `terminer` passe à la fin, comme tout déplacement de la carte. ms <= 0 : sans image
 * @property {(a:number)=>void} setMasteredOpacity  opacité du voile dans les zones maîtrisées (0..1)
 * @property {(p:import('../core/sparse-plane.js').SparsePlane|null)=>boolean} setSouvenirPlane  plan SOUVENIR (dérivé, creux) rendu en lavis sépia ;
 *           null le retire ; renvoie false si la grille n'est pas par bandes (rien n'est alors affiché)
 * @property {(v:boolean)=>void} setSouvenirsVisible  interrupteur « Afficher les souvenirs » (éteint : rendu identique à l'absence de plan)
 * @property {(p:import('../core/sparse-plane.js').SparsePlane|null)=>boolean} setHaloPlane  plan HALO (vue d'explorateur, dérivé, creux) rendu en brouillard léger ;
 *           null le retire (rendu d'avant, octet pour octet) ; renvoie false si la grille n'est pas par bandes (rien n'est alors affiché)
 * @property {()=>void} redraw  redessine la vue courante (après un changement d'état que le brouillard ne voit pas)
 * @property {()=>{drawMs:number, lastMs:number, level:number, ts:number, texels:number, draws:number, mipBuildMs:number, maskMs:number, blurMs:number, composeMs:number, blurR:number, mastered:boolean, souvMs:number, souvenirs:boolean, haloMs:number, halo:boolean}} stats
 * @property {()=>void} destroy
 */
export function createFogLayer(opts) {
  try {
    const { map, container, grid } = opts;
    if (!map || !container || !grid || !opts.planes) return bad('createFogLayer: paramètres manquants');
    /** @type {Planes} */
    let planes = opts.planes;
    const alphaUnknownF = clamp01(opts.alphaUnknown ?? 0.94), alphaGlimpseF = clamp01(opts.alphaGlimpse ?? 0.55);
    const glimpseRgb = opts.glimpseRgb ?? opts.fogRgb;
    const A_U = 255 * alphaUnknownF, A_G = 255 * alphaGlimpseF;
    const [cUr, cUg, cUb] = opts.fogRgb, [cGr, cGg, cGb] = glimpseRgb;
    // Couleurs RGBA empaquetées en little-endian (octets R, G, B, A en mémoire).
    const pack = (/** @type {number[]} */ rgb, /** @type {number} */ a) => ((a << 24) | (rgb[2] << 16) | (rgb[1] << 8) | rgb[0]) >>> 0;
    const RGB_U = (cUb << 16) | (cUg << 8) | cUr;
    const COL_UNKNOWN = pack(opts.fogRgb, Math.round(A_U));
    const COL_CLEAR = 0;
    // Lavis « souvenir » : sépia photographique, opacité plus faible que le voile (la carte reste lisible dessous).
    const souvCfg = opts.souvenir ?? { rgb: [168, 116, 63], alpha: 0.45 };
    const A_S = 255 * clamp01(souvCfg.alpha);
    const RGB_S = (souvCfg.rgb[2] << 16) | (souvCfg.rgb[1] << 8) | souvCfg.rgb[0];
    // Halo (vue d'explorateur) : brouillard léger, même papier que le voile, opacité réglable (config explorerView.haloAlpha).
    const haloCfg = opts.halo ?? { alpha: 0.30 };
    const A_H = 255 * clamp01(haloCfg.alpha);
    const hrgb = haloCfg.rgb ?? opts.fogRgb;
    const RGB_H = (hrgb[2] << 16) | (hrgb[1] << 8) | hrgb[0];
    /** Atténuation dans une zone maîtrisée : rapport alphaMastered / alphaUnknown (1 = aucune). */
    let maskedRatio = 1;
    const setMaskedAlpha = (/** @type {number|undefined} */ a) => { maskedRatio = alphaUnknownF > 0 ? Math.min(1, clamp01(a ?? alphaUnknownF) / alphaUnknownF) : 1; };
    setMaskedAlpha(opts.alphaMastered);

    const canvas = document.createElement('canvas');
    canvas.className = 'fog-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    container.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    if (!ctx) { canvas.remove(); return bad('createFogLayer: contexte 2D indisponible'); }
    // Hachures à 45 ° : tuile carrée de HATCH_N px dessinée une fois ; trois segments (diagonale + deux coins) la rendent
    // continue quand elle se répète. Période perpendiculaire ≈ 5,7 px (≈ 6 px de la planche).
    /** @type {CanvasPattern|null} */
    let hatchPattern = null;
    const hatch = opts.hatch === undefined ? { rgb: [42, 33, 24], alpha: 0.16 } : opts.hatch;
    if (hatch) {
      try {
        const N = HATCH_N;
        const hc = document.createElement('canvas'); hc.width = N; hc.height = N;
        const hx = hc.getContext('2d');
        if (hx) {
          hx.strokeStyle = `rgba(${hatch.rgb[0]},${hatch.rgb[1]},${hatch.rgb[2]},${hatch.alpha})`;
          hx.lineWidth = 1.1;
          hx.beginPath();
          hx.moveTo(-1, N + 1); hx.lineTo(N + 1, -1);           // diagonale principale
          hx.moveTo(-1, 1); hx.lineTo(1, -1);                    // coin haut-gauche
          hx.moveTo(N - 1, N + 1); hx.lineTo(N + 1, N - 1);      // coin bas-droit
          hx.stroke();
          hatchPattern = ctx.createPattern(hc, 'repeat');
        }
      } catch (e) { console.error('fog-layer | hachures indisponibles (voile uni)', e); hatchPattern = null; }
    }
    const tex = document.createElement('canvas');
    const tctx = tex.getContext('2d');
    if (!tctx) { canvas.remove(); return bad('createFogLayer: contexte 2D (texture) indisponible'); }

    /** @type {Mip[]} */
    let mips = [];
    /** Superposition (sortie en direct) : plans et pyramide propres, union avec les plans principaux à l'affichage. */
    /** @type {Planes|null} */
    let overlay = null;
    /** @type {Mip[]} */
    let omips = [];
    let mipBuildMs = 0;
    let dirty = true;
    let visible = true;
    /** Plan souvenir (creux), sa pyramide d'agrégats (bit 0 = au moins une cellule souvenir) et l'interrupteur d'affichage. */
    /** @type {any} */
    let souvPlane = null;
    /** @type {SparseMip[]} */
    let souvMips = [];
    let souvOn = true;
    let souvMs = 0, usedSouv = false;
    /** Plan halo (creux), sa pyramide d'agrégats (bit 0 = au moins une cellule de halo), sa texture dédiée (créée à la demande). */
    /** @type {any} */
    let haloPlane = null;
    /** @type {SparseMip[]} */
    let haloMips = [];
    let haloMs = 0, usedHalo = false;
    /** @type {HTMLCanvasElement|null} */
    let texH = null;
    /** @type {CanvasRenderingContext2D|null} */
    let tctxH = null;
    /** @type {ImageData|null} */
    let imgH = null;
    let bufH = new Uint8Array(0);
    /** Seconde texture (lavis) : réservée à l'état souvenir, créée à la demande. */
    /** @type {HTMLCanvasElement|null} */
    let texS = null;
    /** @type {CanvasRenderingContext2D|null} */
    let tctxS = null;
    /** @type {ImageData|null} */
    let imgS = null;
    let bufS = new Uint8Array(0);
    /** @type {((ctx:CanvasRenderingContext2D, w:number, h:number)=>void)|null} */
    let painter = null;
    /** Zones maîtrisées : raster cellule -> zone + indicateur par zone (null = aucune atténuation). */
    /** @type {import('../core/zones.js').ZoneRaster|null} */
    let mRaster = null;
    /** @type {Uint8Array|null} */
    let mFlags = null;
    /** Communes offertes : même lecture que les zones maîtrisées (null = aucune). */
    /** @type {import('../core/zones.js').ZoneRaster|null} */
    let oRaster = null;
    /** @type {Uint8Array|null} */
    let oFlags = null;
    /** Zones dessinées offertes (plages, 0 = dedans). @type {import('../core/zones.js').ZoneRaster[]} */
    let oZones = [];
    const DEDANS = new Uint8Array([1]);
    let bufO = new Uint8Array(0), bufO2 = new Uint8Array(0);
    let lastSig = '';
    let lastMs = 0, drawMs = 0, level = 0, tsUsed = 0, texels = 0, draws = 0;
    let maskMs = 0, blurMs = 0, composeMs = 0, blurR = 0, usedMastered = false;
    /** @type {ImageData|null} */
    let img = null;
    // Tampons de travail (réalloués quand la taille de la petite image change) : masques 0/255 exploré, exploré+aperçu, maîtrisé.
    let bufE = new Uint8Array(0), bufG = new Uint8Array(0), bufM = new Uint8Array(0), bufT = new Uint8Array(0), bufAcc = new Int32Array(0);
    const warned = new Set();

    /** @param {string} what @param {unknown} e */
    function warnOnce(what, e) {
      if (warned.has(what)) return;
      warned.add(what);
      console.error('fog-layer | %s | erreur loguée une seule fois', what, e);
    }

    function rebuild() {
      try {
        const t0 = performance.now();
        mips = buildMips(planes);
        mipBuildMs = performance.now() - t0;
      } catch (e) { warnOnce('pyramide', e); mips = []; }
    }

    /** Pyramide du plan souvenir : on réutilise la construction des plans de découverte (plan souvenir en « exploré », aperçu vide). */
    function rebuildSouv() {
      try {
        if (!souvPlane) { souvMips = []; return; }
        const stub = { kind: 'sparse', blocks: new Map(), chunk: souvPlane.chunk, bytesPerChunk: souvPlane.bytesPerChunk, blocksPerBand: souvPlane.blocksPerBand };
        souvMips = /** @type {SparseMip[]} */ (buildMips(/** @type {any} */ ({ explored: souvPlane, glimpse: stub })));
      } catch (e) { warnOnce('pyramide des souvenirs', e); souvMips = []; }
    }

    /** Pyramide du plan halo (même construction que celle du plan souvenir : le plan halo joue le rôle de l'« exploré », aperçu vide). */
    function rebuildHalo() {
      try {
        if (!haloPlane) { haloMips = []; return; }
        const stub = { kind: 'sparse', blocks: new Map(), chunk: haloPlane.chunk, bytesPerChunk: haloPlane.bytesPerChunk, blocksPerBand: haloPlane.blocksPerBand };
        haloMips = /** @type {SparseMip[]} */ (buildMips(/** @type {any} */ ({ explored: haloPlane, glimpse: stub })));
      } catch (e) { warnOnce('pyramide du halo', e); haloMips = []; }
    }

    function rebuildOverlay() {
      try { omips = overlay ? buildMips(overlay) : []; } catch (e) { warnOnce('pyramide de superposition', e); omips = []; }
    }

    /**
     * Dessine la vue courante.
     * @param {boolean} force
     */
    function draw(force) {
      try {
        const W = container.clientWidth, H = container.clientHeight;
        if (W < 2 || H < 2) return;
        const c = map.getCenter();
        const z = map.getZoom();
        const sig = `${c.lng.toFixed(7)}|${c.lat.toFixed(7)}|${z.toFixed(4)}|${W}x${H}|${visible}|${souvOn}`;
        if (!force && !dirty && sig === lastSig) return;
        const t0 = performance.now();
        if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
        if (!visible) { ctx.clearRect(0, 0, W, H); lastSig = sig; dirty = false; return; }

        // Taille d'une cellule à l'écran (au centre de la vue) -> niveau d'agrégation et pas de texel.
        const mpp = (MPP_Z0 * Math.cos((c.lat * Math.PI) / 180)) / Math.pow(2, z);
        const cs = grid.cellM / mpp;
        const bands = isBandGrid(grid);
        let L = 0;
        if (cs < 1) { L = MIP_LEVELS[MIP_LEVELS.length - 1]; for (const l of MIP_LEVELS) if (cs * (1 << l) >= 2) { L = l; break; } }
        const unit = cs * (1 << L);
        let ts = Math.min(8, Math.max(1, Math.round(unit / TEXELS_PER_CELL)));
        ts = Math.max(ts, Math.ceil(Math.sqrt((W * H) / MAX_TEXELS)));
        const nTx = Math.ceil(W / ts), nTy = Math.ceil(H / ts);
        const n = nTx * nTy;

        // Une projection par colonne et par ligne de texels (carte sans rotation ni inclinaison).
        const mid = [W / 2, H / 2];
        const rowCell = new Int32Array(nTy);
        /** Colonne de cellules de chaque colonne de texels (grille locale ; en bandes : remplacée par ligne via colsFor). */
        let colCell = new Int32Array(nTx);
        /** Bande de chaque ligne de texels (grille par bandes uniquement). */
        const rowBand = bands ? new Int16Array(nTy) : null;
        /** @type {Map<number,Int32Array>} colonnes de cellules par bande (la largeur d'une cellule dépend de la bande) */
        const colsByBand = new Map();
        /** @type {Float64Array|null} longitude de chaque colonne de texels (bandes) */
        let lons = null;
        if (!bands) {
          const gl = /** @type {import('../core/grid.js').Grid} */ (grid);
          for (let tx = 0; tx < nTx; tx++) {
            const lon = map.unproject([(tx + 0.5) * ts, mid[1]]).lng;
            const cx = Math.floor(((lon - gl.lon0) * gl.kx) / gl.cellM);
            colCell[tx] = cx >= 0 && cx < gl.nx ? cx : -1;
          }
          for (let ty = 0; ty < nTy; ty++) {
            const lat = map.unproject([mid[0], (ty + 0.5) * ts]).lat;
            const cy = Math.floor(((lat - gl.lat0) * gl.mPerDeg) / gl.cellM);
            rowCell[ty] = cy >= 0 && cy < gl.ny ? cy : -1;
          }
        } else {
          // Grille par bandes : ligne GLOBALE = bande * rowStride + ligne locale ; la colonne dépend de la bande de la ligne.
          const gb = /** @type {import('../core/grid-bands.js').BandGrid} */ (grid);
          lons = new Float64Array(nTx);
          for (let tx = 0; tx < nTx; tx++) lons[tx] = map.unproject([(tx + 0.5) * ts, mid[1]]).lng;
          for (let ty = 0; ty < nTy; ty++) {
            const lat = map.unproject([mid[0], (ty + 0.5) * ts]).lat;
            const band = bandOf(lat);
            if (band < 0) { rowCell[ty] = -1; /** @type {Int16Array} */ (rowBand)[ty] = -1; continue; }
            const cyl = Math.min(gb.rows - 1, Math.floor(((lat - (band - 90)) * gb.mPerDeg) / gb.cellM));
            rowCell[ty] = band * gb.rowStride + cyl; /** @type {Int16Array} */ (rowBand)[ty] = band;
          }
        }
        /** Colonnes de cellules des colonnes de texels pour une bande (mémorisées pour l'image courante). @param {number} band */
        const colsFor = (band) => {
          let c = colsByBand.get(band);
          if (c) return c;
          const gb = /** @type {import('../core/grid-bands.js').BandGrid} */ (grid);
          c = new Int32Array(nTx);
          const kx = gb.kx[band], nc = gb.cols[band];
          for (let tx = 0; tx < nTx; tx++) {
            const lon = /** @type {Float64Array} */ (lons)[tx];
            const cx = lon >= -180 && lon <= 180 ? Math.min(nc - 1, Math.floor(((lon + 180) * kx) / gb.cellM)) : -1;
            c[tx] = cx;
          }
          colsByBand.set(band, c);
          return c;
        };

        if (tex.width !== nTx || tex.height !== nTy) { tex.width = nTx; tex.height = nTy; img = null; }
        if (!img || img.width !== nTx || img.height !== nTy) img = tctx.createImageData(nTx, nTy);
        const px = new Uint32Array(img.data.buffer);
        if (bufE.length !== n) { bufE = new Uint8Array(n); bufG = new Uint8Array(n); bufM = new Uint8Array(n); bufT = new Uint8Array(n); }
        if (bufAcc.length < nTx) bufAcc = new Int32Array(nTx);

        // ---- 1. Masques binaires des texels : E = exploré, G = exploré ou aperçu (0 ou 255). Une ligne de texels qui retombe
        // sur la même ligne de cellules que la précédente est une simple copie (à fort zoom, ~6 lignes par cellule).
        const tm0 = performance.now();
        let minE = nTy, maxE = -1, minG = nTy, maxG = -1; // lignes de texels contenant du contenu (bornes du flou)
        let glimpseOnly = false;                         // au moins un texel « aperçu sans exploré »
        let prevCy = -2, prevRow = 0, prevHasE = false, prevHasG = false;
        if (bands) {
          // ---- Grille par bandes : plans creux (blocs en Map) au niveau cellule, tuiles de pyramide aux niveaux d'agrégation.
          const gb = /** @type {import('../core/grid-bands.js').BandGrid} */ (grid);
          const spE = /** @type {any} */ (planes.explored), spG = /** @type {any} */ (planes.glimpse);
          const exB = spE.blocks, glB = spG.blocks;
          const oeB = overlay ? /** @type {any} */ (overlay.explored).blocks : null, ogB = overlay ? /** @type {any} */ (overlay.glimpse).blocks : null;
          const shB = spE.shift, mB = spE.chunk - 1;
          const mipS = L > 0 ? /** @type {SparseMip|undefined} */ (/** @type {any[]} */ (mips).find((x) => x.level === L)) : null;
          const omipS = L > 0 && overlay ? /** @type {SparseMip|undefined} */ (/** @type {any[]} */ (omips).find((x) => x.level === L)) : null;
          for (let ty = 0; ty < nTy; ty++) {
            const cy = rowCell[ty];
            const row = ty * nTx;
            if (cy === prevCy && ty > 0) {
              bufE.copyWithin(row, prevRow, prevRow + nTx); bufG.copyWithin(row, prevRow, prevRow + nTx);
              if (prevHasE) { if (ty < minE) minE = ty; maxE = ty; }
              if (prevHasG) { if (ty < minG) minG = ty; maxG = ty; }
              prevRow = row; continue;
            }
            let hasE = false, hasG = false;
            if (cy < 0 || (L > 0 && !mipS)) { bufE.fill(0, row, row + nTx); bufG.fill(0, row, row + nTx); } else {
              const band = /** @type {Int16Array} */ (rowBand)[ty];
              const cols = colsFor(band);
              if (L === 0) {
                const local = cy - band * gb.rowStride;
                const rowKey = band * KEY_BAND + (local >> shB) * KEY_ROW, rowBit = (local & mB) << shB;
                let lastBx = -1, be, bgl, boe, bog;
                for (let tx = 0; tx < nTx; tx++) {
                  const cx = cols[tx];
                  let e = 0, g = 0;
                  if (cx >= 0) {
                    const bx = cx >> shB;
                    if (bx !== lastBx) { // un seul accès aux Map par bloc de 64 colonnes
                      lastBx = bx; const key = rowKey + bx;
                      be = exB.get(key); bgl = glB.get(key); boe = oeB ? oeB.get(key) : undefined; bog = ogB ? ogB.get(key) : undefined;
                    }
                    if (be || bgl || boe || bog) {
                      const bit = rowBit + (cx & mB), i8 = bit >> 3, mask = 1 << (bit & 7);
                      e = (((be ? be[i8] : 0) | (boe ? boe[i8] : 0)) & mask) ? 255 : 0;
                      g = e || ((((bgl ? bgl[i8] : 0) | (bog ? bog[i8] : 0)) & mask) ? 255 : 0);
                    }
                  }
                  bufE[row + tx] = e; bufG[row + tx] = g;
                  if (g) { hasG = true; if (!e) glimpseOnly = true; }
                  if (e) hasE = true;
                }
              } else {
                const my = cy >> L, rowTile = (my >> TILE_SHIFT) * TILE_KEY_ROW, ly = (my & (TILE - 1)) * TILE;
                let lastT = -1, tile, otile;
                for (let tx = 0; tx < nTx; tx++) {
                  const cx = cols[tx];
                  let e = 0, g = 0;
                  if (cx >= 0) {
                    const mx = cx >> L, t6 = mx >> TILE_SHIFT;
                    if (t6 !== lastT) { lastT = t6; tile = /** @type {SparseMip} */ (mipS).tiles.get(rowTile + t6); otile = omipS ? omipS.tiles.get(rowTile + t6) : undefined; }
                    if (tile || otile) {
                      const o = ly + (mx & (TILE - 1));
                      const v = (tile ? tile[o] : 0) | (otile ? otile[o] : 0);
                      e = (v & 1) ? 255 : 0; g = (v & 3) ? 255 : 0;
                    }
                  }
                  bufE[row + tx] = e; bufG[row + tx] = g;
                  if (g) { hasG = true; if (!e) glimpseOnly = true; }
                  if (e) hasE = true;
                }
              }
            }
            if (hasE) { if (ty < minE) minE = ty; maxE = ty; }
            if (hasG) { if (ty < minG) minG = ty; maxG = ty; }
            prevCy = cy; prevRow = row; prevHasE = hasE; prevHasG = hasG;
          }
        } else if (L === 0) {
          const ex = /** @type {import('../core/bitplane.js').Plane} */ (planes.explored), gl = /** @type {import('../core/bitplane.js').Plane} */ (planes.glimpse);
          // Superposition éventuelle (même géométrie de plan que les plans principaux).
          const oex = overlay ? /** @type {import('../core/bitplane.js').Plane} */ (overlay.explored).data : null, ogl = overlay ? /** @type {import('../core/bitplane.js').Plane} */ (overlay.glimpse).data : null;
          const exd = ex.data, gld = gl.data;
          const sh = ex.shift, m = ex.chunk - 1, bpc = ex.bytesPerChunk, ncx = ex.ncx;
          for (let ty = 0; ty < nTy; ty++) {
            const cy = rowCell[ty];
            const row = ty * nTx;
            if (cy === prevCy && ty > 0) {
              bufE.copyWithin(row, prevRow, prevRow + nTx); bufG.copyWithin(row, prevRow, prevRow + nTx);
              if (prevHasE) { if (ty < minE) minE = ty; maxE = ty; }
              if (prevHasG) { if (ty < minG) minG = ty; maxG = ty; }
              prevRow = row; continue;
            }
            let hasE = false, hasG = false;
            if (cy < 0) { bufE.fill(0, row, row + nTx); bufG.fill(0, row, row + nTx); } else {
              const rowBase = (cy >> sh) * ncx;
              const rowBit = (cy & m) << sh;
              for (let tx = 0; tx < nTx; tx++) {
                const cx = colCell[tx];
                let e = 0, g = 0;
                if (cx >= 0) {
                  const bit = rowBit + (cx & m);
                  const idx = (rowBase + (cx >> sh)) * bpc + (bit >> 3);
                  const mask = 1 << (bit & 7);
                  if (oex && ogl) { e = ((exd[idx] | oex[idx]) & mask) ? 255 : 0; g = e || (((gld[idx] | ogl[idx]) & mask) ? 255 : 0); }
                  else { e = (exd[idx] & mask) ? 255 : 0; g = e || ((gld[idx] & mask) ? 255 : 0); }
                }
                bufE[row + tx] = e; bufG[row + tx] = g;
                if (g) { hasG = true; if (!e) glimpseOnly = true; }
                if (e) hasE = true;
              }
            }
            if (hasE) { if (ty < minE) minE = ty; maxE = ty; }
            if (hasG) { if (ty < minG) minG = ty; maxG = ty; }
            prevCy = cy; prevRow = row; prevHasE = hasE; prevHasG = hasG;
          }
        } else {
          const mip = mips.find((x) => x.level === L);
          const omip = overlay ? omips.find((x) => x.level === L) : null;
          if (!mip) { bufE.fill(0); bufG.fill(0); } else {
            for (let ty = 0; ty < nTy; ty++) {
              const cy = rowCell[ty];
              const row = ty * nTx;
              if (cy === prevCy && ty > 0) {
                bufE.copyWithin(row, prevRow, prevRow + nTx); bufG.copyWithin(row, prevRow, prevRow + nTx);
                if (prevHasE) { if (ty < minE) minE = ty; maxE = ty; }
                if (prevHasG) { if (ty < minG) minG = ty; maxG = ty; }
                prevRow = row; continue;
              }
              let hasE = false, hasG = false;
              if (cy < 0) { bufE.fill(0, row, row + nTx); bufG.fill(0, row, row + nTx); } else {
                const base = (cy >> L) * mip.w;
                for (let tx = 0; tx < nTx; tx++) {
                  const cx = colCell[tx];
                  let e = 0, g = 0;
                  if (cx >= 0) {
                    const v = omip ? (mip.data[base + (cx >> L)] | omip.data[base + (cx >> L)]) : mip.data[base + (cx >> L)];
                    e = (v & 1) ? 255 : 0; g = (v & 3) ? 255 : 0;
                  }
                  bufE[row + tx] = e; bufG[row + tx] = g;
                  if (g) { hasG = true; if (!e) glimpseOnly = true; }
                  if (e) hasE = true;
                }
              }
              if (hasE) { if (ty < minE) minE = ty; maxE = ty; }
              if (hasG) { if (ty < minG) minG = ty; maxG = ty; }
              prevCy = cy; prevRow = row; prevHasE = hasE; prevHasG = hasG;
            }
          }
        }

        // ---- 1b. Masques de communes (maîtrisées, offertes) : raster de zones lu par plages (curseur par ligne, une ligne par ligne de cellules).
        /**
         * Remplit `buf` (255 = texel dans une commune marquée) et rend la première et la dernière ligne de texels concernées (max < 0 : aucune).
         * @param {Uint8Array} buf @param {import('../core/zones.js').ZoneRaster|null} rr @param {Uint8Array|null} fl @returns {[number, number]}
         */
        const masqueZones = (buf, rr, fl) => {
          let lo = nTy, hi = -1;
          if (!rr || !fl || !(bands || (rr.nx === /** @type {any} */ (grid).nx && rr.ny === /** @type {any} */ (grid).ny))) return [lo, hi];
          const nz = fl.length;
          const rcx0 = rr.cx0 ?? 0, rcy0 = rr.cy0 ?? 0; // origine du raster dans le repère global (0 pour MZR1)
          let pCy = -2, pRow = 0, pHas = false;
          for (let ty = 0; ty < nTy; ty++) {
            const cy = rowCell[ty];
            const row = ty * nTx;
            if (cy === pCy && ty > 0) {
              buf.copyWithin(row, pRow, pRow + nTx);
              if (pHas) { if (ty < lo) lo = ty; hi = ty; }
              pRow = row; continue;
            }
            let has = false;
            const ry = cy - rcy0;
            if (cy < 0 || ry < 0 || ry >= rr.ny) buf.fill(0, row, row + nTx); else {
              const colsM = bands ? colsFor(/** @type {Int16Array} */ (rowBand)[ty]) : colCell;
              let k = rr.rowOffset[ry];
              const kEnd = rr.rowOffset[ry + 1];
              for (let tx = 0; tx < nTx; tx++) {
                const cx = colsM[tx];
                let v = 0;
                if (cx >= rcx0 && cx < rcx0 + rr.nx) { // hors du rectangle du raster : pas de zone
                  // colCell est croissant sur les colonnes valides : le curseur ne recule jamais.
                  while (k < kEnd - 1 && rr.xEnd[k] <= cx) k++;
                  const zi = rr.zone[k];
                  if (zi < nz && fl[zi]) { v = 255; has = true; }
                }
                buf[row + tx] = v;
              }
            }
            if (has) { if (ty < lo) lo = ty; hi = ty; }
            pCy = cy; pRow = row; pHas = has;
          }
          return [lo, hi];
        };
        const [minM, maxM] = masqueZones(bufM, mRaster, mFlags);
        const useM = maxM >= 0;
        let minO = nTy, maxO = -1;
        if ((oRaster && oFlags) || oZones.length) {
          if (bufO.length !== n) bufO = new Uint8Array(n);
          if (oRaster && oFlags) [minO, maxO] = masqueZones(bufO, oRaster, oFlags); else bufO.fill(0);
          for (const z of oZones) { // union avec chaque zone dessinée
            if (bufO2.length !== n) bufO2 = new Uint8Array(n);
            const [lo, hi] = masqueZones(bufO2, z, DEDANS);
            if (hi < 0) continue;
            for (let i = lo * nTx, fin = (hi + 1) * nTx; i < fin; i++) bufO[i] |= bufO2[i];
            minO = Math.min(minO, lo); maxO = Math.max(maxO, hi);
          }
        }
        const useO = maxO >= 0;
        const tm1 = performance.now();

        // ---- 1c. Masque « souvenir » (grille par bandes, uniquement si un plan est posé ET affiché) : même parcours que le masque
        // d'exploration. Aucun travail ici si l'interrupteur est éteint ou s'il n'y a aucun souvenir.
        let useS = false, minS = nTy, maxS = -1;
        const ts0 = performance.now();
        if (bands && souvPlane && souvOn && souvPlane.blocks.size > 0) {
          if (bufS.length !== n) bufS = new Uint8Array(n);
          const gb = /** @type {import('../core/grid-bands.js').BandGrid} */ (grid);
          const sB = souvPlane.blocks, shS = souvPlane.shift, mS = souvPlane.chunk - 1;
          const mipSS = L > 0 ? souvMips.find((x) => x.level === L) : null;
          prevCy = -2; prevRow = 0; let prevHas = false;
          for (let ty = 0; ty < nTy; ty++) {
            const cy = rowCell[ty];
            const row = ty * nTx;
            if (cy === prevCy && ty > 0) {
              bufS.copyWithin(row, prevRow, prevRow + nTx);
              if (prevHas) { if (ty < minS) minS = ty; maxS = ty; }
              prevRow = row; continue;
            }
            let has = false;
            if (cy < 0 || (L > 0 && !mipSS)) bufS.fill(0, row, row + nTx); else {
              const band = /** @type {Int16Array} */ (rowBand)[ty];
              const cols = colsFor(band);
              if (L === 0) {
                const local = cy - band * gb.rowStride;
                const rowKey = band * KEY_BAND + (local >> shS) * KEY_ROW, rowBit = (local & mS) << shS;
                let lastBx = -1, blk;
                for (let tx = 0; tx < nTx; tx++) {
                  const cx = cols[tx];
                  let v = 0;
                  if (cx >= 0) {
                    const bx = cx >> shS;
                    if (bx !== lastBx) { lastBx = bx; blk = sB.get(rowKey + bx); }
                    if (blk) { const bit = rowBit + (cx & mS); if (blk[bit >> 3] & (1 << (bit & 7))) { v = 255; has = true; } }
                  }
                  bufS[row + tx] = v;
                }
              } else {
                const my = cy >> L, rowTile = (my >> TILE_SHIFT) * TILE_KEY_ROW, ly = (my & (TILE - 1)) * TILE;
                let lastT = -1, tile;
                for (let tx = 0; tx < nTx; tx++) {
                  const cx = cols[tx];
                  let v = 0;
                  if (cx >= 0) {
                    const mx = cx >> L, t6 = mx >> TILE_SHIFT;
                    if (t6 !== lastT) { lastT = t6; tile = /** @type {SparseMip} */ (mipSS).tiles.get(rowTile + t6); }
                    if (tile && (tile[ly + (mx & (TILE - 1))] & 1)) { v = 255; has = true; }
                  }
                  bufS[row + tx] = v;
                }
              }
            }
            if (has) { if (ty < minS) minS = ty; maxS = ty; }
            prevCy = cy; prevRow = row; prevHas = has;
          }
          useS = maxS >= 0;
        }
        const ts1 = performance.now();

        // ---- 1d. Masque « halo » (grille par bandes, uniquement si un plan halo est posé et non vide) : même parcours que le masque souvenir.
        // Aucun travail ici sans plan halo (interrupteur éteint, niveau sans palier) : rendu strictement identique à avant.
        let useH = false, minH = nTy, maxH = -1;
        const th0 = performance.now();
        if (bands && haloPlane && haloPlane.blocks.size > 0) {
          if (bufH.length !== n) bufH = new Uint8Array(n);
          const gb = /** @type {import('../core/grid-bands.js').BandGrid} */ (grid);
          const hB = haloPlane.blocks, shH = haloPlane.shift, mH = haloPlane.chunk - 1;
          const mipH = L > 0 ? haloMips.find((x) => x.level === L) : null;
          prevCy = -2; prevRow = 0; let prevHas = false;
          for (let ty = 0; ty < nTy; ty++) {
            const cy = rowCell[ty];
            const row = ty * nTx;
            if (cy === prevCy && ty > 0) {
              bufH.copyWithin(row, prevRow, prevRow + nTx);
              if (prevHas) { if (ty < minH) minH = ty; maxH = ty; }
              prevRow = row; continue;
            }
            let has = false;
            if (cy < 0 || (L > 0 && !mipH)) bufH.fill(0, row, row + nTx); else {
              const band = /** @type {Int16Array} */ (rowBand)[ty];
              const cols = colsFor(band);
              if (L === 0) {
                const local = cy - band * gb.rowStride;
                const rowKey = band * KEY_BAND + (local >> shH) * KEY_ROW, rowBit = (local & mH) << shH;
                let lastBx = -1, blk;
                for (let tx = 0; tx < nTx; tx++) {
                  const cx = cols[tx];
                  let v = 0;
                  if (cx >= 0) {
                    const bx = cx >> shH;
                    if (bx !== lastBx) { lastBx = bx; blk = hB.get(rowKey + bx); }
                    if (blk) { const bit = rowBit + (cx & mH); if (blk[bit >> 3] & (1 << (bit & 7))) { v = 255; has = true; } }
                  }
                  bufH[row + tx] = v;
                }
              } else {
                const my = cy >> L, rowTile = (my >> TILE_SHIFT) * TILE_KEY_ROW, ly = (my & (TILE - 1)) * TILE;
                let lastT = -1, tile;
                for (let tx = 0; tx < nTx; tx++) {
                  const cx = cols[tx];
                  let v = 0;
                  if (cx >= 0) {
                    const mx = cx >> L, t6 = mx >> TILE_SHIFT;
                    if (t6 !== lastT) { lastT = t6; tile = /** @type {SparseMip} */ (mipH).tiles.get(rowTile + t6); }
                    if (tile && (tile[ly + (mx & (TILE - 1))] & 1)) { v = 255; has = true; }
                  }
                  bufH[row + tx] = v;
                }
              }
            }
            if (has) { if (ty < minH) minH = ty; maxH = ty; }
            prevCy = cy; prevRow = row; prevHas = has;
          }
          useH = maxH >= 0;
        }
        const th1 = performance.now();

        // ---- 2. Flou (bords organiques). Rayon = fraction de cellule (en texels), au moins 1.
        const rBlur = Math.max(1, Math.round((BLUR_FRAC * unit) / ts));
        const blurRows = (/** @type {Uint8Array} */ a, /** @type {number} */ lo, /** @type {number} */ hi, /** @type {number} */ r, /** @type {number} */ passes) => {
          if (hi < 0) return;
          const y0 = Math.max(0, lo - 2 * r * passes), y1 = Math.min(nTy - 1, hi + 2 * r * passes);
          for (let p = 0; p < passes; p++) boxBlur(a, bufT, bufAcc, nTx, r, y0, y1);
        };
        const passes = unit / ts >= TWO_PASS_MIN_TEXELS_PER_CELL ? BLUR_PASSES : 1;
        blurRows(bufE, minE, maxE, rBlur, passes);
        if (glimpseOnly) blurRows(bufG, minG, maxG, rBlur, passes); // sinon G == E : on réutilise E (même contenu, déjà flouté)
        // Frontière de zone : flou plus large que celui des traces (élargit vers l'extérieur sous le liseré doré).
        const rM = Math.max(rBlur, Math.ceil(MASTERED_MARGIN_PX / ts));
        if (useM) blurRows(bufM, minM, maxM, rM, 1); // une seule passe : la frontière n'a pas besoin d'être aussi arrondie
        // Communes offertes : même frontière que les villes maîtrisées.
        if (useO) blurRows(bufO, minO, maxO, rM, 1);
        // Souvenir : même rayon de flou que les traces (bord adouci), appliqué à son propre masque.
        if (useS) blurRows(bufS, minS, maxS, rBlur, passes);
        // Halo : même rayon de flou que les traces.
        if (useH) blurRows(bufH, minH, maxH, rBlur, passes);
        const tb1 = performance.now();

        // ---- 3. Composition : alpha et couleur de chaque texel d'après les masques flous (seuillage doux).
        const fE = bufE, fG = glimpseOnly ? bufG : bufE;
        const anyContent = maxG >= 0 || maxE >= 0;
        const k = 1 - maskedRatio; // part d'atténuation maximale dans une zone maîtrisée
        if (!anyContent && !useM) {
          px.fill(COL_UNKNOWN);
        } else {
          for (let i = 0; i < n; i++) {
            const g = fG[i];
            // Part de « maîtrisé » du texel (0 si pas de zone maîtrisée dans la vue).
            const s = useM ? 1 - SOFT[bufM[i]] * k : 1;
            if (g <= SOFT_ZERO) { // hors de toute forme : voile « inconnu » (atténué si zone maîtrisée)
              px[i] = s === 1 ? COL_UNKNOWN : (((A_U * s + 0.5) << 24) | RGB_U) >>> 0;
              continue;
            }
            const tG = SOFT[g], tE = SOFT[fE[i]];
            if (tE >= 0.999) { px[i] = COL_CLEAR; continue; }
            const aU = (1 - tG) * A_U, aG = (tG - tE) * A_G; // poids prémultipliés de l'inconnu et de l'aperçu
            const aT = aU + aG;
            const A = aT * s;
            if (A < 0.5) { px[i] = COL_CLEAR; continue; }
            const r = (aU * cUr + aG * cGr) / aT, gg = (aU * cUg + aG * cGg) / aT, b = (aU * cUb + aG * cGb) / aT;
            px[i] = (((A + 0.5) << 24) | (((b + 0.5) | 0) << 16) | (((gg + 0.5) | 0) << 8) | ((r + 0.5) | 0)) >>> 0;
          }
        }
        // ---- 3a. Halo (texture dédiée) : priorité exploré > halo > aperçu > souvenir > inconnu. La part du texel couverte par le halo
        // (min(halo flou, 1 − exploré flou)) est retirée du voile principal (aperçu et inconnu) et remplacée par un brouillard léger
        // d'opacité `haloAlpha`, dessiné APRÈS les hachures (jamais de hachures sous le halo).
        const tsh0 = performance.now();
        /** @type {Uint32Array|null} */
        let pxH = null;
        if (useH) {
          if (!texH) { texH = document.createElement('canvas'); tctxH = texH.getContext('2d'); }
          if (tctxH && texH) {
            if (texH.width !== nTx || texH.height !== nTy) { texH.width = nTx; texH.height = nTy; imgH = null; }
            if (!imgH || imgH.width !== nTx || imgH.height !== nTy) imgH = tctxH.createImageData(nTx, nTy);
            pxH = new Uint32Array(imgH.data.buffer);
            pxH.fill(0);
            for (let ty = minH; ty <= maxH; ty++) {
              for (let i = ty * nTx, e = i + nTx; i < e; i++) {
                const hv = bufH[i];
                if (hv <= SOFT_ZERO) continue;
                const te = SOFT[fE[i]];
                const room = 1 - te; // part du texel pas encore « exploré »
                if (room <= 0.004) continue;
                const wh = Math.min(SOFT[hv], room);
                if (wh <= 0.004) continue;
                const cur = px[i] >>> 24;
                if (cur > 0) { // retire du voile principal la part occupée par le halo
                  const na = cur * (1 - wh / room);
                  px[i] = na <= 0.5 ? 0 : ((((na + 0.5) | 0) << 24) | (px[i] & 0xFFFFFF)) >>> 0;
                }
                const aa = wh * A_H;
                if (aa >= 0.5) pxH[i] = ((((aa + 0.5) | 0) << 24) | RGB_H) >>> 0;
              }
            }
          } else useH = false;
        }
        const tsh1 = performance.now();
        // ---- 3b. Lavis souvenir (2e texture) : priorité exploré > aperçu > souvenir > inconnu. Le souvenir ne prend la place que de
        // la part « inconnue » du texel ; la part correspondante est retirée du voile principal (pas de hachures sous le lavis).
        const tsc0 = performance.now();
        /** @type {Uint32Array|null} */
        let pxS = null;
        if (useS) {
          if (!texS) { texS = document.createElement('canvas'); tctxS = texS.getContext('2d'); }
          if (tctxS && texS) {
            if (texS.width !== nTx || texS.height !== nTy) { texS.width = nTx; texS.height = nTy; imgS = null; }
            if (!imgS || imgS.width !== nTx || imgS.height !== nTy) imgS = tctxS.createImageData(nTx, nTy);
            pxS = new Uint32Array(imgS.data.buffer);
            pxS.fill(0);
            for (let ty = minS; ty <= maxS; ty++) {
              for (let i = ty * nTx, e = i + nTx; i < e; i++) {
                const sv = bufS[i];
                if (sv <= SOFT_ZERO) continue;
                const gv = fG[i];
                let free = gv <= SOFT_ZERO ? 1 : 1 - SOFT[gv]; // part ni explorée ni en aperçu
                if (useH && bufH[i] > SOFT_ZERO) free = Math.max(0, free - Math.min(SOFT[bufH[i]], 1 - SOFT[fE[i]])); // le halo passe avant le souvenir
                if (free <= 0.004) continue;
                const w = SOFT[sv] * free;
                const s = useM ? 1 - SOFT[bufM[i]] * k : 1;
                const cur = px[i] >>> 24;
                if (cur > 0) { // retire du voile principal la part d'« inconnu » remplacée par le lavis
                  const na = cur - w * A_U * s;
                  px[i] = na <= 0.5 ? 0 : ((((na + 0.5) | 0) << 24) | (px[i] & 0xFFFFFF)) >>> 0;
                }
                const aa = w * A_S * s;
                if (aa >= 0.5) pxS[i] = ((((aa + 0.5) | 0) << 24) | RGB_S) >>> 0;
              }
            }
          } else useS = false;
        }
        // ---- 3c. Communes offertes : tout ce qui voile (voile, halo, lavis) y est effacé, en douceur à la frontière.
        if (useO) {
          const lever = (/** @type {Uint32Array} */ t, /** @type {number} */ i, /** @type {number} */ f) => {
            const a = (t[i] >>> 24) * f;
            t[i] = a < 0.5 ? 0 : ((((a + 0.5) | 0) << 24) | (t[i] & 0xFFFFFF)) >>> 0;
          };
          for (let ty = 0; ty < nTy; ty++) { // le flou déborde des lignes du masque : toutes les lignes sont lues
            for (let i = ty * nTx, e = i + nTx; i < e; i++) {
              const v = bufO[i];
              if (v <= SOFT_ZERO) continue;
              const f = 1 - SOFT[v];
              lever(px, i, f);
              if (pxH) lever(pxH, i, f);
              if (pxS) lever(pxS, i, f);
            }
          }
        }
        const tc1 = performance.now();
        tctx.putImageData(img, 0, 0);
        ctx.clearRect(0, 0, W, H);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(tex, 0, 0, nTx, nTy, 0, 0, nTx * ts, nTy * ts);
        if (hatchPattern) {
          // Hachures uniquement sur les pixels déjà voilés (source-atop), ancrées à la carte (décalage du motif au pan).
          try {
            const o = map.project(bands ? HATCH_ANCHOR_BANDS : [/** @type {any} */ (grid).lon0, /** @type {any} */ (grid).lat0]);
            const mod = (/** @type {number} */ v) => ((v % HATCH_N) + HATCH_N) % HATCH_N;
            if (typeof hatchPattern.setTransform === 'function') hatchPattern.setTransform(new DOMMatrix([1, 0, 0, 1, mod(o.x), mod(o.y)]));
            ctx.save();
            ctx.globalCompositeOperation = 'source-atop';
            ctx.fillStyle = hatchPattern;
            ctx.fillRect(0, 0, W, H);
            ctx.restore();
          } catch (e) { warnOnce('hachures (dessin)', e); }
        }
        if (useH && pxH && tctxH && texH && imgH) {
          // Brouillard léger du halo APRÈS les hachures : jamais de hachures sous le halo.
          try { tctxH.putImageData(imgH, 0, 0); ctx.drawImage(texH, 0, 0, nTx, nTy, 0, 0, nTx * ts, nTy * ts); } catch (e) { warnOnce('halo (dessin)', e); }
        }
        if (useS && pxS && tctxS && texS && imgS) {
          // Lavis sépia APRÈS les hachures : jamais de hachures sous un souvenir.
          try { tctxS.putImageData(imgS, 0, 0); ctx.drawImage(texS, 0, 0, nTx, nTy, 0, 0, nTx * ts, nTy * ts); } catch (e) { warnOnce('lavis souvenir (dessin)', e); }
        }
        if (painter) {
          try { ctx.save(); painter(ctx, W, H); ctx.restore(); } catch (e) { warnOnce('peintre externe', e); }
        }

        lastSig = sig; dirty = false;
        level = L; tsUsed = ts; texels = n; draws++;
        maskMs = tm1 - tm0; blurMs = tb1 - tm1; composeMs = tc1 - tb1; blurR = rBlur; usedMastered = useM;
        usedHalo = useH; haloMs = useH ? (th1 - th0) + (tsh1 - tsh0) : 0; // coût propre du halo (masque + composition ; le flou est compté dans blurMs)
        usedSouv = useS; souvMs = useS ? (ts1 - ts0) + (tc1 - tsc0) : 0; // coût propre du lavis (masque + composition ; le flou est compté dans blurMs)
        lastMs = performance.now() - t0;
        drawMs = drawMs === 0 ? lastMs : drawMs * 0.9 + lastMs * 0.1; // moyenne glissante
      } catch (e) {
        warnOnce('dessin', e);
      }
    }

    const onRender = () => draw(false);
    map.on('render', onRender);
    map.on('resize', onRender);
    rebuild();
    map.triggerRepaint();

    /** @type {FogApi} */
    const api = {
      invalidate() { rebuild(); dirty = true; try { map.triggerRepaint(); } catch (e) { warnOnce('repaint', e); } draw(true); },
      setPlanes(p) { planes = p; api.invalidate(); },
      setOverlay(p) { overlay = p; rebuildOverlay(); dirty = true; try { map.triggerRepaint(); } catch (e) { warnOnce('repaint', e); } draw(true); },
      invalidateOverlay() { rebuildOverlay(); dirty = true; try { map.triggerRepaint(); } catch (e) { warnOnce('repaint', e); } draw(true); },
      setVisible(v) { visible = !!v; dirty = true; draw(true); },
      setPainter(fn) { painter = typeof fn === 'function' ? fn : null; dirty = true; draw(true); },
      setMastered(raster, flags) {
        try {
          let any = false;
          if (raster && flags) for (let i = 0; i < flags.length; i++) if (flags[i]) { any = true; break; }
          mRaster = any ? raster : null; mFlags = any && flags ? flags : null;
          dirty = true; draw(true);
        } catch (e) { warnOnce('zones maîtrisées', e); }
      },
      setOffertes(raster, flags, zones) {
        try {
          let any = false;
          if (raster && flags) for (let i = 0; i < flags.length; i++) if (flags[i]) { any = true; break; }
          oRaster = any ? raster : null; oFlags = any && flags ? flags : null;
          oZones = Array.isArray(zones) ? zones : [];
          dirty = true; try { map.triggerRepaint(); } catch (e) { warnOnce('repaint', e); } draw(true);
        } catch (e) { warnOnce('voile offert', e); }
      },
      fondu(appliquer, ms) {
        /** @type {any} */ let voile = null;
        /** @type {any} */ let anim = null;
        /** @type {ReturnType<typeof setTimeout>|null} */ let secours = null;
        let fini = false;
        /** @type {()=>void} */ let resoudre = () => {};
        const fin = /** @type {Promise<void>} */ (new Promise((res) => { resoudre = () => res(); }));
        const terminer = () => {
          if (fini) return;
          fini = true;
          try { if (secours) clearTimeout(secours); anim?.cancel(); voile?.remove(); map.off('movestart', terminer); } catch (e) { warnOnce('fin du fondu', e); }
          resoudre();
        };
        try {
          if (ms > 0 && visible) {
            voile = document.createElement('canvas');
            voile.className = 'fog-canvas';
            voile.setAttribute('aria-hidden', 'true');
            voile.width = canvas.width; voile.height = canvas.height;
            voile.getContext('2d').drawImage(canvas, 0, 0);
            container.insertBefore(voile, canvas.nextSibling); // juste au-dessus du voile, sous l'encre et les lieux
          }
        } catch (e) { warnOnce('image du fondu', e); voile?.remove(); voile = null; }
        try { appliquer(); } catch (e) { console.error('fog-layer | changement du voile impossible pendant le fondu', e); }
        try {
          if (!voile || typeof voile.animate !== 'function') terminer();
          else {
            anim = voile.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing: 'ease-in-out', fill: 'forwards' });
            anim.onfinish = terminer;
            map.on('movestart', terminer); // l'image ne suit pas la carte
            secours = setTimeout(terminer, ms + 500);
          }
        } catch (e) { warnOnce('fondu', e); terminer(); }
        return { fin, terminer };
      },
      setMasteredOpacity(a) { setMaskedAlpha(a); dirty = true; draw(true); },
      setSouvenirPlane(p) {
        try {
          if (p && !isBandGrid(grid)) { souvPlane = null; souvMips = []; return false; }
          souvPlane = p || null; rebuildSouv(); dirty = true; try { map.triggerRepaint(); } catch (e) { warnOnce('repaint', e); } draw(true);
          return true;
        } catch (e) { warnOnce('plan souvenir', e); return false; }
      },
      setSouvenirsVisible(v) { souvOn = !!v; dirty = true; draw(true); },
      setHaloPlane(p) {
        try {
          if (p && !isBandGrid(grid)) { haloPlane = null; haloMips = []; return false; }
          haloPlane = p || null; rebuildHalo(); dirty = true; try { map.triggerRepaint(); } catch (e) { warnOnce('repaint', e); } draw(true);
          return true;
        } catch (e) { warnOnce('plan halo', e); return false; }
      },
      redraw() { dirty = true; draw(true); },
      stats() { return { drawMs, lastMs, level, ts: tsUsed, texels, draws, mipBuildMs, maskMs, blurMs, composeMs, blurR, mastered: usedMastered, souvMs, souvenirs: usedSouv, haloMs, halo: usedHalo }; },
      destroy() { try { map.off('render', onRender); map.off('resize', onRender); canvas.remove(); } catch (e) { warnOnce('destroy', e); } },
    };
    return { ok: true, error: null, data: api };
  } catch (e) {
    console.error('fog-layer | création impossible', e);
    return bad('createFogLayer: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @param {number} v */
function clamp01(v) { return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0; }

/** @param {string} error */
function bad(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
