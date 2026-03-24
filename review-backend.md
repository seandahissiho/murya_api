# Rapport de Review Backend — Murya

> Analysé le 24 mars 2026. Fichiers couverts : `src/` (controllers, services, middlewares, routes, utils).

---

## 1. Bugs critiques / potentiellement sérieux

### 1.1 `bonusPoints` peut être négatif → débit de diamants après un quiz
**Fichier :** `src/services/user_jobs.services.ts` — `saveQuizAnswersAndComplete`

```ts
const timeBonus = timeLimit - resolved.timeToAnswer;
bonusPoints += timeBonus + getStreakBonus(streak);
// ...
delta: totalScore + bonusPoints,   // crédite les diamants
```

Si l'utilisateur répond plus lentement que `timeLimit` (ce qui est tout à fait possible), `timeBonus` est négatif. `bonusPoints` peut alors devenir négatif et réduire, voire annuler `totalScore + bonusPoints`, ce qui **décrédite des diamants** à l'utilisateur à l'issue d'un quiz — comportement clairement non intentionnel. Un plancher à `0` est manquant : `bonusPoints = Math.max(0, bonusPoints)`.

---

### 1.2 `refundPurchase` sans niveau d'isolation → double-remboursement possible
**Fichier :** `src/services/rewards.services.ts`

`refundPurchase` exécute une transaction Prisma sans `isolationLevel`. Contrairement à `purchaseReward` qui utilise `Serializable`, deux requêtes concurrentes de remboursement du même achat peuvent toutes les deux passer le check `status === REFUNDED` simultanément et créditer deux fois les diamonds. Il faut soit passer en `Serializable`, soit retenter sur `P2034` comme dans `purchaseReward`.

---

### 1.3 `queueExternalFulfillment` est un stub non-implémenté
**Fichier :** `src/services/rewards.services.ts`

```ts
const queueExternalFulfillment = (purchase: any) => {
    // ...
    console.log("Queue external reward fulfillment", { ... });
};
```

Cette fonction ne fait que logger — aucune vraie mise en queue. Les achats avec `fulfillmentMode === EXTERNAL` sont créés en statut `FULFILLING` mais ne seront **jamais fulfillés**. L'utilisateur paie ses diamants sans recevoir sa récompense.

---

## 2. Bugs logiques

### 2.1 Guards `if (!access_token)` et `if (!refresh_token)` jamais déclenchés
**Fichier :** `src/services/auth.services.ts` — lignes 125–138

```ts
const access_token = jwt.sign(...);
if (!access_token) { throw new Error('Failed to generate access token'); }
```

`jwt.sign()` ne retourne jamais `null` ou `undefined` : en cas d'échec, il **lève une exception**. Ces guards ne seront jamais atteints et créent une fausse impression de sécurité.

---

### 2.2 League Tier plafonné à `PLATINUM` — tiers supérieurs jamais atteignables
**Fichier :** `src/services/user_jobs.services.ts` — lignes 2804–2812

```ts
const nextTier = totalRaw <= 10
    ? LeagueTier.IRON
    : totalRaw <= 20 ? LeagueTier.BRONZE
    : totalRaw <= 30 ? LeagueTier.SILVER
    : totalRaw <= 40 ? LeagueTier.GOLD
    : LeagueTier.PLATINUM;  // ← maximum absolu
```

L'enum `LeagueTier` contient `EMERALD`, `DIAMOND`, `MASTER`, `GRANDMASTER`, `CHALLENGER`, tous mappés dans `mapLeagueTierToProgressionLevel`, mais la logique de calcul ne les attribuera jamais. Soit le plafond est intentionnel et les tiers supérieurs doivent être supprimés de l'enum, soit le calcul doit être complété.

---

### 2.3 Valeur hardcodée `5` (quizzes de positionnement) — incohérence entre scopes
**Fichier :** `src/services/user_jobs.services.ts`

- Scope `JOB_FAMILY` : `if (completionCount < 5)` (ligne ~1217)
- Scope `JOB` : `const completedPositioningQuiz = completionCount >= 5` (ligne ~1385)

La constante `5` est dupliquée sans extraction dans une variable nommée. De plus, la condition dans `createUserQuizzesForJobFamily` (ligne ~1094) est `quizzes.length < 5` : si exactement 5 quizzes existent, la génération passe, mais si 4 seulement sont disponibles, la fonction lève une erreur empêchant toute progression.

---

