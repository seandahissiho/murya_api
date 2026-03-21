import {z} from "zod";

const podcastSegmentSchema = z.object({
    index: z.number().int().nonnegative(),
    text: z.string().min(1),
    voiceHint: z.string().min(1).optional(),
    pauseMs: z.number().int().nonnegative().optional(),
}).strict();

export const podcastOutputSchema = z.object({
    title: z.string().min(1),
    description: z.string().min(1),
    languageCode: z.string().min(2),
    estimatedDurationSeconds: z.number().int().positive(),
    segments: z.array(podcastSegmentSchema).min(1),
    fullTranscript: z.string().min(1),
}).strict();

export type PodcastOutput = z.infer<typeof podcastOutputSchema>;
