/**
 * Recherche textuelle tolérante : insensible à la casse, aux accents et au type d'apostrophe.
 *
 * Les fiches migrées contiennent souvent des caractères « équivalents » mais pas identiques :
 *   - accent décomposé (e + U+0301) au lieu de « é » précomposé ;
 *   - apostrophe typographique (’ ‘ ʼ ` ´) au lieu de « ' ».
 * Un simple ILIKE ne les retrouve donc pas. On normalise les deux côtés de la même façon :
 *   - en SQL : sqlNormalise(colonne)
 *   - en JS  : motifRecherche(terme)  →  `%terme normalisé%`
 * Usage : `${sqlNormalise('titre_document')} LIKE $1`, avec params.push(motifRecherche(terme)).
 */

const AVEC_ACCENT = 'àáâãäåāçćčèéêëēėęìíîïīñńòóôõöøōùúûüūýÿÀÁÂÃÄÅĀÇĆČÈÉÊËĒĖĘÌÍÎÏĪÑŃÒÓÔÕÖØŌÙÚÛÜŪÝŸ';
// Lettre accentuée → lettre de base minuscule (construit caractère par caractère, sans décalage possible).
const CORRESPONDANCE = {};
for (const c of AVEC_ACCENT) {
  CORRESPONDANCE[c] = c.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}
const SQL_DE = Object.keys(CORRESPONDANCE).join('');
const SQL_VERS = Object.values(CORRESPONDANCE).join('');

const APOSTROPHES = /[‘’‛ʼ`´′]/g;
const MARQUES_COMBINANTES = /[\u0300-\u036f]/g;

/** Normalise un terme saisi par l'usager (même règle que sqlNormalise). */
function normaliserTexte(texte) {
  return String(texte ?? '')
    .normalize('NFD')
    .replace(MARQUES_COMBINANTES, '')
    .replace(APOSTROPHES, "'")
    .toLowerCase();
}

/** Motif LIKE « contient » pour un terme normalisé. */
function motifRecherche(terme) {
  return `%${normaliserTexte(terme)}%`;
}

/** Expression SQL qui normalise une colonne : marques combinantes retirées, lettres
 *  accentuées ramenées à leur base, apostrophes unifiées, minuscules. */
function sqlNormalise(colonne) {
  return `lower(translate(regexp_replace(regexp_replace(COALESCE(${colonne}, ''), '[\\u0300-\\u036f]', '', 'g'), '[\\u2018\\u2019\\u201B\\u02BC\\u0060\\u00B4\\u2032]', '''', 'g'), '${SQL_DE}', '${SQL_VERS}'))`;
}

module.exports = { normaliserTexte, motifRecherche, sqlNormalise };
