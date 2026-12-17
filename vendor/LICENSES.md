# Bibliothèques tierces embarquées (versions figées)

## fflate 0.8.4
- Rôle : décompression gzip/deflate et lecture de ZIP en flux (cœur : `js/core/parse/container.js`).
- Fichier : `public/vendor/fflate/fflate.js` = `esm/browser.js` de l'archive npm `fflate@0.8.4` (copie non modifiée), licence MIT : `public/vendor/fflate/LICENSE`.
- Source : registre npm (`npm pack fflate@0.8.4`), auteur Arjun Barrett, https://github.com/101arrowz/fflate
- SHA-256 de fflate.js : 5b481cfde32ce03ade6f88e8be3561ffacb56962ae4451da4506b0ed3a6c378c
- Mise à jour : uniquement volontaire (changer ici la version et le hash).

## MapLibre GL JS 6.22.0
- Rôle : rendu de la carte (étapes UI).
- Fichiers : `public/vendor/maplibre-gl/{maplibre-gl.mjs, maplibre-gl-worker.mjs, maplibre-gl.css, LICENSE.txt}` = `dist/` de l'archive npm `maplibre-gl@6.22.0` (copies non modifiées ; les commentaires `sourceMappingURL` pointent vers des .map non embarqués, sans effet). Licence BSD-3-Clause : `LICENSE.txt`.
- Source : registre npm (`npm pack maplibre-gl@6.22.0`, SHA-256 de l'archive 5657f8287ad8dfa11fb82594579788d68ed3b72448e348d047c6f97b4e1b188f), https://github.com/maplibre/maplibre-gl-js
- SHA-256 : maplibre-gl.mjs 69aabd76b8f12c0ea23ad7baa1aa2450bf03779260c27cec184c17db25468dbc ; maplibre-gl-worker.mjs 14531afed0d916ee11ae33d6be255a0ed815e705f4215cf7bf742c871290f850 ; maplibre-gl.css 6ab12996c35314b14b2d5fdb0a151bc40c20a94a3b8ef02128c8e82202ce6cf2 ; LICENSE.txt ee5fc05a0677eaf69601d2c7db0d9ecd6cc27c3abc1d0733bc9ed34707cf8ef2.

## pmtiles 4.5.0
- Rôle : lecture des archives PMTiles (via la source par Blob de `pmtiles-source.js`, étape UI).
- Fichier : `public/vendor/pmtiles/pmtiles.js` = `dist/esm/index.js` de `pmtiles@4.5.0` (copie non modifiée). Licence BSD-3-Clause (déclarée dans package.json ; l'archive npm ne contient pas de fichier de licence), auteur Protomaps, https://github.com/protomaps/PMTiles
- Source : registre npm (`npm pack pmtiles@4.5.0`, SHA-256 de l'archive 23ae7c575578ad24cd579377d69c46550631da219e6f179997ec2cf3b8c937e5).
- SHA-256 de pmtiles.js : 751d3f5250d565db7f9ee6bf5ba58ba471cac586cce88f0e3a3834da407f402b

## Polices (public/fonts/)
- Noto Sans Regular et Bold, plages Unicode 0-255 et 256-511 (glyphes PBF), tirées de openmaptiles/fonts v2.0 (`noto-sans.zip`), licence SIL OFL 1.1. SHA-256 de l'archive source dans `public/data/SOURCES.md`.
