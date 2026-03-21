import {z} from "zod";

const quizResponseSchema = z.object({
    text: z.string().min(1),
    isCorrect: z.boolean(),
    index: z.number().int().nonnegative().optional(),
    metadata: z.unknown().nullable().optional(),
    explanation: z.string().min(1).optional(),
});

const quizQuestionSchema = z.object({
    text: z.string().min(1),
    competencySlug: z.string().min(1),
    difficulty: z.enum(["EASY", "MEDIUM", "HARD", "DIFFICULT", "EXPERT"]).optional(),
    type: z.enum([
        "single_choice",
        "multiple_choice",
        "true_false",
        "short_answer",
        "fill_in_the_blank",
    ]).optional(),
    timeLimitInSeconds: z.number().int().positive().optional(),
    points: z.number().int().positive().optional(),
    mediaUrl: z.string().nullable().optional(),
    metadata: z.unknown().nullable().optional(),
    index: z.number().int().nonnegative().optional(),
    correctIndex: z.number().int().nonnegative().optional(),
    explanation: z.string().min(1).optional(),
    responses: z.array(quizResponseSchema).min(2),
});

export const quizOutputSchema = z.object({
    title: z.string().min(1),
    description: z.string().optional(),
    level: z.enum(["EASY", "MEDIUM", "HARD", "DIFFICULT", "EXPERT"]).optional(),
    questions: z.array(quizQuestionSchema).min(1),
});

export type QuizOutput = z.infer<typeof quizOutputSchema>;
