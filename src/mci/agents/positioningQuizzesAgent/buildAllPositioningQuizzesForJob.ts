// src/agents/positioning/buildAllPositioningQuizzesForJob.ts
import {buildQuestionBankJson} from "./buildQuestionBank";
import {generateSinglePositioningQuiz} from "./generateSinglePositioningQuiz";
import {BuiltQuizWithQuestions, JobWithCompetencies, PositioningQuizzesResult, QuestionWithResponses,} from "./types";

function nowIso() {
    return new Date().toISOString();
}

export async function buildAllPositioningQuizzesForJob(
    slug: string,
    jobObject?: JobWithCompetencies
): Promise<PositioningQuizzesResult> {
    const globalStart = Date.now();
    console.log(
        `[Agent2][buildAllPositioningQuizzesForJob][${nowIso()}] START for job "${slug}"`
    );

    // 1) Construire la QuestionBankJson (questions + réponses + points + temps)
    const bankStart = Date.now();
    const bank = await buildQuestionBankJson(slug, jobObject);
    const bankDuration = Date.now() - bankStart;

    console.log(
        `[Agent2][buildAllPositioningQuizzesForJob][${nowIso()}] QuestionBank built for "${bank.jobTitle}" (${bank.slug}) with ${bank.questions.length} questions in ${bankDuration} ms`
    );

    let remaining: QuestionWithResponses[] = [...bank.questions];
    const quizzes: BuiltQuizWithQuestions[] = [];
    const usedCompetencySlugs = new Set<string>();

    console.log(
        `[Agent2][buildAllPositioningQuizzesForJob][${nowIso()}] Initial remaining questions: ${remaining.length}`
    );

    // 2) Générer les 5 quizzes, un par un
    for (let quizIndex = 1; quizIndex <= 5; quizIndex++) {
        const quizStart = Date.now();
        console.log(
            `[Agent2][buildAllPositioningQuizzesForJob][${nowIso()}] [Quiz ${quizIndex}/5] START with ${remaining.length} questions remaining`
        );

        const {quiz, remainingQuestions} =
            await generateSinglePositioningQuiz({
                quizIndex,
                jobTitle: bank.jobTitle,
                slug: bank.slug,
                remainingQuestions: remaining,
                alreadyUsedCompetencySlugs: Array.from(usedCompetencySlugs),
            });

        const quizDuration = Date.now() - quizStart;

        // Mettre à jour le set global des compétences utilisées
        for (const q of quiz.questions) {
            usedCompetencySlugs.add(q.competencySlug);
        }

        // Stat répartition des difficultés dans ce quiz
        const diffCounts: Record<string, number> = {};
        for (const q of quiz.questions) {
            diffCounts[q.difficulty] = (diffCounts[q.difficulty] || 0) + 1;
        }

        remaining = remainingQuestions;
        quizzes.push(quiz);

        console.log(
            `[Agent2][buildAllPositioningQuizzesForJob][${nowIso()}] [Quiz ${quizIndex}/5] DONE: 10 questions, difficulties=${JSON.stringify(
                diffCounts
            )}, duration=${quizDuration} ms, remainingQuestions=${remaining.length}`
        );
    }

    const totalDuration = Date.now() - globalStart;

    // Stat globale sur l'utilisation des questions
    const usedCount = bank.questions.length - remaining.length;

    console.log(
        `[Agent2][buildAllPositioningQuizzesForJob][${nowIso()}] END for job "${bank.jobTitle}" (${bank.slug})`
    );
    console.log(
        `[Agent2][buildAllPositioningQuizzesForJob][${nowIso()}] Summary: quizzesGenerated=5, questionsUsed=${usedCount}, questionsUnused=${remaining.length}, totalDuration=${totalDuration} ms`
    );

    return {
        jobTitle: bank.jobTitle,
        slug: bank.slug,
        quizzes,
    };
}