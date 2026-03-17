# Rapport d'analyse de la couverture de tests - Murya Backend

## Vue d'ensemble du projet

Le projet **murya_backend** est une API Node.js/Express en TypeScript pour une plateforme d'apprentissage (learning platform). Il comprend 73 fichiers source (~15 300 lignes) et 8 fichiers de tests (~5 100 lignes), utilisant le module natif `node:test` comme framework de test.

---

## 1. Inventaire des suites de tests

### Tests unitaires (`backend.unit.test.ts`) - 17 tests

| Test | Module testé | Verdict |
|------|-------------|---------|
| resolveErrorCode | serviceError.ts | Mapping status → code d'erreur |
| sendHandledError (4xx) | serviceError.ts | Erreurs explicites sans log |
| sendHandledError (5xx) | serviceError.ts | Erreurs inattendues avec log |
| assertSelfOrAdmin | common.ts | Self-access, admin, rejet 401/403 |
| authenticateToken (nominal) | common.ts | Hydratation req.user depuis DB |
| authenticateToken (inactif) | common.ts | Refus utilisateur désactivé |
| checkPermissions | common.ts | Vérification permissions RBAC |
| requireAdmin | common.ts | Admin autorisé, non-admin rejeté |
| listModules (invalid limit) | modules.controllers | Validation limite invalide |
| listUserModules (self-access) | modules.controllers | Accès propre utilisateur |
| listUserModules (cross-user) | modules.controllers | Rejet accès inter-utilisateurs |
| listUserModules (service error) | modules.controllers | Propagation erreur SERVICE |
| reorderUserLandingModules (duplicates) | modules.controllers | Rejet IDs dupliqués |
| listUserLandingModulesAudit (invalid date) | modules.controllers | Rejet date invalide |
| purchaseReward (retry P2034) | rewards.services | Retry conflit sérialisable |
| purchaseReward (max retries → 409) | rewards.services | Conflit après max tentatives |
| purchaseReward (idempotency P2002) | rewards.services | Fallback idempotence |

### Tests d'intégration HTTP (`backend.integration.test.ts`) - 5 tests

| Test | Endpoint | Verdict |
|------|----------|---------|
| GET /api/modules limit=0 | Modules | Validation 400 |
| GET /api/users/:userId/modules (no auth) | Modules | 401 AUTH_REQUIRED |
| GET /api/users/:userId/modules (authed) | Modules | 200 avec données |
| GET /api/users/:userId/modules (cross-user) | Modules | 403 FORBIDDEN |
| POST /api/rewards/:id/purchase (full flow + audit) | Rewards | 201 avec audit log |

### Tests d'intégration workflow (`backend.workflow.integration.test.ts`) - 3 sous-tests

| Flow testé | Couverture |
|------------|-----------|
| Auth & profile | Register, signin, credentials invalides, update profile, persistance DB |
| Job scope | Set current job, positioning quizzes (x5), daily quiz, SSE realtime, resources (open/read/like), competency profile, leaderboard |
| Job family | Set family, selected jobs, empty selection rejet, update selection, single CURRENT track |

### Tests endpoint Auth (`auth.endpoint.test.ts`) - 12 scénarios

| Scénario | Verdict |
|----------|---------|
| POST /api/auth/register (nominal) | 201 + tokens |
| POST /api/auth/register (duplicate) | 409 CONFLICT |
| POST /api/auth/register (invalid payload) | 400 |
| POST /api/auth/signin (nominal) | 200 + tokens |
| POST /api/auth/signin (invalid creds) | 401 |
| POST /api/auth/signin (invalid payload) | 400 |
| POST /api/auth/refresh (rotation) | 200 + nouveau token |
| POST /api/auth/refresh (no token) | 400 |
| POST /api/auth/refresh (revoked) | 401 |
| GET /api/auth/me (no auth) | 401 |
| GET /api/auth/me (authed) | 200 profil |
| PUT /api/auth/me (update) | 200 persisté |
| PUT /api/auth/me/language | 200 + rejet code inconnu |

### Tests endpoint UserJobs Track (`userJobs.track.endpoint.test.ts`) - 10 scénarios

