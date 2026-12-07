const ReponsesModel = require('../models/reponses');
const { ROLES_PERSONNEL } = require('../middleware/jwt.middleware');
const { publicError } = require('../util/errors');
const config         = require('../config/config');
const { posterN8n, notifierEvenement } = require('../util/notifications-n8n');
const { STATUT_SUGGESTION_RECUE, STATUT_SUGGESTION_REFUSEE,
        RAISON_REFUS_AUTRE, RAISONS_REFUS_TRI } = require('../util/suggestions');

// Compléter une suggestion publique et la soumettre aux ACQ : équipe de tri + Admin.
const ROLES_COMPLETER_SUGGESTION = ['TechDocTri', 'Admin', 'SuperAdmin'];
// « Suggestion d'achat transmise en bibliothèque » : cochée automatiquement à la décision de
// tri, puis modifiable par l'équipe de tri et les Admin (voir aussi routes items/reponses).
const ROLES_TRANSMISE = ['TechDocTri', 'Admin', 'SuperAdmin'];
// Champs « TechDoc Tri » (transmise en bibliothèque, notes) : équipe de tri seulement (le
// SuperAdmin hérite de tous les accès).
const ROLES_SUIVI_TRI = ['TechDocTri', 'SuperAdmin'];
const ROLES_ADMIN     = ['Admin', 'SuperAdmin'];
// Formulaire réservé à son auteur : pas de modification par un collègue.
const TYPE_SUGGESTION = "Suggestion d'achat - Usager";

const ERREUR_STATUT_REFUS = 'Le statut « Suggestion refusée » est réservé aux suggestions dont l\'avis de tri est un refus.';

/** Vrai si le statut « Suggestion refusée » est demandé sans refus au tri. */
function _statutRefusInterdit(reponses, triStatut) {
  const statut = reponses?.baseData?.statut_bibliotheque ?? reponses?.statut_bibliotheque;
  return statut === STATUT_SUGGESTION_REFUSEE && triStatut !== 'refuse';
}

/** Vrai si la personne connectée est l'auteur de la demande (courriel de la session au
 *  moment de la saisie). */
function _estAuteur(demande, user) {
  const a = String(demande?.usager_courriel || '').trim().toLowerCase();
  const b = String(user?.email || '').trim().toLowerCase();
  return !!a && a === b;
}

/** Horodatage comparable (ms) d'une date de modification, null si absente. */
function _horodatage(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
}

const APP_URL = process.env.APP_URL || 'http://localhost:4200';

const N8N_SUGGESTION_URL          = config.n8n.suggestionUrl;
const N8N_NOUVEL_ACHAT_URL        = config.n8n.nouvelAchatUrl;
const N8N_NOUVEL_ABONNEMENT_URL   = config.n8n.nouvelAbonnementUrl;
const N8N_MODIFICATION_CCOL_URL   = config.n8n.modificationCcolUrl;
const N8N_PEB_TIPASA_URL          = config.n8n.pebTipasaUrl;
const N8N_REQUETE_ACQ_URL         = config.n8n.requeteAcqUrl;
const N8N_SUGGESTION_PUBLIQUE_URL = config.n8n.suggestionPubliqueUrl;

// Matérialise immédiatement l'item dans tbl_items (au lieu d'attendre l'ouverture de la
// notification) afin que la demande soit visible tout de suite dans Recherche/Rapport,
// avec ses valeurs par défaut (statut_bibliotheque/statut_acq). Non bloquant : si ça échoue,
// l'item sera quand même créé plus tard via le mécanisme existant (ouverture de la notification).
//
// Volontairement limité aux demandes déjà soumises aux ACQ (statut_bibliotheque =
// "Soumettre aux ACQ") : au-delà de ce statut, l'édition du brouillon est bloquée côté
// tbl_reponses (voir ReponsesModel.updateReponses), donc l'item matérialisé ne peut plus
// diverger. Un brouillon encore "Saisie en cours…" reste non matérialisé, comme avant,
// pour ne pas désynchroniser tbl_items si l'usager continue de le modifier (updateReponse
// ne met à jour que tbl_reponses, jamais l'item déjà créé).
function _estSoumise(baseData) {
  return baseData?.statut_bibliotheque === 'Soumettre aux ACQ';
}

