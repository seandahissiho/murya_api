# Rapport de Review Backend — v2

> Re-analysé le 24 mars 2026 après les corrections apportées.
> Fichiers modifiés inspectés : `auth.services.ts`, `auth.controllers.ts`, `auth.routes.ts`, `middlewares/auth.ts`, `rewards.services.ts`, `user_jobs.services.ts`, `user_jobs.controllers.ts`, `utils/common.ts`, `quiz_gen/build-generate-quiz-input.ts`, `routes/userJobs.routes.ts`.

---

## ✅ Problèmes résolus depuis la v1

| # | Problème | Statut |
|---|---|---|
| §1.1 | `bonusPoints` négatif → débit de diamants | ✅ `Math.max(0, timeLimit - timeToAnswer)` + `Math.max(0, bonusPoints)` |
| §1.2 | Double-remboursement dans `refundPurchase` | ✅ `FOR UPDATE` lock + `Serializable` |
| §1.3 | `queueExternalFulfillment` stub non implémenté | ✅ Bloqué proprement via `isExternalFulfillmentAvailable() = false` |
| §2.1 | Guards `jwt.sign` inutiles | ✅ Supprimés |
| §2.2 | League tier plafonné à PLATINUM | ✅ `LEAGUE_TIER_THRESHOLDS` couvre tous les tiers jusqu'à CHALLENGER |
| §2.3 | Constante `5` dupliquée | ✅ `POSITIONING_QUIZ_COUNT = 5` extrait |
| §2.4 | `createUserQuizzesForJob` update via mauvaise clé | ✅ Update par `{id: userJobId}` |
| §2.5 | Paramètre `jobId` ambigu | ✅ Renommé en `jobOrFamilyId` |
| §2.6 | `UserJob` créé sans `scope`/`status` | ✅ Appelle maintenant `setCurrentUserJob` |
| §2.7 | `checkPermissions` laisse passer les rôles vides | ✅ Check `actor.permissions.length === 0` ajouté |
| §3.1 | Commentaire `isActive` contradictoire | ✅ Corrigé |
| §3.2 | `validateRegister`/`validateUpdateMe` commentés | ✅ Réactivés avec `checkValidationResult` |
| §3.3 | `LOCAL_DATETIME_REGEX` identique à UTC | ✅ Regex distincts avec `(?:\.\d{1,3})?` |
| §3.5 | Ordre des routes (`/generateArticle` après `/:jobId`) | ✅ `/generateArticle/:userJobId` placé avant `/:jobId` |
| §3.6 | Pas d'endpoint `/signout` | ✅ `POST /auth/signout` actif avec `logout` |

---

## ⚠️ Points restants ou nouvellement identifiés

### 1. `updateUserJobFamilySelection` — ordre des opérations incohérent (inchangé)
**Fichier :** `src/services/user_jobs.services.ts` — lignes ~815–848

```ts
// Étape 1 : créer les sélections manquantes (avec isSelected déjà fixé)
await tx.userJobSelectedJob.createMany({ data: selectionsToCreate });

// Étape 2 : mettre TOUTES les sélections (y compris les nouvelles) à false
await tx.userJobSelectedJob.updateMany({ data: { isSelected: false } });

// Étape 3 : remettre les sélectionnées à true
await tx.userJobSelectedJob.updateMany({ data: { isSelected: true } });
```

Les sélections créées à l'étape 1 sont immédiatement écrasées à l'étape 2. Le code est **fonctionnellement correct** (le résultat final est bon) mais fait des écritures inutiles : chaque nouveau `UserJobSelectedJob` est écrit deux fois dans la même transaction. Si la logique évolue, ce pattern est fragile. L'étape 1 devrait créer avec `isSelected: false` ou ne pas spécifier `isSelected`, laissant les étapes 2 et 3 gérer l'état.

---

### 2. `updateUserJobFamilySelection` — réponse sans tri ni projection
**Fichier :** `src/services/user_jobs.services.ts` — lignes ~849–853

```ts
return prisma.userJobSelectedJob.findMany({
    where: {userJobId},
    include: {job: true},
});
```

Pas de `orderBy` → l'ordre de retour est indéterminé et peut varier entre les appels. Pas de `select` → tous les champs de `job` sont retournés (dont les champs internes comme `updatedById`, `createdAt`, etc.), exposant potentiellement plus de données que nécessaire à l'API.

---

### 3. `LEAGUE_TIER_THRESHOLDS` — seuil CHALLENGER implicite
**Fichier :** `src/services/user_jobs.services.ts` — lignes 43–53

```ts
const LEAGUE_TIER_THRESHOLDS = [
    {max: 10, tier: LeagueTier.IRON},
    // ...
    {max: 90, tier: LeagueTier.GRANDMASTER},
    // CHALLENGER : fallback implicite (totalRaw > 90)
];
const nextTier = LEAGUE_TIER_THRESHOLDS.find(({max}) => totalRaw <= max)?.tier ?? LeagueTier.CHALLENGER;
```

