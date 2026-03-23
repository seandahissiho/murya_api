import {
    JobProgressionLevel,
    LeagueTier,
    QuizQuestionType,
    UserJobScope,
} from "@prisma/client";
import {prisma} from "../../config/db";
import {buildGenerateQuizInput} from "./build-generate-quiz-input";
import type {GenerateQuizInput, GenerationParameters} from "./types";

type DailyQuizSelectedJobRef = {
    jobId: string;
    isSelected: boolean;
    job: {
        id: string;
        slug: string;
        title: string;
    };
};

type DailyQuizResolvedUserJob = {
    id: string;
    userId: string;
    scope: UserJobScope;
    jobId: string | null;
    jobFamilyId: string | null;
    leagueTier: LeagueTier | null;
    user: {
        id: string;
        preferredLangCode: string | null;
    };
    job: {
        id: string;
        slug: string;
        title: string;
    } | null;
    jobFamily: {
        id: string;
        slug: string;
        name: string;
    } | null;
    selectedJobs: DailyQuizSelectedJobRef[];
};

export type DailyQuizGenerationContext = {
    userId: string;
    userJobId: string;
    jobId?: string;
    userJob: DailyQuizResolvedUserJob;
    activeJobIds: string[];
    activeJobSlugs: string[];
    languageCode: string;
    generationParameters: GenerationParameters;
    quizJobId: string | null;
    quizJobFamilyId: string | null;
    quizInput: GenerateQuizInput;
};

const normalizeLangCode = (value?: string | null) => {
    const normalized = (value ?? "").trim().toLowerCase();
    return normalized || null;
};

const mapLeagueTierToProgressionLevel = (
    tier: LeagueTier | null | undefined,
): JobProgressionLevel => {
    switch (tier) {
        case LeagueTier.IRON:
        case LeagueTier.BRONZE:
            return JobProgressionLevel.BEGINNER;
        case LeagueTier.SILVER:
        case LeagueTier.GOLD:
            return JobProgressionLevel.JUNIOR;
        case LeagueTier.PLATINUM:
        case LeagueTier.EMERALD:
        case LeagueTier.DIAMOND:
            return JobProgressionLevel.MIDLEVEL;
        case LeagueTier.MASTER:
        case LeagueTier.GRANDMASTER:
        case LeagueTier.CHALLENGER:
            return JobProgressionLevel.SENIOR;
        default:
            return JobProgressionLevel.MIDLEVEL;
    }
};

const buildGenerationParameters = (
    userJob: DailyQuizResolvedUserJob,
): GenerationParameters => ({
    numberOfQuestions: 10,
    allowedQuestionTypes: [QuizQuestionType.single_choice],
    focusWeakCompetenciesRatio: 0.6,
    includeStrongForReviewRatio: 0.2,
    avoidQuestionIds: [],
    targetJobProgressionLevel: mapLeagueTierToProgressionLevel(userJob.leagueTier),
});

export async function resolveDailyQuizGenerationContext(params: {
    userId: string;
    userJobId: string;
    jobId?: string;
}): Promise<DailyQuizGenerationContext> {
    const {userId, userJobId, jobId} = params;

    const userJob = await prisma.userJob.findUnique({
        where: {id: userJobId},
        include: {
            user: {
                select: {
                    id: true,
                    preferredLangCode: true,
                },
            },
            job: {
                select: {
                    id: true,
                    slug: true,
                    title: true,
                },
            },
            jobFamily: {
                select: {
                    id: true,
                    slug: true,
                    name: true,
                },
            },
            selectedJobs: {
                include: {
                    job: {
                        select: {
                            id: true,
                            slug: true,
                            title: true,
                        },
                    },
                },
                orderBy: {
                    createdAt: "asc",
                },
            },
        },
    }) as DailyQuizResolvedUserJob | null;

    if (!userJob || userJob.userId !== userId) {
        throw new Error("UserJob introuvable pour la génération du daily quiz.");
    }

    const activeSelectedJobs =
        userJob.scope === UserJobScope.JOB
            ? userJob.job && userJob.jobId
                ? [{
                    jobId: userJob.jobId,
                    isSelected: true,
                    job: userJob.job,
                }]
                : []
            : userJob.selectedJobs.filter((selectedJob) => selectedJob.isSelected);

    const activeJobIds = activeSelectedJobs.map((selectedJob) => selectedJob.jobId);
    const activeJobSlugs = activeSelectedJobs.map((selectedJob) => selectedJob.job.slug);

    if (activeJobIds.length === 0) {
        throw new Error("Aucun métier sélectionné pour la génération du daily quiz.");
    }

    if (jobId && userJob.scope === UserJobScope.JOB && userJob.jobId !== jobId) {
        throw new Error("Le jobId fourni ne correspond pas au UserJob demandé.");
    }

    const generationParameters = buildGenerationParameters(userJob);
    const quizInput = await buildGenerateQuizInput({
        userId,
        userJobId,
        selectedJobIds:
            userJob.scope === UserJobScope.JOB_FAMILY ? activeJobIds : undefined,
        generationParameters,
    });

    return {
        userId,
        userJobId,
        jobId,
        userJob,
        activeJobIds,
        activeJobSlugs,
        languageCode: normalizeLangCode(userJob.user.preferredLangCode) || "fr",
        generationParameters,
        quizJobId: userJob.scope === UserJobScope.JOB ? userJob.jobId : null,
        quizJobFamilyId:
            userJob.scope === UserJobScope.JOB_FAMILY ? userJob.jobFamilyId : null,
        quizInput,
    };
}
