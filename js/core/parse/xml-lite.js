// @ts-check
/**
 * parse/xml-lite.js — mini scanner XML en flux, SANS DOM (indisponible en Worker/Node), partagé par gpx, tcx, apple-health.
 * (Module ajouté au plan : les trois parseurs XML en ont besoin ; évite de dupliquer la logique.)
 *
 * Ce n'est pas un parseur XML complet : il émet des événements ouverture / fermeture / texte, de façon tolérante.
 *  - Gère commentaires, CDATA, instructions <?...?>, DOCTYPE (y compris sous-ensemble interne [...], utilisé par l'export
 *    Apple Santé), valeurs d'attributs contenant '>' (recherche de la fin de balise consciente des guillemets).
 *  - Les préfixes d'espace de noms sont supprimés des noms d'éléments (`gpxtpx:hr` -> `hr`).
 *  - Flux : `feed(chunk)` peut être appelé avec des morceaux arbitraires (une balise coupée est conservée en attente,
 *    mémoire bornée par `maxTagBytes`). Le texte peut être émis en plusieurs morceaux : l'appelant les concatène.
 *  - Les attributs ne sont PAS analysés par le scanner (coût) : on fournit la chaîne brute, et `parseAttrs` à la demande.
 *
 * Contrat : feed/end ne lèvent jamais ; elles renvoient {ok:false,error} si la balise en attente dépasse maxTagBytes
 * ou si un handler lève (exception capturée et renvoyée, le scan s'arrête).
 */

/**
 * @typedef {Object} XmlHandlers
 * @property {(name:string, rawAttrs:string, selfClosing:boolean)=>void} [open]
 * @property {(name:string)=>void} [close]
 * @property {(text:string)=>void} [text]
 */

/** Décode les entités XML usuelles (&amp; &lt; &gt; &quot; &apos; &#N; &#xH;). */
export function decodeEntities(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, g) => {
    switch (g) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const cp = g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      }
    }
  });
}

/**
 * Analyse une chaîne d'attributs brute en dictionnaire (valeurs décodées). Préfixes de noms supprimés.
 * @param {string} raw
 * @returns {Record<string,string>}
 */
