// src/agents/positioning/generateSinglePositioningQuiz.ts
import {BuiltQuizWithQuestions, QuestionWithResponses,} from "./types";
import {Difficulty} from "./difficulty";

type GenerateSingleQuizInput = {
    quizIndex: number; // 1..5
    jobTitle: string;
    slug: string;
    remainingQuestions: QuestionWithResponses[];
    alreadyUsedCompetencySlugs: string[];
};

const MIN_QUIZ_TIME_SECONDS = 300;
const MAX_QUIZ_TIME_SECONDS = 300;

const DIFFICULTY_ORDER: Difficulty[] = [
    "EASY",
    "MEDIUM",
    "DIFFICULT",
    "EXPERT",
];

const ACQUISITION_LEVEL_TO_DIFFICULTY: Record<string, Difficulty> = {
    FACILE: "EASY",
    EASY: "EASY",
    MOYEN: "MEDIUM",
    INTERMEDIAIRE: "MEDIUM",
    INTERMEDIATE: "MEDIUM",
    MEDIUM: "MEDIUM",
    DIFFICILE: "DIFFICULT",
    HARD: "DIFFICULT",
    DIFFICULT: "DIFFICULT",
    EXPERT: "EXPERT",
};

export const QUIZ_DIFFICULTY_DISTRIBUTION: Record<
    number,
    Record<Difficulty, number>
> = {
    1: {EASY: 4, MEDIUM: 3, DIFFICULT: 2, EXPERT: 1},
    2: {EASY: 3, MEDIUM: 3, DIFFICULT: 3, EXPERT: 1},
    3: {EASY: 2, MEDIUM: 3, DIFFICULT: 3, EXPERT: 2},
    4: {EASY: 2, MEDIUM: 2, DIFFICULT: 3, EXPERT: 3},
    5: {EASY: 1, MEDIUM: 2, DIFFICULT: 3, EXPERT: 4},
};

function shuffleArray<T>(arr: T[]): T[] {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function nowIso() {
    return new Date().toISOString();
}

function difficultyDistance(a: Difficulty, b: Difficulty): number {
    const ia = DIFFICULTY_ORDER.indexOf(a);
    const ib = DIFFICULTY_ORDER.indexOf(b);
    if (ia === -1 || ib === -1) {
        return Infinity;
    }
    return Math.abs(ia - ib);
}

function normalizeAcquisitionLevel(
    level?: string | null
): string | null {
    if (!level) {
        return null;
    }
    return level
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-zA-Z]/g, "")
        .toUpperCase();
}

function mapAcquisitionLevelToDifficulty(
    level?: string | null
): Difficulty | null {
    const normalized = normalizeAcquisitionLevel(level);
    if (!normalized) {
        return null;
    }
    return (
        ACQUISITION_LEVEL_TO_DIFFICULTY[normalized] ?? null
    );
}

const MAX_DIFFICULTY_DISTANCE_ALLOWED = 1;

type DifficultyAssignment = {
    slug: string;
    difficulty: Difficulty;
    preferred: Difficulty | null;
    distance: number;
};

function assignDifficultiesToSlugs(
    slugs: string[],
    difficultyBag: Difficulty[],
    competencyLevelBySlug: Map<string, string | null>
): {assignments: DifficultyAssignment[]; hasOutOfTolerance: boolean} | null {
    const remainingDiffs = [...difficultyBag];
    const assignments: DifficultyAssignment[] = [];

    for (const slug of slugs) {
        const preferred = mapAcquisitionLevelToDifficulty(
            competencyLevelBySlug.get(slug)
        );

        let bestIdx = -1;
        let bestDistance = Infinity;

        for (let i = 0; i < remainingDiffs.length; i++) {
            const candidate = remainingDiffs[i];
            const dist = preferred
                ? difficultyDistance(preferred, candidate)
                : 0;

            if (dist < bestDistance) {
                bestDistance = dist;
                bestIdx = i;
            }

            if (dist === 0) {
                break; // alignement parfait, on peut s'arrêter pour ce slug
            }
        }

        if (bestIdx === -1) {
            return null;
        }

        const [chosen] = remainingDiffs.splice(bestIdx, 1);
        assignments.push({
            slug,
            difficulty: chosen,
            preferred: preferred ?? null,
            distance: preferred
                ? difficultyDistance(preferred, chosen)
                : 0,
        });
    }

    return {
        assignments,
        hasOutOfTolerance: assignments.some(
            (a) => a.preferred && a.distance > MAX_DIFFICULTY_DISTANCE_ALLOWED
        ),
    };
}

