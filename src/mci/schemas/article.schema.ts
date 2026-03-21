import {z} from "zod";

export const articleOutputSchema = z.object({
    title: z.string().min(1),
    description: z.string().min(1),
    markdown: z.string().min(1),
    estimatedDurationSeconds: z.number().int().positive(),
}).strict();

export type ArticleOutput = z.infer<typeof articleOutputSchema>;
