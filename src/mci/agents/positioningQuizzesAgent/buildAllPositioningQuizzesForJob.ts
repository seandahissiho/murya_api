import { buildQuestionBank } from "./buildQuestionBank";
import {
    loadPositioningScope,
    validateLoadedPositioningScope,
} from "./jobRepo";
import {
    buildQuizCompetencyPlan,
    generateSinglePositioningQuiz,
} from "./generateSinglePositioningQuiz";
import {
    BuiltQuizWithQuestions,
    LoadedPositioningScope,
    PositioningGenerationScope,
    PositioningQuizzesResult,
} from "./types";

const QUIZ_COUNT = 5;
const QUESTIONS_PER_QUIZ = 10;

export function validateGeneratedPositioningQuizzes(
    scope: LoadedPositioningScope,
    quizzes: BuiltQuizWithQuestions[],
) {
    if (quizzes.length !== QUIZ_COUNT) {
        throw new Error(
            `Expected exactly ${QUIZ_COUNT} quizzes for scope "${scope.slug}" (found ${quizzes.length})`,
        );
    }

    const usedCompetencySlugs = new Set<string>();

    quizzes.forEach((quiz) => {
        if (quiz.questions.length !== QUESTIONS_PER_QUIZ) {
            throw new Error(
                `Quiz ${quiz.index} for scope "${scope.slug}" must contain exactly ${QUESTIONS_PER_QUIZ} questions`,
            );
        }

        const quizCompetencySlugs = new Set(
            quiz.questions.map((question) => question.competencySlug),
        );
        if (quizCompetencySlugs.size !== quiz.questions.length) {
            throw new Error(
                `Quiz ${quiz.index} for scope "${scope.slug}" contains duplicate competency slugs`,
            );
        }

        quiz.questions.forEach((question) => {
            if (usedCompetencySlugs.has(question.competencySlug)) {
                throw new Error(
                    `Competency "${question.competencySlug}" is repeated across the battery for scope "${scope.slug}"`,
                );
            }
            usedCompetencySlugs.add(question.competencySlug);
        });
    });

    if (scope.kind === "JOB") {
        quizzes.forEach((quiz) => {
            scope.families.forEach((family) => {
                const count = quiz.questions.filter((question) =>
                    family.competencies.some(
                        (competency) => competency.slug === question.competencySlug,
                    ),
                ).length;

                if (count !== 2) {
                    throw new Error(
                        `Quiz ${quiz.index} for job "${scope.slug}" must contain exactly 2 competencies from family "${family.slug}" (found ${count})`,
                    );
                }
            });
        });
    }
}

export async function buildAllPositioningQuizzes(
    scope: PositioningGenerationScope,
    preloadedScope?: LoadedPositioningScope,
): Promise<PositioningQuizzesResult> {
    const loadedScope = validateLoadedPositioningScope(
        preloadedScope ?? await loadPositioningScope(scope),
    );
    const bank = await buildQuestionBank(scope, loadedScope);
    const questionSetsByCompetency = new Map(
        bank.competencies.map((questionSet) => [
            questionSet.competency.slug,
            questionSet,
        ]),
    );
    const quizPlans = buildQuizCompetencyPlan(loadedScope);

    const quizzes: BuiltQuizWithQuestions[] = [];
    for (let quizIndex = 0; quizIndex < quizPlans.length; quizIndex++) {
        const { quiz } = await generateSinglePositioningQuiz({
            quizIndex: quizIndex + 1,
            scope: loadedScope,
            selectedCompetencies: quizPlans[quizIndex],
            questionSetsByCompetency,
        });
        quizzes.push(quiz);
    }

    validateGeneratedPositioningQuizzes(loadedScope, quizzes);

    return {
        scope,
        title: loadedScope.title,
        slug: loadedScope.slug,
        quizzes,
    };
}

export async function buildAllPositioningQuizzesForJob(
    slug: string,
    preloadedScope?: LoadedPositioningScope,
): Promise<PositioningQuizzesResult> {
    return buildAllPositioningQuizzes(
        { kind: "JOB", slug },
        preloadedScope,
    );
}