function totalTimeOfDistribution(
    dist: Record<Difficulty, number>,
    timeMap: Record<Difficulty, number>
): number {
    return (
        dist.EASY * timeMap.EASY +
        dist.MEDIUM * timeMap.MEDIUM +
        dist.DIFFICULT * timeMap.DIFFICULT +
        dist.EXPERT * timeMap.EXPERT
    );
}

function computeAvgTimeByDifficulty(
    questions: QuestionWithResponses[]
): Record<Difficulty, number> {
    const sum: Record<Difficulty, number> = {
        EASY: 0,
        MEDIUM: 0,
        DIFFICULT: 0,
        EXPERT: 0,
    };
    const count: Record<Difficulty, number> = {
        EASY: 0,
        MEDIUM: 0,
        DIFFICULT: 0,
        EXPERT: 0,
    };

    for (const q of questions) {
        const d = q.difficulty;
        const t = q.timeLimitInSeconds ?? 0;
        sum[d] += t;
        count[d] += 1;
    }

    const avg: Record<Difficulty, number> = {
        EASY: 20,
        MEDIUM: 30,
        DIFFICULT: 40,
        EXPERT: 50,
    }; // fallback raisonnable

    (["EASY", "MEDIUM", "DIFFICULT", "EXPERT"] as Difficulty[]).forEach(
        (d) => {
            if (count[d] > 0) {
                avg[d] = sum[d] / count[d];
            }
        }
    );

    console.log(
        `[Agent2][computeAvgTimeByDifficulty][${nowIso()}] avgTime=${JSON.stringify(
            avg
        )}`
    );

    return avg;
}

/**
 * Parcourt toutes les distributions possibles (E,M,D,X) s.t. somme = 10,
 * et choisit celle qui :
 *  - est à l'intérieur de [MIN,MAX] si possible, sinon la plus proche,
 *  - est la plus proche de la distribution de base (L1),
 *  - et la plus proche du temps moyen de la fenêtre.
 */
function computeAdjustedDistribution(
    base: Record<Difficulty, number>,
    timeMap: Record<Difficulty, number>
): Record<Difficulty, number> {
    const targetMid =
        (MIN_QUIZ_TIME_SECONDS + MAX_QUIZ_TIME_SECONDS) / 2;

    let bestFeasible: Record<Difficulty, number> | null = null;
    let bestFeasibleDiffScore = Infinity;
    let bestFeasibleTimeScore = Infinity;

    let bestOverall: Record<Difficulty, number> | null = null;
    let bestOverallDiffScore = Infinity;
    let bestOverallTimeScore = Infinity;

    for (let e = 0; e <= 10; e++) {
        for (let m = 0; m <= 10 - e; m++) {
            for (let d = 0; d <= 10 - e - m; d++) {
                const x = 10 - e - m - d;
                const dist: Record<Difficulty, number> = {
                    EASY: e,
                    MEDIUM: m,
                    DIFFICULT: d,
                    EXPERT: x,
                };
                const total = totalTimeOfDistribution(dist, timeMap);
                const diffScore =
                    Math.abs(dist.EASY - base.EASY) +
                    Math.abs(dist.MEDIUM - base.MEDIUM) +
                    Math.abs(dist.DIFFICULT - base.DIFFICULT) +
                    Math.abs(dist.EXPERT - base.EXPERT);
                const timeScore = Math.abs(total - targetMid);

                // Candidat global (même si hors fenêtre)
                if (
                    diffScore < bestOverallDiffScore ||
                    (diffScore === bestOverallDiffScore &&
                        timeScore < bestOverallTimeScore)
                ) {
                    bestOverall = dist;
                    bestOverallDiffScore = diffScore;
                    bestOverallTimeScore = timeScore;
                }

                // Candidat dans la fenêtre
                if (
                    total >= MIN_QUIZ_TIME_SECONDS &&
                    total <= MAX_QUIZ_TIME_SECONDS
                ) {
                    if (
                        diffScore < bestFeasibleDiffScore ||
                        (diffScore === bestFeasibleDiffScore &&
                            timeScore < bestFeasibleTimeScore)
                    ) {
                        bestFeasible = dist;
                        bestFeasibleDiffScore = diffScore;
                        bestFeasibleTimeScore = timeScore;
                    }
                }
            }
        }
    }

    const chosen = bestFeasible ?? bestOverall!;
    console.log(
        `[Agent2][computeAdjustedDistribution][${nowIso()}] base=${JSON.stringify(
            base
        )}, chosen=${JSON.stringify(
            chosen
        )}, baseTime=${totalTimeOfDistribution(
            base,
            timeMap
        )}, chosenTime=${totalTimeOfDistribution(chosen, timeMap)}`
    );

    return chosen;
}

