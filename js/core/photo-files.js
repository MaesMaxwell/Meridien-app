// @ts-check
/**
 * photo-files.js — reconnaissance des fichiers photo dans une sélection (import des souvenirs). Cœur pur : aucun DOM, aucune
 * lecture de fichier (seuls le type et le nom sont regardés).
 */

/** Extensions d'image acceptées quand le navigateur ne renseigne pas le type MIME (fréquent pour HEIC). */
const IMAGE_EXT = /\.(jpe?g|heic|heif|png|webp|avif|tiff?|gif|dng|jfif)$/i;

/** Drapeau anti-bruit : un seul log (appelé pour chaque fichier). */
let imageTestLogged = false;

/**
 * Un fichier choisi est-il une photo à examiner ? (type MIME image/* ou extension d'image connue ; le reste est « ignoré »).
 * @param {{name?:string, type?:string}} f
 * @returns {boolean}
 */
export function isPhotoFile(f) {
  try {
    if (!f) return false;
    if (typeof f.type === 'string' && f.type.startsWith('image/')) return true;
    return typeof f.name === 'string' && IMAGE_EXT.test(f.name);
  } catch (e) {
    if (!imageTestLogged) { imageTestLogged = true; console.error('photo-files | test du type de fichier en échec | ' + (e instanceof Error ? e.message : String(e))); }
    return false;
  }
}

/**
 * Sépare la sélection en photos à examiner et fichiers ignorés (autres types, ex. vidéos d'une Live Photo ou fichiers .xmp).
 * @param {ArrayLike<any>} list FileList ou tableau
 * @returns {{files:any[], ignored:number}}
 */
export function splitPhotos(list) {
  /** @type {any[]} */ const files = [];
  let ignored = 0;
  const arr = Array.from(list || []);
  for (const f of arr) { if (isPhotoFile(f)) files.push(f); else ignored++; }
  return { files, ignored };
}