| Scénario | Verdict |
|----------|---------|
| GET /api/userJobs/current (no auth) | 401 |
| GET /api/userJobs/current (no track) | 200 null |
| POST current/:jobId (unknown) | 404 |
| POST current/:jobId (create JOB) | 200 scope JOB |
| GET current (after create) | 200 JOB track |
| POST current/family/:id (unknown) | 404 |
| POST current/family/:id (create) | 200 JOB_FAMILY |
| Switch JOB → JOB_FAMILY | Single CURRENT, ancien PAST |
| PUT selected-jobs (empty/invalid/cross-user) | 400/404 |
| PUT selected-jobs (valid) | 200 persisté |

### Tests endpoint Quiz & Realtime (`userJobs.quiz-realtime.endpoint.test.ts`) - 8 scénarios

| Scénario | Verdict |
|----------|---------|
| GET quiz (no auth) | 401 |
| GET quiz (positioning) | 200 POSITIONING |
| POST quiz (invalid answers) | 400 |
| POST quiz (unknown quiz) | 404 |
| POST quiz (mismatched job) | 404 |
| Complete 5 POSITIONING | Progression + ledger + competencies |
| Repost completed quiz | Idempotent (pas de double reward) |
| Daily quiz + SSE event | DAILY quiz + progress.updated event |

### Tests ranking (`previewCompetencyProfile.test.ts`) - 3 assertions

Tests de `selectRankingNeighbors`: single user, top position, middle position.

---

## 2. Matrice de couverture : Code source vs Tests

### Services

| Service | Unit | Integration HTTP | Workflow | Endpoint dédié | Couverture |
|---------|------|-----------------|----------|----------------|------------|
| auth.services | - | - | Register/signin | 12 scénarios | Bonne |
| rewards.services | 3 tests (retry, conflict, idempotency) | 2 tests (purchase flow + idempotent) | - | - | Moyenne |
| modules.services | 5 tests (via controller) | 4 tests | Landing modules flow | - | Bonne |
| user_jobs.services | - | - | Job/family flows | 10 scénarios | Bonne |
| jobs.services | - | - | Indirect (via workflow) | - | Faible |
| quests.services | - | - | Indirect (positioning quests) | - | Faible |
| resources.services | - | - | Open/read/like flow | - | Moyenne |
| competencies.services | - | - | Indirect (profile) | - | Faible |
| search.services | - | - | - | - | Aucune |
| upload.services | - | - | - | - | Aucune |
| address.services | - | - | - | - | Aucune |
| audit_logs.services | - | 1 test (via purchase) | - | - | Faible |

### Controllers

| Controller | Testé ? | Couverture |
|------------|---------|------------|
| auth.controllers | Oui (endpoint tests) | Bonne |
| rewards.controllers | Oui (unit + integration) | Moyenne |
| modules.controllers | Oui (unit + integration) | Bonne |
| user_jobs.controllers | Oui (endpoint + workflow) | Bonne |
| jobs.controllers | Non | Aucune |
| quests.controllers | Non | Aucune |
| resources.controllers | Partiellement (workflow) | Faible |
| competencies.controllers | Non | Aucune |
| search.controllers | Non | Aucune |
| upload.controllers | Non | Aucune |
| health.controllers | Non | Aucune |
| admin.rewards.controllers | Non | Aucune |

### Utilitaires

| Utilitaire | Testé ? | Couverture |
|-----------|---------|------------|
| serviceError.ts | Oui (3 tests) | Bonne |
| common.ts | Oui (5 tests) | Bonne |
| currencyLedger.ts | Mocké seulement | Aucune (en direct) |
| rewards.ts (voucher) | Mocké seulement | Aucune (en direct) |
| ranking.ts | Oui (3 assertions) | Partielle |
| helpers.ts | Non | Aucune |
| waveform.ts | Non | Aucune |
| address.ts | Non | Aucune |

### Middleware

| Middleware | Testé ? | Couverture |
|-----------|---------|------------|
| auth.ts (validation) | Indirect (via endpoint tests) | Partielle |
| i18n.ts | Mocké dans unit tests | Faible |
| auditLog.ts | 1 assertion (workflow) | Faible |