function buildQuizDescription(
    quizIndex: number,
    dist: Record<Difficulty, number>,
    totalTimeSeconds: number
): string {
    const totalEasyMedium = dist.EASY + dist.MEDIUM;
    const totalHard = dist.DIFFICULT + dist.EXPERT;
    const minutes = Math.round((totalTimeSeconds / 60) * 10) / 10;

    if (quizIndex === 1) {
        return `Quiz de positionnement initial, plutôt accessible (~${minutes} min) : ${totalEasyMedium} questions faciles/moyennes, ${totalHard} plus difficiles.`;
    }
    if (quizIndex === 2) {
        return `Deuxième quiz de positionnement, niveau intermédiaire (~${minutes} min) : équilibre entre consolidation et challenge.`;
    }
    if (quizIndex === 3) {
        return `Troisième quiz de positionnement, difficulté moyenne à avancée (~${minutes} min) : davantage de cas complexes.`;
    }
    if (quizIndex === 4) {
        return `Quatrième quiz de positionnement, exigeant (~${minutes} min) : majorité de questions difficiles ou expertes.`;
    }
    if (quizIndex === 5) {
        return `Cinquième quiz de positionnement, le plus difficile (~${minutes} min) : forte proportion de questions difficiles et expertes.`;
    }
    return `Quiz de positionnement niveau ${quizIndex} (~${minutes} min).`;
}

