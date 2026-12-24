// @ts-check
/** ui2/ecrans/index.js — la liste de tous les écrans de la nouvelle interface. La bienvenue et les messages restent les surcouches de la page (css/n2/divers.css). */
import mesures from '../mesures.js';
import chercher from './chercher.js';
import communes from './communes.js';
import commune from './commune.js';
import lieux from './lieux.js';
import lieu from './lieu.js';
import legende from './legende.js';
import boussole from './boussole.js';
import territoires from './territoires.js';
import ski from './ski.js';
import domaine from './domaine.js';
import itineraires from './itineraires.js';
import itineraire from './itineraire.js';
import partir from './partir.js';
import sortie from './sortie.js';
import carnet from './carnet.js';
import niveau from './niveau.js';
import reglages from './reglages.js';
import importer from './import.js';
import souvenirs from './souvenirs.js';
import donnees from './donnees.js';
import regions from './regions.js';
import mentions from './mentions.js';

/** Fabriques, dans l'ordre d'enregistrement : chacune reçoit { app, n2, busyReason } et rend un écran. */
export const ECRANS = [mesures, chercher, communes, commune, lieux, lieu, legende, boussole, territoires, ski, domaine, itineraires, itineraire, partir, sortie, carnet, niveau, reglages, importer, souvenirs, donnees, regions, mentions];
