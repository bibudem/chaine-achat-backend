// Valeurs propres aux suggestions publiques. Mêmes valeurs côté frontend :
// src/app/lib/ListeChoixOptions.ts.

const STATUT_SUGGESTION_RECUE   = 'Suggestion d’achat reçue';
const STATUT_SUGGESTION_REFUSEE = 'Suggestion refusée';

const RAISON_REFUS_AUTRE = 'Autre';
const RAISONS_REFUS_TRI = [
  "Catégorie d'usagers : non admissible",
  "Document détenu à l'UdeM ou PBUQ",
  'Catégorie de document',
  RAISON_REFUS_AUTRE,
];

module.exports = {
  STATUT_SUGGESTION_RECUE,
  STATUT_SUGGESTION_REFUSEE,
  RAISON_REFUS_AUTRE,
  RAISONS_REFUS_TRI,
};
