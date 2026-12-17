// @ts-check
/**
 * parse/strava-csv.js — lecture de activities.csv (export Strava), sans réseau ni DOM.
 *
 * Parseur CSV conforme RFC 4180 : champs entre guillemets, virgules, retours à la ligne et guillemets doublés ("") dans
 * les champs ; fins de ligne CRLF/LF ; BOM UTF-8 ignoré ; séparateur ',' (détection de ';' si l'en-tête n'a aucune virgule).
 *
 * En-tête : l'export contient des NOMS DE COLONNES DUPLIQUÉS (Distance, Temps écoulé, Effort relatif, Déplacement-transport,
 * Fréquence cardiaque max. apparaissent deux fois). Les colonnes sont donc repérées par INDEX ; en cas de doublon on prend
 * la PREMIÈRE occurrence. Les noms sont normalisés (minuscules, sans accents, espaces/ponctuation réduits) et comparés à des
 * alias français et anglais :
 *   id       : "ID de l'activité" | "Activity ID"
 *   date     : "Date de l'activité" | "Activity Date"
 *   type     : "Type d'activité" | "Activity Type"
 *   fileName : "Nom du fichier" | "Filename"            (chemin relatif de la trace dans l'archive)
 *   commute  : "Déplacement-transport" | "Commute"
 * Colonnes obligatoires : id et fileName. Si elles manquent => {ok:false} avec la liste des en-têtes trouvés (jamais de données).
 *
 * Sortie `data` :
 *   activities : [{id, dateRaw, startTime|null, type|null, mode, foot, fileName|null, commute|null}]
 *       startTime : secondes Unix (le CSV Strava est en UTC, sans fuseau) ou null si format de date non reconnu ;
 *       mode/foot : voir activity-types.classifyActivityType ;
 *   byFileName : Map<clé, activité> avec clé = lookupKey(fileName) ; pour retrouver une entrée d'archive : `findByFileName`.
 *   malformedRows : lignes dont le nombre de cellules est inférieur à celui de l'en-tête (cellules manquantes lues vides).
 */

import { classifyActivityType } from './activity-types.js';

/**
 * @typedef {{id:string, dateRaw:string|null, startTime:number|null, type:string|null, mode:'humain'|'vehicule'|'inconnu', foot:boolean, fileName:string|null, commute:boolean|null}} Activity
 */

const ALIASES = {
  id: ["id de l'activite", 'activity id'],
  date: ["date de l'activite", 'activity date'],
  type: ["type d'activite", 'activity type'],
  fileName: ['nom du fichier', 'filename', 'file name'],
  commute: ['deplacement-transport', 'deplacement transport', 'commute'],
};

/**
 * Parse du CSV en lignes de cellules.
 * @param {string} text
 * @param {string} [delimiter=',']
 * @returns {string[][]}
 */
