import {
    buildQuestionBank,
} from "./buildQuestionBank";
import {
    LoadedPositioningScope,
    PositioningGenerationScope,
    QuestionCore,
} from "./types";

export async function generateQuestionsForScope(
    scope: PositioningGenerationScope,
    preloadedScope?: LoadedPositioningScope,
): Promise<QuestionCore[]> {
    const bank = await buildQuestionBank(scope, preloadedScope);
    return bank.competencies.flatMap((questionSet) =>
        questionSet.questions.map((question) => ({
            id: question.id,
            text: question.text,
            competencySlug: question.competencySlug,
            difficulty: question.difficulty,
            timeLimitInSeconds: question.timeLimitInSeconds,
        })),
    );
}

export async function generateQuestionsForJob(
    slug: string,
    preloadedScope?: LoadedPositioningScope,
): Promise<QuestionCore[]> {
    return generateQuestionsForScope(
        { kind: "JOB", slug },
        preloadedScope,
    );
}
