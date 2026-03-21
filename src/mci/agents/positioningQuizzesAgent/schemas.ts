// src/agents/positioning/questionCoreSchema.ts
// src/agents/positioning/questionCoreSchema.ts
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

// Ancien schema "bank" (pour tous les métiers) -> tu peux le garder si besoin ailleurs
export const questionCoreBankSchema = z.object({
    jobTitle: z.string().min(2),
    slug: z.string().min(2),
    questions: z.array(questionCoreSchema),
});

export type QuestionCoreBankValidated = z.infer<typeof questionCoreBankSchema>;

// NOUVEAU : schema pour "4 questions d'une seule compétence"
export const questionsForOneCompetencySchema = z
    .object({
        jobTitle: z.string().min(2),
        slug: z.string().min(2),
        competency: z.object({
            slug: z
                .string()
                .min(1)
                .regex(/^[a-z0-9_]+$/, "competency.slug must be snake_case"),
            name: z.string().min(2),
            description: z.string().min(5),
        }),
        questions: z.array(questionCoreSchema),
    })
    .superRefine((val, ctx) => {
        const { competency, questions } = val;

        // 1) EXACTEMENT 4 questions
        if (questions.length !== 4) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `You must generate exactly 4 questions for competency "${competency.slug}".`,
                path: ["questions"],
            });
        }

        // 2) Chaque question doit pointer sur le bon competencySlug
        for (const q of questions) {
            if (q.competencySlug !== competency.slug) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Question competencySlug="${q.competencySlug}" must equal competency.slug="${competency.slug}".`,
                    path: ["questions", q.competencySlug],
                });
            }
        }

        // 3) Couverture des 4 niveaux de difficulté
        const diffs = new Set(questions.map((q) => q.difficulty));
        const required = ["EASY", "MEDIUM", "DIFFICULT", "EXPERT"] as const;
        for (const d of required) {
            if (!diffs.has(d)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `You must generate one question for each difficulty (missing "${d}") for competency "${competency.slug}".`,
                    path: ["questions"],
                });
            }
        }
    });

export type QuestionsForOneCompetencyValidated = z.infer<
    typeof questionsForOneCompetencySchema
>;

// src/agents/positioning/responsesSchema.ts
export const responseCoreSchema = z.object({
    text: z.string().min(1).max(100),
    isCorrect: z.boolean(),
    metadata: z.any().nullable().optional(),
});

export const responsesForQuestionSchema = z
    .object({
        questionId: z.string().min(1),
        questionText: z.string().min(10),
        difficulty: difficultySchema,
        competencySlug: z
            .string()
            .min(1)
            .regex(/^[a-z0-9_]+$/, "competencySlug must be snake_case"),
        responses: z.array(responseCoreSchema).length(4),
    })
    .superRefine((val, ctx) => {
        const correctCount = val.responses.filter((r) => r.isCorrect).length;
        if (correctCount !== 1) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Question "${val.questionId}" must have exactly 1 correct response (found ${correctCount}).`,
                path: ["responses"],
            });
        }
    });

export type ResponsesForQuestionValidated = z.infer<
    typeof responsesForQuestionSchema
>;

// src/agents/positioning/quizSelectionSchema.ts
export const singleQuizSelectionSchema = z.object({
    jobTitle: z.string().min(2),
    slug: z.string().min(2),
    quizzes: z
        .array(
            z.object({
                index: z.number().int().min(1).max(5),
                title: z.string().min(3),
                description: z.string().min(10),
                questionIds: z.array(z.string().min(1)).length(10),
            })
        )
        .length(1),
});

export type SingleQuizSelectionValidated = z.infer<
    typeof singleQuizSelectionSchema
>;
