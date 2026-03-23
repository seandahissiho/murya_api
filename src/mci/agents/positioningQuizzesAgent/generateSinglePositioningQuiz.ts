import {
    compareByClosestDifficulty,
    compareDifficulty,
    getAcquisitionLevelWeight,
    resolveTargetDifficulty,
} from "./difficulty";
import {
    BuiltQuizWithQuestions,
    CompetencyQuestionSet,
    LoadedJobPositioningScope,
    LoadedPositioningScope,
    PositioningScopeCompetency,
    QuestionWithResponses,
} from "./types";

const QUIZ_COUNT = 5;
const QUESTIONS_PER_QUIZ = 10;
const COMPETENCIES_PER_FAMILY_PER_QUIZ = 2;

type GenerateSingleQuizInput = {
    quizIndex: number;
    scope: LoadedPositioningScope;
    selectedCompetencies: PositioningScopeCompetency[];
    questionSetsByCompetency: ReadonlyMap<string, CompetencyQuestionSet>;
};

function sortJobCompetencies(
    left: PositioningScopeCompetency,
    right: PositioningScopeCompetency,
) {
    const acquisitionDiff =
        getAcquisitionLevelWeight(left.acquisitionLevel)
        - getAcquisitionLevelWeight(right.acquisitionLevel);
    if (acquisitionDiff !== 0) {
        return acquisitionDiff;
    }

    return left.slug.localeCompare(right.slug, "en");
}

function buildJobQuizCompetencyPlan(
    scope: LoadedJobPositioningScope,
): PositioningScopeCompetency[][] {
    const quizzes = Array.from({ length: QUIZ_COUNT }, () => [] as PositioningScopeCompetency[]);

    scope.families.forEach((family) => {
        const orderedCompetencies = [...family.competencies].sort(sortJobCompetencies);
        if (orderedCompetencies.length !== QUIZ_COUNT * COMPETENCIES_PER_FAMILY_PER_QUIZ) {
            throw new Error(
                `Family "${family.slug}" for job "${scope.slug}" must contain exactly ${QUIZ_COUNT * COMPETENCIES_PER_FAMILY_PER_QUIZ} competencies`,
            );
        }

        for (let quizIndex = 0; quizIndex < QUIZ_COUNT; quizIndex++) {
            const start = quizIndex * COMPETENCIES_PER_FAMILY_PER_QUIZ;
            const pair = orderedCompetencies.slice(
                start,
                start + COMPETENCIES_PER_FAMILY_PER_QUIZ,
            );
            if (pair.length !== COMPETENCIES_PER_FAMILY_PER_QUIZ) {
                throw new Error(
                    `Family "${family.slug}" for job "${scope.slug}" does not provide ${COMPETENCIES_PER_FAMILY_PER_QUIZ} competencies for quiz ${quizIndex + 1}`,
                );
            }
            quizzes[quizIndex].push(...pair);
        }
    });

    return quizzes;
}

function buildJobFamilyQuizCompetencyPlan(
    scope: Extract<LoadedPositioningScope, { kind: "JOB_FAMILY" }>,
): PositioningScopeCompetency[][] {
    const quizzes = Array.from({ length: QUIZ_COUNT }, () => [] as PositioningScopeCompetency[]);

    scope.competencies.forEach((competency, index) => {
        quizzes[index % QUIZ_COUNT].push(competency);
    });

    return quizzes;
}

export function buildQuizCompetencyPlan(
    scope: LoadedPositioningScope,
): PositioningScopeCompetency[][] {
    return scope.kind === "JOB"
        ? buildJobQuizCompetencyPlan(scope)
        : buildJobFamilyQuizCompetencyPlan(scope);
}

export function selectQuestionVariant(
    questionSet: CompetencyQuestionSet,
): QuestionWithResponses {
    const targetDifficulty = resolveTargetDifficulty(
        questionSet.competency.acquisitionLevel,
    );

    const sortedQuestions = [...questionSet.questions].sort((left, right) => {
        const distanceDiff = compareByClosestDifficulty(
            left.difficulty,
            right.difficulty,
            targetDifficulty,
        );
        if (distanceDiff !== 0) {
            return distanceDiff;
        }

        return compareDifficulty(left.difficulty, right.difficulty);
    });

    const selected = sortedQuestions[0];
    if (!selected) {
        throw new Error(
            `No question variants available for competency "${questionSet.competency.slug}"`,
        );
    }

    return selected;
}

function buildQuizTitle(scope: LoadedPositioningScope, quizIndex: number): string {
    return `${scope.title} Positioning quiz ${quizIndex}`;
}

function buildQuizDescription(
    scope: LoadedPositioningScope,
    quizIndex: number,
): string {
    if (scope.kind === "JOB") {
        return `Quiz de positionnement ${quizIndex} pour le métier ${scope.title}.`;
    }

    return `Quiz de positionnement ${quizIndex} pour la famille de métiers ${scope.title}.`;
}

export async function generateSinglePositioningQuiz(
    input: GenerateSingleQuizInput,
): Promise<{ quiz: BuiltQuizWithQuestions }> {
    const questions = input.selectedCompetencies.map((competency) => {
        const questionSet = input.questionSetsByCompetency.get(competency.slug);
        if (!questionSet) {
            throw new Error(
                `Question bank is missing competency "${competency.slug}" for scope "${input.scope.slug}"`,
            );
        }

        return selectQuestionVariant(questionSet);
    });

    if (questions.length !== QUESTIONS_PER_QUIZ) {
        throw new Error(
            `Quiz ${input.quizIndex} for scope "${input.scope.slug}" must contain exactly ${QUESTIONS_PER_QUIZ} questions`,
        );
    }

    const uniqueCompetencySlugs = new Set(
        questions.map((question) => question.competencySlug),
    );
    if (uniqueCompetencySlugs.size !== questions.length) {
        throw new Error(
            `Quiz ${input.quizIndex} for scope "${input.scope.slug}" contains duplicate competencies`,
        );
    }

    return {
        quiz: {
            index: input.quizIndex,
            title: buildQuizTitle(input.scope, input.quizIndex),
            description: buildQuizDescription(input.scope, input.quizIndex),
            questions,
        },
    };
}
