import {z} from "zod";

export const riasecOutputSchema = z.object({
    strengths: z.array(z.string()),
    recommendedJobs: z.array(z.object({
        jobId: z.string(),
        jobName: z.string(),
        matchScore: z.number(),
    })),
    developmentAreas: z.array(z.string()),
    personalizedMessage: z.string().min(1),
});

export type RiasecOutput = z.infer<typeof riasecOutputSchema>;
