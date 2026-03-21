import {z} from "zod";

const videoSceneSchema = z.object({
    index: z.number().int().nonnegative(),
    slideTitle: z.string().min(1),
    bullets: z.array(z.string().min(1)).min(1),
    narration: z.string().min(1),
    durationSeconds: z.number().int().positive(),
    visualHint: z.string().min(1),
}).strict();

export const videoOutputSchema = z.object({
    title: z.string().min(1),
    description: z.string().min(1),
    languageCode: z.string().min(2),
    estimatedDurationSeconds: z.number().int().positive(),
    scenes: z.array(videoSceneSchema).min(1),
    fullTranscript: z.string().min(1),
}).strict();

export type VideoOutput = z.infer<typeof videoOutputSchema>;
