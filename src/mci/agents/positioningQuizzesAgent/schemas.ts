import { z } from "zod";

export const difficultySchema = z.enum([
    "EASY",
    "MEDIUM",
    "DIFFICULT",
    "EXPERT",
]);

export const questionCoreSchema = z.object({
    competencySlug: z
        .string()
        .min(1)
        .regex(/^[a-z0-9_]+$/, "competencySlug must be snake_case"),
    difficulty: difficultySchema,
    text: z.string().min(10).max(150),
    averageAnswerTimeSeconds: z
        .number()
        .int()
        .min(10)
        .max(60),
});

export const questionsForOneCompetencySchema = z
    .object({
        scopeTitle: z.string().min(2),
        scopeSlug: z.string().min(2),
        competency: z.object({
            slug: z
                .string()
                .min(1)
                .regex(/^[a-z0-9_]+$/, "competency.slug must be snake_case"),
            name: z.string().min(2),
            description: z.string().min(5),
        }),
        questions: z.array(questionCoreSchema).length(4),
    })
    .superRefine((value, ctx) => {
        const difficulties = new Set(value.questions.map((question) => question.difficulty));

        for (const question of value.questions) {
            if (question.competencySlug !== value.competency.slug) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Question competencySlug="${question.competencySlug}" must equal competency.slug="${value.competency.slug}".`,
                    path: ["questions"],
                });
            }
        }

        for (const difficulty of difficultySchema.options) {
            if (!difficulties.has(difficulty)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Missing "${difficulty}" question for competency "${value.competency.slug}".`,
                    path: ["questions"],
                });
            }
        }
    });

export type QuestionsForOneCompetencyValidated = z.infer<
    typeof questionsForOneCompetencySchema
>;

export const responseCoreSchema = z.object({
    text: z.string().min(1).max(100),
    isCorrect: z.boolean(),
    metadata: z.unknown().nullable().optional(),
});

export const responsesForCompetencySchema = z
    .object({
        competencySlug: z
            .string()
            .min(1)
            .regex(/^[a-z0-9_]+$/, "competencySlug must be snake_case"),
        questions: z.array(
            z.object({
                questionId: z.string().min(1),
                difficulty: difficultySchema,
                responses: z.array(responseCoreSchema).length(4),
            }),
        ).length(4),
    })
    .superRefine((value, ctx) => {
        const seenQuestionIds = new Set<string>();
        const seenDifficulties = new Set<string>();

        for (const question of value.questions) {
            if (seenQuestionIds.has(question.questionId)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Duplicate questionId "${question.questionId}" in responses batch.`,
                    path: ["questions"],
                });
            }
            seenQuestionIds.add(question.questionId);

            if (seenDifficulties.has(question.difficulty)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Duplicate difficulty "${question.difficulty}" in responses batch.`,
                    path: ["questions"],
                });
            }
            seenDifficulties.add(question.difficulty);

            const correctCount = question.responses.filter((response) => response.isCorrect).length;
            if (correctCount !== 1) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Question "${question.questionId}" must have exactly 1 correct response.`,
                    path: ["questions"],
                });
            }
        }
    });

export type ResponsesForCompetencyValidated = z.infer<
    typeof responsesForCompetencySchema
>;