export function parseAttrs(raw) {
  /** @type {Record<string,string>} */
  const out = {};
  const re = /([^\s=\/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const k = stripPrefix(m[1]);
    out[k] = decodeEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return out;
}

/** @param {string} n */
function stripPrefix(n) { const i = n.indexOf(':'); return i < 0 ? n : n.slice(i + 1); }

/**
 * Convertit un horodatage ISO 8601 en secondes Unix (fractions conservées). Sans fuseau => UTC. null si invalide.
 * @param {string|null|undefined} s
 * @returns {number|null}
 */
export function parseIsoTime(s) {
  if (!s) return null;
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?\s*$/.exec(s);
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (!Number.isFinite(ms)) return null;
  let off = 0;
  if (m[8] && m[8] !== 'Z') {
    const sign = m[8][0] === '-' ? -1 : 1;
    const hh = +m[8].slice(1, 3);
    const mm = m[8].length > 3 ? +m[8].slice(-2) : 0;
    off = sign * (hh * 3600 + mm * 60);
  }
  const frac = m[7] ? Number('0.' + m[7]) : 0;
  return ms / 1000 - off + frac;
}

/** Scanner XML en flux. */
export class XmlScanner {
  /**
   * @param {XmlHandlers} handlers
   * @param {{maxTagBytes?:number}} [opts] taille max d'une balise/commentaire en attente (défaut 1 Mio)
   */
  constructor(handlers, opts = {}) {
    this.h = handlers;
    this.maxTag = opts.maxTagBytes ?? 1 << 20;
    this.buf = '';
    this.dead = false;
    /** Profondeur d'éléments ouverts (hors auto-fermants) : > 0 en fin de flux => document tronqué. */
    this.depth = 0;
  }

  /**
   * Fournit un morceau de texte.
   * @param {string} chunk
   * @returns {{ok:true,error:null,data:null}|{ok:false,error:string,data:null}}
   */
  feed(chunk) {
    if (this.dead) return { ok: false, error: 'xml: scanner arrêté', data: null };
    try {
      this.buf += chunk;
      this._scan(false);
      if (this.buf.length > this.maxTag) {
        this.dead = true;
        return { ok: false, error: 'xml: balise ou commentaire trop long (fichier corrompu ?)', data: null };
      }
      return { ok: true, error: null, data: null };
    } catch (e) {
      this.dead = true;
      return { ok: false, error: 'xml: ' + (e instanceof Error ? e.message : String(e)), data: null };
    }
  }

  /**
   * Fin du flux : émet le texte restant ; une balise incomplète en attente est ignorée. `truncated` est vrai si une balise
   * est coupée OU si des éléments restent ouverts (fichier coupé entre deux balises ou dans un texte).
   * @returns {{ok:true,error:null,data:{truncated:boolean}}|{ok:false,error:string,data:null}}
   */
  end() {
    if (this.dead) return { ok: false, error: 'xml: scanner arrêté', data: null };
    try {
      const truncated = this.buf.indexOf('<') >= 0 || this.depth > 0;
      this._scan(true);
      this.buf = '';
      return { ok: true, error: null, data: { truncated } };
    } catch (e) {
      this.dead = true;
      return { ok: false, error: 'xml: ' + (e instanceof Error ? e.message : String(e)), data: null };
    }
  }

  /** @param {boolean} final */
  _scan(final) {
    const s = this.buf;
    const h = this.h;
    let pos = 0;
    const n = s.length;
    while (pos < n) {
      const lt = s.indexOf('<', pos);
      if (lt < 0) {
        if (h.text && pos < n) h.text(s.slice(pos));
        pos = n;
        break;
      }
      if (lt > pos && h.text) h.text(s.slice(pos, lt));
      pos = lt;
      let end = -1; // index juste après la construction
      if (s.startsWith('<!--', lt)) {
        const e = s.indexOf('-->', lt + 4);
        if (e < 0) break;
        end = e + 3;
      } else if (s.startsWith('<![CDATA[', lt)) {
        const e = s.indexOf(']]>', lt + 9);
        if (e < 0) break;
        if (h.text) h.text(s.slice(lt + 9, e));
        end = e + 3;
      } else if (s[lt + 1] === '?') {
        const e = s.indexOf('?>', lt + 2);
        if (e < 0) break;
        end = e + 2;
      } else if (s[lt + 1] === '!') {
        // DOCTYPE : avec sous-ensemble interne [ ... ] on cherche "]" puis ">".
        const gt = s.indexOf('>', lt + 2);
        const br = s.indexOf('[', lt + 2);
        if (br >= 0 && (gt < 0 || br < gt)) {
          const cb = s.indexOf(']', br);
          if (cb < 0) break;
          const g2 = s.indexOf('>', cb);
          if (g2 < 0) break;
          end = g2 + 1;
        } else {
          if (gt < 0) break;
          end = gt + 1;
        }
      } else {
        const gt = findTagEnd(s, lt + 1);
        if (gt < 0) break;
        end = gt + 1;
        const inner = s.slice(lt + 1, gt);
        if (inner[0] === '/') {
          if (this.depth > 0) this.depth--;
          if (h.close) h.close(stripPrefix(inner.slice(1).trim()));
        } else {
          const selfClosing = inner.endsWith('/');
          const body = selfClosing ? inner.slice(0, -1) : inner;
          const m = /^([^\s\/]+)/.exec(body);
          if (m) {
            const name = stripPrefix(m[1]);
            if (!selfClosing) this.depth++;
            if (h.open) h.open(name, body.slice(m[1].length), selfClosing);
            if (selfClosing && h.close) h.close(name);
          }
        }
      }
      pos = end;
    }
    // Reste non consommé (construction incomplète) conservé pour le prochain feed.
    this.buf = pos >= n ? '' : s.slice(pos);
    void final; // en fin de flux, l'appelant (end) décide quoi faire du reste
  }
}

/**
 * Index du '>' qui termine la balise commençant avant `from`, en ignorant les '>' entre guillemets. -1 si absent.
 * @param {string} s
 * @param {number} from
 */
function findTagEnd(s, from) {
  let q = '';
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c; else if (c === '>') return i;
  }
  return -1;
}