export async function generateSinglePositioningQuiz(
    input: GenerateSingleQuizInput
): Promise<{
    quiz: BuiltQuizWithQuestions;
    remainingQuestions: QuestionWithResponses[];
}> {
    const {
        quizIndex,
        jobTitle,
        slug,
        remainingQuestions,
        alreadyUsedCompetencySlugs,
    } = input;

    const start = Date.now();
    console.log(
        `[Agent2][generateSinglePositioningQuiz][${nowIso()}] START quiz ${quizIndex} with ${remainingQuestions.length} remaining questions`
    );

    const alreadyUsedSet = new Set(alreadyUsedCompetencySlugs);

    // 1) Questions candidates (compétences pas encore utilisées)
    const candidateQuestions = remainingQuestions.filter(
        (q) => !alreadyUsedSet.has(q.competencySlug)
    );

    const competencyLevelBySlug = new Map<string, string | null>();
    for (const q of candidateQuestions) {
        if (!competencyLevelBySlug.has(q.competencySlug)) {
            competencyLevelBySlug.set(
                q.competencySlug,
                q.competencyLevel ?? null
            );
        }
    }

    // 2) Slugs de compétences disponibles
    const availableCompetencySlugs = Array.from(
        new Set(candidateQuestions.map((q) => q.competencySlug))
    );

    if (availableCompetencySlugs.length < 10) {
        throw new Error(
            `[Agent2][generateSinglePositioningQuiz] Not enough unused competencies to build quiz ${quizIndex}: need 10, have ${availableCompetencySlugs.length}`
        );
    }

    // 3) Calcul du temps moyen par difficulté (sur les questions candidates)
    const avgTimeByDiff = computeAvgTimeByDifficulty(candidateQuestions);

    // 4) Distribution de base + ajustement en fonction des temps
    const baseDist =
        QUIZ_DIFFICULTY_DISTRIBUTION[quizIndex] ?? ({
            EASY: 2,
            MEDIUM: 3,
            DIFFICULT: 3,
            EXPERT: 2,
        } as Record<Difficulty, number>);

    const targetDist = computeAdjustedDistribution(
        baseDist,
        avgTimeByDiff
    );

    // 5) On va essayer plusieurs combinaisons de 10 compétences pour se rapprocher de la fenêtre
    const maxSlugTries = 15;
    const targetMid =
        (MIN_QUIZ_TIME_SECONDS + MAX_QUIZ_TIME_SECONDS) / 2;

    let bestInRange: {
        questions: QuestionWithResponses[];
        usedIds: Set<string>;
        totalTime: number;
        assignments: DifficultyAssignment[];
    } | null = null;
    let bestInRangeTimeScore = Infinity;

    let bestOverall: {
        questions: QuestionWithResponses[];
        usedIds: Set<string>;
        totalTime: number;
        assignments: DifficultyAssignment[];
    } | null = null;
    let bestOverallTimeScore = Infinity;

    const buildDifficultyBag = (
        dist: Record<Difficulty, number>
    ): Difficulty[] => {
        const bag: Difficulty[] = [];
        (["EASY", "MEDIUM", "DIFFICULT", "EXPERT"] as Difficulty[]).forEach(
            (d) => {
                for (let i = 0; i < dist[d]; i++) {
                    bag.push(d);
                }
            }
        );
        return bag;
    };

    const difficultyBag = buildDifficultyBag(targetDist);
    if (difficultyBag.length !== 10) {
        throw new Error(
            `[Agent2][generateSinglePositioningQuiz] Internal error: difficultyBag size != 10 (got ${difficultyBag.length})`
        );
    }

    for (let attempt = 1; attempt <= maxSlugTries; attempt++) {
        const shuffledSlugs = shuffleArray(availableCompetencySlugs);
        const selectedSlugs = shuffledSlugs.slice(0, 10);

        const assignmentResult = assignDifficultiesToSlugs(
            selectedSlugs,
            shuffleArray(difficultyBag),
            competencyLevelBySlug
        );

        if (!assignmentResult) {
            continue;
        }

        const usedIds = new Set<string>();
        const selectedQuestions: QuestionWithResponses[] = [];
        let failed = false;

        for (const assignment of assignmentResult.assignments) {
            const slug = assignment.slug;
            const diff = assignment.difficulty;

            const q = candidateQuestions.find(
                (q) =>
                    q.competencySlug === slug &&
                    q.difficulty === diff &&
                    !usedIds.has(q.id)
            );
            if (!q) {
                failed = true;
                break;
            }
            selectedQuestions.push(q);
            usedIds.add(q.id);
        }

        if (failed || selectedQuestions.length !== 10) {
            continue;
        }

        let totalTime = 0;
        for (const q of selectedQuestions) {
            totalTime += q.timeLimitInSeconds ?? 0;
        }

        const timeScore = Math.abs(totalTime - targetMid);

        // Candidat global
        if (
            bestOverall === null ||
            timeScore < bestOverallTimeScore
        ) {
            bestOverall = {
                questions: selectedQuestions,
                usedIds,
                totalTime,
                assignments: assignmentResult.assignments,
            };
            bestOverallTimeScore = timeScore;
        }

        // Candidat dans la fenêtre
        if (
            totalTime >= MIN_QUIZ_TIME_SECONDS &&
            totalTime <= MAX_QUIZ_TIME_SECONDS
        ) {
            if (
                bestInRange === null ||
                timeScore < bestInRangeTimeScore
            ) {
                bestInRange = {
                    questions: selectedQuestions,
                    usedIds,
                    totalTime,
                    assignments: assignmentResult.assignments,
                };
                bestInRangeTimeScore = timeScore;
            }
        }
    }

    let chosen = bestInRange ?? bestOverall;
    if (!chosen) {
        throw new Error(
            `[Agent2][generateSinglePositioningQuiz] Unable to build quiz ${quizIndex} with 10 questions`
        );
    }

    const selectedQuestions = chosen.questions;
    const usedQuestionIds = chosen.usedIds;
    const totalTimeSeconds = chosen.totalTime;
    const chosenAssignments = chosen.assignments;

    // Stats de difficulté (doivent matcher targetDist par construction)
    const diffCounts: Record<Difficulty, number> = {
        EASY: 0,
        MEDIUM: 0,
        DIFFICULT: 0,
        EXPERT: 0,
    };
    for (const q of selectedQuestions) {
        diffCounts[q.difficulty]++;
    }

    const alignmentIssues = chosenAssignments.filter(
        (a) => a.preferred && a.distance > 0
    );
    const severeAlignmentIssues = chosenAssignments.filter(
        (a) => a.preferred && a.distance > MAX_DIFFICULTY_DISTANCE_ALLOWED
    );

    console.log(
        `[Agent2][generateSinglePositioningQuiz][${nowIso()}] Quiz ${quizIndex} difficulty distribution: ${JSON.stringify(
            diffCounts
        )}, totalTime=${totalTimeSeconds}s, targetDist=${JSON.stringify(
            targetDist
        )}`
    );
    if (alignmentIssues.length > 0) {
        const sample = alignmentIssues
            .slice(0, 5)
            .map(
                (a) =>
                    `${a.slug}: pref=${a.preferred ?? "n/a"} -> chosen=${a.difficulty} (dist=${a.distance})`
            )
            .join("; ");
        console.log(
            `[Agent2][generateSinglePositioningQuiz][${nowIso()}] Level alignment deviations: ${alignmentIssues.length}/${chosenAssignments.length}${
                sample ? ` | sample: ${sample}` : ""
            }`
        );
    }
    if (severeAlignmentIssues.length > 0) {
        console.warn(
            `[Agent2][generateSinglePositioningQuiz][${nowIso()}] Some assignments exceed tolerance (${MAX_DIFFICULTY_DISTANCE_ALLOWED}): ${severeAlignmentIssues
                .slice(0, 5)
                .map(
                    (a) =>
                        `${a.slug}: pref=${a.preferred ?? "n/a"} -> ${a.difficulty}`
                )
                .join("; ")}`
        );
    }
    if (
        totalTimeSeconds < MIN_QUIZ_TIME_SECONDS ||
        totalTimeSeconds > MAX_QUIZ_TIME_SECONDS
    ) {
        console.warn(
            `[Agent2][generateSinglePositioningQuiz][${nowIso()}] totalTime outside window [${MIN_QUIZ_TIME_SECONDS},${MAX_QUIZ_TIME_SECONDS}]s, but chosen as best approximation`
        );
    }

    const quiz: BuiltQuizWithQuestions = {
        index: quizIndex,
        title: `${jobTitle} - Positionnement ${quizIndex}`,
        description: buildQuizDescription(
            quizIndex,
            targetDist,
            totalTimeSeconds
        ),
        questions: selectedQuestions,
    };

    const newRemaining = remainingQuestions.filter(
        (q) => !usedQuestionIds.has(q.id)
    );

    const duration = Date.now() - start;
    console.log(
        `[Agent2][generateSinglePositioningQuiz][${nowIso()}] DONE quiz ${quizIndex}: 10 questions, remainingQuestions=${newRemaining.length}, buildDuration=${duration} ms`
    );

    return {
        quiz,
        remainingQuestions: newRemaining,
    };
}