`CHALLENGER` n'a pas de seuil explicite dans le tableau — c'est un fallback. Si quelqu'un ajoute un tier entre GRANDMASTER et CHALLENGER, il devra penser à modifier ce fallback. Ajouter `{max: Infinity, tier: LeagueTier.CHALLENGER}` rendrait la table auto-documentée.

---

### 4. `build-generate-quiz-input.ts` — quiz history filtré sur les 5 derniers uniquement
**Fichier :** `src/services/quiz_gen/build-generate-quiz-input.ts` — ligne 252

```ts
take: 5,  // "5 derniers quizzes complétés"
```

Le commentaire dit "5 derniers quizzes" mais la variable de contexte s'appelle `last5Quizzes`. Si `POSITIONING_QUIZ_COUNT` change (actuellement 5), cette valeur hardcodée ne sera pas mise à jour automatiquement. Mineur, mais à noter pour la cohérence avec la constante globale.

---

### 5. `build-generate-quiz-input.ts` — compétence sans famille silencieusement ignorée
**Fichier :** `src/services/quiz_gen/build-generate-quiz-input.ts` — lignes 219–223

```ts
const family = subFamily?.family ?? comp.families[0] ?? null;
if (!family) {
    continue;  // ← compétence ignorée sans log
}
```

Une compétence sans famille associée est silencieusement ignorée lors de la construction du contexte de génération. Si un job contient des compétences mal configurées (sans famille), elles ne seront jamais incluses dans les quizzes générés sans aucune alerte. Un `console.warn` aiderait à détecter les problèmes de données en production.

---

### 6. `register` dans `auth.controllers.ts` — données utilisateur non renvoyées
**Fichier :** `src/controllers/auth.controllers.ts` — lignes 82–89

```ts
sendResponse(res, 201, {
    message: "Utilisateur enregistré avec succès",
    data: { access_token, refresh_token }  // ← aucun 'user'
});
```

Le controller de login (ligne 139–145) ne retourne pas non plus `user`. Le client doit faire un second appel `GET /auth/me` pour obtenir le profil après login/register. Ce n'est pas un bug mais un choix d'API potentiellement coûteux. À comparer avec ce qui est documenté côté frontend.

---

### 7. `retrieveDailyQuizForJob` — scope JOB_FAMILY ne génère pas de quiz adaptatif si quota quotidien atteint
**Fichier :** `src/services/user_jobs.services.ts` — lignes ~1390–1430

Pour le scope `JOB` (ligne 1487), si le positioning est complété et le daily déjà assigné mais non complété, le code retourne ce daily quiz. Pour le scope `JOB_FAMILY` (lignes ~1390+), si le positionnement est complété et qu'aucun daily n'est assigné, un quiz adaptatif est généré via `generateAdaptiveQuizForUserJob`. Mais si le daily est déjà assigné (`ASSIGNED`) et qu'il y en a un, le code dans la branche `JOB_FAMILY` retourne ce quiz correctement. La logique est asymétrique entre les deux scopes mais semble fonctionnelle.

---

### 8. `auth.routes.ts` — `DELETE /me` commenté
**Fichier :** `src/routes/auth.routes.ts` — lignes 47–50

```ts
// router.delete('/me',
//     authenticateToken,
//     authControllers.delete
// );
```

La suppression de compte est commentée. Ce n'est pas un bug, mais en l'absence de cette route, les utilisateurs ne peuvent pas supprimer leur compte — ce qui peut poser des problèmes de conformité RGPD si le service est utilisé dans l'UE. À confirmer si une autre voie de suppression existe.

---

## Résumé

**Score de résolution : 15/17 points de la v1 corrigés.** Les deux points performance (N+1 dans `localizeQuizContent` et `getDiamondsBalance` sans cache) n'ont pas été traités mais restent des dettes techniques non urgentes.

| Priorité | Item restant |
|---|---|
| 🟡 Moyenne | §1 `updateUserJobFamilySelection` — ordre des opérations |
| 🟢 Mineure | §2 Réponse non triée/non projetée |
| 🟢 Mineure | §3 Seuil CHALLENGER implicite |
| 🟢 Mineure | §4 `take: 5` hardcodé dans build-generate-quiz-input |
| 🟢 Mineure | §5 Compétence sans famille ignorée silencieusement |
| 🟢 Info | §6 `user` absent de la réponse register/login |
| 🔵 Performance | N+1 dans `localizeQuizContent` (inchangé) |
| 🔵 Performance | `getDiamondsBalance` sans cache (inchangé) |
| ⚖️ Conformité | §8 `DELETE /me` absent (RGPD) |
