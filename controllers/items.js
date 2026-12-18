const pool = require('../config/postgres.config');
const PiecesJointesModel = require('../models/pieces-jointes');
const ItemsFondsModel = require('../models/items-fonds');
const { filterToTableColumns, getTableColumns } = require('../util/db-columns');
const { publicError } = require('../util/errors');
const { sqlNormalise: normSql, motifRecherche } = require('../util/recherche');

console.log('🎯 Chargement du contrôleur items...');

/** Suggestions de saisie (GET /items/suggestions) : pour chaque champ, les colonnes « table.colonne »
 *  dont on propose les valeurs ; une colonne absente de la base est ignorée.
 *  « recherche » sert aux barres de recherche (titre, éditeur, demandeur, auteur). */
const AUTEUR = ['tbl_items.auteur', 'tbl_nouvel_achat_unique.auteur', 'tbl_suggestion_achat.auteur'];
const CHAMPS_SUGGESTIONS = {
  titre_document:           ['tbl_items.titre_document'],
  editeur:                  ['tbl_items.editeur'],
  description_plateforme:   ['tbl_items.description_plateforme'],
  localisation_emplacement: ['tbl_items.localisation_emplacement'],
  acq_responsable_nom:      ['tbl_items.acq_responsable_nom'],
  demandeur:                ['tbl_items.demandeur'],
  auteur:                   AUTEUR,
  recherche:                ['tbl_items.titre_document', 'tbl_items.editeur', 'tbl_items.demandeur', ...AUTEUR],
};

/** Connexion au pool, ou réponse 503 si la base est indisponible : sans ce try, l'erreur de
 *  pool.connect() sortait du handler (promesse rejetée non gérée, requête sans réponse). */
async function connecter(res) {
  try {
    return await pool.connect();
  } catch (err) {
    console.error('❌ Connexion à la base impossible:', err);
    res.status(503).json({ success: false, error: 'Base de données indisponible.' });
    return null;
  }
}