async function _materialiserItem(reponseId, baseData, logKey) {
  if (!_estSoumise(baseData)) return null;
  try {
    const itemId = await ReponsesModel.creerItemDepuisReponse(reponseId);
    console.log(`✅ [${logKey}] item créé immédiatement — réponse #${reponseId} → item #${itemId}`);
    return itemId;
  } catch (err) {
    console.error(`⚠️  [${logKey}] création immédiate de l'item échouée pour la réponse #${reponseId}:`, err.message);
    return null;
  }
}

/** Date SQL → AAAA-MM-JJ (composantes locales, comme les renvoie le pilote pg). */
function _dateIso(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Valeur de l'item convertie au type de la valeur du formulaire ; undefined = garder. */
function _valeurItemPourFormulaire(actuelle, v) {
  if (v instanceof Date) v = _dateIso(v);
  if (v === null || v === undefined) return typeof actuelle === 'string' ? '' : null;
  if (actuelle === null || actuelle === undefined || actuelle === '') return v;
  if (typeof actuelle === 'number' && typeof v === 'string') return v.trim() !== '' && !isNaN(Number(v)) ? Number(v) : undefined;
  if (typeof actuelle === typeof v) return v;
  return undefined;
}

/** Demande renvoyée par les ACQ (item non soumis) : le JSON de la réponse date de la
 *  soumission. On le complète avec les valeurs actuelles de l'item pour que le demandeur
 *  reparte de l'état réel. Seule la réponse envoyée au client est modifiée. */
async function _prefillDepuisItem(row) {
  if (!row?.item_existe || row.item_statut_bibliotheque === 'Soumettre aux ACQ') return;
  try {
    const valeurs = await ReponsesModel.valeursItem(row.item_id_cree, row.type_formulaire);
    if (!valeurs) return;
    const reporter = (cible, sources) => {
      for (const k of Object.keys(cible)) {
        const src = sources.find(s => k in s);
        if (!src) continue;
        const v = _valeurItemPourFormulaire(cible[k], src[k]);
        if (v !== undefined) cible[k] = v;
      }
    };
    const r = row.reponses || {};
    if (r.baseData) {
      reporter(r.baseData, [valeurs.base]);
      if (r.specificData) reporter(r.specificData, [valeurs.specifique]);
      r.baseData.statut_bibliotheque = row.item_statut_bibliotheque;
      r.baseData.fonds_repartition = valeurs.repartition;
    } else {
      reporter(r, [valeurs.specifique, valeurs.base]);
      r.statut_bibliotheque = row.item_statut_bibliotheque;
    }
  } catch (err) {
    console.error(`Préremplissage depuis l'item #${row.item_id_cree} échoué :`, err.message);
  }
}

async function _creerFormulaire(req, res, typeFormulaire, n8nUrl, logKey) {
  const { usager_nom, usager_courriel, usager_statut, reponses } = req.body;
  if (!reponses?.baseData) return res.status(400).json({ error: 'reponses.baseData est requis.' });
  try {
    const row = await ReponsesModel.createFormulaire({
      type_formulaire: typeFormulaire, usager_nom, usager_courriel, usager_statut, reponses
    });
    const { baseData = {}, specificData = {} } = reponses;
    const itemId = await _materialiserItem(row.id, baseData, logKey);
    // Courriels (ACQ + accusé de réception) seulement pour une demande soumise aux ACQ : un
    // brouillon les déclenchera à sa soumission (voir patchReponses).
    if (_estSoumise(baseData)) {
      await posterN8n(n8nUrl, logKey, row.id, {
        id: row.id, item_id: itemId, type_formulaire: typeFormulaire,
        usager_nom, usager_courriel, usager_statut, baseData, specificData
      });
    }
    return res.status(201).json({ message: `${typeFormulaire} enregistré.`, id: row.id, dateA: row.dateA, item_id: itemId });
  } catch (err) {
    console.error(`[${logKey}] create:`, err);
    return res.status(500).json({ error: "Erreur lors de l'enregistrement." });
  }
}

const ReponsesController = {

  // ═══════════════════════════════════════════════════════════
  // SUGGESTION D'ACHAT
  // POST /reponses/suggestion
  // ═══════════════════════════════════════════════════════════
  async createSuggestion(req, res) {
    const { usager_nom, usager_courriel, usager_statut, reponses } = req.body;

    if (!reponses) {
      return res.status(400).json({ error: 'reponses est requis.' });
    }
    if (_statutRefusInterdit(reponses, null)) {
      return res.status(400).json({ error: ERREUR_STATUT_REFUS });
    }

    try {
      const row = await ReponsesModel.createSuggestion({
        usager_nom,
        usager_courriel,
        usager_statut,
        reponses
      });

      // Suggestion est en format plat (pas de baseData/specificData) : statut_bibliotheque
      // est directement sur `reponses` — même mécanisme que les 5 autres types de formulaire
      // (voir _materialiserItem, plus haut) pour matérialiser l'item dès la soumission si
      // "Soumettre aux ACQ" est déjà choisi.
      const itemId = await _materialiserItem(row.id, reponses, 'suggestion');

      // Notifier n8n /suggestion (attendu : voir posterN8n) — seulement si soumise aux ACQ ; un
      // brouillon est notifié à sa soumission (voir patchReponses).
      if (_estSoumise(reponses)) {
        await posterN8n(N8N_SUGGESTION_URL, 'suggestion', row.id, {
          id:              row.id,
          item_id:         itemId,
          type_formulaire: "Suggestion d'achat - Usager",
          usager_nom,
          usager_courriel,
          usager_statut,
          reponses
        });
      }

      return res.status(201).json({
        message: 'Suggestion enregistrée.',
        id:      row.id,
        dateA:   row.dateA,
        item_id: itemId
      });

    } catch (err) {
      console.error('[suggestion] createSuggestion:', err);
      return res.status(500).json({ error: "Erreur lors de l'enregistrement." });
    }
  },

  // ═══════════════════════════════════════════════════════════
  // SUGGESTION PUBLIQUE (communauté UdeM, formulaire /suggestion-public)
  // POST /reponses/suggestion-publique — requireAuth
  // L'identité vient du JWT, jamais du corps de la requête : c'est elle qui recevra les
  // courriels de décision (tri, puis ACQ). Pas d'item ni de courriel aux ACQ ici : la demande
  // attend d'abord le tri de l'équipe TechDoc (voir decisionTri).
  // ═══════════════════════════════════════════════════════════
  async createSuggestionPublique(req, res) {
    const { usager_statut, reponses } = req.body;
    if (!reponses) return res.status(400).json({ error: 'reponses est requis.' });

    const usager_nom      = `${req.user.prenom || ''} ${req.user.nom || ''}`.trim();
    const usager_courriel = req.user.email;
    if (!usager_courriel) return res.status(400).json({ error: 'Courriel introuvable dans la session.' });

    try {
      const row = await ReponsesModel.createSuggestionPublique({
        usager_nom,
        usager_courriel,
        usager_statut,
        reponses: {
          ...reponses,
          demandeur:           usager_nom,
          usager_nom,
          usager_courriel,
          // Statut par défaut d'une suggestion publique, en attente du tri TechDoc (même valeur
          // que STATUT_SUGGESTION_RECUE côté frontend, lib/ListeChoixOptions.ts).
          statut_bibliotheque: STATUT_SUGGESTION_RECUE,
        }
      });

      // n8n /suggestion-publique (attendu : voir posterN8n) : accusé de réception au demandeur +
      // notification à la BAL TechDoc (BAL_TECHDOC, configurée dans n8n). Pas le webhook
      // /suggestion, qui écrit aux ACQ — ils ne sont concernés qu'une fois la suggestion soumise.
      await posterN8n(N8N_SUGGESTION_PUBLIQUE_URL, 'suggestion-publique', row.id, {
        id:               row.id,
        type_formulaire:  "Suggestion d'achat - Usager",
        source:           'publique',
        usager_nom,
        usager_courriel,
        usager_statut,
        reponses,
      });

      return res.status(201).json({ message: 'Suggestion enregistrée.', id: row.id, dateA: row.dateA });
    } catch (err) {
      console.error('[suggestion-publique] create:', err);
      return res.status(500).json({ error: "Erreur lors de l'enregistrement." });
    }
  },

  // ═══════════════════════════════════════════════════════════
  // TRI DES SUGGESTIONS PUBLIQUES (équipe TechDoc)
  // GET /reponses/tri?statut=a_trier|a_completer|soumise|refuse|refus_envoye&search=&limit=&offset=
  // ═══════════════════════════════════════════════════════════
  async listTri(req, res) {
    const STATUTS_VALIDES = ['a_trier', 'a_completer', 'soumise', 'refuse', 'refus_envoye'];
    try {
      const limit  = Math.min(Math.max(parseInt(req.query.limit)  || 20, 1), 100);
      const offset = Math.max(parseInt(req.query.offset) || 0, 0);
      const statut = STATUTS_VALIDES.includes(req.query.statut) ? req.query.statut : null;
      const [result, aTrier] = await Promise.all([
        ReponsesModel.findTri({
          statut, limit, offset,
          ordre: ['date_desc', 'date_asc'].includes(req.query.ordre) ? req.query.ordre : null,
          search: req.query.search || null,
        }),
        ReponsesModel.countATrier(),
      ]);
      res.json({ ...result, a_trier: aTrier });
    } catch (err) {
      console.error('[tri] listTri:', err);
      res.status(500).json({ error: 'Erreur lors de la récupération des suggestions.' });
    }
  },

  // PUT /reponses/:id/tri  { decision: 'accepte'|'refuse', raison, commentaire }
  // La décision de tri est un AVIS de l'équipe TechDoc. La suggestion se complète ensuite et se
  // soumet aux ACQ, qui voient l'avis et prennent la décision finale ; après un refus, elle peut
  // aussi être fermée au statut « Suggestion refusée » (voir patchReponses). Raison obligatoire
  // pour un refus ; commentaire obligatoire pour la raison « Autre ». Aucun courriel ici.
  async decisionTri(req, res) {
    const { id } = req.params;
    const decision    = req.body?.decision;
    const raison      = (req.body?.raison || '').trim() || null;
    const commentaire = (req.body?.commentaire || '').trim() || null;
    // Modification d'un avis déjà rendu (permise tant que la suggestion n'est pas soumise aux ACQ).
    const modifier    = req.body?.modifier === true;
    // Notes internes de l'équipe TechDoc — saisies en même temps que la décision de tri (voir
    // tri-suggestions.component.ts), reportées dans tbl_reponses.reponses pour suivre la
    // suggestion même si elle n'est pas (encore) matérialisée en item.
    // Réservées à l'équipe de tri : quand un Admin rend la décision (supervision), les notes
    // déjà enregistrées sont conservées (voir majSuiviTri dans le modèle). « Transmise en
    // bibliothèque » est cochée automatiquement par le modèle, quel que soit le rôle.
    const suiviTri = ROLES_SUIVI_TRI.includes(req.user?.role);
    const techdocTriNotes = suiviTri ? ((req.body?.techdoc_tri_notes || '').trim() || null) : null;

    if (!['accepte', 'refuse'].includes(decision)) {
      return res.status(400).json({ error: "Décision invalide (attendu : 'accepte' ou 'refuse')." });
    }
    if (decision === 'refuse' && !RAISONS_REFUS_TRI.includes(raison)) {
      return res.status(400).json({ error: 'Choisissez la raison du refus.' });
    }
    if (decision === 'refuse' && raison === RAISON_REFUS_AUTRE && !commentaire) {
      return res.status(400).json({ error: 'Précisez la raison du refus dans le commentaire.' });
    }
    if (commentaire && commentaire.length > 2000) {
      return res.status(400).json({ error: 'Le commentaire ne doit pas dépasser 2000 caractères.' });
    }
    if (techdocTriNotes && techdocTriNotes.length > 2000) {
      return res.status(400).json({ error: 'Les notes TechDoc ne doivent pas dépasser 2000 caractères.' });
    }

    try {
      const parNom = `${req.user.prenom || ''} ${req.user.nom || ''}`.trim() || req.user.email;
      const { updated, existant } = await ReponsesModel.decisionTri({
        id, decision, raison, commentaire, par: req.user.email, parNom,
        techdocTriNotes, majSuiviTri: suiviTri, modifier,
      });

      if (!updated) {
        if (!existant) return res.status(404).json({ error: 'Suggestion introuvable.' });
        if (!existant.tri_statut) return res.status(400).json({ error: "Cette demande n'est pas une suggestion publique." });
        if (modifier) {
          return res.status(409).json({
            error: "L'avis ne peut plus être modifié : la suggestion a été soumise aux ACQ.",
            tri_statut: existant.tri_statut,
          });
        }
        return res.status(409).json({
          error: `Cette suggestion a déjà été traitée${existant.tri_par_nom ? ` par ${existant.tri_par_nom}` : ''}.`,
          tri_statut: existant.tri_statut,
        });
      }

      // Aucun courriel ici (acceptée ou refusée) : les ACQ sont avisés quand la suggestion leur
      // est soumise (événement 'suggestion-soumise-acq', voir patchReponses), puis le demandeur
      // et l'équipe de tri reçoivent la confirmation de fin de traitement des ACQ.
      return res.json({ success: true, data: updated });
    } catch (err) {
      console.error('[tri] decisionTri:', err);
      return res.status(500).json({ error: "Erreur lors de l'enregistrement de la décision." });
    }
  },

  // PUT /reponses/:id/techdoc-transmise — « transmise en bibliothèque » depuis la page de
  // décision, tant que la suggestion n'est pas un item (sinon PUT /items/:id/techdoc-transmise).
  async majTechdocTransmise(req, res) {
    const id        = Number(req.params.id);
    const transmise = req.body?.techdoc_suggestion_transmise;
    if (!Number.isInteger(id) || typeof transmise !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Paramètres invalides.' });
    }
    try {
      const updated = await ReponsesModel.majTechdocTransmise(id, transmise);
      if (!updated) return res.status(404).json({ success: false, error: 'Suggestion introuvable.' });
      return res.json({ success: true, data: updated });
    } catch (err) {
      console.error('[techdoc] majTechdocTransmise:', err);
      return res.status(500).json({ success: false, error: "Erreur lors de l'enregistrement." });
    }
  },

  // ═══════════════════════════════════════════════════════════
  // NOUVEL ACHAT UNIQUE
  // POST /reponses/nouvel-achat
  // ═══════════════════════════════════════════════════════════
  async createNouvelAchat(req, res) {
    const { usager_nom, usager_courriel, usager_statut, reponses } = req.body;

    if (!reponses?.baseData) {
      return res.status(400).json({ error: 'reponses.baseData est requis.' });
    }

    try {
      const row = await ReponsesModel.createNouvelAchat({
        usager_nom,
        usager_courriel,
        usager_statut,
        reponses   // { baseData, specificData }
      });

      // Extraire baseData et specificData depuis reponses
      const baseData = reponses.baseData || {};
      const specificData = reponses.specificData || {};

      const itemId = await _materialiserItem(row.id, baseData, 'nouvel-achat');

      // Notifier n8n /nouvel-achat (attendu : voir posterN8n) — seulement si soumise aux ACQ ;
      // un brouillon est notifié à sa soumission (voir patchReponses).
      if (_estSoumise(baseData)) {
        await posterN8n(N8N_NOUVEL_ACHAT_URL, 'nouvel-achat', row.id, {
          id:              row.id,
          item_id:         itemId,
          type_formulaire: 'Nouvel achat unique',
          usager_nom,
          usager_courriel,
          usager_statut,
          baseData,
          specificData
        });
      }

      return res.status(201).json({
        message: 'Nouvel achat unique enregistré.',
        id:      row.id,
        dateA:   row.dateA,
        item_id: itemId
      });

    } catch (err) {
      console.error('[nouvel-achat] createNouvelAchat:', err);
      return res.status(500).json({ error: "Erreur lors de l'enregistrement." });
    }
  },

  // ═══════════════════════════════════════════════════════════
  // NOUVEAUX TYPES DE FORMULAIRES
  // POST /reponses/nouvel-abonnement
  // POST /reponses/modification-ccol
  // POST /reponses/peb-tipasa
  // POST /reponses/requete-acq
  // ═══════════════════════════════════════════════════════════

  async createNouvelAbonnement(req, res) {
    return _creerFormulaire(req, res, 'Nouvel abonnement', N8N_NOUVEL_ABONNEMENT_URL, 'nouvel-abonnement');
  },

  async createModificationCcol(req, res) {
    return _creerFormulaire(req, res, 'Modification et CCOL', N8N_MODIFICATION_CCOL_URL, 'modification-ccol');
  },

  async createPebTipasa(req, res) {
    return _creerFormulaire(req, res, 'PEB Tipasa numérique', N8N_PEB_TIPASA_URL, 'peb-tipasa');
  },

  async createRequeteAcq(req, res) {
    return _creerFormulaire(req, res, 'Requête ACQ Accessibilité', N8N_REQUETE_ACQ_URL, 'requete-acq');
  },

  // ═══════════════════════════════════════════════════════════
  // CRÉER L'ITEM DEPUIS UNE RÉPONSE
  // POST /reponses/:id/creer-item
  // Idempotent — retourne l'item_id existant si déjà créé.
  // ═══════════════════════════════════════════════════════════
  async creerItem(req, res) {
    const reponseId = parseInt(req.params.id, 10);
    if (!reponseId) return res.status(400).json({ success: false, error: 'id invalide.' });
    try {
      const itemId = await ReponsesModel.creerItemDepuisReponse(reponseId);
      res.json({ success: true, item_id: itemId, reponse_id: reponseId });
    } catch (err) {
      console.error('[creerItem]', err.message);
      res.status(500).json({ success: false, error: publicError(err) });
    }
  },

  // ═══════════════════════════════════════════════════════════

  // LECTURE (commun)
  // ═══════════════════════════════════════════════════════════

  // GET /reponses/profil?email= — historique des demandes d'un demandeur (Mes demandes)
  async getByEmail(req, res) {
    const { email } = req.query;
    if (!email) return res.status(400).json({ error: 'Paramètre email requis.' });
    try {
      const rows = await ReponsesModel.findByEmail(email);
      res.json({ data: rows });
    } catch (err) {
      console.error('[profil] getByEmail:', err);
      res.status(500).json({ error: 'Erreur lors de la récupération des demandes.' });
    }
  },

  // GET /reponses/public — toutes les demandes du système, en lecture seule (profil Usager).
  // Voir ReponsesModel.findAllPublic : ne renvoie volontairement aucune information
  // personnelle (nom/courriel du demandeur), financière, ou note interne.
  async getAllPublic(req, res) {
    try {
      const limit  = Math.min(Math.max(parseInt(req.query.limit)  || 25, 1), 100);
      const offset = Math.max(parseInt(req.query.offset) || 0, 0);
      const { search, type_formulaire, bibliotheque, dateDebut, dateFin, statut, collaboration } = req.query;
      const result = await ReponsesModel.findAllPublic({
        limit, offset,
        search:           search           || null,
        type_formulaire:  type_formulaire  || null,
        bibliotheque:     bibliotheque      || null,
        dateDebut:        dateDebut         || null,
        dateFin:          dateFin           || null,
        statut:           statut            || null,
        collaboration:    collaboration === '1' || collaboration === 'true',
      });
      res.json(result);
    } catch (err) {
      console.error('[public] getAllPublic:', err);
      res.status(500).json({ error: 'Erreur lors de la récupération des demandes.' });
    }
  },

  async getPending(req, res) {
    const limit        = Math.min(parseInt(req.query.limit) || 5, 20);
    const statut_field = req.query.statut_field || null;
    const statut_value = req.query.statut_value || null;
    try {
      const result = await ReponsesModel.getPending(limit, statut_field, statut_value);
      res.json(result);
    } catch (err) {
      console.error('[pending] getPending:', err);
      res.status(500).json({ error: 'Erreur lors de la récupération des réponses en attente.' });
    }
  },

  async getAll(req, res) {
    const { type, statut, suivi_acq } = req.query;
    const page   = Math.max(1, parseInt(req.query.page) || 1);
    const limit  = Math.min(500, Math.max(1, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;
    try {
      const { rows, total } = await ReponsesModel.findAll({ type, statut, suivi_acq, limit, offset });
      res.json({ data: rows, total, page: parseInt(page), limit: parseInt(limit) });
    } catch (err) {
      console.error('[commun] getAll:', err);
      res.status(500).json({ error: 'Erreur lors de la récupération de toutes les réponses.' });
    }
  },

  // ═══════════════════════════════════════════════════════════
  // SUPPRESSION PAR L'USAGER
  // DELETE /reponses/:id
  // Autorisé uniquement si aucun avis ACQ n'est encore pris.
  // ═══════════════════════════════════════════════════════════
  async supprimer(req, res) {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'id invalide.' });
    try {
      // Un collègue peut compléter et soumettre une demande, pas la supprimer.
      const demande = await ReponsesModel.findById(id);
      if (demande && !_estAuteur(demande, req.user) && !ROLES_ADMIN.includes(req.user?.role)) {
        return res.status(403).json({ error: 'Seule la personne qui a saisi la demande peut la supprimer.' });
      }
      const deleted = await ReponsesModel.deleteById(id);
      if (!deleted) return res.status(404).json({ error: 'Demande introuvable ou déjà traitée.' });
      return res.status(204).send();
    } catch (err) {
      console.error('[supprimer]', err);
      return res.status(500).json({ error: 'Erreur lors de la suppression.' });
    }
  },

  async getById(req, res) {
    try {
      const row = await ReponsesModel.findById(req.params.id);
      if (!row) return res.status(404).json({ error: 'Réponse non trouvée.' });
      // Normaliser reponses : toujours envoyer un objet au frontend (la colonne peut être TEXT)
      if (typeof row.reponses === 'string') {
        try { row.reponses = JSON.parse(row.reponses); } catch (e) { row.reponses = {}; }
      }
      await _prefillDepuisItem(row);
      res.json(row);
    } catch (err) {
      res.status(500).json({ error: 'Erreur lors de la récupération.' });
    }
  },

  async patchReponses(req, res) {
    const { id } = req.params;
    const { reponses } = req.body;
    if (!reponses) return res.status(400).json({ error: 'Corps requis : { reponses }' });
    try {
      // État avant modification : sert à détecter qu'une suggestion publique acceptée vient
      // d'être soumise aux ACQ (item pas encore créé avant cet appel).
      const avant = await ReponsesModel.findById(id);

      // Suggestion publique : seules l'équipe de tri et les Admin la complètent et la soumettent
      // aux ACQ ; les autres rôles n'y ont accès qu'en lecture.
      const role = req.user?.role;
      if (avant?.tri_statut && !ROLES_COMPLETER_SUGGESTION.includes(role)) {
        return res.status(403).json({ error: 'Seules l\'équipe de tri et les Admin peuvent modifier une suggestion publique.' });
      }
      // Demande d'un collègue (travail en collaboration) : réservée au personnel, et jamais pour
      // une suggestion d'achat, qui reste à son auteur (et aux Admin).
      if (avant && !avant.tri_statut && !_estAuteur(avant, req.user)) {
        if (!ROLES_PERSONNEL.includes(role)) {
          return res.status(403).json({ error: 'Vous ne pouvez modifier que vos propres demandes.' });
        }
        if (avant.type_formulaire === TYPE_SUGGESTION && !ROLES_ADMIN.includes(role)) {
          return res.status(403).json({ error: 'Une suggestion d\'achat ne peut être modifiée que par la personne qui l\'a saisie.' });
        }
      }
      // Deux personnes sur la même demande : la version chargée (date_modification) doit être
      // encore la dernière, sinon on refuse plutôt que d'écraser le travail de l'autre.
      if (avant && 'version' in req.body && _horodatage(req.body.version) !== _horodatage(avant.date_modification)) {
        return res.status(409).json({
          error: 'Cette demande a été modifiée entre-temps' +
                 (avant.modifie_par_nom ? ` par ${avant.modifie_par_nom}` : '') +
                 '. Rechargez la page pour voir la dernière version.',
        });
      }
      // Champs « TechDoc Tri » (Suggestion d'achat, format plat) — valeurs existantes conservées
      // pour les rôles qui n'y ont pas droit : « transmise en bibliothèque » (cochée
      // automatiquement à la décision de tri) est modifiable par l'équipe de tri et les Admin ;
      // les notes, par l'équipe de tri seulement.
      const prec = typeof avant?.reponses === 'string' ? JSON.parse(avant.reponses) : (avant?.reponses || {});
      const champsConserves = [
        ...(ROLES_TRANSMISE.includes(role) ? [] : ['techdoc_suggestion_transmise']),
        ...(ROLES_SUIVI_TRI.includes(role) ? [] : ['techdoc_tri_notes']),
      ];
      for (const champ of champsConserves) {
        if (champ in reponses || champ in prec) reponses[champ] = prec[champ] ?? null;
      }

      // « Suggestion refusée » ferme la suggestion sans la soumettre aux ACQ ; réservé à un
      // refus au tri.
      // TODO notifications : usager ou BAL selon la raison du refus.
      if (_statutRefusInterdit(reponses, avant?.tri_statut)) {
        return res.status(400).json({ error: ERREUR_STATUT_REFUS });
      }

      // Commentaire de tri pour les ACQ (colonne tri_commentaire, pas dans le JSON) : modifiable
      // par l'équipe de tri sur une suggestion triée ; obligatoire pour un refus « Autre ».
      let triCommentaire;
      if ('tri_commentaire' in reponses) {
        const brut = reponses.tri_commentaire;
        delete reponses.tri_commentaire;
        if (['accepte', 'refuse'].includes(avant?.tri_statut) && ROLES_SUIVI_TRI.includes(role)) {
          triCommentaire = (typeof brut === 'string' ? brut.trim() : '') || null;
          if (avant.tri_statut === 'refuse' && avant.tri_raison_refus === RAISON_REFUS_AUTRE && !triCommentaire) {
            return res.status(400).json({ error: 'Précisez la raison du refus dans le commentaire.' });
          }
          if (triCommentaire && triCommentaire.length > 2000) {
            return res.status(400).json({ error: 'Le commentaire ne doit pas dépasser 2000 caractères.' });
          }
        }
      }

      const u = req.user || {};
      const updated = await ReponsesModel.updateReponses(id, reponses, {
        nom: [u.prenom, u.nom].filter(Boolean).join(' ') || u.email || null,
        courriel: u.email || null,
      });
      if (!updated) return res.status(403).json({ error: 'Modification non autorisée ou demande introuvable.' });
      if (triCommentaire !== undefined) await ReponsesModel.majTriCommentaire(id, triCommentaire);
      // Une demande déjà existante (brouillon) qu'on bascule à "Soumettre aux ACQ" lors d'une
      // modification doit elle aussi être matérialisée immédiatement, comme à la création.
      // Suggestion d'achat est en format plat (pas de reponses.baseData) — statut_bibliotheque
      // est alors directement sur reponses.
      let itemId = await _materialiserItem(id, reponses.baseData || reponses, 'patch-reponses');

      // Demande renvoyée par les ACQ (item existant non soumis, sinon updateReponses aurait
      // refusé) : l'item est mis à jour ; s'il est soumis de nouveau, les ACQ sont avisés.
      let resoumise = false;
      if (avant?.item_id_cree && avant.item_existe) {
        try {
          itemId = await ReponsesModel.synchroniserItemDepuisReponse(id, [u.prenom, u.nom].filter(Boolean).join(' ') || u.email || null);
          resoumise = _estSoumise(reponses.baseData || reponses);
          if (resoumise) console.log(`[patch-reponses] demande #${id} soumise de nouveau aux ACQ (item #${itemId})`);
        } catch (err) {
          console.error(`[patch-reponses] mise à jour de l'item échouée pour la réponse #${id}:`, err.message);
          return res.status(500).json({ error: 'La demande a été enregistrée, mais l\'item n\'a pas pu être mis à jour. Veuillez réessayer.' });
        }
      }

      // Suggestion publique triée par TechDoc (acceptée ou refusée — simple avis), soumise aux
      // ACQ à l'instant : les ACQ en sont avisés (BAL ACQ), avec l'avis de tri. Ils n'avaient reçu
      // aucun courriel à l'envoi initial — la suggestion passait d'abord par le tri.
      if (itemId && avant && ['accepte', 'refuse'].includes(avant.tri_statut) && (!avant.item_id_cree || resoumise)) {
        await notifierEvenement('suggestion-soumise-acq', id, {
          id:              Number(id),
          item_id:         itemId,
          type_formulaire: avant.type_formulaire,
          usager_nom:      avant.usager_nom,
          usager_courriel: avant.usager_courriel,
          usager_statut:   avant.usager_statut,
          tri_par_nom:     avant.tri_par_nom,
          tri_statut:      avant.tri_statut,
          tri_commentaire: avant.tri_commentaire,
          reponses,
        });
      } else if (itemId && avant && !avant.tri_statut && (!avant.item_id_cree || resoumise)) {
        // Brouillon interne soumis aux ACQ à l'instant : mêmes courriels qu'une demande soumise
        // dès sa création (BAL ACQ + accusé de réception à la personne qui l'a saisie).
        await notifierEvenement('demande-soumise-acq', id, {
          id:              Number(id),
          item_id:         itemId,
          type_formulaire: avant.type_formulaire,
          usager_nom:      avant.usager_nom,
          usager_courriel: avant.usager_courriel,
          usager_statut:   avant.usager_statut,
          reponses,
        });
      }

      res.json({ success: true, item_id: itemId, date_modification: updated.date_modification });
    } catch (err) {
      console.error('[patchReponses]', err);
      res.status(500).json({ error: 'Erreur lors de la mise à jour.' });
    }
  }
};

module.exports = ReponsesController;