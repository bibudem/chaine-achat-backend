const express = require('express');
const router  = express.Router();
const pool    = require('../config/postgres.config');
const { requirePersonnel } = require('../middleware/jwt.middleware');
const { publicError } = require('../util/errors');

/**
 * Préférences d'affichage propres à chaque compte (ex. colonnes de Rechercher : ordre et
 * colonnes affichées) — table tbl_preferences_utilisateur, une ligne par (courriel, clé).
 * Toujours celles de la personne connectée (courriel du jeton), jamais celles d'un autre.
 */
const CLE_VALIDE   = /^[a-z0-9-]{1,60}$/;
const TAILLE_MAX   = 20000; // caractères JSON

function courriel(req) {
  return String(req.user?.email || '').trim().toLowerCase();
}

router.get('/:cle', requirePersonnel, async (req, res) => {
  const { cle } = req.params;
  if (!CLE_VALIDE.test(cle)) return res.status(400).json({ success: false, error: 'Clé invalide.' });
  const email = courriel(req);
  if (!email) return res.status(400).json({ success: false, error: 'Courriel absent du jeton.' });
  try {
    const r = await pool.query(
      'SELECT valeur FROM tbl_preferences_utilisateur WHERE courriel = $1 AND cle = $2',
      [email, cle]
    );
    res.json({ success: true, data: r.rows[0]?.valeur ?? null });
  } catch (err) {
    console.error('[preferences.get]', err.message);
    res.status(500).json({ success: false, error: publicError(err) });
  }
});

router.put('/:cle', requirePersonnel, async (req, res) => {
  const { cle } = req.params;
  if (!CLE_VALIDE.test(cle)) return res.status(400).json({ success: false, error: 'Clé invalide.' });
  const email = courriel(req);
  if (!email) return res.status(400).json({ success: false, error: 'Courriel absent du jeton.' });
  const valeur = req.body?.valeur;
  if (valeur === undefined) return res.status(400).json({ success: false, error: 'Corps requis : { valeur }' });
  const json = JSON.stringify(valeur);
  if (json.length > TAILLE_MAX) return res.status(400).json({ success: false, error: 'Préférence trop volumineuse.' });
  try {
    await pool.query(
      `INSERT INTO tbl_preferences_utilisateur (courriel, cle, valeur, date_modification)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (courriel, cle) DO UPDATE SET valeur = EXCLUDED.valeur, date_modification = NOW()`,
      [email, cle, json]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[preferences.put]', err.message);
    res.status(500).json({ success: false, error: publicError(err) });
  }
});

module.exports = router;
