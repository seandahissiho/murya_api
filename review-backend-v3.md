# Rapport de Review Backend — v3

> Re-analysé le 24 mars 2026 après les corrections de la v2.
> Fichiers modifiés inspectés : `constants/quiz.ts` (nouveau), `services/quiz_gen/build-generate-quiz-input.ts`, `services/user_jobs.services.ts`, `routes/userJobs.routes.ts`.

---

## ✅ Points résolus depuis la v2

| # | Problème | Statut |
|---|---|---|
| §1 | `updateUserJobFamilySelection` — nouvelles sélections créées avec mauvais `isSelected` | ✅ Créées avec `isSelected: false` dès l'étape 1 |
| §2 | Réponse de `updateUserJobFamilySelection` sans tri ni projection | ✅ `orderBy: [{jobId: 'asc'}]` + `select` explicite (id, jobId, isSelected, job.{id,slug,title,description}) |
| §4 | `take: 5` hardcodé dans `build-generate-quiz-input` | ✅ Remplacé par `RECENT_COMPLETED_QUIZ_HISTORY_LIMIT` importé depuis `constants/quiz.ts` |
| §5 | Compétence sans famille ignorée silencieusement | ✅ `console.warn` ajouté avec contexte (userJobId, jobId, competencyId, competencySlug) |

**Bonus :** `POSITIONING_QUIZ_COUNT` est maintenant centralisé dans `constants/quiz.ts` et importé depuis là dans `user_jobs.services.ts` — cohérence assurée avec `RECENT_COMPLETED_QUIZ_HISTORY_LIMIT = POSITIONING_QUIZ_COUNT`.

---

## ⚠️ Point résiduel mineur

### 1. `updateUserJobFamilySelection` — étape 2 toujours redondante sur les nouveaux enregistrements

La transaction fait encore :
1. `createMany` avec `isSelected: false` (nouvelles sélections)
2. `updateMany isSelected = false` sur **tous** les jobs de la famille (y compris ceux créés à l'instant)
3. `updateMany isSelected = true` sur les sélectionnés

L'étape 2 fait un `UPDATE` en base sur les enregistrements fraîchement créés à l'étape 1 — un write inutile sur ces lignes. C'est maintenant **correct** (l'état final est juste) et non-bloquant, mais il reste une écriture superflue. L'optimisation serait de filtrer l'étape 2 aux seuls enregistrements *préexistants* (`jobId: {in: familyJobIds}` → `jobId: {in: existingIds}`). À faire si les familles de métiers deviennent très larges.

---

## Points restants de la v2 (non traités, confirmés stables)

| Priorité | Item |
|---|---|
| 🟢 Mineure | `LEAGUE_TIER_THRESHOLDS` — seuil CHALLENGER implicite (fallback `?? CHALLENGER`) |
| 🟢 Info | `register`/`login` ne renvoient pas le profil utilisateur (choix d'API) |
| 🔵 Performance | N+1 dans `localizeQuizContent` |
| 🔵 Performance | `getDiamondsBalance` sans cache |
| ⚖️ Conformité | `DELETE /me` commenté (RGPD) |

---

## Bilan global des 3 passes

| Passe | Problèmes identifiés | Résolus |
|---|---|---|
| v1 (initiale) | 17 | — |
| v2 | — | 15/17 |
| v3 | — | 4/4 nouveaux |

**19 bugs et incohérences corrigés au total.** Il reste 1 micro-redondance (write inutile), 2 dettes performance et 1 point conformité RGPD.