// export async function generateSinglePositioningQuiz(
//     input: GenerateSingleQuizInput
// ): Promise<{
//     quiz: BuiltQuizWithQuestions;
//     remainingQuestions: QuestionWithResponses[];
// }> {
//     const {
//         quizIndex,
//         jobTitle,
//         slug,
//         remainingQuestions,
//         alreadyUsedCompetencySlugs,
//     } = input;
//
//     const questionsSummary = remainingQuestions
//         .map(
//             (q) =>
//                 `- id: ${q.id}, competencySlug: ${q.competencySlug}, difficulty: ${q.difficulty}`
//         )
//         .join("\n");
//
//     const alreadyUsedSummary =
//         alreadyUsedCompetencySlugs.length === 0
//             ? "(aucune encore utilisée)"
//             : alreadyUsedCompetencySlugs.join(", ");
//
//     const target = QUIZ_DIFFICULTY_DISTRIBUTION[quizIndex] ?? {
//         EASY: 2,
//         MEDIUM: 3,
//         DIFFICULT: 3,
//         EXPERT: 2,
//     };
//
//     const difficultyRules = `
// DIFFICULTÉ POUR CE QUIZ (index ${quizIndex}) :
//
// Tu DOIS respecter STRICTEMENT la distribution suivante
// par valeur de "difficulty" dans les 10 questions sélectionnées :
//
// - EXACTEMENT ${target.EASY} questions avec "difficulty": "EASY"
// - EXACTEMENT ${target.MEDIUM} questions avec "difficulty": "MEDIUM"
// - EXACTEMENT ${target.DIFFICULT} questions avec "difficulty": "DIFFICULT"
// - EXACTEMENT ${target.EXPERT} questions avec "difficulty": "EXPERT"
//
// Le total doit être exactement 10 questions.
// Tu n'as PAS le droit de dévier de cette répartition.
// `.trim();
//
//     const systemPrompt = `
// Tu es un expert en pédagogie et gamification.
// On te donne une banque de questions (id + compétence + difficulté) pour un métier.
// Tu dois choisir 10 questions pour construire un quiz de positionnement.
// Tu renvoies uniquement un JSON contenant 1 quiz avec les 10 questionIds.
// `.trim();
//
//     const rulesPromptBase = `
// MÉTIER :
// - ${jobTitle} (${slug})
//
// LISTE DES QUESTIONS DISPONIBLES :
// ${questionsSummary}
//
// COMPÉTENCES DÉJÀ UTILISÉES DANS LES QUIZZES PRÉCÉDENTS :
// ${alreadyUsedSummary}
//
// CONTRAT JSON DE SORTIE :
//
// {
//   "jobTitle": "string",
//   "slug": "string",
//   "quizzes": [
//     {
//       "index": number,
//       "title": "string",
//       "description": "string",
//       "questionIds": ["q_0001", "q_0007", "..."]
//     }
//   ]
// }
//
// RÈGLES :
//
// 1. SÉLECTION :
//    - Tu dois sélectionner EXACTEMENT 10 questionIds parmi la liste.
//    - Tu ne dois PAS inventer de nouveaux IDs.
//    - Tu ne dois PAS répéter un même questionId dans ce quiz.
//
// 2. COUVERTURE DES COMPÉTENCES :
//    - Dans CE quiz, les 10 questions doivent porter sur 10 competencySlug DIFFÉRENTS.
//      => jamais deux questions avec le même competencySlug dans ce quiz.
//    - Tu NE DOIS PAS choisir de question dont le competencySlug est déjà dans la liste
//      "COMPÉTENCES DÉJÀ UTILISÉES".
//    - Objectif global sur 5 quizzes : couvrir chaque compétence exactement une fois.
//
// 3. DIFFICULTÉ POUR CE QUIZ :
// ${difficultyRules}
//
// 4. TITRE & DESCRIPTION :
//    - "index" = ${quizIndex}.
//    - "title" doit être explicite, ex: "${jobTitle} - Positionnement ${quizIndex}".
//    - "description" doit expliquer le niveau de difficulté global du quiz.
//
// Réponds UNIQUEMENT avec le JSON final.
// `.trim();
//
//     const byId = new Map(remainingQuestions.map((q) => [q.id, q]));
//     const alreadyUsedSet = new Set(alreadyUsedCompetencySlugs);
//
//     const maxRetries = 10;
//
//     for (let attempt = 1; attempt <= maxRetries; attempt++) {
//         const completion = await openai.chat.completions.create({
//             model: "gpt-5.1",
//             messages: [
//                 { role: "system", content: systemPrompt },
//                 {
//                     role: "user",
//                     content:
//                         attempt === 1
//                             ? rulesPromptBase
//                             : `${rulesPromptBase}
//
// IMPORTANT : la tentative précédente ne respectait pas les contraintes
// (unicité des competencySlug dans le quiz, pas de competencySlug déjà utilisé
// ET respect EXACT de la distribution des difficultés). Corrige en respectant
// STRICTEMENT ces règles.`,
//                 },
//             ],
//             temperature: 0.6,
//         });
//
//         let raw = completion.choices[0]?.message?.content || "";
//         raw = raw.trim();
//         if (raw.startsWith("```")) {
//             raw = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
//         }
//
//         let parsed: any;
//         try {
//             parsed = JSON.parse(raw);
//         } catch (e) {
//             console.error(
//                 `[Agent2][generateSinglePositioningQuiz][${nowIso()}] Erreur parse JSON single quiz (tentative ${attempt}/${maxRetries}):`,
//                 e
//             );
//             console.error("Brut:", raw);
//             if (attempt === maxRetries) {
//                 throw new Error(
//                     "LLM returned invalid JSON for single quiz after max retries"
//                 );
//             }
//             continue;
//         }
//
//         let validated: SingleQuizSelectionValidated;
//         try {
//             validated = singleQuizSelectionSchema.parse(
//                 parsed
//             ) as SingleQuizSelectionValidated;
//         } catch (e) {
//             if (e instanceof ZodError) {
//                 console.warn(
//                     `[Agent2][generateSinglePositioningQuiz][${nowIso()}] Zod validation error (tentative ${attempt}/${maxRetries}):`,
//                     e.message
//                 );
//                 if (attempt === maxRetries) {
//                     throw e;
//                 }
//                 continue;
//             }
//             throw e;
//         }
//
//         const qsel = validated.quizzes[0];
//
//         // Vérifier que toutes les IDs existent
//         const selectedQuestions: QuestionWithResponses[] = [];
//         for (const id of qsel.questionIds) {
//             const q = byId.get(id);
//             if (!q) {
//                 console.error(
//                     `[Agent2][generateSinglePositioningQuiz][${nowIso()}] Unknown questionId "${id}" in quiz ${quizIndex}`
//                 );
//                 if (attempt === maxRetries) {
//                     throw new Error(
//                         `Unknown questionId "${id}" in quiz ${quizIndex}`
//                     );
//                 }
//                 continue;
//             }
//             selectedQuestions.push(q);
//         }
//
//         // --- CONTRÔLE RÉPARTITION DES DIFFICULTÉS ---
//         const diffCounts: Record<Difficulty, number> = {
//             EASY: 0,
//             MEDIUM: 0,
//             DIFFICULT: 0,
//             EXPERT: 0,
//         };
//
//         for (const q of selectedQuestions) {
//             diffCounts[q.difficulty]++;
//         }
//
//         let invalid = false;
//
//         (["EASY", "MEDIUM", "DIFFICULT", "EXPERT"] as Difficulty[]).forEach(
//             (d) => {
//                 if (diffCounts[d] !== target[d]) {
//                     console.warn(
//                         `[Agent2][generateSinglePositioningQuiz][${nowIso()}] Invalid difficulty distribution for quiz ${quizIndex} (tentative ${attempt}/${maxRetries}): expected ${target[d]} ${d}, got ${diffCounts[d]}`
//                     );
//                     invalid = true;
//                 }
//             }
//         );
//
//         // Validation métier : unicité des competencySlug + pas de competencySlug déjà utilisé
//         const slugSet = new Set<string>();
//
//         if (!invalid) {
//             for (const q of selectedQuestions) {
//                 const slug = q.competencySlug;
//
//                 if (slugSet.has(slug)) {
//                     console.warn(
//                         `[Agent2][generateSinglePositioningQuiz][${nowIso()}] Duplicate competencySlug "${slug}" inside quiz ${quizIndex} (tentative ${attempt}/${maxRetries})`
//                     );
//                     invalid = true;
//                     break;
//                 }
//
//                 if (alreadyUsedSet.has(slug)) {
//                     console.warn(
//                         `[Agent2][generateSinglePositioningQuiz][${nowIso()}] competencySlug "${slug}" already used in previous quizzes (tentative ${attempt}/${maxRetries})`
//                     );
//                     invalid = true;
//                     break;
//                 }
//
//                 slugSet.add(slug);
//             }
//         }
//
//         if (invalid) {
//             if (attempt === maxRetries) {
//                 throw new Error(
//                     `LLM did not respect constraints (coverage + difficulty) for quiz ${quizIndex} after ${maxRetries} attempts`
//                 );
//             }
//             continue;
//         }
//
//         // Si tout est bon, on construit le quiz et on sort
//         const quiz: BuiltQuizWithQuestions = {
//             index: qsel.index,
//             title: qsel.title,
//             description: qsel.description,
//             questions: selectedQuestions,
//         };
//
//         // Retirer ces questions du pool restant
//         const usedIds = new Set(qsel.questionIds);
//         const newRemaining = remainingQuestions.filter(
//             (q) => !usedIds.has(q.id)
//         );
//
//         return {
//             quiz,
//             remainingQuestions: newRemaining,
//         };
//     }
//
//     // Sécurité (ne devrait jamais être atteint à cause des throws ci-dessus)
//     throw new Error(
//         `Failed to generate a valid single positioning quiz for index ${quizIndex}`
//     );
// }