const itemsController = {
  // ==================== CREATE ====================
  postItems: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      console.log('➡️ POST /api/items/add');
      //console.log('Données reçues:', req.body);
      
      await client.query('BEGIN');
      
      const { specificData, formulaire_type, reponse_id, ...baseData } = req.body;

      const fullBaseData = {
        ...baseData,
        formulaire_type
      };

      // Supprimer les champs qui ne sont pas dans tbl_items
      delete fullBaseData.date_modification;
      delete fullBaseData.utilisateur_modification;
      
      // Filtrer les valeurs vides
      const cleanedBaseData = cleanEmptyFields(fullBaseData);

      // Sécurité : ne garder que des clés qui sont de vraies colonnes de tbl_items — les clés
      // du corps de requête (JSON client) ne doivent jamais être interpolées telles quelles
      // dans le SQL (voir util/db-columns.js).
      const safeBaseData = await filterToTableColumns('tbl_items', cleanedBaseData, ['item_id']);

      // 1. Insérer dans tbl_items
      const itemColumns = Object.keys(safeBaseData).join(', ');
      const itemValues = Object.values(safeBaseData);
      const itemPlaceholders = itemValues.map((_, i) => `$${i + 1}`).join(', ');
      
      const itemQuery = `
        INSERT INTO tbl_items (${itemColumns})
        VALUES (${itemPlaceholders})
        RETURNING *
      `;
      
      console.log('📝 Exécution INSERT dans tbl_items');
      //console.log('Colonnes:', itemColumns);
      //console.log('Valeurs:', itemValues);
      
      const itemResult = await client.query(itemQuery, itemValues);
      const newItem = itemResult.rows[0];
      
      console.log(`✅ Item créé avec ID: ${newItem.item_id}`);

      // Répartition entre plusieurs fonds budgétaires, si fournie (fonds partagés) —
      // fonds_repartition n'est pas une colonne de tbl_items, lue depuis fullBaseData
      // (avant filtrage), pas safeBaseData.
      await ItemsFondsModel.remplacerRepartition(client, newItem.item_id, fullBaseData.fonds_repartition);

      // 2. Insérer dans la table spécifique selon le type
      if (specificData && Object.keys(specificData).length > 0) {
        await insertSpecificData(client, newItem.item_id, formulaire_type, specificData);
      }

      // 3. Lier l'item à sa réponse source pour éviter les doublons
      if (reponse_id) {
        await client.query(
          'UPDATE tbl_reponses SET item_id_cree = $1 WHERE id = $2',
          [newItem.item_id, reponse_id]
        );
        console.log(`🔗 tbl_reponses #${reponse_id} → item_id_cree = ${newItem.item_id}`);

        // Relier les pièces jointes déjà uploadées sur cette réponse
        await PiecesJointesModel.lierItem(client, reponse_id, newItem.item_id);
      }

      await client.query('COMMIT');

      res.status(201).json({
        success: true,
        message: 'Item créé avec succès',
        data: newItem
      });
      
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('❌ Erreur POST:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  },

  // ==================== READ ONE ====================
  consulterItems: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      const itemId = req.params.id;
      console.log('➡️ GET /api/items/fiche/' + itemId);
      
      // 1. Récupérer l'item de base
      const itemQuery = 'SELECT * FROM tbl_items WHERE item_id = $1';
      const itemResult = await client.query(itemQuery, [itemId]);
      
      if (itemResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Item non trouvé'
        });
      }
      
      const item = itemResult.rows[0];
      
      // 2. Récupérer les données spécifiques selon le type
      const specificData = await getSpecificData(client, itemId, item.formulaire_type);

      // 3. Répartition entre plusieurs fonds budgétaires, si l'item en a une (fonds partagés)
      const fondsRepartition = await ItemsFondsModel.getRepartition(itemId);

      // 4. Tri par l'équipe TechDoc (suggestion publique uniquement, /suggestion-public) — la
      // décision de tri (tri_statut/tri_commentaire/tri_par_nom/tri_date) vit sur tbl_reponses,
      // pas tbl_items ; absent si l'item ne vient pas de ce circuit (ex. Suggestion d'achat
      // saisie directement en interne, sans item_id_cree correspondant).
      // + personne qui a saisi la demande (session au moment de l'envoi du formulaire) :
      // destinataire du courriel de fin de traitement (« Enregistrer et envoyer courriel »).
      // Préfixe saisie_par_ pour ne pas écraser usager_nom/usager_courriel des données
      // spécifiques (ex. « Nom de l'usager » de la suggestion d'achat).
      // + dernière modification de la demande avant sa soumission (ex. complétée par un collègue) :
      // repli de « Modifié le … par » quand l'item n'a pas d'utilisateur_modification.
      const suiviReponse = (await getTableColumns('tbl_reponses')).has('modifie_par_nom');
      const { rows: triRows } = await client.query(
        `SELECT tri_statut, tri_commentaire, to_jsonb(tbl_reponses)->>'tri_raison_refus' AS tri_raison_refus,
                tri_par, tri_par_nom, tri_date,
                id              AS reponse_id,
                usager_nom      AS saisie_par_nom,
                usager_courriel AS saisie_par_courriel,
                ${suiviReponse ? 'modifie_par_nom' : 'NULL::text'} AS reponse_modifie_par_nom
           FROM tbl_reponses WHERE item_id_cree = $1 LIMIT 1`,
        [itemId]
      );
      const triInfo = triRows[0] || {};

      console.log('✅ Item récupéré avec succès');
      res.json({
        success: true,
        data: { ...item, ...specificData, fonds_repartition: fondsRepartition, ...triInfo }
      });
      
    } catch (error) {
      console.error('❌ Erreur GET:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  },

  // ==================== UPDATE ====================
  putItems: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      const itemId = req.params.id;
      console.log('➡️ PUT /api/items/save/' + itemId);
      console.log('Données reçues:', req.body);
      
      await client.query('BEGIN');
      
      const { specificData, formulaire_type, item_id, date_modification, utilisateur_modification, ...baseData } = req.body;

      // Inclure formulaire_type pour normaliser les anciens noms de type en base
      if (formulaire_type) baseData.formulaire_type = formulaire_type;

      // Filtrer les valeurs vides
      const cleanedBaseData = cleanEmptyFields(baseData);
      // Auteur de la modification : pris de la session (jamais du corps de la requête).
      const u = req.user || {};
      cleanedBaseData.utilisateur_modification = [u.prenom, u.nom].filter(Boolean).join(' ') || u.email || null;
      // Champs TDM envoyés vides : effacés (sinon impossible de remettre le Suivi Catalogage
      // à Vide ou de vider une note). Les autres champs vides restent ignorés.
      // Même chose pour la personne à aviser (document disponible), vidée quand le format ne
      // l'affiche plus.
      for (const champ of ['note_dtdm', 'note_interne_dtdm', 'catalogue', 'personne_aviser_disponible']) {
        if (champ in baseData && !(champ in cleanedBaseData)) cleanedBaseData[champ] = null;
      }

      // Sécurité : ne garder que des clés qui sont de vraies colonnes de tbl_items (voir
      // util/db-columns.js) — jamais item_id, qui est déjà exclu de baseData ci-dessus mais
      // reste explicitement bloqué ici par défense en profondeur.
      const safeBaseData = await filterToTableColumns('tbl_items', cleanedBaseData, ['item_id']);

      // 1. Mettre à jour tbl_items
      const entries = Object.entries(safeBaseData);
      
      if (entries.length > 0) {
        const setClause = entries.map(([key], i) => `${key} = $${i + 1}`).join(', ');
        const values = [...entries.map(([, val]) => val), itemId];
        
        const updateQuery = `
          UPDATE tbl_items
          SET ${setClause}, date_modification = CURRENT_TIMESTAMP
          WHERE item_id = $${entries.length + 1}
          RETURNING *
        `;
        
        console.log(' Exécution UPDATE dans tbl_items');
        const result = await client.query(updateQuery, values);
        
        if (result.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({
            success: false,
            error: 'Item non trouvé pour la mise à jour'
          });
        }
      }
      
      // 2. Mettre à jour la table spécifique
      if (specificData && Object.keys(specificData).length > 0) {
        await updateSpecificData(client, itemId, formulaire_type, specificData);
      }

      // 3. Répartition entre plusieurs fonds budgétaires, si fournie (fonds partagés) —
      // seulement si le champ est présent dans la requête, pour ne pas effacer une
      // répartition existante lors d'une mise à jour partielle qui ne l'inclut pas.
      if (Array.isArray(baseData.fonds_repartition)) {
        await ItemsFondsModel.remplacerRepartition(client, itemId, baseData.fonds_repartition);
      }

      await client.query('COMMIT');
      
      // 3. Récupérer l'item mis à jour
      const updatedItem = await client.query('SELECT * FROM tbl_items WHERE item_id = $1', [itemId]);

      console.log('Item mis à jour avec succès');
      res.json({
        success: true,
        message: 'Item mis à jour avec succès',
        data: updatedItem.rows[0]
      });
      
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('❌ Erreur PUT:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  },

  // ==================== TECHDOC TRI ====================
  // PUT /items/:id/techdoc-transmise — « transmise en bibliothèque » depuis la page de décision
  // (équipe de tri, Admin). Reportée aussi dans tbl_reponses.reponses pour que la réponse
  // d'origine reste cohérente.
  majTechdocTransmise: async (req, res) => {
    const itemId    = Number(req.params.id);
    const transmise = req.body?.techdoc_suggestion_transmise;
    if (!Number.isInteger(itemId) || typeof transmise !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Paramètres invalides.' });
    }
    const client = await connecter(res);
    if (!client) return;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE tbl_suggestion_achat SET techdoc_suggestion_transmise = $2
          WHERE item_id = $1 RETURNING item_id, techdoc_suggestion_transmise`,
        [itemId, transmise]
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, error: "Suggestion d'achat introuvable." });
      }
      await client.query(
        `UPDATE tbl_reponses
            SET reponses = reponses::jsonb || jsonb_build_object('techdoc_suggestion_transmise', $2::boolean)
          WHERE item_id_cree = $1`,
        [itemId, transmise]
      );
      await client.query('COMMIT');
      return res.json({ success: true, data: rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('[techdoc] majTechdocTransmise:', error);
      return res.status(500).json({ success: false, error: publicError(error) });
    } finally {
      client.release();
    }
  },

  // ==================== DELETE ====================
  deleteItems: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      const itemId = req.params.id;
      console.log('➡️ DELETE /api/items/delete/' + itemId);
      
      // Une seule transaction : la réponse source n'est marquée « item supprimé » (avant que le
      // FK SET NULL s'exécute) que si l'item est réellement supprimé.
      await client.query('BEGIN');
      await client.query(
        `UPDATE tbl_reponses SET statut_approbation = 'item_supprime' WHERE item_id_cree = $1`,
        [itemId]
      );

      const query = 'DELETE FROM tbl_items WHERE item_id = $1 RETURNING *';
      const result = await client.query(query, [itemId]);

      if (result.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          error: 'Item non trouvé pour la suppression'
        });
      }

      await client.query('COMMIT');
      console.log(`✅ Item ${itemId} supprimé (CASCADE vers tables spécifiques)`);
      res.json({
        success: true,
        message: 'Item supprimé avec succès',
        data: result.rows[0]
      });
      
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('❌ Erreur DELETE:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  },

  // ==================== READ ALL + PAGINATION ====================
  getAllItems: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;

    try {
      console.log('➡️ GET /api/items/all');

      // Export Excel de Rechercher (export=1) : tous les résultats filtrés d'un coup, plafonnés.
      const limitMax = req.query.export === '1' ? 5000 : 200;
      const limit  = Math.min(Math.max(parseInt(req.query.limit)  || 50, 1), limitMax);
      const offset = Math.max(parseInt(req.query.offset) || 0, 0);

      // Filtres à une ou plusieurs valeurs (paramètre répété : ?bibliotheque=a&bibliotheque=b,
      // filtres à choix multiples de Rechercher) — toujours une liste, vide = pas de filtre.
      const liste = v => (Array.isArray(v) ? v : [v]).map(x => String(x ?? '').trim()).filter(Boolean);

      const search           = (req.query.search           || '').trim();
      const bibliotheques    = liste(req.query.bibliotheque);
      const statuts          = liste(req.query.statut);
      const statut_bibliotheque = (req.query.statut_bibliotheque || '').trim();
      const suivis           = liste(req.query.suivi_acq);
      // Demandeur exact (lien « Top demandeurs » du tableau de bord).
      const demandeur        = (req.query.demandeur        || '').trim();
      // Demande soumise aux ACQ : un statut/suivi ACQ vide vaut la valeur par défaut — même
      // règle que les compteurs du tableau de bord (models/home.js, ReponsesModel.getPending).
      const soumiseAcq       = statut_bibliotheque === 'Soumettre aux ACQ';
      const formulaireTypes  = liste(req.query.formulaire_type);
      // Plusieurs fonds possibles, séparés par des virgules (filtre à choix multiples).
      const fondsListe       = String(req.query.fonds_budgetaire || '').split(',').map(f => f.trim()).filter(Boolean);
      const priorites        = liste(req.query.priorite_demande);
      // Précision de la demande (« Type de demande ») — Modification et CCOL seulement,
      // stockée dans tbl_modification_ccol.
      const precisions       = liste(req.query.precision_demande);
      // Type de document = tbl_items.categorie_document (Monographie, Périodique…).
      const categories       = liste(req.query.categorie_document);
      // Type de monographie — stocké dans les tables propres à Nouvel abonnement, Nouvel
      // achat unique, PEB Tipasa numérique et Requête ACQ Accessibilité (même regroupement
      // que models/rapports.js).
      const typesMonographie = liste(req.query.type_monographie);
      // Filtre "Voir les items importés" depuis le résultat/registre d'un import en lot
      // (voir controllers/import.js, colonne tbl_items.import_log_id).
      const importLogIdRaw = (req.query.import_log_id || '').trim();
      const importLogId    = /^\d+$/.test(importLogIdRaw) ? parseInt(importLogIdRaw, 10) : null;      // Profil TDM (front-end) : ne restituer que les items routés vers le TDM.
      const creationNoticeDtdm = req.query.creation_notice_dtdm;
      // Année de date_creation (ex. depuis le sélecteur du tableau de bord admin — voir
      // models/home.js) : "all"/absent = pas de filtre. Paramétré (pas interpolé) car ici
      // on a un tableau `params` sous la main, contrairement à home.js.
      const anneeRaw = (req.query.annee || '').trim();
      const annee    = anneeRaw && anneeRaw !== 'all' && /^\d{4}$/.test(anneeRaw) ? parseInt(anneeRaw, 10) : null;

      const SORT_COLS = new Set(['item_id','titre_document','formulaire_type','priorite_demande','precision_demande','isbn_issn','demandeur','bibliotheque','fonds_budgetaire','statut_bibliotheque','statut_acq','suivi_acq','note_dtdm','catalogue','date_creation','date_modification']);
      // "defaut" (ou sort absent) : tri multi-critères (voir orderClause plus bas) plutôt
      // qu'un simple tri par colonne — appliqué uniquement à l'arrivée sur la page, avant
      // qu'un clic sur un en-tête de colonne ne remplace ce tri par un tri simple.
      const isDefaultSort = !req.query.sort || req.query.sort === 'defaut';
      const sortCol = SORT_COLS.has(req.query.sort) ? req.query.sort : 'date_creation';
      const sortDir = req.query.order === 'asc' ? 'ASC' : 'DESC';

      const conditions = [];
      const params     = [];

      // Recherche par ID : préfixe "#" (ex. "#5") pour ne renvoyer QUE l'item #5, sans quoi
      // "5" retourne aussi tout ISBN/fonds/etc. contenant ce chiffre (voir onglet Recherche,
      // "Option de recherche"). Repli sur la recherche multi-champs habituelle si ce qui suit
      // le "#" n'est pas un nombre entier.
      const rechercheParId = /^#\s*(\d+)$/.exec(search);
      if (rechercheParId) {
        params.push(parseInt(rechercheParId[1], 10));
        conditions.push(`item_id = $${params.length}`);
      } else if (search) {
        // Insensible aux accents et aux apostrophes (’ vs ') : voir util/recherche.js.
        params.push(motifRecherche(search));
        const i = params.length;
        conditions.push(`(${normSql('titre_document')} LIKE $${i} OR ${normSql('isbn_issn')} LIKE $${i} OR ${normSql('demandeur')} LIKE $${i} OR ${normSql('editeur')} LIKE $${i} OR CAST(item_id AS TEXT) LIKE $${i})`);
      }
      if (bibliotheques.length) {
        params.push(bibliotheques);
        conditions.push(`bibliotheque = ANY($${params.length})`);
      }
      if (statut_bibliotheque) {
        params.push(statut_bibliotheque);
        conditions.push(`statut_bibliotheque = $${params.length}`);
      }
      if (statuts.length) {
        params.push(statuts);
        const i = params.length;
        const vide = soumiseAcq && statuts.includes('En attente') ? ` OR statut_acq IS NULL OR statut_acq = ''` : '';
        conditions.push(`(statut_bibliotheque = ANY($${i}) OR statut_acq = ANY($${i})${vide})`);
      }
      if (suivis.length) {
        params.push(suivis);
        const vide = soumiseAcq && suivis.includes('En attente de traitement') ? ` OR suivi_acq IS NULL OR suivi_acq = ''` : '';
        conditions.push(`(suivi_acq = ANY($${params.length})${vide})`);
      }
      if (demandeur) {
        params.push(demandeur);
        conditions.push(`demandeur = $${params.length}`);
      }
      // Champs TDM : vide (NULL ou blanc) ou rempli. Colonnes fixes, aucune saisie interpolée.
      for (const col of ['note_dtdm', 'note_interne_dtdm', 'catalogue']) {
        const v = req.query[col];
        if (v === 'vide')   conditions.push(`NULLIF(TRIM(${col}), '') IS NULL`);
        if (v === 'rempli') conditions.push(`NULLIF(TRIM(${col}), '') IS NOT NULL`);
      }
      if (formulaireTypes.length) {
        params.push(formulaireTypes);
        conditions.push(`formulaire_type = ANY($${params.length})`);
      }
      if (fondsListe.length) {
        // Fonds principal (tbl_items) ou l'un des fonds d'une répartition (tbl_items_fonds).
        params.push(fondsListe);
        const i = params.length;
        conditions.push(`(fonds_budgetaire = ANY($${i}) OR item_id IN (SELECT item_id FROM tbl_items_fonds WHERE fonds_budgetaire = ANY($${i})))`);
      }
      if (precisions.length) {
        params.push(precisions);
        conditions.push(`item_id IN (SELECT item_id FROM tbl_modification_ccol WHERE precision_demande = ANY($${params.length}))`);
      }
      if (priorites.length) {
        params.push(priorites);
        conditions.push(`priorite_demande = ANY($${params.length})`);
      }
      if (categories.length) {
        params.push(categories);
        conditions.push(`categorie_document = ANY($${params.length})`);
      }
      if (typesMonographie.length) {
        params.push(typesMonographie);
        const i = params.length;
        conditions.push(`item_id IN (
          SELECT item_id FROM tbl_nouvel_abonnement   WHERE type_monographie = ANY($${i})
          UNION SELECT item_id FROM tbl_nouvel_achat_unique WHERE type_monographie = ANY($${i})
          UNION SELECT item_id FROM tbl_peb_tipasa_numerique WHERE type_monographie = ANY($${i})
          UNION SELECT item_id FROM tbl_requete_acq         WHERE type_monographie = ANY($${i}))`);
      }
      if (importLogId) {
        params.push(importLogId);
        conditions.push(`import_log_id = $${params.length}`);
      }
      if (creationNoticeDtdm === 'true' || creationNoticeDtdm === 'false') {
        params.push(creationNoticeDtdm === 'true');
        conditions.push(`creation_notice_dtdm = $${params.length}`);
      }
      if (annee) {
        // Intervalle plutôt que EXTRACT(YEAR FROM ...) = année : sargable, permet un index
        // range scan sur date_creation au lieu d'un scan complet (voir même remarque dans
        // models/home.js, yearWhereClause).
        params.push(`${annee}-01-01`, `${annee + 1}-01-01`);
        conditions.push(`date_creation >= $${params.length - 1} AND date_creation < $${params.length}`);
      }

      const where          = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const filterParamLen = params.length;

      // Tri par défaut (onglet Recherche) : demandes soumises aux ACQ et pas encore
      // traitées en premier, triées par priorité puis par date de création la plus
      // récente — plutôt qu'un simple tri par colonne.
      // item_id en dernier : ordre stable d'une page à l'autre (sinon des fiches à égalité, ex.
      // importées en lot avec la même date_creation, peuvent sortir en double ou manquer dans
      // la pagination et dans l'export Excel par tranches).
      const orderClause = (isDefaultSort
        ? `CASE WHEN statut_bibliotheque = 'Soumettre aux ACQ' THEN 0 ELSE 1 END,
           CASE WHEN statut_acq = 'En attente' THEN 0 ELSE 1 END,
           CASE WHEN suivi_acq = 'En attente de traitement' THEN 0 ELSE 1 END,
           CASE priorite_demande
             WHEN 'Urgent'      THEN 0
             WHEN 'Prioritaire' THEN 1
             WHEN 'Régulier'    THEN 2
             ELSE 3
           END,
           date_creation DESC`
        // "Dern. mise à jour" (colonne date_modification) affiche date_modification, ou
        // date_creation si la première est nulle (jamais modifié) — le tri doit utiliser la
        // même valeur de repli, sinon les items jamais modifiés (NULL) se retrouvent
        // classés en premier/dernier au lieu de leur date de création réelle.
        : sortCol === 'date_modification'
          ? `COALESCE(date_modification, date_creation) ${sortDir}`
          : `${sortCol} ${sortDir}`) + ', item_id DESC';

      params.push(limit, offset);
      // precision_demande : colonne de tbl_modification_ccol, ajoutée pour la colonne et le tri
      // de la liste (sous-requête plutôt que jointure : les filtres plus haut restent non qualifiés).
      const dataQuery  = `SELECT *, (SELECT mc.precision_demande FROM tbl_modification_ccol mc
                                      WHERE mc.item_id = tbl_items.item_id LIMIT 1) AS precision_demande,
                                   -- Personne qui a saisi la demande (affichée si ≠ demandeur)
                                   (SELECT r.usager_nom FROM tbl_reponses r
                                     WHERE r.item_id_cree = tbl_items.item_id LIMIT 1) AS saisie_par_nom,
                                   -- Type de monographie (affiché sous le titre dans la liste)
                                   COALESCE(
                                     (SELECT na.type_monographie   FROM tbl_nouvel_abonnement   na   WHERE na.item_id   = tbl_items.item_id LIMIT 1),
                                     (SELECT nau.type_monographie  FROM tbl_nouvel_achat_unique nau  WHERE nau.item_id  = tbl_items.item_id LIMIT 1),
                                     (SELECT racq.type_monographie FROM tbl_requete_acq         racq WHERE racq.item_id = tbl_items.item_id LIMIT 1),
                                     (SELECT ptn.type_monographie  FROM tbl_peb_tipasa_numerique ptn WHERE ptn.item_id  = tbl_items.item_id LIMIT 1)
                                   ) AS type_monographie
                            FROM tbl_items ${where} ORDER BY ${orderClause} LIMIT $${filterParamLen + 1} OFFSET $${filterParamLen + 2}`;
      const countQuery = `SELECT COUNT(*) AS total FROM tbl_items ${where}`;

      const [itemsResult, countResult] = await Promise.all([
        client.query(dataQuery, params),
        client.query(countQuery, params.slice(0, filterParamLen))
      ]);

      const items = itemsResult.rows;
      const total = parseInt(countResult.rows[0].total);
      const page  = Math.floor(offset / limit) + 1;

      console.log(`✅ ${items.length} items récupérés sur ${total}`);

      res.json({
        success: true,
        count: items.length,
        total,
        data: items,
        pagination: {
          page,
          limit,
          offset,
          totalPages: Math.ceil(total / limit),
          hasNext:    offset + limit < total,
          hasPrevious: offset > 0,
          next:     offset + limit < total ? offset + limit : null,
          previous: offset > 0 ? Math.max(0, offset - limit) : null
        }
      });

    } catch (error) {
      console.error('❌ Erreur GET /all:', error);
      res.status(500).json({ success: false, error: publicError(error) });
    } finally {
      client.release();
    }
  },

  // ==================== SUGGESTIONS DE SAISIE ====================
  // Valeurs déjà saisies dans les fiches pour un champ texte, les plus fréquentes d'abord
  // (celles qui commencent par le terme en tête). Champs autorisés : CHAMPS_SUGGESTIONS.
  getSuggestions: async (req, res) => {
    const champ = String(req.query.champ ?? '');
    const terme = String(req.query.q ?? '').trim();
    if (!Object.hasOwn(CHAMPS_SUGGESTIONS, champ) || terme.length < 2) {
      return res.json({ success: true, data: [] });
    }
    try {
      const sources = [];
      for (const source of CHAMPS_SUGGESTIONS[champ]) {
        const [table, colonne] = source.split('.');
        const colonnes = await getTableColumns(table).catch(() => new Set());
        if (colonnes.has(colonne)) sources.push(`SELECT btrim(${colonne}) AS v FROM ${table}`);
      }
      if (!sources.length) return res.json({ success: true, data: [] });

      const valeurs = sources.join(' UNION ALL ');
      const col = normSql('v');
      const { rows } = await pool.query(
        `SELECT v AS valeur
           FROM (${valeurs}) s
          WHERE v <> '' AND ${col} LIKE $1
          GROUP BY v
          ORDER BY bool_or(${col} LIKE $2) DESC, COUNT(*) DESC, v
          LIMIT 10`,
        [motifRecherche(terme), motifRecherche(terme).slice(1)]
      );
      return res.json({ success: true, data: rows.map(r => r.valeur) });
    } catch (err) {
      console.error('❌ GET /api/items/suggestions:', err);
      return res.status(500).json({ success: false, error: publicError(err) });
    }
  },

  // ==================== SEARCH ====================
  searchItems: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      const searchTerm = req.query.q || '';
      console.log('➡️ GET /api/items/search - Terme:', searchTerm);
      
      if (!searchTerm) {
        return res.status(400).json({
          success: false,
          error: 'Paramètre de recherche "q" requis'
        });
      }
      
      const query = `
        SELECT * FROM tbl_items
        WHERE 
          ${normSql('titre_document')} LIKE $1 OR
          ${normSql('demandeur')} LIKE $1 OR
          ${normSql('isbn_issn')} LIKE $1 OR
          ${normSql('editeur')} LIKE $1
        ORDER BY date_creation DESC
        LIMIT 100
      `;
      
      const searchPattern = motifRecherche(searchTerm);
      const result = await client.query(query, [searchPattern]);
      
      console.log(`${result.rows.length} items trouvés`);
      res.json({
        success: true,
        count: result.rows.length,
        searchTerm: searchTerm,
        data: result.rows
      });
      
    } catch (error) {
      console.error('❌ Erreur GET /search:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  },

  // ==================== FILTER BY TYPE ====================
  getItemsByType: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      const type = req.params.type;
      console.log('GET /api/items/type/' + type);
      
      const query = `
        SELECT * FROM tbl_items
        WHERE formulaire_type = $1
        ORDER BY date_creation DESC
      `;
      
      const result = await client.query(query, [type]);
      
      console.log(`${result.rows.length} items de type "${type}" trouvés`);
      res.json({
        success: true,
        count: result.rows.length,
        type: type,
        data: result.rows
      });
      
    } catch (error) {
      console.error('❌ Erreur GET /type:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  },

  // ==================== FILTER BY STATUS ====================
  getItemsByStatus: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      const status = req.params.status;
      console.log('GET /api/items/status/' + status);
      
      const query = `
        SELECT * FROM tbl_items
        WHERE statut_bibliotheque = $1
        ORDER BY date_creation DESC
      `;
      
      const result = await client.query(query, [status]);
      
      console.log(`${result.rows.length} items avec statut "${status}" trouvés`);
      res.json({
        success: true,
        count: result.rows.length,
        status: status,
        data: result.rows
      });
      
    } catch (error) {
      console.error('❌ Erreur GET /status:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  },

  // ==================== STATISTICS ====================
  getStatistics: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      console.log('GET /api/items/statistics');
      
      const [totalResult, byTypeResult, byStatusResult] = await Promise.all([
        client.query('SELECT COUNT(*) as total FROM tbl_items'),
        client.query(`
          SELECT formulaire_type, COUNT(*) as count
          FROM tbl_items
          GROUP BY formulaire_type
          ORDER BY count DESC
        `),
        client.query(`
          SELECT statut_bibliotheque, COUNT(*) as count
          FROM tbl_items
          GROUP BY statut_bibliotheque
          ORDER BY count DESC
        `)
      ]);
      
      console.log('Statistiques récupérées avec succès');
      res.json({
        success: true,
        data: {
          total: parseInt(totalResult.rows[0].total),
          byType: byTypeResult.rows,
          byStatus: byStatusResult.rows
        }
      });
      
    } catch (error) {
      console.error('❌ Erreur GET /statistics:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  },

  // ==================== BATCH CREATE ====================
  createBatch: async (req, res) => {
    const client = await connecter(res);
    if (!client) return;
    
    try {
      console.log('POST /api/items/batch');
      console.log(`Nombre d'items à créer: ${req.body.length}`);
      
      if (!Array.isArray(req.body)) {
        return res.status(400).json({
          success: false,
          error: 'Le body doit être un tableau d\'objets'
        });
      }
      
      await client.query('BEGIN');
      
      const results = [];
      
      for (const itemData of req.body) {
        const cleaned = cleanEmptyFields(itemData);
        // Sécurité : voir util/db-columns.js — même protection que postItems/putItems.
        const safe = await filterToTableColumns('tbl_items', cleaned, ['item_id']);
        const columns = Object.keys(safe).join(', ');
        const values = Object.values(safe);
        const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
        
        const query = `
          INSERT INTO tbl_items (${columns})
          VALUES (${placeholders})
          RETURNING *
        `;
        
        const result = await client.query(query, values);
        results.push(result.rows[0]);
      }
      
      await client.query('COMMIT');
      
      console.log(`${results.length} items créés avec succès`);
      res.status(201).json({
        success: true,
        message: `${results.length} items créés avec succès`,
        count: results.length,
        data: results
      });
      
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('❌ Erreur POST /batch:', error);
      res.status(500).json({
        success: false,
        error: publicError(error)
      });
    } finally {
      client.release();
    }
  }
};

// ==================== HELPER FUNCTIONS ====================

// Fonction utilitaire pour nettoyer les champs vides
function cleanEmptyFields(obj) {
  return Object.fromEntries(
    Object.entries(obj)
      .filter(([key, value]) => {
        return value !== undefined && value !== null && value !== '';
      })
      .map(([key, value]) => {
        if (typeof value === 'string') {
          return [key, value.trim()];
        }
        return [key, value];
      })
  );
}

// Insérer dans la table spécifique
async function insertSpecificData(client, itemId, formulaireType, data) {
  let tableName;
  
  switch(formulaireType) {
    case 'Modification et CCOL':
      tableName = 'tbl_modification_ccol';
      break;
    case 'Nouvel abonnement':
      tableName = 'tbl_nouvel_abonnement';
      break;
    case 'Nouvel achat unique':
      tableName = 'tbl_nouvel_achat_unique';
      break;
    case 'PEB Tipasa numérique':
      tableName = 'tbl_peb_tipasa_numerique';
      break;
    case 'Requête ACQ Accessibilité':
      tableName = 'tbl_requete_acq';
      break;
    case 'Springer':
      tableName = 'tbl_springer';
      break;
    case "Suggestion d'achat":
    case "Suggestion d'achat - Usager":
      tableName = 'tbl_suggestion_achat';
      break;
    default:
      console.log('⚠️ Type de formulaire non reconnu:', formulaireType);
      return;
  }

  const cleaned = cleanEmptyFields(data);
  // Sécurité : ne garder que des clés qui sont de vraies colonnes de `tableName` (voir
  // util/db-columns.js) — `data` vient de req.body.specificData, entièrement client-fourni.
  const filteredData = await filterToTableColumns(tableName, cleaned, ['item_id']);

  if (Object.keys(filteredData).length === 0) {
    console.log('⚠️ Aucune donnée spécifique à insérer');
    return;
  }

  const columns = ['item_id', ...Object.keys(filteredData)].join(', ');
  const values = [itemId, ...Object.values(filteredData)];
  const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
  
  const updateClause = Object.keys(filteredData)
    .map(key => `${key} = EXCLUDED.${key}`)
    .join(', ');
  
  const query = `
    INSERT INTO ${tableName} (${columns})
    VALUES (${placeholders})
    ON CONFLICT (item_id) DO UPDATE SET ${updateClause}
  `;
  
  console.log(`Insertion dans ${tableName}`);
  await client.query(query, values);
  console.log(`Données spécifiques insérées dans ${tableName}`);
}

// Mettre à jour la table spécifique
async function updateSpecificData(client, itemId, formulaireType, data) {
  let tableName;
  
  switch(formulaireType) {
    case 'Modification et CCOL':
      tableName = 'tbl_modification_ccol';
      break;
    case 'Nouvel abonnement':
      tableName = 'tbl_nouvel_abonnement';
      break;
    case 'Nouvel achat unique':
      tableName = 'tbl_nouvel_achat_unique';
      break;
    case 'PEB Tipasa numérique':
      tableName = 'tbl_peb_tipasa_numerique';
      break;
    case 'Requête ACQ Accessibilité':
      tableName = 'tbl_requete_acq';
      break;
    case 'Springer':
      tableName = 'tbl_springer';
      break;
    case "Suggestion d'achat":
    case "Suggestion d'achat - Usager":
      tableName = 'tbl_suggestion_achat';
      break;
    default:
      console.log('Type de formulaire non reconnu:', formulaireType);
      return;
  }

  const cleaned = cleanEmptyFields(data);
  // Usagers à aviser envoyés vides : effacés (champ vidé, ou masqué selon le format — voir
  // item-formulaire). Les autres champs vides restent ignorés.
  for (const champ of ['usager_aviser_reservation', 'usager_aviser_activation']) {
    if (champ in data && !(champ in cleaned)) cleaned[champ] = null;
  }
  // Sécurité : ne garder que des clés qui sont de vraies colonnes de `tableName` (voir
  // util/db-columns.js) — `data` vient de req.body.specificData, entièrement client-fourni.
  const filteredData = await filterToTableColumns(tableName, cleaned, ['item_id']);

  if (Object.keys(filteredData).length === 0) {
    console.log('Aucune donnée spécifique à mettre à jour');
    return;
  }

  const checkQuery = `SELECT item_id FROM ${tableName} WHERE item_id = $1`;
  const checkResult = await client.query(checkQuery, [itemId]);
  
  if (checkResult.rows.length > 0) {
    const entries = Object.entries(filteredData);
    const setClause = entries.map(([key], i) => `${key} = $${i + 1}`).join(', ');
    const values = [...entries.map(([, val]) => val), itemId];
    
    const updateQuery = `
      UPDATE ${tableName}
      SET ${setClause}
      WHERE item_id = $${entries.length + 1}
    `;
    
    console.log(`Mise à jour dans ${tableName}`);
    await client.query(updateQuery, values);
    console.log(`Données spécifiques mises à jour dans ${tableName}`);
  } else {
    await insertSpecificData(client, itemId, formulaireType, filteredData);
  }
}

// Récupérer les données spécifiques
async function getSpecificData(client, itemId, formulaireType) {
  let tableName;
  
  switch(formulaireType) {
    case 'Modification et CCOL':
      tableName = 'tbl_modification_ccol';
      break;
    case 'Nouvel abonnement':
      tableName = 'tbl_nouvel_abonnement';
      break;
    case 'Nouvel achat unique':
      tableName = 'tbl_nouvel_achat_unique';
      break;
    case 'PEB Tipasa numérique':
      tableName = 'tbl_peb_tipasa_numerique';
      break;
    case 'Requête ACQ Accessibilité':
      tableName = 'tbl_requete_acq';
      break;
    case 'Springer':
      tableName = 'tbl_springer';
      break;
    case "Suggestion d'achat":
    case "Suggestion d'achat - Usager":
      tableName = 'tbl_suggestion_achat';
      break;
    default:
      return {};
  }
  
  try {
    const query = `SELECT * FROM ${tableName} WHERE item_id = $1`;
    const result = await client.query(query, [itemId]);
    
    if (result.rows.length > 0) {
      const { item_id, ...specificData } = result.rows[0];
      console.log(`Données spécifiques récupérées de ${tableName}`);
      return specificData;
    }
  } catch (error) {
    console.log(`Pas de données spécifiques dans ${tableName}:`, error.message);
  }
  
  return {};
}

console.log('Contrôleur items initialisé avec succès');

module.exports = itemsController;