### Realtime

| Composant | Testé ? | Couverture |
|-----------|---------|------------|
| realtimeBus.ts | Via workflow + endpoint tests | Moyenne |
| realtime.controller.ts | 1 test auth, 1 test event | Partielle |
| sse.helpers.ts | Non (directement) | Aucune |

---

## 3. Cas d'usage non couverts (lacunes critiques)

### Priorite HAUTE - Logique metier non testee

1. **search.services / search.controllers** : La recherche globale n'a aucun test. Cela inclut le timeout par section avec `Promise.race()`, la recherche multi-champs, et la degradation gracieuse quand une section echoue. Un bug dans le timeout ou le parsing des resultats passerait inapercu.

2. **upload.services / upload.controllers** : Zero test pour l'upload de fichiers. La protection contre le path traversal (`..` dans les chemins) est un point de securite critique non verifie.

3. **admin.rewards.controllers** : L'administration des rewards (creation, mise a jour, ajustement stock, remboursement) n'est pas testee. Les operations `refundPurchase` et `adjustRewardStock` manipulent le ledger de diamants sans verification.

4. **jobs.services (createJobWithCompetencies)** : L'import de jobs avec detection de doublons par distance de Levenshtein (seuil 0.82) n'est pas teste. La validation "exactement 5 familles de competences par job" non plus.

5. **quests.services (trackEvent, updateLoginStreak)** : Le systeme de quetes et sa logique de progression evenementielle n'est teste qu'indirectement via les workflows. Les cas limites comme les fuseaux horaires invalides, les quetes one-shot, les pre-requis de quetes et les fenetres temporelles (daily/weekly/monthly) ne sont pas testes unitairement.

### Priorite MOYENNE - Cas limites non verifies

6. **purchaseReward - stock insuffisant** : Le test de retry sur conflit serialisable est present, mais le cas "stock = 0" (OUT_OF_STOCK) et "diamants insuffisants" (NOT_ENOUGH_DIAMONDS) n'ont pas de test unitaire dedie.

7. **purchaseReward - fulfillment EXTERNAL** : Seul le mode LOCAL est teste. Le mode EXTERNAL (avec providerKey et externalProductId) n'est pas couvert.

8. **auth.services - device-only login** : Les tests d'auth couvrent email+password mais pas le login par device ID seul (sans mot de passe), qui est un chemin distinct dans la logique.

9. **modules.services - cursor pagination** : La pagination par curseur base64 n'est testee qu'a travers des appels HTTP simples. Le decodage de curseurs malformes, les offsets au-dela des donnees, et les curseurs expires ne sont pas testes.

10. **i18n / translate** : La chaine de fallback (header → preference utilisateur → defaut "fr") et le comportement avec des traductions manquantes ne sont testes qu'indirectement via des mocks.

11. **waveform.ts** : La generation de forme d'onde audio (ffmpeg/ffprobe) n'a aucun test. Comportement en cas de fichier audio corrompu ou de ffmpeg manquant non verifie.

12. **currencyLedger (direct)** : Le ledger est toujours mocke dans les tests. La logique d'aggregation `getDiamondsBalance`, la synchronisation du cache `syncUserDiamondsCache`, et les operations increment/decrement ne sont jamais testees directement.

### Priorite BASSE - Ameliorations suggerees

13. **health.controllers** : L'endpoint `/health` n'a pas de test, bien qu'il soit trivial.

14. **competencies.services** : La recherche et le listing hierarchique des competences ne sont pas directement testes.

15. **address.services / address.ts** : La creation d'adresses, la deduplication par reference, et la construction d'URL Google Maps ne sont pas testees.

---

## 4. Analyse de coherence des tests existants

### Points forts

Les tests existants sont globalement **bien structures et coherents**. Voici les qualites remarquables :