export function parseCsv(text, delimiter = ',') {
  /** @type {string[][]} */
  const rows = [];
  let row = [];
  let field = '';
  let inQ = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  const d = delimiter;
  let rowHasContent = false;
  while (i < n) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === '') { inQ = true; rowHasContent = true; i++; continue; }
    if (c === d) { row.push(field); field = ''; rowHasContent = true; i++; continue; }
    if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      i++;
      if (rowHasContent || field !== '' || row.length) { row.push(field); rows.push(row); }
      row = []; field = ''; rowHasContent = false;
      continue;
    }
    field += c; rowHasContent = true; i++;
  }
  if (rowHasContent || field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** @param {string} s */
function normHeader(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’`´]/g, "'").replace(/\s+/g, ' ').trim();
}

const MONTHS = {
  jan: 0, janv: 0, january: 0, janvier: 0, feb: 1, fev: 1, fevr: 1, february: 1, fevrier: 1, mar: 2, mars: 2, march: 2,
  apr: 3, avr: 3, avril: 3, april: 3, may: 4, mai: 4, jun: 5, juin: 5, june: 5, jul: 6, juil: 6, juillet: 6, july: 6,
  aug: 7, aout: 7, august: 7, sep: 8, sept: 8, september: 8, septembre: 8, oct: 9, october: 9, octobre: 9,
  nov: 10, november: 10, novembre: 10, dec: 11, december: 11, decembre: 11,
};

/**
 * Date Strava (« 12 mars 2023, 08:30:15 », « Mar 12, 2023, 8:30:15 AM », ou ISO) -> secondes Unix UTC, ou null.
 * @param {string|null} s
 * @returns {number|null}
 */
export function parseStravaDate(s) {
  if (!s) return null;
  const t = normHeader(s);
  let m = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(t);
  /** @type {number[]|null} */
  let parts = null;
  if (m) parts = [+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)];
  if (!parts) {
    // « 12 mars 2023, 08:30:15 » (jour mois année)
    m = /^(\d{1,2})\s+([a-z]+)\.?\s+(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/.exec(t);
    if (m && m[2] in MONTHS) {
      let h = +m[4];
      if (m[7] === 'pm' && h < 12) h += 12; else if (m[7] === 'am' && h === 12) h = 0;
      parts = [+m[3], MONTHS[/** @type {keyof typeof MONTHS} */ (m[2])], +m[1], h, +m[5], +(m[6] ?? 0)];
    }
  }
  if (!parts) {
    // « Mar 12, 2023, 8:30:15 AM » (mois jour année)
    m = /^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/.exec(t);
    if (m && m[1] in MONTHS) {
      let h = +m[4];
      if (m[7] === 'pm' && h < 12) h += 12; else if (m[7] === 'am' && h === 12) h = 0;
      parts = [+m[3], MONTHS[/** @type {keyof typeof MONTHS} */ (m[1])], +m[2], h, +m[5], +(m[6] ?? 0)];
    }
  }
  if (!parts) return null;
  const ms = Date.UTC(parts[0], parts[1], parts[2], parts[3], parts[4], parts[5]);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/**
 * Clé de recherche d'un chemin d'archive : séparateurs normalisés en '/', "./" initial retiré, minuscules.
 * @param {string} path
 * @returns {string}
 */
export function lookupKey(path) {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
}

/**
 * Retrouve l'activité décrite par une entrée d'archive. Essaie le chemin complet, puis le chemin sans « .gz »
 * (selon que le CSV cite le fichier compressé ou non), puis le nom de fichier seul si un seul candidat correspond.
 * @param {Map<string,Activity>} byFileName
 * @param {string} entryPath
 * @returns {Activity|null}
 */
export function findByFileName(byFileName, entryPath) {
  const k = lookupKey(entryPath);
  const direct = byFileName.get(k) ?? byFileName.get(k.replace(/\.gz$/, '')) ?? byFileName.get(k + '.gz');
  return direct ?? null;
}

/**
 * Parse activities.csv.
 * @param {string|Uint8Array} textOrBytes
 * @returns {{ok:true,error:null,data:{activities:Activity[], byFileName:Map<string,Activity>, malformedRows:number}}|{ok:false,error:string,data:null}}
 */
export function parseActivitiesCsv(textOrBytes) {
  try {
    const text = typeof textOrBytes === 'string' ? textOrBytes : new TextDecoder('utf-8').decode(textOrBytes);
    const firstLineEnd = text.search(/[\r\n]/);
    const firstLine = firstLineEnd < 0 ? text : text.slice(0, firstLineEnd);
    const delimiter = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
    const rows = parseCsv(text, delimiter);
    if (rows.length === 0) return fail('activities.csv vide');
    const header = rows[0].map(normHeader);
    /** Première occurrence de chaque alias (doublons gérés par index). */
    const col = (/** @type {string[]} */ names) => header.findIndex((h) => names.includes(h));
    const iId = col(ALIASES.id), iDate = col(ALIASES.date), iType = col(ALIASES.type), iFile = col(ALIASES.fileName), iCom = col(ALIASES.commute);
    if (iId < 0 || iFile < 0) {
      return fail(`activities.csv : colonnes requises introuvables (id=${iId >= 0}, fichier=${iFile >= 0}). En-têtes lus : ${rows[0].slice(0, 25).join(' | ')}`);
    }
    /** @type {Activity[]} */
    const activities = [];
    /** @type {Map<string,Activity>} */
    const byFileName = new Map();
    let malformedRows = 0;
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (row.length === 1 && row[0].trim() === '') continue; // ligne vide
      if (row.length < header.length) malformedRows++;
      const cell = (/** @type {number} */ i) => (i >= 0 && i < row.length ? row[i].trim() : '');
      const id = cell(iId);
      if (!id) { malformedRows++; continue; }
      const type = cell(iType) || null;
      const cls = classifyActivityType(type);
      const fileName = cell(iFile) || null;
      const dateRaw = cell(iDate) || null;
      const c = cell(iCom).toLowerCase();
      const commute = c === '' ? null : ['true', 'vrai', '1', 'oui', 'yes'].includes(c) ? true : ['false', 'faux', '0', 'non', 'no'].includes(c) ? false : null;
      /** @type {Activity} */
      const a = { id, dateRaw, startTime: parseStravaDate(dateRaw), type, mode: cls.mode, foot: cls.foot, fileName, commute };
      activities.push(a);
      if (fileName) byFileName.set(lookupKey(fileName), a);
    }
    return { ok: true, error: null, data: { activities, byFileName, malformedRows } };
  } catch (e) {
    return fail('activities.csv: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** @param {string} error */
function fail(error) { return /** @type {{ok:false,error:string,data:null}} */ ({ ok: false, error, data: null }); }