### 2.4 `createUserQuizzesForJob` : mauvaise clé unique si appelé hors contexte JOB
**Fichier :** `src/services/user_jobs.services.ts` — ligne ~1055

```ts
await prisma.userJob.update({
    where: { userId_jobId: { userId, jobId } },  // ← composite key JOB
    data: { quizzes: { connect: ... } },
});
```

Cette fonction reçoit `userJobId`, `jobId` et `userId` mais update via la clé composite `userId_jobId`. Si jamais elle est appelée dans un contexte où `jobId` est `null` (scope `JOB_FAMILY`), Prisma plantera. Le `where` devrait utiliser `{ id: userJobId }` pour être robuste.

---

### 2.5 `saveQuizAnswersAndComplete` : paramètre `jobId` ambigu
**Fichier :** `src/services/user_jobs.services.ts` — ligne ~1959

```ts
OR: [{ jobId }, { jobFamilyId: jobId }],
```

Le paramètre `jobId` (reçu du controller) est utilisé pour chercher des `UserJob` par `jobFamilyId`. Cela suppose qu'il peut s'agir d'un `jobFamilyId`, ce qui est fonctionnellement correct mais sémantiquement trompeur — le paramètre devrait s'appeler `jobOrFamilyId`. La confusion peut mener à des erreurs futures.

---

### 2.6 `retrieveDailyQuizForJob` crée un `UserJob` sans `scope` ni `status`
**Fichier :** `src/services/user_jobs.services.ts` — lignes ~1360–1368

```ts
userJob = await prisma.userJob.create({
    data: { userId, jobId: resolved.jobId! },  // ← aucun scope, aucun status
    ...
});
```

Si un utilisateur accède au quiz d'un job sans avoir fait de `setCurrentUserJob`, un `UserJob` est créé "en urgence" sans `scope` ni `status` (valeurs par défaut de la DB). Cet enregistrement sera dans un état incohérent et ne sera pas accessible via `getCurrentUserJob` (qui filtre par `status: CURRENT`).

---

### 2.7 `checkPermissions` : utilisateurs avec 0 permissions passent la vérification
**Fichier :** `src/utils/common.ts` — ligne 127

```ts
// || user.role.permissions.length === 0
if (!user.role.permissions) {  // ← toujours false, c'est un tableau
```

Un utilisateur avec un rôle sans aucune permission passera le check car `![]` est `false`. Le code commenté montre que le blocage des rôles sans permissions était intentionnel. En pratique cela ne bloque que les appels `checkPermissions` explicites, non `authenticateToken` en lui-même.

---

## 3. Incohérences & code mort

### 3.1 Commentaire contradictoire dans `register`
**Fichier :** `src/services/auth.services.ts` — ligne 58

```ts
isActive: true, // Par défaut, l'utilisateur n'est pas actif
```

Le commentaire dit "n'est pas actif" mais la valeur est `true` (actif). Mineur mais trompeur pour la maintenance.

---

### 3.2 `validateRegister` et `validateUpdateMe` commentés
**Fichier :** `src/routes/auth.routes.ts`

```ts
router.post('/register',
    // validateRegister,
    // checkValidationResult,
    authControllers.register
);
// ...
router.put('/me',
    // validateUpdateMe,
    authenticateToken,
    authControllers.update
);
```

`POST /auth/register` et `PUT /auth/me` n'ont **aucune validation des inputs**. N'importe quelle valeur peut être passée en email, mot de passe, etc. `validateLogin` est actif sur `/signin`, créant une incohérence.

---

### 3.3 `LOCAL_DATETIME_REGEX` identique à `UTC_DATETIME_REGEX`
**Fichier :** `src/controllers/user_jobs.controllers.ts` — lignes 13–14

```ts
const UTC_DATETIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/;
const LOCAL_DATETIME_REGEX = UTC_DATETIME_REGEX;
```

Les deux regex sont identiques. Le regex exige aussi que les millisecondes soient strictement `.000`, rejetant donc des dates UTC parfaitement valides comme `2024-01-01T00:00:00.123Z`. Cette contrainte semble non intentionnelle.

---

### 3.4 Routes sensibles sans `authenticateToken` au niveau du router principal
**Fichier :** `src/routes/index.routes.ts`