- **Isolation propre** : Le systeme de `patch/restoreAll` dans les tests unitaires fournit un mecanisme de mock/restore fiable sans framework externe.
- **Tests a plusieurs niveaux** : L'approche unit → integration HTTP → workflow → endpoint dedie offre une bonne couverture en profondeur pour les modules couverts.
- **Idempotence verifiee** : Les tests de purchase verifient systematiquement que les reponses idempotentes retournent 200 (pas 201) et ne dupliquent pas les entrees ledger.
- **Verification de persistance** : Les tests workflow et endpoint verifient la DB directement (via Prisma) en plus des reponses HTTP, ce qui valide la coherence end-to-end.
- **SSE/Realtime** : Les tests couvrent le flux SSE de bout en bout avec `waitForSseEvent`, ce qui est rare et precieux.
- **Audit trail** : L'enregistrement des audit logs est verifie dans le test d'integration purchase.
- **Timing et performance** : Le `ScenarioTimingTracker` dans les tests endpoint permet de suivre les regressions de performance.

### Points d'attention / Incoherences mineures

1. **previewCompetencyProfile.test.ts utilise des assertions globales** : Ce fichier n'utilise pas `test()` de `node:test` mais des blocs `{}` avec assertions directes. Il ne sera pas detecte comme "tests" par un runner standard et pourrait silencieusement echouer sans etre remarque. Il est execute via `ts-node` en standalone.

2. **Mocks trop permissifs dans les unit tests** : Certains mocks retournent des objets partiels (par ex. `createPurchaseTx()` retourne un mock de transaction qui ne valide pas les arguments recus). Un changement de signature dans le service pourrait passer inapercu.

3. **Pas de test negatif pour les routes inexistantes** : Aucun test ne verifie le comportement pour des routes 404 generiques (URL non-matchee). Le middleware de fallback n'est pas valide.

4. **Pas de test de rate limiting ou de securite** : Si un rate limiter ou des headers de securite (CORS, CSP, etc.) sont configures, ils ne sont pas testes.

5. **Tests workflow fortement couples** : Les sous-tests dans `backend.workflow.integration.test.ts` dependent les uns des autres (le test "job scope" necessite les utilisateurs crees dans "auth flow"). Un echec en debut de chaine fait echouer tous les tests suivants, rendant le diagnostic difficile.

---

## 5. Recommandations prioritaires

### Actions immediates

1. **Ajouter des tests pour search.services** : Tester le timeout, la degradation gracieuse, la recherche multi-sections, et les limites de longueur de query.

2. **Ajouter des tests pour upload.services** : Tester specifiquement la protection path traversal, les MIME types, et la suppression de fichiers.

3. **Tester admin.rewards.controllers** : Couvrir createReward, updateReward, adjustRewardStock, refundPurchase, et markPurchaseReady.

4. **Ajouter des tests unitaires pour purchaseReward (cas d'erreur)** : OUT_OF_STOCK, NOT_ENOUGH_DIAMONDS, REWARD_NOT_ACTIVE, IDEMPOTENCY_REQUIRED (header manquant).

5. **Tester jobs.services (import)** : La detection de doublons par Levenshtein et la validation des 5 familles de competences.

### Actions a moyen terme

6. Convertir `previewCompetencyProfile.test.ts` pour utiliser `node:test` et s'integrer au runner standard.

7. Ajouter des tests unitaires directs pour `currencyLedger.ts` et `rewards.ts` (generateVoucherCode).

8. Tester le login par device ID sans mot de passe.

9. Ajouter des tests pour le middleware `auditLog.ts` (filtrage des methodes non-mutatives, format des entrees).

10. Decouvrir les tests workflow en sous-tests independants pour faciliter le diagnostic.

---

## 6. Score de couverture estime

| Categorie | Fichiers | Couverts | Taux estime |
|-----------|----------|----------|-------------|
| Services (12) | 12 | 6 | ~50% |
| Controllers (12) | 12 | 5 | ~42% |
| Utilitaires (8) | 8 | 3 | ~38% |
| Middleware (3) | 3 | 1 | ~33% |
| Realtime (3) | 3 | 1 | ~33% |
| **Total (38 modules)** | **38** | **16** | **~42%** |

Ce taux est une estimation basee sur le nombre de modules ayant au moins un test direct ou indirect significatif. La profondeur de couverture dans les modules testes (auth, modules, rewards, user_jobs) est bonne, mais l'etendue globale reste insuffisante.
