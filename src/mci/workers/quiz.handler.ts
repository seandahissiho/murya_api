import type {MciJob} from "../../config/redis";
import {prisma} from "../../config/db";
import {generateAndPersistDailyQuiz} from "../../services/user_jobs.services";

export type MciHandlerEvent =
    | {
        eventType: string;
        payload: Record<string, unknown>;
    }
    | null;

export const handleQuizGeneration = async (job: MciJob): Promise<MciHandlerEvent> => {
    if (!job.userJobId) {
        throw new Error("MCI quiz job requires userJobId");
    }

    const generatedUserQuiz = await generateAndPersistDailyQuiz(job.userId, job.userJobId, job.jobId);
    if (!generatedUserQuiz?.id) {
        return null;
    }

    const fullUserQuiz = await prisma.userQuiz.findUnique({
        where: {id: generatedUserQuiz.id},
        select: {
            id: true,
            quizId: true,
            userJobId: true,
            assignedAt: true,
        },
    });

    if (!fullUserQuiz) {
        return null;
    }

    return {
        eventType: "quiz.available",
        payload: {
            userQuizId: fullUserQuiz.id,
            quizId: fullUserQuiz.quizId,
            userJobId: fullUserQuiz.userJobId,
            jobId: job.jobId ?? null,
            assignedAt: fullUserQuiz.assignedAt.toISOString(),
            auto_display: true,
        },
    };
};