```ts
router.use("/quests", questsRoutes);          // auth dans le sous-router
router.use("/quest-groups", questGroupsRoutes);
router.use("/user-job-quests", userJobQuestsRoutes);
router.use("/user-quests", userQuestsRoutes);
router.use("/resources", resourcesRoutes);
router.use("/realtime", realtimeRoutes);
router.use("/rewards", rewardsRoutes);        // auth dans le sous-router
```

La protection auth est parfois appliquée dans les sous-routers individuellement, parfois au niveau principal (`/userJobs`, `/files`). Cette incohérence rend difficile l'audit de sécurité. Une approche uniforme est recommandée.

---

### 3.5 Route `POST /generateArticle/:userJobId` positionnée après `GET /:jobId`
**Fichier :** `src/routes/userJobs.routes.ts`

```ts
router.get('/:jobId', authenticateToken, jobControllers.getUserJob);
router.post('/generateArticle/:userJobId', ...);  // ← après le catch-all GET
```

Un `GET /generateArticle` (sans `/userJobId`) matchera `GET /:jobId` avec `jobId = 'generateArticle'`. Ce n'est pas un vrai bug (la méthode HTTP est différente), mais la route statique `/generateArticle/:userJobId` devrait être placée **avant** le paramètre générique pour plus de clarté.

---

### 3.6 `signout` commenté — pas de mécanisme d'invalidation de token
**Fichier :** `src/routes/auth.routes.ts`

```ts
// router.post('/signout', authenticateToken, authControllers.logout);
```

Il n'existe aucun endpoint de déconnexion. Le refresh token est remplacé à chaque login/refresh, mais un access token volé reste valide jusqu'à son expiration (8h). Sans liste de révocation ou endpoint `/signout`, l'invalidation de session est impossible.

---

## 4. Performance / dette technique

### 4.1 `getDiamondsBalance` agrège tout le ledger sans optimisation
**Fichier :** `src/utils/currencyLedger.ts`

```ts
const result = await tx.currencyLedger.aggregate({
    where: { userId, currency: CurrencyType.DIAMONDS },
    _sum: { delta: true },
});
```

Cette requête fait une somme complète sur toutes les entrées du ledger pour chaque appel. Elle est appelée fréquemment (à chaque quiz complété, achat, affichage de wallet). Sans index partiel ni cache, les performances se dégraderont linéairement avec le nombre d'entrées. La colonne `diamonds` sur `User` joue le rôle de cache mais n'est pas toujours utilisée en lecture.

---

### 4.2 `localizeQuizContent` fait N+1 queries par question
**Fichier :** `src/services/user_jobs.services.ts` — `localizeQuizContent`

```ts
const questions = await Promise.all(
    derivedQuestions.map(async (q) => {
        const localizedQuestion = await resolveFields({ entity: 'QuizQuestion', ... });
        // + resolveFields pour la compétence
        // + Promise.all pour les réponses (une par réponse)
    })
);
```

Pour un quiz de 10 questions avec 4 réponses chacune, cela génère potentiellement ~50 requêtes DB en parallèle. Une approche par batch (`getTranslationsMap`) est déjà disponible dans le codebase et devrait être utilisée ici.

---

## Résumé des priorités

| Priorité | Item |
|---|---|
| 🔴 Critique | §1.1 bonusPoints négatifs → débit de diamants |
| 🔴 Critique | §1.2 double-remboursement possible |
| 🔴 Critique | §1.3 fulfillment externe non implémenté |
| 🟠 Élevée | §2.1 guards jwt.sign inutiles |
| 🟠 Élevée | §2.6 UserJob créé sans scope/status |
| 🟠 Élevée | §3.2 validation register/updateMe désactivée |
| 🟠 Élevée | §3.6 pas de signout / révocation de token |
| 🟡 Moyenne | §2.2 plafond tier PLATINUM |
| 🟡 Moyenne | §2.3 constante 5 dupliquée |
| 🟡 Moyenne | §2.4 update via mauvaise clé dans createUserQuizzesForJob |
| 🟡 Moyenne | §2.7 checkPermissions laisse passer les rôles sans permissions |
| 🟢 Mineure | §3.1 commentaire `isActive` contradictoire |
| 🟢 Mineure | §3.3 LOCAL_DATETIME_REGEX identique à UTC |
| 🟢 Mineure | §3.4 incohérence auth dans les routers |
| 🟢 Mineure | §3.5 ordre des routes |
| 🔵 Performance | §4.1 getDiamondsBalance sans cache |
| 🔵 Performance | §4.2 N+1 dans localizeQuizContent |
