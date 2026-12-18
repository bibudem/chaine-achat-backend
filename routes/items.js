const express = require('express');
const router = express.Router();
const PiecesJointesController = require('../controllers/pieces-jointes');
const { requireAuth, requireRole, requirePersonnel, requireAdmin, requireGestion } = require('../middleware/jwt.middleware');

console.log('🛣️ Initialisation des routes items...');

// Import du contrôleur avec gestion d'erreur
let itemsController;
try {
  itemsController = require('../controllers/items');
  console.log('✅ Contrôleur items chargé');
} catch (error) {
  console.error('❌ Erreur chargement contrôleur:', error.message);
  // Créer un contrôleur de secours
  itemsController = {
    postItems: (req, res) => res.status(500).json({ error: 'Contrôleur non disponible' }),
    putItems: (req, res) => res.status(500).json({ error: 'Contrôleur non disponible' }),
    deleteItems: (req, res) => res.status(500).json({ error: 'Contrôleur non disponible' }),
    consulterItems: (req, res) => res.status(500).json({ error: 'Contrôleur non disponible' }),
    getAllItems: (req, res) => res.status(500).json({ error: 'Contrôleur non disponible' }),
    searchItems: (req, res) => res.status(500).json({ error: 'Contrôleur non disponible' }),
    getItemsByType: (req, res) => res.status(500).json({ error: 'Contrôleur non disponible' }),
    getItemsByStatus: (req, res) => res.status(500).json({ error: 'Contrôleur non disponible' })
  };
}

// Vérifier que le contrôleur a les méthodes nécessaires
const requiredMethods = [
  'postItems', 
  'putItems', 
  'deleteItems', 
  'consulterItems',
  'getAllItems',
  'searchItems',
  'getItemsByType',
  'getItemsByStatus'
];

requiredMethods.forEach(method => {
  if (typeof itemsController[method] !== 'function') {
    console.error(`❌ Méthode manquante: ${method}`);
    itemsController[method] = (req, res) => 
      res.status(500).json({ error: `Méthode ${method} non implémentée` });
  }
});

// ==================== ROUTES CRUD ====================

// CREATE - Ajouter un nouvel item
router.post('/add', requireGestion, itemsController.postItems);

// READ - Consulter un item par ID
router.get('/fiche/:id', requirePersonnel, itemsController.consulterItems);

// UPDATE - Modifier un item
// Personnel : la décision ACQ et le choix de notice TDM (statut-decision) enregistrent ici.
router.put('/save/:id', requirePersonnel, itemsController.putItems);

// TechDoc Tri — « Suggestion d'achat transmise en bibliothèque » (page de décision) :
// cochée automatiquement à la décision de tri, modifiable par l'équipe de tri et les Admin.
router.put('/:id/techdoc-transmise', requireAuth, requireRole('TechDocTri', 'Admin', 'SuperAdmin'),
  (req, res) => itemsController.majTechdocTransmise(req, res));

// DELETE - Supprimer un item
router.delete('/delete/:id', requireAdmin, itemsController.deleteItems);

// ==================== ROUTES DE LISTING ====================

// GET ALL - Récupérer tous les items avec pagination
router.get('/all', requirePersonnel, itemsController.getAllItems);

// SEARCH - Rechercher des items
router.get('/search', requirePersonnel, itemsController.searchItems);

// Suggestions de saisie (valeurs déjà enregistrées) : ?champ=editeur&q=gal
router.get('/suggestions', requirePersonnel, itemsController.getSuggestions);

// FILTER BY TYPE - Filtrer par type de formulaire
router.get('/type/:type', requirePersonnel, itemsController.getItemsByType);

// FILTER BY STATUS - Filtrer par statut
router.get('/status/:status', requirePersonnel, itemsController.getItemsByStatus);

// ==================== PIÈCES JOINTES (admin) ====================
// Consultation/ajout direct sur la fiche item (avec ou sans réponse usager d'origine).
router.post('/:id/pieces-jointes', requirePersonnel,
  PiecesJointesController.uploadMiddleware,
  PiecesJointesController.uploadForItem);
router.get('/:id/pieces-jointes', requirePersonnel, PiecesJointesController.listByItem);

// ==================== ROUTE DE TEST ====================

// Route de test pour vérifier que les routes fonctionnent
router.get('/test', requirePersonnel, (req, res) => {
  res.json({
    message: 'Routes items fonctionnelles',
    database: 'PostgreSQL',
    timestamp: new Date().toISOString(),
    routes: {
      create: 'POST /items/add',
      read: 'GET /items/fiche/:id',
      update: 'PUT /items/save/:id',
      delete: 'DELETE /items/delete/:id',
      list: 'GET /items/all',
      search: 'GET /items/search?q=terme',
      byType: 'GET /items/type/:type',
      byStatus: 'GET /items/status/:status'
    }
  });
});

console.log('Routes items configurées avec succès');

module.exports = router;