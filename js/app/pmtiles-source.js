// @ts-check
/**
 * pmtiles-source.js — lecture d'archives PMTiles HORS requêtes Range (ARCHITECTURE §7).
 *
 * Le client PMTiles lit normalement ses octets par requêtes HTTP Range. Ici chaque fichier est récupéré EN ENTIER
 * (réponse 200 de l'origine) puis servi à la bibliothèque par `Blob.slice()` : aucune requête Range ne part, et le
 * contenu est lisible hors ligne dès que le fichier est en cache (étape 27).
 *
 * Contrat : les fonctions publiques ne lèvent jamais ; {ok, error, data}.
 */
import { PMTiles, Protocol } from '../../vendor/pmtiles/pmtiles.js';
import { loadFile } from './origin-files.js';

/**
 * Source PMTiles adossée à un Blob déjà chargé (interface `Source` de la bibliothèque pmtiles).
 */
export class BlobSource {
  /**
   * @param {string} key identifiant (utilisé dans l'URL « pmtiles://<key>/{z}/{x}/{y} »)
   * @param {Blob} blob
   */
  constructor(key, blob) { this.key = key; this.blob = blob; }

  /** @returns {string} */
  getKey() { return this.key; }

  /**
   * Lit [offset, offset+length) dans le Blob.
   * @param {number} offset @param {number} length
   * @returns {Promise<{data:ArrayBuffer}>}
   */
  async getBytes(offset, length) {
    const data = await this.blob.slice(offset, offset + length).arrayBuffer();
    return { data };
  }
}

/**
 * Charge des archives PMTiles en entier et les enregistre auprès de MapLibre sous le protocole « pmtiles:// ».
 * Une archive qui échoue n'empêche pas les autres (résultat par archive).
 * @param {any} maplibregl module maplibre-gl
 * @param {{key:string, path:string, label:string, read?:()=>Promise<{ok:boolean,error:string|null,data:any}>}[]} entries `read` (facultatif) fournit le Blob
 *   lui-même (morceau régional lu depuis le stockage des morceaux, éventuellement recollé depuis ses parties) au lieu de `loadFile(path)`.
 * @param {(key:string, loaded:number, total:number)=>void} [onProgress]
 * @returns {Promise<{ok:true,error:null,data:{loaded:string[], failed:{key:string,error:string}[]}}|{ok:false,error:string,data:null}>}
 */
export async function registerPmtiles(maplibregl, entries, onProgress) {
  try {
    const protocol = new Protocol();
    const loaded = [];
    const failed = [];
    await Promise.all(entries.map(async (e) => {
      try {
        const r = e.read ? await e.read() : await loadFile(e.path, { asBlob: true, onProgress: (l, t) => { if (onProgress) onProgress(e.key, l, t); } });
        if (!r.ok) { failed.push({ key: e.key, error: r.error }); console.error('pmtiles-source | chargement échoué | key=%s error=%s', e.key, r.error); return; }
        const p = new PMTiles(new BlobSource(e.key, /** @type {Blob} */ (r.data)));
        await p.getHeader(); // valide l'archive tout de suite (échec franc si fichier corrompu)
        protocol.add(p);
        loaded.push(e.key);
      } catch (err) {
        failed.push({ key: e.key, error: err instanceof Error ? err.message : String(err) });
        console.error('pmtiles-source | archive invalide | key=%s', e.key, err);
      }
    }));
    maplibregl.addProtocol('pmtiles', protocol.tile);
    return { ok: true, error: null, data: { loaded, failed } };
  } catch (e) {
    console.error('pmtiles-source | enregistrement impossible', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e), data: null };
  }
}
