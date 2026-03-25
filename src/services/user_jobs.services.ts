import {
    Prisma,
    Quiz,
    QuizType,
    UserJobScope,
    UserJobStatus,
    UserQuiz,
    UserQuizStatus,
    JobProgressionLevel,
    QuizQuestionType,
    Level,
    LeagueTier,
    LearningResourceSource,
    CompetencyRating,
} from '@prisma/client';
import {randomUUID} from 'crypto';
import {DateTime} from 'luxon';
import {prisma} from "../config/db";
import {JobEventName} from "../analytics/events";
import {captureJobEvent} from "../analytics/service";
import {getTranslationsMap, resolveFields} from "../i18n/translate";
import {MURYA_ERROR} from "../constants/errorCodes";
import {enqueueMciJob, getRedisClient} from "../config/redis";
import {computeWaveformFromMediaUrl} from "../utils/waveform";
import {assignPositioningQuestsForUserJob, getActiveUserJobQuestGroup, trackEvent} from "./quests.services";
import {realtimeBus} from "../realtime/realtimeBus";
import {selectRankingNeighbors} from "../utils/ranking";
import {applyDiamondsLedgerDelta} from "../utils/currencyLedger";
import {buildUtcWindowForSharedPeriod, isSameDayInTimezone} from "../utils/timezone";
import {generateDailyQuizFromContext} from "../mci/agents/dailyQuizAgent";
import {
    resolveDailyQuizGenerationContext,
    type DailyQuizGenerationContext,
} from "./quiz_gen/daily-quiz-generation-context";
import type {QuizOutput} from "../mci/schemas/quiz.schema";
import {POSITIONING_QUIZ_COUNT} from "../constants/quiz";
import {resolveUserTimezone} from "./timezone.service";

const IRT_LEARNING_RATE = 0.1;
const MIN_IRT_LEARNING_RATE = 0.02;
const PREVIEW_COMPETENCY_CACHE_TTL_SECONDS = 30;
const PREVIEW_COMPETENCY_CACHE_TIMEOUT_MS = 200;
const COMPETENCY_PROFILE_HISTORY_RETURN_LIMIT = 20;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_HALF_LIFE_DAYS = 0.25;
const MAX_HALF_LIFE_DAYS = 365;
const SECONDS_PER_DAY = 24 * 60 * 60;
const MASTERY_BLEND_DECAY_DAYS = 30;
// ── Positioning phase constants ───────────────────────────────────────────────
// Number of items per family in the positioning battery (used for shrinkage).
const POSITIONING_ITEMS_PER_FAMILY = 10;
// Shrinkage pseudo-count k: higher = more shrinkage towards 0.5 when n is small.
const POSITIONING_SHRINKAGE_K = 5;
// Neutral halfLife seed for positioning (days). Represents "no retention data yet".
const POSITIONING_INITIAL_HALF_LIFE_DAYS = 7;
// Per-item theta delta applied on top of the family prior (correct: +Δ, incorrect: -Δ).
const POSITIONING_THETA_DELTA_PER_ITEM = 0.15;
// Initial thetaVar after positioning: "informed but uncertain" (vs 1.0 for a cold start).
const POSITIONING_INITIAL_THETA_VAR = 0.5;
const LEAGUE_TIER_THRESHOLDS: Array<{max: number; tier: LeagueTier}> = [
    {max: 10, tier: LeagueTier.IRON},
    {max: 20, tier: LeagueTier.BRONZE},
    {max: 30, tier: LeagueTier.SILVER},
    {max: 40, tier: LeagueTier.GOLD},
    {max: 50, tier: LeagueTier.PLATINUM},
    {max: 60, tier: LeagueTier.EMERALD},
    {max: 70, tier: LeagueTier.DIAMOND},
    {max: 80, tier: LeagueTier.MASTER},
    {max: 90, tier: LeagueTier.GRANDMASTER},
    {max: Number.POSITIVE_INFINITY, tier: LeagueTier.CHALLENGER},
];
const LEAGUE_TIER_ORDER: LeagueTier[] = LEAGUE_TIER_THRESHOLDS.map(({tier}) => tier);

type ResolvedAnswer = {
    answerId: string;
    questionId: string;
    competencyId: string;
    item: any;
    question: any;
    points: number;
    isCorrect: boolean;
    score: number;
    timeToAnswer: number;
    responseIds: string[];
    freeTextAnswer: string | null;
};

type CompetencyAggregate = {
    scorePoints: number;
    maxPoints: number;
    correctCount: number;
    totalCount: number;
    totalTime: number;
    sumB: number;
    itemCount: number;
};

type CompetencyState = {
    ujc: any;
    theta: number;
    thetaVar: number;
    thetaBefore: number | null;
    thetaUpdatedAt: Date | null;
    halfLifeDays: number;
    halfLifeBefore: number;
    halfLifeAfter: number;
    lastPracticedAt: Date | null;
    hlrUpdatedAt: Date | null;
};

type FamilyProgressionTargets = {
    beginner: number;
    junior: number;
    mid: number;
    senior: number;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const logit = (p: number) => Math.log(p / (1 - p));

const getTranslatedValue = (
    translations: Map<string, string>,
    entityId: string | null | undefined,
    field: string,
    fallback: string | null | undefined,
) => {
    if (!entityId) {
        return fallback ?? null;
    }
    return translations.get(`${entityId}::${field}`) ?? fallback ?? null;
};

const getEffectivePoints = (item: any, question: any) =>
    item.pointsOverride ?? question.defaultPoints ?? 0;

const getEffectiveTimeLimit = (item: any, question: any) =>
    item.timeLimitOverrideS ?? question.defaultTimeLimitS ?? 0;

const mapQuizItemsToQuestions = (quiz: any) => {
    const items = Array.isArray(quiz?.items) ? [...quiz.items] : [];
    items.sort((a, b) => a.index - b.index);
    return items.map((item) => {
        const question = item.question;
        return {
            ...question,
            index: item.index,
            points: getEffectivePoints(item, question),
            timeLimitInSeconds: getEffectiveTimeLimit(item, question),
            quizItemId: {quizId: item.quizId, questionId: item.questionId},
        };
    });
};

const buildServiceError = (message: string, statusCode: number, code?: string) => {
    const error = new Error(message) as Error & {statusCode?: number; code?: string};
    error.statusCode = statusCode;
    if (code) {
        error.code = code;
        return error;
    }
    if (statusCode === 401) {
        error.code = MURYA_ERROR.AUTH_REQUIRED;
    } else if (statusCode === 403) {
        error.code = MURYA_ERROR.FORBIDDEN;
    } else if (statusCode === 404) {
        error.code = MURYA_ERROR.NOT_FOUND;
    } else if (statusCode === 409) {
        error.code = MURYA_ERROR.CONFLICT;
    } else if (statusCode >= 500) {
        error.code = MURYA_ERROR.INTERNAL_ERROR;
    } else {
        error.code = MURYA_ERROR.INVALID_REQUEST;
    }
    return error;
};

export async function getOwnedUserJobOrThrow(
    userId: string,
    userJobId: string,
    args?: {select?: Prisma.UserJobSelect; include?: Prisma.UserJobInclude},
) : Promise<any> {
    const userJob = await prisma.userJob.findFirst({
        where: {id: userJobId, userId},
        ...(args ?? {}),
    } as any);

    if (!userJob) {
        throw buildServiceError('UserJob not found', 404);
    }

    return userJob;
}

const STREAK_BONUS_BY_COUNT = new Map<number, number>([
    [2, 20],
    [3, 50],
    [4, 90],
    [5, 140],
    [6, 200],
    [7, 270],
    [8, 350],
    [9, 440],
    [10, 540],
]);

const getStreakBonus = (streak: number): number => {
    if (streak < 2) {
        return 0;
    }
    if (streak >= 10) {
        return 540;
    }
    return STREAK_BONUS_BY_COUNT.get(streak) ?? 0;
};

const getMaxStreakBonus = (questionCount: number): number => {
    let total = 0;
    for (let i = 1; i <= questionCount; i += 1) {
        total += getStreakBonus(i);
    }
    return total;
};

const getTimeBonusPoints = (timeLimitSeconds: number, timeToAnswerSeconds: number, questionPoints: number): number => {
    if (timeLimitSeconds <= 0 || questionPoints <= 0) {
        return 0;
    }
    const remainingRatio = clamp((timeLimitSeconds - timeToAnswerSeconds) / timeLimitSeconds, 0, 1);
    return Math.round(remainingRatio * questionPoints);
};

const computeQuizScoreSummary = (
    items: any[],
    resolvedAnswers: ResolvedAnswer[],
    resolvedByQuestionId: Map<string, ResolvedAnswer>,
) => {
    const maxScore = items.reduce(
        (sum: number, item: any) => sum + getEffectivePoints(item, item.question),
        0,
    );
    const maxTimeBonus = items.reduce((sum: number, item: any) => {
        const timeLimit = getEffectiveTimeLimit(item, item.question);
        if (timeLimit <= 0) {
            return sum;
        }
        return sum + Math.max(0, getEffectivePoints(item, item.question));
    }, 0);
    const maxScoreWithBonus = maxScore + maxTimeBonus + getMaxStreakBonus(items.length);

    const totalScore = resolvedAnswers.reduce((sum, answer) => sum + answer.score, 0);
    let bonusPoints = 0;
    let streak = 0;
    for (const item of items) {
        const resolved = resolvedByQuestionId.get(item.questionId);
        if (!resolved) {
            continue;
        }
        if (resolved.isCorrect) {
            streak += 1;
            const timeLimit = getEffectiveTimeLimit(item, resolved.question);
            const timeBonus = getTimeBonusPoints(timeLimit, resolved.timeToAnswer, resolved.points);
            bonusPoints += timeBonus + getStreakBonus(streak);
        } else {
            streak = 0;
        }
    }
    bonusPoints = Math.max(0, bonusPoints);

    const percentage = maxScoreWithBonus > 0
        ? ((totalScore + bonusPoints) / maxScoreWithBonus) * 100
        : 0;

    return {
        totalScore,
        maxScore,
        bonusPoints,
        maxScoreWithBonus,
        percentage,
    };
};

const buildCompetencyAggregates = (resolvedAnswers: ResolvedAnswer[]) => {
    const competencyAgg = new Map<string, CompetencyAggregate>();

    for (const resolved of resolvedAnswers) {
        const agg = competencyAgg.get(resolved.competencyId) ?? {
            scorePoints: 0,
            maxPoints: 0,
            correctCount: 0,
            totalCount: 0,
            totalTime: 0,
            sumB: 0,
            itemCount: 0,
        };
        agg.scorePoints += resolved.score;
        agg.maxPoints += resolved.points;
        agg.correctCount += resolved.isCorrect ? 1 : 0;
        agg.totalCount += 1;
        agg.totalTime += resolved.timeToAnswer;
        agg.sumB += Number(resolved.question.irtB ?? 0);
        agg.itemCount += 1;
        competencyAgg.set(resolved.competencyId, agg);
    }

    return competencyAgg;
};

const getAdaptiveIrtLearningRate = (thetaVar: number) =>
    clamp(IRT_LEARNING_RATE * Math.sqrt(Math.max(thetaVar, 0)), MIN_IRT_LEARNING_RATE, IRT_LEARNING_RATE);

const getMasteryBlendWeight = (daysSinceStart: number) =>
    clamp(Math.exp(-Math.max(daysSinceStart, 0) / MASTERY_BLEND_DECAY_DAYS), 0, 1);

const computeNextHalfLifeDays = (
    currentHalfLifeDays: number,
    pSession: number,
    lagSecondsSincePrev: number | null,
) => {
    if (lagSecondsSincePrev === null) {
        return clamp(1 + 2 * pSession, MIN_HALF_LIFE_DAYS, MAX_HALF_LIFE_DAYS);
    }

    const currentHalfLife = clamp(
        currentHalfLifeDays > 0 ? currentHalfLifeDays : 1,
        MIN_HALF_LIFE_DAYS,
        MAX_HALF_LIFE_DAYS,
    );
    const elapsedDays = lagSecondsSincePrev / SECONDS_PER_DAY;
    const expectedRetention = Math.pow(2, -elapsedDays / currentHalfLife);
    const retentionGap = pSession - expectedRetention;

    let multiplier: number;
    if (pSession >= 0.8) {
        const elapsedFactor = clamp(elapsedDays / currentHalfLife, 0, 2);
        multiplier = 1.15 + Math.max(retentionGap, 0) * 0.6 + elapsedFactor * 0.15;
    } else if (pSession >= 0.5) {
        multiplier = Math.max(1, 1 + retentionGap * 0.25);
    } else {
        multiplier = 0.7 - Math.max(expectedRetention - pSession, 0) * 0.4;
    }

    return clamp(
        currentHalfLife * clamp(multiplier, 0.25, 2.5),
        MIN_HALF_LIFE_DAYS,
        MAX_HALF_LIFE_DAYS,
    );
};

const computeFamilyKiviatScores = (
    competencyIdsForFamily: string[],
    masteryByAllCompetencyId: Map<string, {mastery30d: number; masteryNow: number}>,
    masteryBlendWeight: number,
) => {
    if (!competencyIdsForFamily.length) {
        return {
            rawScore0to10: 0,
            radarScore0to5: 0,
            continuous0to10: 0,
            masteryAvg0to1: 0,
        };
    }

    const blendedMasterySum = competencyIdsForFamily.reduce((sum: number, compId: string) => {
        const mastery = masteryByAllCompetencyId.get(compId) ?? {mastery30d: 0, masteryNow: 0};
        const blended = masteryBlendWeight * mastery.masteryNow
            + (1 - masteryBlendWeight) * mastery.mastery30d;
        return sum + blended;
    }, 0);

    // Family radar values should stay in their documented ranges regardless of family size.
    const masteryAvg0to1 = clamp(blendedMasterySum / competencyIdsForFamily.length, 0, 1);
    const continuous0to10 = masteryAvg0to1 * 10;
    const rawScore0to10 = continuous0to10;
    const radarScore0to5 = masteryAvg0to1 * 5;

    return {
        rawScore0to10,
        radarScore0to5,
        continuous0to10,
        masteryAvg0to1,
    };
};

const resolveLeagueFromRadarRows = (radarRows: Array<{rawScore0to10: number | null | undefined}>) => {
    const totalRaw = radarRows.reduce((sum: number, row) => sum + Number(row.rawScore0to10 ?? 0), 0);
    const maxAttainableRaw = Math.max(radarRows.length * 10, 10);
    const normalizedLeagueScore = clamp((totalRaw / maxAttainableRaw) * 100, 0, 100);
    const nextTierThreshold = LEAGUE_TIER_THRESHOLDS.find(({max}) => normalizedLeagueScore <= max);
    if (!nextTierThreshold) {
        throw new Error("LEAGUE_TIER_THRESHOLDS must define a terminal tier");
    }
    return {
        totalRaw,
        nextTier: nextTierThreshold.tier,
        nextLeaguePoints: Math.round(totalRaw),
    };
};

const getLeagueTierRank = (tier: LeagueTier | null | undefined) => {
    if (!tier) {
        return -1;
    }
    return LEAGUE_TIER_ORDER.indexOf(tier);
};

const getLeagueHistoryReason = (
    previousTier: LeagueTier | null | undefined,
    nextTier: LeagueTier,
) => (getLeagueTierRank(nextTier) >= getLeagueTierRank(previousTier) ? "PROMOTED" : "DEMOTED");

async function resolveJobOrFamilyId(targetId: string) {
    const isUuid = UUID_REGEX.test(targetId);
    if (!isUuid) {
        throw buildServiceError('Invalid job or job family id', 400);
    }

    const job = await prisma.job.findUnique({
        where: {id: targetId},
        select: {id: true},
    });
    if (job) {
        return {scope: UserJobScope.JOB, jobId: job.id, jobFamilyId: null};
    }

    const jobFamily = await prisma.jobFamily.findUnique({
        where: {id: targetId},
        select: {id: true},
    });
    if (jobFamily) {
        return {scope: UserJobScope.JOB_FAMILY, jobId: null, jobFamilyId: jobFamily.id};
    }

    throw buildServiceError('Job not found', 404);
}

async function ensureUserJobFamilyTrack(userId: string, jobFamilyId: string) {
    const jobFamily = await prisma.jobFamily.findUnique({
        where: {id: jobFamilyId},
        include: {jobs: {select: {id: true}}},
    });
    if (!jobFamily) {
        throw new Error('JobFamily not found');
    }
    if (!jobFamily.jobs.length) {
        throw new Error('JobFamily has no jobs');
    }

    const existing = await prisma.userJob.findUnique({
        where: {userId_jobFamilyId: {userId, jobFamilyId}},
        select: {id: true},
    });

    const userJob = existing ?? await prisma.userJob.create({
        data: {
            userId,
            scope: UserJobScope.JOB_FAMILY,
            jobId: null,
            jobFamilyId,
            status: UserJobStatus.TARGET,
        },
        select: {id: true},
    });

    const familyJobIds = jobFamily.jobs.map((job) => job.id);
    const existingSelections = await prisma.userJobSelectedJob.findMany({
        where: {
            userJobId: userJob.id,
            jobId: {in: familyJobIds},
        },
        select: {jobId: true},
    });
    const existingIds = new Set(existingSelections.map((selection) => selection.jobId));
    const selectionsToCreate = familyJobIds
        .filter((jobId) => !existingIds.has(jobId))
        .map((jobId) => ({
            userJobId: userJob.id,
            jobId,
            isSelected: true,
        }));

    if (selectionsToCreate.length) {
        await prisma.userJobSelectedJob.createMany({
            data: selectionsToCreate,
            skipDuplicates: true,
        });
    }

    if (!existing) {
        await assignPositioningQuestsForUserJob(userJob.id);
    }

    return userJob;
}

async function localizeQuizContent(quiz: any, lang: string) {
    if (!quiz) return quiz;

    const derivedQuestions = mapQuizItemsToQuestions(quiz);
    if (!lang) {
        return {...quiz, questions: derivedQuestions};
    }

    const questionIds = Array.from(
        new Set(
            derivedQuestions
                .map((question: any) => question.id)
                .filter((id): id is string => typeof id === 'string' && UUID_REGEX.test(id)),
        ),
    );
    const competencyIds = Array.from(
        new Set(
            derivedQuestions
                .map((question: any) => question.competency?.id)
                .filter((id): id is string => typeof id === 'string' && UUID_REGEX.test(id)),
        ),
    );
    const responseIds = Array.from(
        new Set(
            derivedQuestions.flatMap((question: any) =>
                (question.responses ?? [])
                    .map((response: any) => response.id)
                    .filter((id: unknown): id is string => typeof id === 'string' && UUID_REGEX.test(id)),
            ),
        ),
    );

    const [quizTranslations, questionTranslations, competencyTranslations, responseTranslations] = await Promise.all([
        getTranslationsMap({
            entity: 'Quiz',
            entityIds: typeof quiz.id === 'string' && UUID_REGEX.test(quiz.id) ? [quiz.id] : [],
            fields: ['title', 'description'],
            lang,
        }),
        getTranslationsMap({
            entity: 'QuizQuestion',
            entityIds: questionIds,
            fields: ['text'],
            lang,
        }),
        getTranslationsMap({
            entity: 'Competency',
            entityIds: competencyIds,
            fields: ['name', 'description'],
            lang,
        }),
        getTranslationsMap({
            entity: 'QuizResponse',
            entityIds: responseIds,
            fields: ['text'],
            lang,
        }),
    ]);

    const questions = derivedQuestions.map((question: any) => {
        const responses = (question.responses ?? []).map((response: any) => ({
            ...response,
            text: getTranslatedValue(
                responseTranslations,
                response.id,
                'text',
                response.text,
            ),
        }));

        const competency = question.competency
            ? {
                ...question.competency,
                name: getTranslatedValue(
                    competencyTranslations,
                    question.competency.id,
                    'name',
                    question.competency.name,
                ),
                description: getTranslatedValue(
                    competencyTranslations,
                    question.competency.id,
                    'description',
                    question.competency.description,
                ),
            }
            : undefined;

        return {
            ...question,
            text: getTranslatedValue(questionTranslations, question.id, 'text', question.text),
            competency,
            responses,
        };
    });

    return {
        ...quiz,
        title: getTranslatedValue(quizTranslations, quiz.id, 'title', quiz.title),
        description: getTranslatedValue(quizTranslations, quiz.id, 'description', quiz.description),
        questions,
    };
}

async function getTopCompetencyFamilyIdsForJobs(jobIds: string[], limit = 5) {
    if (!jobIds.length) return [];
    const jobs = await prisma.job.findMany({
        where: {id: {in: jobIds}},
        select: {competenciesFamilies: {select: {id: true}}},
    });
    const familyCounts = new Map<string, number>();
    jobs.forEach((job) => {
        job.competenciesFamilies.forEach((family) => {
            familyCounts.set(family.id, (familyCounts.get(family.id) ?? 0) + 1);
        });
    });
    return Array.from(familyCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([familyId]) => familyId);
}

async function buildFamilyKiviatsForJobs(
    jobIds: string[],
    familyIds: string[],
    lang: string,
    jobFamily: {id: string; name: string; slug: string} | null,
) {
    if (!jobIds.length || !familyIds.length) return [];

    const families = await prisma.competenciesFamily.findMany({
        where: {id: {in: familyIds}},
        select: {id: true, name: true, slug: true, description: true},
        orderBy: {slug: 'asc'},
    });

    const familyTranslations = lang
        ? await getTranslationsMap({
            entity: 'CompetenciesFamily',
            entityIds: families.map((family) => family.id),
            fields: ['name', 'description'],
            lang,
        })
        : new Map<string, string>();

    const localizedFamilies = families.map((family) => ({
        id: family.id,
        name: familyTranslations.get(`${family.id}::name`) ?? family.name,
        slug: family.slug,
    }));

    const jobKiviats = await prisma.jobKiviat.findMany({
        where: {
            jobId: {in: jobIds},
            competenciesFamilyId: {in: familyIds},
        },
        select: {
            jobId: true,
            competenciesFamilyId: true,
            level: true,
            radarScore0to5: true,
        },
    });

    const levels = [
        JobProgressionLevel.BEGINNER,
        JobProgressionLevel.JUNIOR,
        JobProgressionLevel.MIDLEVEL,
        JobProgressionLevel.SENIOR,
    ];

    const entries: Array<{
        id: string;
        jobId: string | null;
        jobFamilyId: string | null;
        userJobId: string | null;
        competenciesFamily: {id: string; name: string; slug: string};
        competenciesFamilyId: string;
        level: JobProgressionLevel;
        rawScore0to10: number;
        radarScore0to5: number;
        continuous0to10: number;
        masteryAvg0to1: number;
        jobFamily: {id: string; name: string; slug: string} | null;
    }> = [];

    for (const family of localizedFamilies) {
        for (const level of levels) {
            const values = jobKiviats
                .filter((k) => k.competenciesFamilyId === family.id && k.level === level)
                .map((k) => Number(k.radarScore0to5));
            const radarScore0to5 = values.length
                ? values.reduce((sum, v) => sum + v, 0) / values.length
                : 0;
            const continuous0to10 = radarScore0to5 * 2;

            entries.push({
                id: `${family.id}:${level}`,
                jobId: null,
                jobFamilyId: jobFamily?.id ?? null,
                userJobId: null,
                competenciesFamily: family,
                competenciesFamilyId: family.id,
                level,
                rawScore0to10: continuous0to10,
                radarScore0to5,
                continuous0to10,
                masteryAvg0to1: continuous0to10 / 10,
                jobFamily,
            });
        }
    }

    return entries;
}

// getCurrentUserJob
export async function getCurrentUserJob(userId: any, lang: string = 'en') {
    const userJob = await prisma.userJob.findFirst({
        where: {userId, status: UserJobStatus.CURRENT},
        include: {
            job: {
                include: {
                    kiviats: {
                        include: {competenciesFamily: true},
                    },
                },
            },
            jobFamily: true,
            selectedJobs: {
                include: {
                    job: true,
                },
            },
            kiviats: {
                include: {
                    competenciesFamily: true,
                    histories: {orderBy: {createdAt: 'asc'}},
                },
            },
        },
    });

    if (!userJob) return null;

    const applyTranslations = <T extends Record<string, any>>(
        base: T,
        entityId: string,
        fields: string[],
        translations: Map<string, string>,
    ): T => {
        const result = {...base};
        for (const field of fields) {
            const value = translations.get(`${entityId}::${field}`);
            if (value !== undefined) {
                (result as any)[field] = value;
            }
        }
        return result;
    };

    const competencyFamilyIds = new Set<string>();
    const jobIds = new Set<string>();
    let jobFamilyId: string | null = null;

    for (const k of userJob.kiviats) {
        if (k?.competenciesFamily?.id) {
            competencyFamilyIds.add(k.competenciesFamily.id);
        }
    }

    if (userJob.scope === UserJobScope.JOB) {
        if (userJob.job?.id) {
            jobIds.add(userJob.job.id);
        }
        for (const k of userJob.job?.kiviats ?? []) {
            if (k?.competenciesFamily?.id) {
                competencyFamilyIds.add(k.competenciesFamily.id);
            }
        }
    } else if (userJob.scope === UserJobScope.JOB_FAMILY) {
        if (userJob.jobFamily?.id) {
            jobFamilyId = userJob.jobFamily.id;
        }
        for (const selection of userJob.selectedJobs ?? []) {
            if (selection?.job?.id) {
                jobIds.add(selection.job.id);
            }
        }
    }

    const [
        competencyFamilyTranslations,
        jobTranslations,
        jobFamilyTranslations,
    ] = await Promise.all([
        getTranslationsMap({
            entity: 'CompetenciesFamily',
            entityIds: Array.from(competencyFamilyIds),
            fields: ['name', 'description'],
            lang,
        }),
        getTranslationsMap({
            entity: 'Job',
            entityIds: Array.from(jobIds),
            fields: ['title', 'description'],
            lang,
        }),
        getTranslationsMap({
            entity: 'JobFamily',
            entityIds: jobFamilyId ? [jobFamilyId] : [],
            fields: ['name'],
            lang,
        }),
    ]);

    const kiviats = userJob.kiviats.map((k) => {
        const localizedFamily = applyTranslations(
            k.competenciesFamily,
            k.competenciesFamily.id,
            ['name', 'description'],
            competencyFamilyTranslations,
        );
        return {...k, competenciesFamily: localizedFamily};
    });

    if (userJob.scope === UserJobScope.JOB) {
        if (!userJob.job) {
            throw new Error('Job manquant pour un UserJob de scope JOB.');
        }

        const localizedJob = applyTranslations(
            userJob.job,
            userJob.job.id,
            ['title', 'description'],
            jobTranslations,
        );

        const localizedJobKiviats = (userJob.job.kiviats ?? []).map((k) => {
            const localizedFamily = applyTranslations(
                k.competenciesFamily,
                k.competenciesFamily.id,
                ['name', 'description'],
                competencyFamilyTranslations,
            );
            return {...k, competenciesFamily: localizedFamily};
        });

        return {...userJob, job: {...localizedJob, kiviats: localizedJobKiviats}, kiviats};
    }

    if (!userJob.jobFamily) {
        throw new Error('JobFamily manquante pour un UserJob de scope JOB_FAMILY.');
    }
    const jobFamily = userJob.jobFamily;

    const localizedJobFamily = applyTranslations(
        jobFamily,
        jobFamily.id,
        ['name'],
        jobFamilyTranslations,
    ) as typeof jobFamily;

    const selectedJobs = userJob.selectedJobs.map((selection) => {
        const localizedJob = applyTranslations(
            selection.job,
            selection.job.id,
            ['title', 'description'],
            jobTranslations,
        );
        return {
            ...selection,
            job: localizedJob,
        };
    });

    const activeSelectedJobIds = selectedJobs
        .filter((selection) => selection.isSelected)
        .map((selection) => selection.job.id);

    const topFamilyIds = await getTopCompetencyFamilyIdsForJobs(activeSelectedJobIds, 5);
    const filteredKiviats = kiviats.filter((k) =>
        topFamilyIds.includes(k.competenciesFamily.id)
    );
    const jobFamilyKiviats = await buildFamilyKiviatsForJobs(
        activeSelectedJobIds,
        topFamilyIds,
        lang,
        localizedJobFamily
    );

    return {
        ...userJob,
        job: null,
        jobFamily: {...localizedJobFamily, kiviats: jobFamilyKiviats},
        selectedJobs,
        kiviats: filteredKiviats,
    };
}

export async function setCurrentUserJob(userId: string, jobId: string, lang: string = 'en') {
    const resolved = await resolveJobOrFamilyId(jobId);
    if (resolved.scope === UserJobScope.JOB_FAMILY) {
        return await setCurrentUserJobFamily(userId, resolved.jobFamilyId!, lang);
    }

    let created = false;
    const userJobId = await prisma.$transaction(async (tx) => {
        let userJob = await tx.userJob.findUnique({
            where: {userId_jobId: {userId, jobId}},
            select: {id: true, status: true},
        });

        if (!userJob) {
            userJob = await tx.userJob.create({
                data: {userId, jobId, scope: UserJobScope.JOB, jobFamilyId: null, status: UserJobStatus.CURRENT},
                select: {id: true, status: true},
            });
            created = true;
        } else if (userJob.status !== UserJobStatus.CURRENT) {
            await tx.userJob.update({
                where: {id: userJob.id},
                data: {status: UserJobStatus.CURRENT, scope: UserJobScope.JOB, jobFamilyId: null},
            });
        }

        await tx.userJob.updateMany({
            where: {
                userId,
                status: UserJobStatus.CURRENT,
                id: {not: userJob.id},
            },
            data: {status: UserJobStatus.PAST},
        });

        return userJob.id;
    });

    if (created) {
        await createUserQuizzesForJob(userJobId, jobId, userId);
        await assignPositioningQuestsForUserJob(userJobId);
    }

    return await getCurrentUserJob(userId, lang);
}

export async function setCurrentUserJobFamily(userId: string, jobFamilyId: string, lang: string = 'en') {
    const jobFamily = await prisma.jobFamily.findUnique({
        where: {id: jobFamilyId},
        include: {jobs: {select: {id: true}}},
    });
    if (!jobFamily) {
        throw buildServiceError('JobFamily not found', 404);
    }
    if (!jobFamily.jobs.length) {
        throw buildServiceError('JobFamily has no jobs', 400);
    }

    let created = false;
    const userJobId = await prisma.$transaction(async (tx) => {
        let userJob = await tx.userJob.findUnique({
            where: {userId_jobFamilyId: {userId, jobFamilyId}},
            select: {id: true, status: true, scope: true},
        });

        if (!userJob) {
            userJob = await tx.userJob.create({
                data: {
                    userId,
                    scope: UserJobScope.JOB_FAMILY,
                    jobId: null,
                    jobFamilyId,
                    status: UserJobStatus.CURRENT,
                },
                select: {id: true, status: true, scope: true},
            });
            created = true;
        } else if (userJob.status !== UserJobStatus.CURRENT || userJob.scope !== UserJobScope.JOB_FAMILY) {
            await tx.userJob.update({
                where: {id: userJob.id},
                data: {status: UserJobStatus.CURRENT, scope: UserJobScope.JOB_FAMILY, jobId: null},
            });
        }

        await tx.userJob.updateMany({
            where: {
                userId,
                status: UserJobStatus.CURRENT,
                id: {not: userJob.id},
            },
            data: {status: UserJobStatus.PAST},
        });

        const familyJobIds = jobFamily.jobs.map((job) => job.id);
        const existingSelections = await tx.userJobSelectedJob.findMany({
            where: {
                userJobId: userJob.id,
                jobId: {in: familyJobIds},
            },
            select: {jobId: true},
        });
        const existingIds = new Set(existingSelections.map((selection) => selection.jobId));
        const selectionsToCreate = familyJobIds
            .filter((jobId) => !existingIds.has(jobId))
            .map((jobId) => ({
                userJobId: userJob.id,
                jobId,
                isSelected: true,
            }));

        if (selectionsToCreate.length) {
            await tx.userJobSelectedJob.createMany({
                data: selectionsToCreate,
                skipDuplicates: true,
            });
        }

        return userJob.id;
    });

    if (created) {
        await assignPositioningQuestsForUserJob(userJobId);
    }

    return await getCurrentUserJob(userId, lang);
}

export async function updateUserJobFamilySelection(userId: string, userJobId: string, selectedJobIds: string[]) {
    const uniqueSelectedIds = Array.from(new Set(selectedJobIds));
    if (!uniqueSelectedIds.length) {
        throw buildServiceError('Au moins un métier doit rester sélectionné.', 400);
    }

    const userJob = await getOwnedUserJobOrThrow(userId, userJobId, {
        select: {id: true, scope: true, jobFamilyId: true},
    });
    if (userJob.scope !== UserJobScope.JOB_FAMILY || !userJob.jobFamilyId) {
        throw buildServiceError('UserJob is not a job family track', 400);
    }

    const familyJobs = await prisma.job.findMany({
        where: {jobFamilyId: userJob.jobFamilyId},
        select: {id: true},
    });
    if (!familyJobs.length) {
        throw buildServiceError('JobFamily has no jobs', 400);
    }

    const familyJobIds = familyJobs.map((job) => job.id);
    const familyJobIdSet = new Set(familyJobIds);
    for (const jobId of uniqueSelectedIds) {
        if (!familyJobIdSet.has(jobId)) {
            throw buildServiceError('Un ou plusieurs métiers ne font pas partie de la famille.', 400);
        }
    }

    await prisma.$transaction(async (tx) => {
        const existingSelections = await tx.userJobSelectedJob.findMany({
            where: {
                userJobId,
                jobId: {in: familyJobIds},
            },
            select: {jobId: true},
        });
        const existingJobIds = existingSelections.map((selection) => selection.jobId);
        const existingIds = new Set(existingJobIds);
        const selectionsToCreate = familyJobIds
            .filter((jobId) => !existingIds.has(jobId))
            .map((jobId) => ({
                userJobId,
                jobId,
                isSelected: false,
            }));

        if (selectionsToCreate.length) {
            await tx.userJobSelectedJob.createMany({
                data: selectionsToCreate,
                skipDuplicates: true,
            });
        }

        if (existingJobIds.length) {
            await tx.userJobSelectedJob.updateMany({
                where: {userJobId, jobId: {in: existingJobIds}},
                data: {isSelected: false},
            });
        }

        await tx.userJobSelectedJob.updateMany({
            where: {userJobId, jobId: {in: uniqueSelectedIds}},
            data: {isSelected: true},
        });
    });

    return prisma.userJobSelectedJob.findMany({
        where: {userJobId},
        orderBy: [
            {jobId: 'asc'},
        ],
        select: {
            id: true,
            userJobId: true,
            jobId: true,
            isSelected: true,
            job: {
                select: {
                    id: true,
                    slug: true,
                    title: true,
                    description: true,
                },
            },
        },
    });
}

export async function getUserJob(jobId: string, userId: any, lang: string = 'en') {
    const resolved = await resolveJobOrFamilyId(jobId);

    if (resolved.scope === UserJobScope.JOB_FAMILY) {
        const userJob = await prisma.userJob.findUnique({
            where: {userId_jobFamilyId: {userId, jobFamilyId: resolved.jobFamilyId!}},
            include: {
                jobFamily: true,
                selectedJobs: {include: {job: true}},
            },
        });

        if (!userJob) {
            throw buildServiceError('UserJob not found', 404);
        }
        if (!userJob.jobFamily) {
            throw buildServiceError('JobFamily manquante pour ce UserJob.', 404);
        }
        const jobFamily = userJob.jobFamily;

        const localizedJobFamily = await resolveFields({
            entity: 'JobFamily',
            entityId: jobFamily.id,
            fields: ['name'],
            lang,
            base: jobFamily,
        }) as typeof jobFamily;

        const selectedJobs = await Promise.all(
            userJob.selectedJobs.map(async (selection) => {
                const localizedJob = await resolveFields({
                    entity: 'Job',
                    entityId: selection.job.id,
                    fields: ['title', 'description'],
                    lang,
                    base: selection.job,
                });
                return {
                    ...selection,
                    job: localizedJob,
                };
            })
        );

        return {
            ...userJob,
            job: null,
            jobFamily: localizedJobFamily,
            selectedJobs,
        };
    }

    const userJob = await prisma.userJob.findUnique({
        where: {userId_jobId: {userId, jobId: resolved.jobId!}},
        include: {
            job: true,
        },
    });

    if (!userJob) {
        throw buildServiceError('UserJob not found', 404);
    }
    if (!userJob.job) {
        throw buildServiceError('Job manquant pour ce UserJob.', 404);
    }

    const localizedJob = await resolveFields({
        entity: 'Job',
        entityId: userJob.job.id,
        fields: ['title', 'description'],
        lang,
        base: userJob.job,
    });

    return {...userJob, job: localizedJob};
}


export const retrievePositioningQuizForJob = async (userJob: any, lang: string = 'en'): Promise<Quiz> => {
    if (!userJob.jobId) {
        throw new Error('Job manquant pour la récupération du quiz de positionnement');
    }
    const userJobUpToDate = await prisma.userJob.findUnique({
        where: {id: userJob.id},
        select: {
            id: true,
            quizzes: {
                where: {
                    type: QuizType.POSITIONING,
                    isActive: true,
                    quiz: {
                        is: {
                            isActive: true,
                        },
                    },
                },
                select: {quizId: true, index: true}
            },
        },
    });
    if (!userJobUpToDate) {
        throw new Error('Job not found');
    }
    let quizzes: any = userJobUpToDate.quizzes || [];

    if (quizzes.length === 0) {
        await createUserQuizzesForJob(userJob.id, userJob.jobId, userJob.userId);
        quizzes = await prisma.userQuiz.findMany({
            where: {
                userJobId: userJob.id,
                type: QuizType.POSITIONING,
                isActive: true,
                quiz: {
                    is: {
                        isActive: true,
                    },
                },
            },
            select: {quizId: true, index: true},
        });
    }


    // const quizzes = job.q || [];

    const completionCount = await prisma.userQuiz.count({
        where: {
            userJobId: userJob.id,
            status: UserQuizStatus.COMPLETED,
            type: QuizType.POSITIONING,
            isActive: true,
            quiz: {
                is: {
                    isActive: true,
                },
            },
        },
    });
    const currentIndex = (completionCount || userJob.completedQuizzes || 0);
    if (currentIndex >= quizzes.length) {
        throw new Error('No more positioning quizzes available for this job');
    }

    const positioningQuiz = quizzes.find((q: any) => q.index === currentIndex);

    if (!positioningQuiz) {
        throw new Error('Positioning quiz not found for the current index');
    }

    const quiz = await prisma.quiz.findUnique({
        where: {id: positioningQuiz.quizId},
        include: {
            items: {
                include: {
                    question: {
                        include: {
                            responses: {
                                include: {
                                    answerOptions: true,
                                },
                                orderBy: {index: 'asc'},
                            },
                            competency: true,
                        },
                    },
                },
                orderBy: {index: 'asc'},
            },
        }
    }) as any;

    return await localizeQuizContent(quiz, lang);
};

async function deactivateStalePositioningUserQuizzes(userJobId: string) {
    const staleUserQuizzes = await prisma.userQuiz.findMany({
        where: {
            userJobId,
            type: QuizType.POSITIONING,
            isActive: true,
            quiz: {
                is: {
                    isActive: false,
                },
            },
        },
        select: {id: true},
    });

    if (staleUserQuizzes.length === 0) {
        return;
    }

    await prisma.userQuiz.updateMany({
        where: {
            id: {in: staleUserQuizzes.map((item) => item.id)},
        },
        data: {
            isActive: false,
        },
    });
}

const getPositioningQuizOrderBy = () => ([
    {positioningIndex: 'asc' as const},
    {createdAt: 'asc' as const},
]);

async function createUserQuizzesForJob(userJobId: string, jobId: string, userId: string) {
    await deactivateStalePositioningUserQuizzes(userJobId);

    const jobQuizzes = (await prisma.job.findUnique({
            where: {id: jobId},
            select: {
                quizzes: {
                    where: {type: QuizType.POSITIONING, isActive: true},
                    select: {
                        id: true,
                        positioningIndex: true,
                        items: {
                            select: {
                                pointsOverride: true,
                                question: {
                                    select: {
                                        defaultPoints: true,
                                    },
                                },
                            },
                        },
                    },
                    orderBy: getPositioningQuizOrderBy(),
                }
            },
        }
    ))?.quizzes;
    if (!jobQuizzes || jobQuizzes.length === 0) {
        throw new Error('No quizzes available for this job');
    }

    // check if user has any assigned quizzes for this job
    let userQuizzes = await prisma.userQuiz.findMany({
        where: {
            userJobId: userJobId,
            type: QuizType.POSITIONING,
            isActive: true,
            quiz: {
                is: {
                    isActive: true,
                },
            },
        },
    });

    if (userQuizzes.length === 0) {
        // create the userQuiz entries
        for (const quiz of jobQuizzes) {
            const userQuizIndex: number =
                typeof quiz.positioningIndex === 'number'
                    ? Math.max(quiz.positioningIndex - 1, 0)
                    : userQuizzes.length;
            const userQuiz: any = await prisma.userQuiz.create({
                data: {
                    userJobId: userJobId,
                    quizId: quiz.id,
                    type: QuizType.POSITIONING,
                    status: UserQuizStatus.ASSIGNED,
                    index: userQuizIndex,
                    maxScore: quiz.items.reduce(
                        (sum, item) => sum + getEffectivePoints(item, item.question),
                        0,
                    ),
                }
            });
            userQuizzes.push(userQuiz);
        }
        // link the userQuizzes to userJob
        await prisma.userJob.update({
            where: {id: userJobId},
            data: {
                quizzes: {
                    connect: userQuizzes.map((uq) => ({id: uq.id})),
                },
            },
            select: {quizzes: true, completedQuizzes: true, id: true},
        });
    }

}

async function createUserQuizzesForJobFamily(userJobId: string, jobFamilyId: string) {
    if (!jobFamilyId) {
        throw new Error('JobFamily manquante pour ce UserJob');
    }

    await deactivateStalePositioningUserQuizzes(userJobId);

    const quizzes = await prisma.quiz.findMany({
        where: {
            jobFamilyId,
            type: QuizType.POSITIONING,
            isActive: true,
        },
        select: {
            id: true,
            positioningIndex: true,
            items: {
                select: {
                    pointsOverride: true,
                    question: {select: {defaultPoints: true}},
                },
            },
        },
        orderBy: getPositioningQuizOrderBy(),
    });

    if (quizzes.length < POSITIONING_QUIZ_COUNT) {
        throw new Error('Not enough positioning quizzes available for this job family');
    }

    const existing = await prisma.userQuiz.findMany({
        where: {
            userJobId,
            type: QuizType.POSITIONING,
            isActive: true,
            quiz: {
                is: {
                    isActive: true,
                },
            },
        },
        select: {id: true},
    });
    if (existing.length) {
        return;
    }

    const created: any[] = [];
    for (const quiz of quizzes) {
        const userQuizIndex: number =
            typeof quiz.positioningIndex === 'number'
                ? Math.max(quiz.positioningIndex - 1, 0)
                : created.length;
        const userQuiz: any = await prisma.userQuiz.create({
            data: {
                userJobId,
                quizId: quiz.id,
                type: QuizType.POSITIONING,
                status: UserQuizStatus.ASSIGNED,
                index: userQuizIndex,
                maxScore: quiz.items.reduce(
                    (sum, item) => sum + getEffectivePoints(item, item.question),
                    0,
                ),
            },
        });
        created.push(userQuiz);
    }

    await prisma.userJob.update({
        where: {id: userJobId},
        data: {
            quizzes: {
                connect: created.map((uq) => ({id: uq.id})),
            },
        },
    });
}

// retrieveDailyQuizForJob
export const retrieveDailyQuizForJob = async (
    jobId: string,
    userId: string,
    lang: string = 'en',
    timezone?: string,
): Promise<Quiz | undefined | null> => {
    const resolved = await resolveJobOrFamilyId(jobId);
    const zone = await resolveUserTimezone(userId, timezone);

    if (resolved.scope === UserJobScope.JOB_FAMILY) {
        let userJob: any = await prisma.userJob.findUnique({
            where: {userId_jobFamilyId: {userId, jobFamilyId: resolved.jobFamilyId!}},
            select: {
                quizzes: {
                    where: {
                        isActive: true,
                        quiz: {
                            is: {
                                isActive: true,
                            },
                        },
                    },
                },
                id: true,
                userId: true,
                scope: true,
                status: true,
                selectedJobs: {where: {isSelected: true}, select: {jobId: true}},
            },
        });
        if (!userJob || userJob.scope !== UserJobScope.JOB_FAMILY || userJob.status !== UserJobStatus.CURRENT) {
            await setCurrentUserJobFamily(userId, resolved.jobFamilyId!, lang);
            userJob = await prisma.userJob.findUnique({
                where: {userId_jobFamilyId: {userId, jobFamilyId: resolved.jobFamilyId!}},
                select: {
                    quizzes: {
                        where: {
                            isActive: true,
                            quiz: {
                                is: {
                                    isActive: true,
                                },
                            },
                        },
                    },
                    id: true,
                    userId: true,
                    scope: true,
                    status: true,
                    selectedJobs: {where: {isSelected: true}, select: {jobId: true}},
                },
            });
        }
        if (!userJob) {
            throw new Error('Failed to create userJob entry');
        }

        await createUserQuizzesForJobFamily(userJob.id, resolved.jobFamilyId!);

        const completionCount = await prisma.userQuiz.count({
            where: {
                userJobId: userJob.id,
                status: UserQuizStatus.COMPLETED,
                type: QuizType.POSITIONING,
                isActive: true,
                quiz: {
                    is: {
                        isActive: true,
                    },
                },
            },
        });
        const currentIndex = completionCount || 0;
        if (completionCount < POSITIONING_QUIZ_COUNT) {
        const positioningQuiz = userJob.quizzes.find(
            (uq: UserQuiz) => uq.type === QuizType.POSITIONING && uq.index === currentIndex
        );
        if (!positioningQuiz) {
            const refreshed = await prisma.userJob.findUnique({
                where: {id: userJob.id},
                select: {
                    quizzes: {
                        where: {
                            isActive: true,
                            quiz: {
                                is: {
                                    isActive: true,
                                },
                            },
                        },
                    },
                },
            });
            const refreshedQuiz = refreshed?.quizzes.find(
                (uq: UserQuiz) => uq.type === QuizType.POSITIONING && uq.index === currentIndex
            );
            if (!refreshedQuiz) {
                throw new Error('Positioning quiz not found for the current index');
            }
            const quiz = await prisma.quiz.findUnique({
                where: {id: refreshedQuiz.quizId},
                include: {
                    items: {
                        include: {
                            question: {
                                include: {
                                    responses: {
                                        include: {answerOptions: true},
                                        orderBy: {index: 'asc'},
                                    },
                                    competency: true,
                                },
                            },
                        },
                        orderBy: {index: 'asc'},
                    },
                },
            });
            if (!quiz) {
                throw new Error('Positioning quiz not found');
            }
            return await localizeQuizContent(quiz, lang);
        }
        const quiz = await prisma.quiz.findUnique({
            where: {id: positioningQuiz.quizId},
            include: {
                    items: {
                        include: {
                            question: {
                                include: {
                                    responses: {
                                        include: {answerOptions: true},
                                        orderBy: {index: 'asc'},
                                    },
                                    competency: true,
                                },
                            },
                        },
                        orderBy: {index: 'asc'},
                    },
                },
            });
            if (!quiz) {
                throw new Error('Positioning quiz not found');
            }
            return await localizeQuizContent(quiz, lang);
        }

        const lastCompletedDaily = await prisma.userQuiz.findFirst({
            where: {
                userJobId: userJob.id,
                type: QuizType.DAILY,
                status: UserQuizStatus.COMPLETED,
                completedAt: {not: null},
            },
            orderBy: {completedAt: 'desc'},
            select: {completedAt: true},
        });

          if (lastCompletedDaily?.completedAt && isSameDayInTimezone(lastCompletedDaily.completedAt, new Date(), zone)) {
              return null;
          }

        const dailyQuiz = userJob.quizzes.find(
            (uq: UserQuiz) => uq.type === QuizType.DAILY && uq.status === UserQuizStatus.ASSIGNED
        );
        if (!dailyQuiz) {
            const generated = await generateAdaptiveQuizForUserJob(userId, userJob.id);
            if (!generated) {
                return null;
            }
        }

        const refreshed = await prisma.userJob.findUnique({
            where: {id: userJob.id},
            select: {quizzes: true},
        });
        const assignedDaily = refreshed?.quizzes.find(
            (uq: UserQuiz) => uq.type === QuizType.DAILY && uq.status === UserQuizStatus.ASSIGNED
        );
        if (!assignedDaily) {
            return null;
        }

        const quiz = await prisma.quiz.findUnique({
            where: {id: assignedDaily.quizId},
            include: {
                items: {
                    include: {
                        question: {
                            include: {
                                responses: {
                                    include: {answerOptions: true},
                                    orderBy: {index: 'asc'},
                                },
                                competency: true,
                            },
                        },
                    },
                    orderBy: {index: 'asc'},
                },
            },
        });
        if (!quiz) {
            throw new Error('Daily quiz not found');
        }
        return await localizeQuizContent(quiz, lang);
    }

    // check if user has completed the positioning quiz for the job, if not, return then positioningQuiz
    let userJob: any = await prisma.userJob.findUnique({
        where: {userId_jobId: {userId, jobId: resolved.jobId!}},
        select: {
            quizzes: true,
            completedQuizzes: true,
            id: true,
            jobId: true,
            userId: true,
            scope: true,
            status: true,
            jobFamilyId: true,
        },
    });
    if (
        !userJob
        || userJob.scope !== UserJobScope.JOB
        || userJob.status !== UserJobStatus.CURRENT
        || userJob.jobFamilyId !== null
    ) {
        await setCurrentUserJob(userId, resolved.jobId!, lang);
        userJob = await prisma.userJob.findUnique({
            where: {userId_jobId: {userId, jobId: resolved.jobId!}},
            select: {
                quizzes: true,
                completedQuizzes: true,
                id: true,
                jobId: true,
                userId: true,
                scope: true,
                status: true,
                jobFamilyId: true,
            },
        });
        if (!userJob) {
            throw new Error('Failed to create userJob entry');
        }
    }

    const completionCount = await prisma.userQuiz.count({
        where: {
            userJobId: userJob.id,
            status: UserQuizStatus.COMPLETED,
            type: QuizType.POSITIONING,
            isActive: true,
            quiz: {
                is: {
                    isActive: true,
                },
            },
        },
        skip: 0,
    });
    const completedPositioningQuiz = completionCount >= POSITIONING_QUIZ_COUNT;
    if (!completedPositioningQuiz) {
        return await retrievePositioningQuizForJob(userJob, lang);
    }

    // Bloquer un second DAILY le même jour
    const lastCompletedDaily = await prisma.userQuiz.findFirst({
        where: {
            userJobId: userJob.id,
            type: QuizType.DAILY,
            status: UserQuizStatus.COMPLETED,
            completedAt: {not: null},
        },
        orderBy: {completedAt: 'desc'},
        select: {completedAt: true},
    });

      if (lastCompletedDaily?.completedAt && isSameDayInTimezone(lastCompletedDaily.completedAt, new Date(), zone)) {
          return null;
      }

    // If positioning quiz is completed, return the generated daily quiz for the job
    const dailyQuiz = userJob.quizzes.find(
        (uq: UserQuiz) => uq.type === QuizType.DAILY && uq.status === UserQuizStatus.ASSIGNED
    );
    if (!dailyQuiz) {
        return null;
    }
    const quiz = await prisma.quiz.findUnique({
        where: {id: dailyQuiz.quizId},
        include: {
            items: {
                include: {
                    question: {
                        include: {
                            responses: {
                                include: {answerOptions: true},
                                orderBy: {index: 'asc'},
                            },
                            competency: true,
                        },
                    },
                },
                orderBy: {index: 'asc'},
            },
        },
    });
    if (!quiz) {
        throw new Error('Daily quiz not found');
    }
    return await localizeQuizContent(quiz, lang);
}

type AnswerInput = {
    questionId: string;
    timeToAnswer: number;
    freeTextAnswer?: string;
    responseIds?: string[]; // ids de QuizResponse sélectionnées
};

async function updateUserJobStats(
    userJobId: string,
    doneAt: Date,
    client: Prisma.TransactionClient = prisma as unknown as Prisma.TransactionClient,
) {
    const userJobScope = await client.userJob.findUnique({
        where: {id: userJobId},
        select: {
            scope: true,
            selectedJobs: {where: {isSelected: true}, select: {jobId: true}},
        },
    });
    if (!userJobScope) {
        throw new Error('UserJob introuvable pour la mise à jour des stats.');
    }

    const selectedJobIds = new Set(
        userJobScope.selectedJobs?.map((selection: {jobId: string}) => selection.jobId) ?? []
    );

    // 5. Recalculer les agrégats sur UserJob
    const allQuizzes: Array<{
        status: UserQuizStatus;
        totalScore: number | null;
        maxScore: number | null;
        bonusPoints: number | null;
        maxScoreWithBonus: number;
        completedAt: Date | null;
        jobsSnapshot: unknown;
    }> = await client.userQuiz.findMany({
        where: {userJobId: userJobId},
        select: {
            status: true,
            totalScore: true,
            maxScore: true,
            bonusPoints: true,
            maxScoreWithBonus: true,
            completedAt: true,
            jobsSnapshot: true,
        },
    });

    const filteredQuizzes =
        userJobScope.scope === UserJobScope.JOB_FAMILY
            ? allQuizzes.filter((quiz) => {
                const snapshot = Array.isArray(quiz.jobsSnapshot) ? quiz.jobsSnapshot : [];
                if (!snapshot.length) {
                    return true;
                }
                return snapshot.some((jobId: unknown) => selectedJobIds.has(String(jobId)));
            })
            : allQuizzes;

    // const quizzesCount = filteredQuizzes.length;
    const completedQuizzes = filteredQuizzes.filter(
        (q) => q.status === UserQuizStatus.COMPLETED
    ).length;
    const totalScoreSum = filteredQuizzes.reduce(
        (sum: number, q) => {
            const total = (q.totalScore ?? 0) + (q.bonusPoints ?? 0);
            return sum + total;
        },
        0
    );
    const maxScoreSum = filteredQuizzes.reduce(
        (sum: number, q) => sum + q.maxScoreWithBonus,
        0,
    );

    // const lastQuizAt = allQuizzes.reduce<Date | null>((latest, q) => {
    //     if (!q.completedAt) return latest;
    //     if (!latest || q.completedAt > latest) return q.completedAt;
    //     return latest;
    // }, null);

    // lastQuizAt done now
    const lastQuizAt = doneAt;

    await client.userJob.update({
        where: {id: userJobId},
        data: {
            // quizzesCount,
            completedQuizzes,
            totalScore: totalScoreSum,
            maxScoreSum,
            lastQuizAt,
            status: UserJobStatus.CURRENT,
        },
    });

    // set all other user's UserJob to PAST except the current one
    const currentUserJob = await client.userJob.findUnique({
        where: {id: userJobId},
        select: {userId: true},
    });
    await client.userJob.updateMany({
        where: {
            userId: currentUserJob?.userId,
            id: {not: userJobId},
            status: UserJobStatus.CURRENT,
        },
        data: {
            status: UserJobStatus.PAST,
        },
    });
}

const mapDifficultyToLevel = (difficulty?: string): Level => {
    const normalized = difficulty?.toUpperCase();
    if (normalized === 'EASY') return Level.EASY;
    if (normalized === 'MEDIUM') return Level.MEDIUM;
    if (normalized === 'HARD' || normalized === 'DIFFICULT') return Level.HARD;
    if (normalized === 'EXPERT') return Level.EXPERT;
    return Level.MEDIUM;
};

const mapQuestionType = (value?: string): QuizQuestionType => {
    switch ((value ?? '').toLowerCase()) {
        case 'multiple_choice':
        case 'multiple-choice':
            return QuizQuestionType.multiple_choice;
        case 'true_false':
        case 'true-false':
            return QuizQuestionType.true_false;
        case 'short_answer':
            return QuizQuestionType.short_answer;
        case 'fill_in_the_blank':
        case 'fill-in-the-blank':
            return QuizQuestionType.fill_in_the_blank;
        default:
            return QuizQuestionType.single_choice;
    }
};

const mapLeagueTierToProgressionLevel = (tier: LeagueTier | null | undefined): JobProgressionLevel => {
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

const getTargetForProgressionLevel = (
    targets: {beginner: number; junior: number; mid: number; senior: number} | undefined,
    level: JobProgressionLevel,
) => {
    if (!targets) return null;
    switch (level) {
        case JobProgressionLevel.BEGINNER:
            return targets.beginner ?? null;
        case JobProgressionLevel.JUNIOR:
            return targets.junior ?? null;
        case JobProgressionLevel.MIDLEVEL:
            return targets.mid ?? null;
        case JobProgressionLevel.SENIOR:
            return targets.senior ?? null;
        default:
            return null;
    }
};

const computeCompetencyRating = (masteryNow: number, targetScore0to5: number | null) => {
    const mastery = clamp(masteryNow ?? 0, 0, 1);
    if (targetScore0to5 !== null && targetScore0to5 <= 0) {
        return CompetencyRating.MOYEN;
    }
    if (targetScore0to5 && targetScore0to5 > 0) {
        const expected = clamp(targetScore0to5 / 5, 0.1, 0.95);
        const ratio = mastery / expected;
        if (ratio >= 1.2) return CompetencyRating.TRES_BON;
        if (ratio >= 1.0) return CompetencyRating.BON;
        if (ratio >= 0.85) return CompetencyRating.MOYEN;
        if (ratio >= 0.7) return CompetencyRating.MAUVAIS;
        return CompetencyRating.TRES_MAUVAIS;
    }
    if (mastery >= 0.85) return CompetencyRating.TRES_BON;
    if (mastery >= 0.7) return CompetencyRating.BON;
    if (mastery >= 0.55) return CompetencyRating.MOYEN;
    if (mastery >= 0.4) return CompetencyRating.MAUVAIS;
    return CompetencyRating.TRES_MAUVAIS;
};

const persistGeneratedDailyQuiz = async (
    context: DailyQuizGenerationContext,
    generated: QuizOutput,
) => {
    const competencyMap = new Map(
        context.quizInput.job.competencies.map((competency) => [competency.slug, competency.id]),
    );

    const quiz = await prisma.quiz.create({
        data: {
            jobId: context.quizJobId,
            jobFamilyId: context.quizJobFamilyId,
            title: generated.title,
            description: generated.description ?? '',
            level: mapDifficultyToLevel(generated.level),
            type: QuizType.DAILY,
            items: {
                create: generated.questions.map((question, questionIndex) => {
                    const competencyId = competencyMap.get(question.competencySlug);
                    if (!competencyId) {
                        throw new Error(`Compétence inconnue pour le slug "${question.competencySlug}"`);
                    }

                    return {
                        index: question.index ?? questionIndex,
                        question: {
                            create: {
                                text: question.text,
                                competencyId,
                                defaultTimeLimitS: question.timeLimitInSeconds ?? 30,
                                defaultPoints: question.points ?? 1,
                                level: mapDifficultyToLevel(question.difficulty),
                                type: mapQuestionType(question.type),
                                mediaUrl: question.mediaUrl ?? '',
                                metadata: question.metadata ?? undefined,
                                responses: {
                                    create: question.responses.map((response, responseIndex) => ({
                                        text: response.text,
                                        metadata: response.metadata ?? undefined,
                                        isCorrect: response.isCorrect,
                                        index: response.index ?? responseIndex,
                                    })),
                                },
                            },
                        },
                    };
                }),
            },
        },
        include: {
            items: {
                include: {
                    question: {
                        include: {responses: true, competency: true},
                    },
                },
                orderBy: {index: 'asc'},
            },
        },
    });

    const maxIndex = await prisma.userQuiz.aggregate({
        _max: {index: true},
        where: {userJobId: context.userJobId},
    });
    const nextIndex = (maxIndex._max.index ?? -1) + 1;

    const maxScore = quiz.items.reduce(
        (sum, item) => sum + getEffectivePoints(item, item.question),
        0,
    );
    const maxScoreWithBonus = maxScore;

    return prisma.userQuiz.create({
        data: {
            userJobId: context.userJobId,
            quizId: quiz.id,
            type: QuizType.DAILY,
            status: UserQuizStatus.ASSIGNED,
            index: nextIndex,
            maxScore,
            maxScoreWithBonus,
            jobsSnapshot: context.activeJobIds,
        },
        include: {
            quiz: {
                include: {
                    items: {
                        include: {
                            question: {
                                include: {
                                    responses: true,
                                    competency: true,
                                },
                            },
                        },
                        orderBy: {index: 'asc'},
                    },
                },
            },
        },
    });
};

export async function generateAndPersistDailyQuiz(userId: string, userJobId: string, jobId?: string) {
    const existingAssigned = await prisma.userQuiz.findFirst({
        where: {userJobId, type: QuizType.DAILY, status: UserQuizStatus.ASSIGNED},
        select: {id: true},
    });
    if (existingAssigned) {
        return existingAssigned;
    }

    const context = await resolveDailyQuizGenerationContext({userId, userJobId, jobId});
    const generated = await generateDailyQuizFromContext(context);
    return persistGeneratedDailyQuiz(context, generated);
}

export async function generateAdaptiveQuizForUserJob(userId: string, userJobId: string, jobId?: string) {
    if (getRedisClient()) {
        try {
            const enqueued = await enqueueMciJob({
                mode: "legacy",
                type: "quiz",
                userId,
                jobId,
                userJobId,
            });
            if (enqueued) {
                return null;
            }
        } catch (err) {
            console.error('Failed to enqueue MCI quiz generation job, fallback to inline generation', err);
        }
    }

    return await generateAndPersistDailyQuiz(userId, userJobId, jobId);
}

export type PostQuizArticleGenerationResult = {
    generatedArticleId: string | null;
    articleEnqueueStatus: 'enqueued' | 'generated_inline' | 'error';
};

export const generatePostQuizArticle = async (
    userJobId: string,
    userId: string,
    lang?: string,
): Promise<PostQuizArticleGenerationResult> => {
    try {
        const enqueued = await enqueueMciJob({
            mode: "legacy",
            type: "article",
            userJobId,
            userId,
            lang,
        });

        if (enqueued) {
            return {
                generatedArticleId: null,
                articleEnqueueStatus: 'enqueued',
            };
        }

        console.warn('Article generation queue unavailable, falling back to inline generation.');
    } catch (err) {
        console.error('Failed to enqueue markdown article generation, falling back to inline generation', err);
    }

    try {
        const {generateMarkdownArticleForLastQuiz} = await import("./generateMarkdownArticleForLastQuiz");
        const generatedArticle = await generateMarkdownArticleForLastQuiz(userJobId, userId, lang);

        if (generatedArticle && typeof generatedArticle === "object" && "id" in generatedArticle) {
            const generatedArticleId = generatedArticle.id;
            if (typeof generatedArticleId === "string") {
                const userJob = UUID_REGEX.test(userJobId)
                    ? await prisma.userJob.findUnique({
                        where: {id: userJobId},
                        select: {jobId: true},
                    })
                    : null;
                captureJobEvent(
                    JobEventName.articleGeneratedInline,
                    {
                        article_enqueue_status: "generated_inline",
                        job_id: userJob?.jobId ?? null,
                        job_type: "article",
                        resource_id: generatedArticleId,
                        status: "generated_inline",
                        user_id: userId,
                        user_job_id: userJobId,
                    },
                );
                return {
                    generatedArticleId,
                    articleEnqueueStatus: 'generated_inline',
                };
            }
        }

        console.warn('Inline markdown article generation completed without a persisted resource.');
    } catch (err) {
        console.error('Inline markdown article generation failed', err);
    }

    return {
        generatedArticleId: null,
        articleEnqueueStatus: 'error',
    };
};


async function generateNextQuiz(updatedUserQuiz: any, userJobId: string, userId: string, jobId: string) {
    let shouldGeneratePersonalizedQuiz = false;

    const pendingNextQuiz = await prisma.userQuiz.findFirst({
        where: {
            userJobId,
            isActive: true,
            status: UserQuizStatus.ASSIGNED,
            index: {gt: updatedUserQuiz.index},
            quiz: {
                is: {
                    isActive: true,
                },
            },
        },
        orderBy: {index: 'asc'},
    });

    if (updatedUserQuiz.type === QuizType.POSITIONING) {
        const hasRemainingPositioningQuiz = await prisma.userQuiz.findFirst({
            where: {
                userJobId,
                type: QuizType.POSITIONING,
                isActive: true,
                status: UserQuizStatus.ASSIGNED,
                index: {gt: updatedUserQuiz.index},
                quiz: {
                    is: {
                        isActive: true,
                    },
                },
            },
        });

        if (!hasRemainingPositioningQuiz && !pendingNextQuiz) {
            shouldGeneratePersonalizedQuiz = true;
        }
    } else {
        shouldGeneratePersonalizedQuiz = !pendingNextQuiz;
    }

    if (shouldGeneratePersonalizedQuiz) {
        try {
            await generateAdaptiveQuizForUserJob(userId, userJobId, jobId);
        } catch (e) {
            console.error('Failed to generate next quiz', e);
        }
    }

    return updatedUserQuiz;
}

const computeMedian = (values: number[]) => {
    if (!values.length) {
        return 0;
    }
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2) {
        return sorted[mid];
    }
    return (sorted[mid - 1] + sorted[mid]) / 2;
};

const buildCompetencyFamilyIdsById = (items: any[]) => {
    const competencyFamilyIdsById = new Map<string, string[]>();
    for (const item of items) {
        const competency = item?.question?.competency;
        if (!competency?.id) {
            continue;
        }
        const familyIds = Array.isArray(competency.families)
            ? competency.families.map((family: any) => family.id)
            : [];
        if (familyIds.length) {
            competencyFamilyIdsById.set(competency.id, familyIds);
        }
    }
    return competencyFamilyIdsById;
};

const validateQuizAnswersPayload = (items: any[], answers: AnswerInput[]) => {
    const expectedQuestionIds = items.map((item: any) => item.questionId);
    const expectedSet = new Set(expectedQuestionIds);

    if (answers.length !== expectedQuestionIds.length) {
        throw buildServiceError("Le nombre de réponses ne correspond pas au quiz.", 400);
    }

    const payloadQuestionIds = answers.map((answer) => answer.questionId);
    const payloadSet = new Set(payloadQuestionIds);
    if (payloadSet.size !== payloadQuestionIds.length) {
        throw buildServiceError("Le payload contient des questionId dupliqués.", 400);
    }
    if (payloadSet.size !== expectedSet.size || !payloadQuestionIds.every((id) => expectedSet.has(id))) {
        throw buildServiceError("Les questions ne correspondent pas au quiz.", 400);
    }

    const itemByQuestionId = new Map(items.map((item: any) => [item.questionId, item]));

    for (const answer of answers) {
        const item = itemByQuestionId.get(answer.questionId);
        if (!item) {
            throw buildServiceError(`Question inconnue: ${answer.questionId}`, 400);
        }
        const question = item.question;
        const responseIds = Array.isArray(answer.responseIds) ? answer.responseIds : [];
        const freeTextAnswer = typeof answer.freeTextAnswer === 'string' ? answer.freeTextAnswer.trim() : '';

        if (typeof answer.timeToAnswer !== 'number') {
            throw buildServiceError(`timeToAnswer invalide pour la question ${answer.questionId}`, 400);
        }

        if (question.type === QuizQuestionType.single_choice || question.type === QuizQuestionType.true_false) {
            if (responseIds.length !== 1) {
                throw buildServiceError(`Réponse invalide pour la question ${answer.questionId}`, 400);
            }
        } else if (question.type === QuizQuestionType.multiple_choice) {
            if (responseIds.length < 1) {
                throw buildServiceError(`Réponse invalide pour la question ${answer.questionId}`, 400);
            }
        } else if (
            question.type === QuizQuestionType.short_answer
            || question.type === QuizQuestionType.fill_in_the_blank
        ) {
            if (!freeTextAnswer) {
                throw buildServiceError(`Réponse texte manquante pour la question ${answer.questionId}`, 400);
            }
        }

        if (
            question.type === QuizQuestionType.single_choice
            || question.type === QuizQuestionType.multiple_choice
            || question.type === QuizQuestionType.true_false
        ) {
            const validResponseIds = new Set((question.responses ?? []).map((r: any) => r.id));
            for (const responseId of responseIds) {
                if (!validResponseIds.has(responseId)) {
                    throw buildServiceError(`Réponse invalide pour la question ${answer.questionId}`, 400);
                }
            }
        }
    }

    return itemByQuestionId;
};

const buildResolvedAnswerFromStoredAnswer = (answer: any, item: any): ResolvedAnswer => {
    const question = item.question;
    return {
        answerId: answer.id,
        questionId: answer.questionId,
        competencyId: question.competencyId,
        item,
        question,
        points: getEffectivePoints(item, question),
        isCorrect: Boolean(answer.isCorrect),
        score: Number(answer.score ?? 0),
        timeToAnswer: Number(answer.timeToAnswer ?? 0),
        responseIds: (answer.options ?? []).map((option: any) => option.responseId),
        freeTextAnswer: answer.freeTextAnswer ?? null,
    };
};

const isSubmittedAnswerCorrect = (question: any, responseIds: string[], freeTextAnswer: string) => {
    if (
        question.type === QuizQuestionType.single_choice
        || question.type === QuizQuestionType.true_false
    ) {
        const selected = question.responses.find((response: any) => response.id === responseIds[0]);
        return Boolean(selected?.isCorrect);
    }

    if (question.type === QuizQuestionType.multiple_choice) {
        const correctIds = question.responses.filter((response: any) => response.isCorrect).map((response: any) => response.id);
        const selectedSet = new Set(responseIds);
        return selectedSet.size === correctIds.length
            && correctIds.every((id: string) => selectedSet.has(id));
    }

    if (
        question.type === QuizQuestionType.short_answer
        || question.type === QuizQuestionType.fill_in_the_blank
    ) {
        const accepted = Array.isArray(question.metadata?.acceptedAnswers)
            ? question.metadata.acceptedAnswers
            : [];
        const normalized = freeTextAnswer.toLowerCase();
        const acceptedNormalized = accepted.map((value: string) => value.trim().toLowerCase());
        return acceptedNormalized.includes(normalized);
    }

    return false;
};

const buildResolvedAnswerFromSubmission = (rawAnswer: AnswerInput, item: any): ResolvedAnswer => {
    const question = item.question;
    const responseIds = Array.isArray(rawAnswer.responseIds) ? rawAnswer.responseIds : [];
    const freeTextAnswer = typeof rawAnswer.freeTextAnswer === 'string' ? rawAnswer.freeTextAnswer.trim() : '';
    const points = getEffectivePoints(item, question);
    const isCorrect = isSubmittedAnswerCorrect(question, responseIds, freeTextAnswer);

    return {
        answerId: randomUUID(),
        questionId: question.id,
        competencyId: question.competencyId,
        item,
        question,
        points,
        isCorrect,
        score: isCorrect ? points : 0,
        timeToAnswer: Number(rawAnswer.timeToAnswer ?? 0),
        responseIds,
        freeTextAnswer: freeTextAnswer || null,
    };
};

const persistResolvedAnswers = async (tx: any, userQuizId: string, resolvedAnswers: ResolvedAnswer[]) => {
    const answerRows = resolvedAnswers.map((resolved) => ({
        id: resolved.answerId,
        userQuizId,
        questionId: resolved.questionId,
        timeToAnswer: resolved.timeToAnswer ?? 0,
        freeTextAnswer: resolved.freeTextAnswer,
        isCorrect: resolved.isCorrect,
        score: resolved.score,
    }));
    await tx.userQuizAnswer.createMany({data: answerRows});

    const optionRows = resolvedAnswers.flatMap((resolved) =>
        resolved.responseIds.map((responseId) => ({
            userQuizAnswerId: resolved.answerId,
            responseId,
        }))
    );
    if (optionRows.length > 0) {
        await tx.userQuizAnswerOption.createMany({data: optionRows});
    }
};

async function resolveAnswersForQuizSubmission(
    tx: any,
    userQuiz: any,
    quiz: any,
    answers: AnswerInput[],
) {
    const items = [...quiz.items].sort((a: any, b: any) => a.index - b.index);
    const competencyFamilyIdsById = buildCompetencyFamilyIdsById(items);
    const itemByQuestionId = validateQuizAnswersPayload(items, answers);

    const existingAnswers = await tx.userQuizAnswer.findMany({
        where: {userQuizId: userQuiz.id},
        include: {options: true},
    });
    const existingQuestionIds = new Set(existingAnswers.map((answer: any) => answer.questionId));
    const hasFullExistingAnswers =
        existingAnswers.length === items.length
        && items.every((item: any) => existingQuestionIds.has(item.questionId));

    if (!hasFullExistingAnswers && existingAnswers.length) {
        await tx.userQuizAnswerOption.deleteMany({
            where: {userQuizAnswerId: {in: existingAnswers.map((answer: any) => answer.id)}},
        });
        await tx.userQuizAnswer.deleteMany({
            where: {userQuizId: userQuiz.id},
        });
    }

    const resolvedAnswers: ResolvedAnswer[] = [];
    const resolvedByQuestionId = new Map<string, ResolvedAnswer>();

    if (hasFullExistingAnswers) {
        for (const answer of existingAnswers) {
            const item = itemByQuestionId.get(answer.questionId);
            if (!item) {
                throw buildServiceError(`Réponse hors quiz: ${answer.questionId}`, 400);
            }
            const resolved = buildResolvedAnswerFromStoredAnswer(answer, item);
            resolvedAnswers.push(resolved);
            resolvedByQuestionId.set(resolved.questionId, resolved);
        }
    } else {
        for (const rawAnswer of answers) {
            const item = itemByQuestionId.get(rawAnswer.questionId);
            if (!item) {
                throw buildServiceError(`Question inconnue: ${rawAnswer.questionId}`, 400);
            }
            const resolved = buildResolvedAnswerFromSubmission(rawAnswer, item);
            resolvedAnswers.push(resolved);
            resolvedByQuestionId.set(resolved.questionId, resolved);
        }
        await persistResolvedAnswers(tx, userQuiz.id, resolvedAnswers);
    }

    return {
        items,
        competencyFamilyIdsById,
        resolvedAnswers,
        resolvedByQuestionId,
    };
}

async function resolveEffectiveJobIds(tx: any, resolvedUserJob: any, userQuiz: any) {
    if (resolvedUserJob.scope !== UserJobScope.JOB_FAMILY) {
        return [];
    }

    const snapshotIds = Array.isArray(userQuiz.jobsSnapshot)
        ? userQuiz.jobsSnapshot.map((id: any) => String(id))
        : [];
    if (snapshotIds.length) {
        return snapshotIds;
    }
    if (resolvedUserJob.selectedJobs?.length) {
        return resolvedUserJob.selectedJobs.map((selection: any) => selection.jobId);
    }
    if (!resolvedUserJob.jobFamilyId) {
        return [];
    }

    const family = await tx.jobFamily.findUnique({
        where: {id: resolvedUserJob.jobFamilyId},
        select: {jobs: {select: {id: true}}},
    });

    return family?.jobs.map((job: any) => job.id) ?? [];
}

async function completeUserQuiz(
    tx: any,
    userQuiz: any,
    completedAt: Date,
    effectiveJobIds: string[],
    scoreSummary: {
        totalScore: number;
        maxScore: number;
        bonusPoints: number;
        maxScoreWithBonus: number;
        percentage: number;
    },
) {
    const userQuizUpdateData: any = {
        ...scoreSummary,
        status: UserQuizStatus.COMPLETED,
        completedAt,
        startedAt: userQuiz.startedAt ?? completedAt,
    };

    if (effectiveJobIds.length && (!Array.isArray(userQuiz.jobsSnapshot) || userQuiz.jobsSnapshot.length === 0)) {
        userQuizUpdateData.jobsSnapshot = effectiveJobIds;
    }

    return tx.userQuiz.update({
        where: {id: userQuiz.id},
        data: userQuizUpdateData,
    });
}

async function ensureUserJobCompetencies(tx: any, userJobId: string, competencyIds: string[]) {
    const existingUjcs = await tx.userJobCompetency.findMany({
        where: {
            userJobId,
            competencyId: {in: competencyIds},
        },
    });
    const existingUjcIds = new Set(existingUjcs.map((ujc: any) => ujc.competencyId));
    const missingCompetencyIds = competencyIds.filter((id) => !existingUjcIds.has(id));

    if (missingCompetencyIds.length) {
        await tx.userJobCompetency.createMany({
            data: missingCompetencyIds.map((competencyId) => ({
                userJobId,
                competencyId,
            })),
            skipDuplicates: true,
        });

        return tx.userJobCompetency.findMany({
            where: {
                userJobId,
                competencyId: {in: competencyIds},
            },
        });
    }

    return existingUjcs;
}

const buildCompetencyStateMap = (userJobCompetencies: any[]) => {
    const competencyState = new Map<string, CompetencyState>();

    for (const ujc of userJobCompetencies) {
        competencyState.set(ujc.competencyId, {
            ujc,
            theta: Number(ujc.theta ?? 0),
            thetaVar: Number(ujc.thetaVar ?? 1),
            thetaBefore: null,
            thetaUpdatedAt: ujc.thetaUpdatedAt ?? null,
            halfLifeDays: Number(ujc.halfLifeDays ?? 1),
            halfLifeBefore: Number(ujc.halfLifeDays ?? 1),
            halfLifeAfter: Number(ujc.halfLifeDays ?? 1),
            lastPracticedAt: ujc.lastPracticedAt ?? null,
            hlrUpdatedAt: ujc.hlrUpdatedAt ?? null,
        });
    }

    return competencyState;
};

const applyIrtUpdatesToCompetencyState = (
    items: any[],
    resolvedByQuestionId: Map<string, ResolvedAnswer>,
    competencyState: Map<string, CompetencyState>,
    completedAt: Date,
) => {
    for (const item of items) {
        const resolved = resolvedByQuestionId.get(item.questionId);
        if (!resolved) {
            continue;
        }
        const state = competencyState.get(resolved.competencyId);
        if (!state) {
            continue;
        }
        if (state.thetaBefore === null) {
            state.thetaBefore = state.theta;
        }
        const p = sigmoid(state.theta - Number(resolved.question.irtB ?? 0));
        const y = resolved.isCorrect ? 1 : 0;
        const currentVar = state.thetaVar > 0 ? state.thetaVar : 1;
        const learningRate = getAdaptiveIrtLearningRate(currentVar);
        state.theta = state.theta + learningRate * (y - p);
        const info = p * (1 - p);
        state.thetaVar = 1 / (1 / currentVar + info);
        state.thetaUpdatedAt = completedAt;
    }
};

async function loadRelevantFamilyContext(tx: any, resolvedUserJob: any, effectiveJobIds: string[]) {
    const relevantJobIds =
        resolvedUserJob.scope === UserJobScope.JOB
            ? resolvedUserJob.jobId
                ? [resolvedUserJob.jobId]
                : []
            : effectiveJobIds.length
                ? effectiveJobIds
                : resolvedUserJob.selectedJobs?.map((selection: any) => selection.jobId) ?? [];

    const relevantJobs = relevantJobIds.length
        ? await tx.job.findMany({
            where: {id: {in: relevantJobIds}},
            select: {
                id: true,
                competenciesFamilies: {
                    select: {id: true},
                },
                competencies: {
                    select: {
                        id: true,
                        families: {
                            select: {id: true},
                        },
                    },
                },
            },
        })
        : [];

    const relevantFamilyIds = new Set<string>();
    const competencyIdsByFamily = new Map<string, Set<string>>();
    for (const job of relevantJobs) {
        for (const family of job.competenciesFamilies) {
            relevantFamilyIds.add(family.id);
            if (!competencyIdsByFamily.has(family.id)) {
                competencyIdsByFamily.set(family.id, new Set<string>());
            }
        }
        for (const competency of job.competencies) {
            for (const family of competency.families) {
                relevantFamilyIds.add(family.id);
                const familyCompetencies = competencyIdsByFamily.get(family.id) ?? new Set<string>();
                familyCompetencies.add(competency.id);
                competencyIdsByFamily.set(family.id, familyCompetencies);
            }
        }
    }

    const families = relevantFamilyIds.size
        ? await tx.competenciesFamily.findMany({
            where: {id: {in: Array.from(relevantFamilyIds)}},
            select: {id: true, name: true, slug: true},
            orderBy: {slug: 'asc'},
        })
        : [];
    const familyIds = families.map((family: any) => family.id);

    const targetValuesByFamily = new Map<string, FamilyProgressionTargets>();
    if (resolvedUserJob.jobId) {
        const jobKiviats = await tx.jobKiviat.findMany({
            where: {
                jobId: resolvedUserJob.jobId,
                competenciesFamilyId: {in: familyIds},
                level: {
                    in: [
                        JobProgressionLevel.BEGINNER,
                        JobProgressionLevel.JUNIOR,
                        JobProgressionLevel.MIDLEVEL,
                        JobProgressionLevel.SENIOR,
                    ],
                },
            },
            select: {competenciesFamilyId: true, level: true, radarScore0to5: true},
        });
        for (const familyId of familyIds) {
            const values = jobKiviats.filter((k: any) => k.competenciesFamilyId === familyId);
            if (!values.length) {
                continue;
            }
            const getValue = (level: JobProgressionLevel) =>
                Number(values.find((k: any) => k.level === level)?.radarScore0to5 ?? 0);
            targetValuesByFamily.set(familyId, {
                beginner: getValue(JobProgressionLevel.BEGINNER),
                junior: getValue(JobProgressionLevel.JUNIOR),
                mid: getValue(JobProgressionLevel.MIDLEVEL),
                senior: getValue(JobProgressionLevel.SENIOR),
            });
        }
    } else if (resolvedUserJob.scope === UserJobScope.JOB_FAMILY && resolvedUserJob.selectedJobs?.length) {
        const selectedJobIds = resolvedUserJob.selectedJobs.map((selection: any) => selection.jobId);
        const jobKiviats = await tx.jobKiviat.findMany({
            where: {
                jobId: {in: selectedJobIds},
                competenciesFamilyId: {in: familyIds},
                level: {
                    in: [
                        JobProgressionLevel.BEGINNER,
                        JobProgressionLevel.JUNIOR,
                        JobProgressionLevel.MIDLEVEL,
                        JobProgressionLevel.SENIOR,
                    ],
                },
            },
            select: {competenciesFamilyId: true, level: true, radarScore0to5: true},
        });
        for (const familyId of familyIds) {
            const entries = jobKiviats.filter((k: any) => k.competenciesFamilyId === familyId);
            if (!entries.length) {
                continue;
            }
            const avg = (level: JobProgressionLevel) => {
                const values = entries
                    .filter((k: any) => k.level === level)
                    .map((k: any) => Number(k.radarScore0to5));
                return values.length ? values.reduce((sum: number, v: number) => sum + v, 0) / values.length : 0;
            };
            targetValuesByFamily.set(familyId, {
                beginner: avg(JobProgressionLevel.BEGINNER),
                junior: avg(JobProgressionLevel.JUNIOR),
                mid: avg(JobProgressionLevel.MIDLEVEL),
                senior: avg(JobProgressionLevel.SENIOR),
            });
        }
    }

    return {
        families,
        competencyIdsByFamily,
        targetValuesByFamily,
    };
}

async function applyCompetencyProgressUpdates(
    tx: any,
    {
        quiz,
        updatedUserQuizId,
        resolvedUserJob,
        effectiveJobIds,
        competencyIds,
        competencyAgg,
        competencyState,
        completedAt,
    }: {
        quiz: any;
        updatedUserQuizId: string;
        resolvedUserJob: any;
        effectiveJobIds: string[];
        competencyIds: string[];
        competencyAgg: Map<string, CompetencyAggregate>;
        competencyState: Map<string, CompetencyState>;
        completedAt: Date;
    },
) {
    const bRefRows = await tx.quizQuestion.findMany({
        where: {
            competencyId: {in: competencyIds},
            isBankActive: true,
        },
        select: {competencyId: true, irtB: true},
    });
    const bRefValues = new Map<string, number[]>();
    for (const row of bRefRows) {
        const list = bRefValues.get(row.competencyId) ?? [];
        list.push(Number(row.irtB ?? 0));
        bRefValues.set(row.competencyId, list);
    }

    const pendingHistoryCreates: any[] = [];
    const ratingInputs = new Map<string, {ujcId: string; competencyId: string; masteryNow: number}>();

    for (const [competencyId, state] of competencyState.entries()) {
        const agg = competencyAgg.get(competencyId);
        if (!agg) {
            continue;
        }

        const pSession = agg.totalCount > 0 ? agg.correctCount / agg.totalCount : 0;
        const lastPracticedAt = state.lastPracticedAt;
        const lagSecondsSincePrev = lastPracticedAt
            ? Math.max(0, Math.round((completedAt.getTime() - lastPracticedAt.getTime()) / 1000))
            : null;

        const nextHalfLife = computeNextHalfLifeDays(
            state.halfLifeDays,
            pSession,
            lagSecondsSincePrev,
        );
        state.halfLifeBefore = state.halfLifeDays;
        state.halfLifeAfter = nextHalfLife;
        state.halfLifeDays = nextHalfLife;
        state.lastPracticedAt = completedAt;
        state.hlrUpdatedAt = completedAt;

        const bRef = computeMedian(bRefValues.get(competencyId) ?? []);
        const pSkill = sigmoid(state.theta - bRef);
        const masteryNow = pSkill;
        const mastery30d = pSkill * Math.pow(2, -30 / nextHalfLife);

        const newCurrentScore = Number(state.ujc.currentScore ?? 0) + agg.scorePoints;
        const newMaxScore = Number(state.ujc.maxScore ?? 0) + agg.maxPoints;
        const newPercentage = newMaxScore > 0 ? (newCurrentScore / newMaxScore) * 100 : 0;
        const bestScore = Math.max(Number(state.ujc.bestScore ?? 0), agg.scorePoints);

        await tx.userJobCompetency.update({
            where: {id: state.ujc.id},
            data: {
                currentScore: newCurrentScore,
                maxScore: newMaxScore,
                percentage: newPercentage,
                attemptsCount: Number(state.ujc.attemptsCount ?? 0) + 1,
                bestScore,
                lastQuizAt: completedAt,
                theta: state.theta,
                thetaVar: state.thetaVar,
                thetaUpdatedAt: state.thetaUpdatedAt ?? completedAt,
                halfLifeDays: state.halfLifeDays,
                lastPracticedAt: state.lastPracticedAt,
                hlrUpdatedAt: state.hlrUpdatedAt,
                masteryNow,
                mastery30d,
            },
        });

        ratingInputs.set(competencyId, {
            ujcId: state.ujc.id,
            competencyId,
            masteryNow,
        });

        const featuresSnapshot: Record<string, unknown> = {
            k: agg.totalCount,
            r: agg.correctCount,
            p_session: pSession,
            avgTime: agg.totalCount ? agg.totalTime / agg.totalCount : 0,
            meanB: agg.itemCount ? agg.sumB / agg.itemCount : 0,
            theta_before: state.thetaBefore ?? state.theta,
            theta_var_before: Number(state.ujc.thetaVar ?? 1),
            theta_var_after: state.thetaVar,
            attempts_total: Number(state.ujc.attemptsCount ?? 0),
            lag_days: lagSecondsSincePrev === null ? null : lagSecondsSincePrev / SECONDS_PER_DAY,
            quizId: quiz.id,
            scope: resolvedUserJob.scope,
        };

        if (resolvedUserJob.scope === UserJobScope.JOB_FAMILY) {
            featuresSnapshot.effectiveJobIds = effectiveJobIds;
        }

        pendingHistoryCreates.push({
            competencyId,
            data: {
                userJobCompetencyId: state.ujc.id,
                userQuizId: updatedUserQuizId,
                score: agg.correctCount,
                maxScore: agg.totalCount,
                percentage: pSession,
                lagSecondsSincePrev,
                featuresSnapshot,
                thetaBefore: state.thetaBefore ?? state.theta,
                thetaAfter: state.theta,
                halfLifeBeforeDays: state.halfLifeBefore,
                halfLifeAfterDays: state.halfLifeAfter,
                createdAt: completedAt,
            },
        });
    }

    return {
        pendingHistoryCreates,
        ratingInputs,
    };
}

async function loadMasteryByAllCompetencyId(
    tx: any,
    userJobId: string,
    families: any[],
    competencyIdsByFamily: Map<string, Set<string>>,
) {
    const allCompetencyIds = Array.from(
        new Set(
            families.flatMap((family: any) =>
                Array.from(competencyIdsByFamily.get(family.id) ?? []),
            ),
        ),
    );

    const allUjcs = await tx.userJobCompetency.findMany({
        where: {
            userJobId,
            competencyId: {in: allCompetencyIds},
        },
        select: {competencyId: true, mastery30d: true, masteryNow: true},
    });

    return new Map<string, {mastery30d: number; masteryNow: number}>(
        allUjcs.map((ujc: any) => [
            ujc.competencyId,
            {
                mastery30d: Number(ujc.mastery30d ?? 0),
                masteryNow: Number(ujc.masteryNow ?? ujc.mastery30d ?? 0),
            },
        ]),
    );
}

const resolveFamilyProgressionLevel = (
    radarScore0to5: number,
    targets: FamilyProgressionTargets | undefined,
): JobProgressionLevel | null => {
    if (!targets) {
        return null;
    }
    if (radarScore0to5 < targets.beginner) {
        return JobProgressionLevel.BEGINNER;
    }
    if (radarScore0to5 < targets.junior) {
        return JobProgressionLevel.JUNIOR;
    }
    if (radarScore0to5 < targets.mid) {
        return JobProgressionLevel.MIDLEVEL;
    }
    return JobProgressionLevel.SENIOR;
};

// NOTE: __userJobsInternals is declared after the positioning-phase helpers
// (deriveFamilyThetaPrior etc.) because some of them are const arrow functions
// that are not hoisted and must therefore be in scope at the declaration site.

async function upsertRadarRows(
    tx: any,
    {
        families,
        competencyIdsByFamily,
        masteryByAllCompetencyId,
        masteryBlendWeight,
        targetValuesByFamily,
        resolvedUserJobId,
        updatedUserQuizId,
        completedAt,
    }: {
        families: any[];
        competencyIdsByFamily: Map<string, Set<string>>;
        masteryByAllCompetencyId: Map<string, {mastery30d: number; masteryNow: number}>;
        masteryBlendWeight: number;
        targetValuesByFamily: Map<string, FamilyProgressionTargets>;
        resolvedUserJobId: string;
        updatedUserQuizId: string;
        completedAt: Date;
    },
) {
    const radarRows = [];

    for (const family of families) {
        const competencyIdsForFamily = Array.from(competencyIdsByFamily.get(family.id) ?? []);
        const {
            rawScore0to10,
            radarScore0to5,
            continuous0to10,
            masteryAvg0to1,
        } = computeFamilyKiviatScores(
            competencyIdsForFamily,
            masteryByAllCompetencyId,
            masteryBlendWeight,
        );
        const level = resolveFamilyProgressionLevel(radarScore0to5, targetValuesByFamily.get(family.id));

        const userJobKiviat = await tx.userJobKiviat.upsert({
            where: {
                userJobId_competenciesFamilyId: {
                    userJobId: resolvedUserJobId,
                    competenciesFamilyId: family.id,
                },
            },
            update: {
                rawScore0to10,
                radarScore0to5,
                continuous0to10,
                masteryAvg0to1,
                level,
            },
            create: {
                userJobId: resolvedUserJobId,
                competenciesFamilyId: family.id,
                rawScore0to10,
                radarScore0to5,
                continuous0to10,
                masteryAvg0to1,
                level,
            },
        });

        await tx.userJobKiviatHistory.create({
            data: {
                rawScore0to10,
                radarScore0to5,
                continuous0to10,
                masteryAvg0to1,
                level,
                createdAt: completedAt,
                userJobKiviat: {connect: {id: userJobKiviat.id}},
                userQuiz: {connect: {id: updatedUserQuizId}},
            },
        });

        radarRows.push(userJobKiviat);
    }

    return radarRows;
}

async function applyCompetencyRatingsAndHistories(
    tx: any,
    {
        resolvedUserJobId,
        nextTier,
        tierChanged,
        ratingInputs,
        competencyFamilyIdsById,
        targetValuesByFamily,
        pendingHistoryCreates,
    }: {
        resolvedUserJobId: string;
        nextTier: LeagueTier;
        tierChanged: boolean;
        ratingInputs: Map<string, {ujcId: string; competencyId: string; masteryNow: number}>;
        competencyFamilyIdsById: Map<string, string[]>;
        targetValuesByFamily: Map<string, FamilyProgressionTargets>;
        pendingHistoryCreates: any[];
    },
) {
    const progressionLevel = mapLeagueTierToProgressionLevel(nextTier);
    const ratingCompetencyIds = tierChanged ? [] : Array.from(ratingInputs.keys());
    const ratingRows = await tx.userJobCompetency.findMany({
        where: {
            userJobId: resolvedUserJobId,
            ...(tierChanged ? {} : {competencyId: {in: ratingCompetencyIds}}),
        },
        select: {
            id: true,
            competencyId: true,
            masteryNow: true,
            competency: {select: {families: {select: {id: true}}}},
        },
    });

    const ratingByCompetencyId = new Map<string, CompetencyRating>();
    for (const row of ratingRows) {
        const familyIdsFromQuiz = competencyFamilyIdsById.get(row.competencyId) ?? [];
        const familyIdsFromDb = row.competency?.families?.map((family: any) => family.id) ?? [];
        const familyIds = familyIdsFromQuiz.length ? familyIdsFromQuiz : familyIdsFromDb;

        let bestTarget: number | null = null;
        for (const familyId of familyIds) {
            const target = getTargetForProgressionLevel(targetValuesByFamily.get(familyId), progressionLevel);
            if (target === null) {
                continue;
            }
            bestTarget = bestTarget === null ? target : Math.max(bestTarget, target);
        }

        const rating = computeCompetencyRating(Number(row.masteryNow ?? 0), bestTarget);
        ratingByCompetencyId.set(row.competencyId, rating);

        await tx.userJobCompetency.update({
            where: {id: row.id},
            data: {rating},
        });
    }

    for (const entry of pendingHistoryCreates) {
        const rating = ratingByCompetencyId.get(entry.competencyId) ?? CompetencyRating.MOYEN;
        await tx.userJobCompetencyHistory.create({
            data: {
                ...entry.data,
                rating,
            },
        });
    }
}

async function persistLeagueState(
    tx: any,
    {
        resolvedUserJobId,
        previousTier,
        previousPoints,
        nextTier,
        nextLeaguePoints,
        completedAt,
    }: {
        resolvedUserJobId: string;
        previousTier: LeagueTier | null | undefined;
        previousPoints: number;
        nextTier: LeagueTier;
        nextLeaguePoints: number;
        completedAt: Date;
    },
) {
    const tierChanged = previousTier !== nextTier;
    const userJobUpdateData: any = {
        leagueTier: nextTier,
        leaguePoints: nextLeaguePoints,
    };
    if (tierChanged) {
        userJobUpdateData.lastLeagueChange = completedAt;
    }

    await tx.userJob.update({
        where: {id: resolvedUserJobId},
        data: userJobUpdateData,
    });

    if (tierChanged) {
        await tx.userJobLeagueHistory.create({
            data: {
                userJobId: resolvedUserJobId,
                fromTier: previousTier,
                toTier: nextTier,
                deltaPoints: nextLeaguePoints - previousPoints,
                reason: getLeagueHistoryReason(previousTier, nextTier),
                createdAt: completedAt,
            },
        });
    }

    return tierChanged;
}

// ─────────────────────────────────────────────────────────────────────────────
// Positioning phase helpers
// ─────────────────────────────────────────────────────────────────────────────

type PositioningBatteryItem = {
    questionId: string;
    competencyId: string;
    familyIds: string[];
    isCorrect: boolean;
};

/**
 * Loads every answer from all completed POSITIONING quizzes for a given userJob.
 * Returns a flat list enriched with competencyId and the competency's family IDs.
 */
async function loadCompletedPositioningBattery(
    tx: any,
    userJobId: string,
): Promise<PositioningBatteryItem[]> {
    const completedPositioningQuizzes = await tx.userQuiz.findMany({
        where: {
            userJobId,
            type: QuizType.POSITIONING,
            status: UserQuizStatus.COMPLETED,
            isActive: true,
        },
        select: {id: true},
    });

    if (!completedPositioningQuizzes.length) {
        return [];
    }

    const quizIds = completedPositioningQuizzes.map((uq: any) => uq.id);
    const answers = await tx.userQuizAnswer.findMany({
        where: {userQuizId: {in: quizIds}},
        select: {
            questionId: true,
            isCorrect: true,
            question: {
                select: {
                    competencyId: true,
                    competency: {select: {families: {select: {id: true}}}},
                },
            },
        },
    });

    return answers.map((answer: any) => ({
        questionId: answer.questionId,
        competencyId: answer.question?.competencyId ?? '',
        familyIds: answer.question?.competency?.families?.map((f: any) => f.id) ?? [],
        isCorrect: answer.isCorrect,
    })).filter((item: PositioningBatteryItem) => item.competencyId);
}

/**
 * Derives a theta prior for a competency family from the positioning battery.
 *
 * Formula (Bayesian shrinkage towards 0.5):
 *   accuracy  = correct / n
 *   shrinkage = n / (n + k)         k = POSITIONING_SHRINKAGE_K = 5
 *   p_f       = 0.5 + shrinkage × (accuracy − 0.5)
 *   theta_f   = logit(clamp(p_f, 0.1, 0.9))
 *
 * With n = 10 items per family and k = 5:
 *   shrinkage = 10/15 ≈ 0.667
 *   100% correct → p_f ≈ 0.833 → theta_f ≈ 1.61
 *     0% correct → p_f ≈ 0.167 → theta_f ≈ -1.61
 */
const deriveFamilyThetaPrior = (correctCount: number, totalItems: number): number => {
    if (totalItems <= 0) {
        return 0;
    }
    const accuracy = correctCount / totalItems;
    const shrinkage = totalItems / (totalItems + POSITIONING_SHRINKAGE_K);
    const p = clamp(0.5 + shrinkage * (accuracy - 0.5), 0.1, 0.9);
    return logit(p);
};

/**
 * Seeds UserJobCompetency rows for all competencies encountered in the battery.
 *
 * For each competency c belonging to family f:
 *   theta_c = theta_f + delta_c
 *   delta_c = +POSITIONING_THETA_DELTA_PER_ITEM  if the positioning item was correct
 *             −POSITIONING_THETA_DELTA_PER_ITEM  if incorrect
 *              0                                  if no positioning item exists
 *
 * Sets thetaVar = POSITIONING_INITIAL_THETA_VAR (0.5) to reflect "informed but uncertain".
 * Sets halfLifeDays = POSITIONING_INITIAL_HALF_LIFE_DAYS (7) as a neutral starting point
 * (the positioning measures level, not retention).
 */
async function seedCompetenciesFromPositioning(
    tx: any,
    userJobId: string,
    battery: PositioningBatteryItem[],
    familyThetaPriors: Map<string, number>,
    bRefValues: Map<string, number[]>,
    completedAt: Date,
): Promise<void> {
    if (!battery.length) {
        return;
    }

    // Build theta_c for each competency (last item for a given competency wins).
    const thetaByCompetency = new Map<string, number>();
    for (const item of battery) {
        if (thetaByCompetency.has(item.competencyId)) {
            continue;
        }
        // Use the highest-magnitude family prior as the representative prior for this competency.
        const familyTheta = item.familyIds.reduce((best: number, familyId: string) => {
            const t = familyThetaPriors.get(familyId) ?? 0;
            return Math.abs(t) > Math.abs(best) ? t : best;
        }, 0);
        const delta = item.isCorrect
            ? POSITIONING_THETA_DELTA_PER_ITEM
            : -POSITIONING_THETA_DELTA_PER_ITEM;
        thetaByCompetency.set(item.competencyId, familyTheta + delta);
    }

    const competencyIds = Array.from(thetaByCompetency.keys());
    if (!competencyIds.length) {
        return;
    }

    const existingUjcs = await tx.userJobCompetency.findMany({
        where: {userJobId, competencyId: {in: competencyIds}},
        select: {id: true, competencyId: true},
    });
    const existingByCompetencyId = new Map<string, string>(
        existingUjcs.map((ujc: any) => [ujc.competencyId, ujc.id]),
    );

    for (const competencyId of competencyIds) {
        const theta = thetaByCompetency.get(competencyId) ?? 0;
        const bRef = computeMedian(bRefValues.get(competencyId) ?? []);
        const masteryNow = sigmoid(theta - bRef);
        const mastery30d = masteryNow * Math.pow(2, -30 / POSITIONING_INITIAL_HALF_LIFE_DAYS);

        const existingId = existingByCompetencyId.get(competencyId);
        if (existingId) {
            await tx.userJobCompetency.update({
                where: {id: existingId},
                data: {
                    theta,
                    thetaVar: POSITIONING_INITIAL_THETA_VAR,
                    thetaUpdatedAt: completedAt,
                    halfLifeDays: POSITIONING_INITIAL_HALF_LIFE_DAYS,
                    lastPracticedAt: completedAt,
                    hlrUpdatedAt: completedAt,
                    masteryNow,
                    mastery30d,
                },
            });
        } else {
            await tx.userJobCompetency.create({
                data: {
                    userJobId,
                    competencyId,
                    theta,
                    thetaVar: POSITIONING_INITIAL_THETA_VAR,
                    thetaUpdatedAt: completedAt,
                    halfLifeDays: POSITIONING_INITIAL_HALF_LIFE_DAYS,
                    lastPracticedAt: completedAt,
                    hlrUpdatedAt: completedAt,
                    masteryNow,
                    mastery30d,
                    currentScore: 0,
                    maxScore: 0,
                    percentage: 0,
                    attemptsCount: 0,
                    bestScore: 0,
                },
            });
        }
    }
}

/**
 * Orchestrates the end-of-positioning initialisation.
 *
 * Called once, after the last POSITIONING quiz is submitted. Steps:
 *  1. Load the full positioning battery (all completed POSITIONING answers).
 *  2. Aggregate correct counts per family; derive one theta prior per family
 *     via Bayesian shrinkage (deriveFamilyThetaPrior).
 *  3. Seed each competency's theta / thetaVar / halfLife / masteryNow / mastery30d.
 *  4. Compute UserJobKiviat rows from the seeded mastery values (masteryBlendWeight = 1,
 *     i.e. full weight on masteryNow — no retention discount yet).
 *  5. Determine and persist the initial league tier.
 */
async function finalizePositioningPhase(
    tx: any,
    resolvedUserJob: any,
    updatedUserQuizId: string,
    effectiveJobIds: string[],
    completedAt: Date,
): Promise<{radarRows: any[]; nextTier: LeagueTier; nextLeaguePoints: number}> {
    // 1. Load the complete positioning battery.
    const battery = await loadCompletedPositioningBattery(tx, resolvedUserJob.id);

    // 2. Aggregate correct/total per family.
    const correctByFamily = new Map<string, number>();
    const totalByFamily = new Map<string, number>();
    for (const item of battery) {
        for (const familyId of item.familyIds) {
            correctByFamily.set(familyId, (correctByFamily.get(familyId) ?? 0) + (item.isCorrect ? 1 : 0));
            totalByFamily.set(familyId, (totalByFamily.get(familyId) ?? 0) + 1);
        }
    }

    // 3. Derive theta priors per family.
    const familyThetaPriors = new Map<string, number>();
    for (const [familyId, total] of totalByFamily.entries()) {
        const correct = correctByFamily.get(familyId) ?? 0;
        familyThetaPriors.set(familyId, deriveFamilyThetaPrior(correct, total));
    }

    // 4. Gather bRef values for all competencies encountered in the battery.
    const allCompetencyIds = Array.from(new Set(battery.map((item) => item.competencyId)));
    const bRefValues = new Map<string, number[]>();
    if (allCompetencyIds.length) {
        const questions = await tx.quizQuestion.findMany({
            where: {competencyId: {in: allCompetencyIds}},
            select: {competencyId: true, irtB: true},
        });
        for (const q of questions) {
            const existing = bRefValues.get(q.competencyId) ?? [];
            existing.push(Number(q.irtB ?? 0));
            bRefValues.set(q.competencyId, existing);
        }
    }

    // 5. Seed competencies from the positioning priors.
    await seedCompetenciesFromPositioning(
        tx, resolvedUserJob.id, battery, familyThetaPriors, bRefValues, completedAt,
    );

    // 6. Compute Kiviat using the standard pipeline, but with masteryBlendWeight = 1
    //    (full masteryNow weight — no retention decay after a single positioning session).
    const {families, competencyIdsByFamily, targetValuesByFamily} = await loadRelevantFamilyContext(
        tx, resolvedUserJob, effectiveJobIds,
    );
    const masteryByAllCompetencyId = await loadMasteryByAllCompetencyId(
        tx, resolvedUserJob.id, families, competencyIdsByFamily,
    );
    const radarRows = await upsertRadarRows(tx, {
        families,
        competencyIdsByFamily,
        masteryByAllCompetencyId,
        masteryBlendWeight: 1,
        targetValuesByFamily,
        resolvedUserJobId: resolvedUserJob.id,
        updatedUserQuizId,
        completedAt,
    });

    // 7. Determine and persist the initial league tier.
    const {nextTier, nextLeaguePoints} = resolveLeagueFromRadarRows(radarRows);
    await applyCompetencyRatingsAndHistories(tx, {
        resolvedUserJobId: resolvedUserJob.id,
        nextTier,
        tierChanged: resolvedUserJob.leagueTier !== nextTier,
        ratingInputs: new Map(),
        competencyFamilyIdsById: new Map(),
        targetValuesByFamily,
        pendingHistoryCreates: [],
    });
    await persistLeagueState(tx, {
        resolvedUserJobId: resolvedUserJob.id,
        previousTier: resolvedUserJob.leagueTier,
        previousPoints: resolvedUserJob.leaguePoints ?? 0,
        nextTier,
        nextLeaguePoints,
        completedAt,
    });

    return {radarRows, nextTier, nextLeaguePoints};
}

export const __userJobsInternals = {
    getTimeBonusPoints,
    getAdaptiveIrtLearningRate,
    computeNextHalfLifeDays,
    getMasteryBlendWeight,
    computeFamilyKiviatScores,
    computeCompetencyRating,
    resolveFamilyProgressionLevel,
    resolveLeagueFromRadarRows,
    getLeagueHistoryReason,
    // Positioning-phase internals (exported for unit tests)
    logit,
    deriveFamilyThetaPrior,
    loadCompletedPositioningBattery,
    seedCompetenciesFromPositioning,
    finalizePositioningPhase,
};

async function applyCompetencyAndLeagueUpdates(
    tx: any,
    {
        quiz,
        updatedUserQuiz,
        resolvedUserJob,
        effectiveJobIds,
        items,
        resolvedAnswers,
        resolvedByQuestionId,
        completedAt,
        competencyFamilyIdsById,
    }: {
        quiz: any;
        updatedUserQuiz: any;
        resolvedUserJob: any;
        effectiveJobIds: string[];
        items: any[];
        resolvedAnswers: ResolvedAnswer[];
        resolvedByQuestionId: Map<string, ResolvedAnswer>;
        completedAt: Date;
        competencyFamilyIdsById: Map<string, string[]>;
    },
) {
    const competencyAgg = buildCompetencyAggregates(resolvedAnswers);
    const competencyIds = Array.from(competencyAgg.keys());
    if (!competencyIds.length) {
        throw buildServiceError("Aucune compétence trouvée pour ce quiz.", 400);
    }

    const userJobCompetencies = await ensureUserJobCompetencies(tx, resolvedUserJob.id, competencyIds);
    const competencyState = buildCompetencyStateMap(userJobCompetencies);
    applyIrtUpdatesToCompetencyState(items, resolvedByQuestionId, competencyState, completedAt);

    const {families, competencyIdsByFamily, targetValuesByFamily} = await loadRelevantFamilyContext(
        tx,
        resolvedUserJob,
        effectiveJobIds,
    );

    const {pendingHistoryCreates, ratingInputs} = await applyCompetencyProgressUpdates(tx, {
        quiz,
        updatedUserQuizId: updatedUserQuiz.id,
        resolvedUserJob,
        effectiveJobIds,
        competencyIds,
        competencyAgg,
        competencyState,
        completedAt,
    });

    const masteryByAllCompetencyId = await loadMasteryByAllCompetencyId(
        tx,
        resolvedUserJob.id,
        families,
        competencyIdsByFamily,
    );

    const daysSinceStart = resolvedUserJob.createdAt
        ? (completedAt.getTime() - new Date(resolvedUserJob.createdAt).getTime()) / (1000 * 60 * 60 * 24)
        : 0;
    const masteryBlendWeight = getMasteryBlendWeight(daysSinceStart);

    const radarRows = await upsertRadarRows(tx, {
        families,
        competencyIdsByFamily,
        masteryByAllCompetencyId,
        masteryBlendWeight,
        targetValuesByFamily,
        resolvedUserJobId: resolvedUserJob.id,
        updatedUserQuizId: updatedUserQuiz.id,
        completedAt,
    });

    const {nextTier, nextLeaguePoints} = resolveLeagueFromRadarRows(radarRows);
    await applyCompetencyRatingsAndHistories(tx, {
        resolvedUserJobId: resolvedUserJob.id,
        nextTier,
        tierChanged: resolvedUserJob.leagueTier !== nextTier,
        ratingInputs,
        competencyFamilyIdsById,
        targetValuesByFamily,
        pendingHistoryCreates,
    });

    await persistLeagueState(tx, {
        resolvedUserJobId: resolvedUserJob.id,
        previousTier: resolvedUserJob.leagueTier,
        previousPoints: resolvedUserJob.leaguePoints ?? 0,
        nextTier,
        nextLeaguePoints,
        completedAt,
    });

    return {
        radarRows,
        nextTier,
        nextLeaguePoints,
    };
}

export const saveQuizAnswersAndComplete = async (
    jobOrFamilyId: string,
    quizId: string,
    userId: string,
    answers: AnswerInput[],
    doneAt: string,
    timezone?: string,
    lang: string = 'en',
) => {
    const completedAt = doneAt ? new Date(doneAt) : new Date();
    const effectiveTimezone = await resolveUserTimezone(userId, timezone);

    const {
        updatedUserQuiz,
        userJob,
        wasAlreadyCompleted,
        radar,
        leagueTier,
        leaguePoints,
    } = await prisma.$transaction(async (tx: any) => {
        const quiz = await tx.quiz.findUnique({
            where: {id: quizId},
            include: {
                job: {select: {id: true}},
                jobFamily: {select: {id: true}},
                items: {
                    include: {
                        question: {
                            include: {
                                responses: true,
                                competency: {include: {families: true}},
                            },
                        },
                    },
                    orderBy: {index: 'asc'},
                },
            },
        });
        if (!quiz) {
            throw buildServiceError("Quiz introuvable.", 404);
        }
        if (!quiz.isActive) {
            throw buildServiceError("Quiz inactif.", 409);
        }

        const userJobs = await tx.userJob.findMany({
            where: {
                userId,
                OR: [{jobId: jobOrFamilyId}, {jobFamilyId: jobOrFamilyId}],
            },
            select: {
                id: true,
                scope: true,
                jobId: true,
                jobFamilyId: true,
                leagueTier: true,
                leaguePoints: true,
                createdAt: true,
                selectedJobs: {where: {isSelected: true}, select: {jobId: true}},
            },
        });
        if (!userJobs.length) {
            throw buildServiceError("Job introuvable pour cet utilisateur.", 404);
        }

        let candidates = userJobs;
        if (quiz.jobId) {
            candidates = candidates.filter((candidate: any) => candidate.jobId === quiz.jobId);
        }
        if (quiz.jobFamilyId) {
            candidates = candidates.filter((candidate: any) => candidate.jobFamilyId === quiz.jobFamilyId);
        }
        if (!candidates.length) {
            throw buildServiceError("Quiz non disponible dans ce scope utilisateur.", 404);
        }

        const candidateIds = candidates.map((candidate: any) => candidate.id);
        const userQuizzes = await tx.userQuiz.findMany({
            where: {
                quizId,
                userJobId: {in: candidateIds},
                isActive: true,
            },
            orderBy: {assignedAt: 'desc'},
        });
        if (!userQuizzes.length) {
            throw buildServiceError("Quiz non assigné à ce userJob.", 404);
        }

        let userQuiz = userQuizzes[0];
        if (userQuizzes.length > 1) {
            const pendingActive = userQuizzes.find(
                (uq: any) => uq.status !== UserQuizStatus.COMPLETED && uq.status !== UserQuizStatus.EXPIRED,
            );
            const pending = pendingActive ?? userQuizzes.find((uq: any) => uq.status !== UserQuizStatus.COMPLETED);
            if (pending) {
                userQuiz = pending;
            }
        }

        const resolvedUserJob = candidates.find((candidate: any) => candidate.id === userQuiz.userJobId);
        if (!resolvedUserJob) {
            throw buildServiceError("UserJob introuvable pour ce quiz.", 404);
        }

        await tx.$queryRaw`SELECT id FROM "UserQuiz" WHERE id = ${userQuiz.id}::uuid FOR UPDATE`;
        const lockedUserQuiz = await tx.userQuiz.findUnique({
            where: {id: userQuiz.id},
        });
        if (!lockedUserQuiz) {
            throw buildServiceError("Quiz introuvable pour cet utilisateur.", 404);
        }
        userQuiz = lockedUserQuiz;

        if (userQuiz.status === UserQuizStatus.EXPIRED) {
            throw buildServiceError("Quiz expiré.", 409);
        }

        if (userQuiz.status === UserQuizStatus.COMPLETED) {
            const existingRadar = await tx.userJobKiviat.findMany({
                where: {userJobId: resolvedUserJob.id},
            });
            return {
                updatedUserQuiz: userQuiz,
                userJob: resolvedUserJob,
                wasAlreadyCompleted: true,
                radar: existingRadar,
                leagueTier: resolvedUserJob.leagueTier,
                leaguePoints: resolvedUserJob.leaguePoints,
            };
        }

        if (!answers || !Array.isArray(answers) || answers.length === 0) {
            throw buildServiceError("Les réponses du quiz sont requises.", 400);
        }

        const {
            items,
            competencyFamilyIdsById,
            resolvedAnswers,
            resolvedByQuestionId,
        } = await resolveAnswersForQuizSubmission(tx, userQuiz, quiz, answers);

        const scoreSummary = computeQuizScoreSummary(items, resolvedAnswers, resolvedByQuestionId);
        const effectiveJobIds = await resolveEffectiveJobIds(tx, resolvedUserJob, userQuiz);
        const updatedUserQuiz = await completeUserQuiz(
            tx,
            userQuiz,
            completedAt,
            effectiveJobIds,
            scoreSummary,
        );

        await applyDiamondsLedgerDelta(tx, {
            userId,
            delta: scoreSummary.totalScore + scoreSummary.bonusPoints,
            reason: "QUIZ_COMPLETED",
            refType: "UserQuiz",
            refId: userQuiz.id,
            createdAt: completedAt,
        });

        let radarRows: any[];
        let nextTier: LeagueTier;
        let nextLeaguePoints: number;

        if (userQuiz.type === QuizType.POSITIONING) {
            // Count remaining POSITIONING quizzes that have not yet been completed.
            // After calling completeUserQuiz above, the current quiz is already COMPLETED,
            // so any count > 0 here means there are still more positioning quizzes to go.
            const remainingPositioningCount = await tx.userQuiz.count({
                where: {
                    userJobId: resolvedUserJob.id,
                    type: QuizType.POSITIONING,
                    status: {not: UserQuizStatus.COMPLETED},
                    isActive: true,
                },
            });

            if (remainingPositioningCount > 0) {
                // Quizzes 1–(N-1): defer competency/league updates — return current persisted state.
                const existingRadar = await tx.userJobKiviat.findMany({
                    where: {userJobId: resolvedUserJob.id},
                });
                radarRows = existingRadar;
                nextTier = resolvedUserJob.leagueTier ?? LeagueTier.IRON;
                nextLeaguePoints = resolvedUserJob.leaguePoints ?? 0;
            } else {
                // Last positioning quiz: initialise the learner model from the full battery.
                ({radarRows, nextTier, nextLeaguePoints} = await finalizePositioningPhase(
                    tx,
                    resolvedUserJob,
                    updatedUserQuiz.id,
                    effectiveJobIds,
                    completedAt,
                ));
            }
        } else {
            ({radarRows, nextTier, nextLeaguePoints} = await applyCompetencyAndLeagueUpdates(tx, {
                quiz,
                updatedUserQuiz,
                resolvedUserJob,
                effectiveJobIds,
                items,
                resolvedAnswers,
                resolvedByQuestionId,
                completedAt,
                competencyFamilyIdsById,
            }));
        }

        await updateUserJobStats(resolvedUserJob.id, completedAt, tx);

        return {
            updatedUserQuiz,
            userJob: resolvedUserJob,
            wasAlreadyCompleted: false,
            radar: radarRows,
            leagueTier: nextTier,
            leaguePoints: nextLeaguePoints,
        };
    }, {timeout: 60000});

    if (!wasAlreadyCompleted) {
        await trackEvent(
            userJob.id,
            'QUIZ_COMPLETED',
            {
                quizType: updatedUserQuiz.type,
                quizId: updatedUserQuiz.quizId,
                quizIndex: updatedUserQuiz.index + 1,
                score: updatedUserQuiz.percentage ?? 0,
                completedAt: updatedUserQuiz.completedAt ?? undefined,
            },
            effectiveTimezone,
            userId,
        );

        realtimeBus.publishToUser(userId, 'progress.updated', {
            userJobId: userJob.id,
            jobId: userJob.jobId ?? jobOrFamilyId,
            quizId: updatedUserQuiz.quizId,
            quizType: updatedUserQuiz.type,
            percentage: updatedUserQuiz.percentage ?? 0,
            totalScore: updatedUserQuiz.totalScore,
            maxScore: updatedUserQuiz.maxScore,
            bonusPoints: updatedUserQuiz.bonusPoints ?? 0,
            completedAt: updatedUserQuiz.completedAt ?? undefined,
        });
    }

    let quizResult = updatedUserQuiz;
    if (!wasAlreadyCompleted) {
        const jobIdForGeneration = userJob.jobId ?? jobOrFamilyId;
        quizResult = await generateNextQuiz(updatedUserQuiz, userJob.id, userId, jobIdForGeneration);
    }

    let generatedArticle: string | null = null;
    let articleEnqueueStatus: 'enqueued' | 'generated_inline' | 'not_enqueued' | 'error' = 'not_enqueued';
    if (!wasAlreadyCompleted) {
        const articleResult = await generatePostQuizArticle(userJob.id, userId, lang);
        generatedArticle = articleResult.generatedArticleId;
        articleEnqueueStatus = articleResult.articleEnqueueStatus;
    }

    return {
        ...quizResult,
        radar,
        leagueTier,
        leaguePoints,
        generatedArticle,
        articleEnqueueStatus,
        wasAlreadyCompleted,
    };
};


export type UserJobRankingRow = {
    userJobId: string;
    userId: string;
    firstname: string | null;
    lastname: string | null;
    jobId: string | null;
    jobTitle: string | null;
    totalScore: number;
    maxScoreSum: number;
    percentage: number;
    completedQuizzes: number;
    lastQuizAt: Date | null;
    rank: number;
    id: string;
    firstName: string | null;
    lastName: string | null;
    profilePictureUrl: string | null;
    diamonds: number;
    questionsAnswered: number;
    performance: number;
    sinceDate: Date;
};

export type GetRankingForJobParams = {
    jobId: string;
    from?: string;
    to?: string;
    lang?: string;
};

export type UserJobKiviatDto = {
    id: string;
    userJobId: string;
    competenciesFamilyId: string;
    level: JobProgressionLevel | null;
    rawScore0to10: number;
    radarScore0to5: number;
    continuous0to10: number;
    masteryAvg0to1: number;
    competenciesFamily: {
        id: string;
        name: string;
        slug: string;
    };
};

export type PreviewCompetencyProfile = {
    userJobId: string;
    job: {
        id: string;
        title: string;
        slug: string | null;
        description: string | null;
        scope: UserJobScope;
    } | null;
    user: {
        id: string;
        firstname: string | null;
        lastname: string | null;
        profilePictureUrl: string | null;
        diamonds: number;
    };
    objective: {
        id: string;
        code: string;
        title: string;
        description: string | null;
        completionPercentage: number;
        status: string;
        periodStartAt: Date;
        periodEndAt: Date;
        requiredTotal: number;
        requiredCompleted: number;
        optionalTotal: number;
        optionalCompleted: number;
        completed: boolean;
    } | null;
    kiviats: {
        userJob: UserJobKiviatDto[];
        jobDefaults: JobKiviatDto[];
        families: Array<{
            id: string;
            name: string;
            slug: string;
        }>;
    };
    ranking: {
        me: UserJobRankingRow | null;
        top: UserJobRankingRow | null;
        betweenTop: UserJobRankingRow | null;
        betweenBottom: UserJobRankingRow | null;
    };
};

export async function listLearningResourcesForUserJob(userJobId: string, userId: string, lang: string = 'en') {
    const userJob = await getOwnedUserJobOrThrow(userId, userJobId, {
        select: {id: true, jobId: true, jobFamilyId: true},
    });

    // Récupérer les ressources personnalisées du userJob ET les ressources système par défaut du métier
    const resources = await prisma.learningResource.findMany({
        where: {
            OR: [
                {userJobId: userJob.id}, // spécifiques à ce userJob
                ...(userJob.jobId
                    ? [{
                        jobId: userJob.jobId,
                        source: LearningResourceSource.SYSTEM_DEFAULT, // ressources par défaut du métier
                    }]
                    : []),
                ...(userJob.jobFamilyId
                    ? [{
                        jobFamilyId: userJob.jobFamilyId,
                        source: LearningResourceSource.SYSTEM_DEFAULT, // ressources par défaut de la famille
                    }]
                    : []),
            ],
        },
        orderBy: {createdAt: 'desc'},
    });

    const resourcesWithWaveform = await Promise.all(resources.map(async (resource) => {
        if (resource.type !== 'PODCAST' || !resource.mediaUrl) {
            return resource;
        }

        const currentMetadata = resource.metadata;
        const metadataObject = currentMetadata && typeof currentMetadata === 'object' && !Array.isArray(currentMetadata)
            ? {...currentMetadata as Record<string, unknown>}
            : {};

        if (metadataObject.waveform) {
            return resource;
        }

        const waveform = await computeWaveformFromMediaUrl(resource.mediaUrl);
        if (!waveform) {
            return resource;
        }

        const updated = await prisma.learningResource.update({
            where: {id: resource.id},
            data: {
                metadata: {
                    ...metadataObject,
                    waveform,
                },
            },
        });

        return updated;
    }));

    const resourceIds = resourcesWithWaveform.map((resource) => resource.id);
    const userStates = resourceIds.length
        ? await prisma.userLearningResource.findMany({
            where: {
                userId,
                resourceId: {in: resourceIds},
            },
        })
        : [];
    const userStateMap = new Map(userStates.map((state) => [state.resourceId, state]));

    if (!lang) {
        return resourcesWithWaveform.map((resource) => ({
            ...resource,
            userState: userStateMap.get(resource.id) ?? null,
        }));
    }

    const translations = await getTranslationsMap({
        entity: 'LearningResource',
        entityIds: resourcesWithWaveform.map((resource) => resource.id),
        fields: ['title', 'description', 'content'],
        lang,
    });

    return resourcesWithWaveform.map((resource) => ({
        ...resource,
        title: translations.get(`${resource.id}::title`) ?? resource.title,
        description: translations.get(`${resource.id}::description`) ?? resource.description,
        content: translations.get(`${resource.id}::content`) ?? resource.content,
        userState: userStateMap.get(resource.id) ?? null,
    }));
}

export async function getRankingForJob({jobId, from, to, lang,}: GetRankingForJobParams): Promise<UserJobRankingRow[]> {
    const resolved = await resolveJobOrFamilyId(jobId);
    const scopeFilter = resolved.scope === UserJobScope.JOB_FAMILY
        ? Prisma.sql`AND uj.scope = ${UserJobScope.JOB_FAMILY}::"UserJobScope" AND uj."jobFamilyId" = ${resolved.jobFamilyId!}::uuid`
        : Prisma.sql`AND uj.scope = ${UserJobScope.JOB}::"UserJobScope" AND uj."jobId" = ${resolved.jobId!}::uuid`;
    const jobIdSelect = resolved.scope === UserJobScope.JOB_FAMILY
        ? Prisma.sql`jf.id`
        : Prisma.sql`uj."jobId"`;
    const jobTitleSelect = resolved.scope === UserJobScope.JOB_FAMILY
        ? Prisma.sql`jf.name`
        : Prisma.sql`j.title`;

    const fromFilter =
        from ? Prisma.sql`AND uq."completedAt" >= (${from}::timestamptz AT TIME ZONE 'UTC')` : Prisma.empty;
    const toFilter =
        to ? Prisma.sql`AND uq."completedAt" < (${to}::timestamptz AT TIME ZONE 'UTC')` : Prisma.empty;

    // language=SQL format=false
    const rows = await prisma.$queryRaw<UserJobRankingRow[]>`
        WITH base AS (
            SELECT
                uj.id,
                uj."userId",
                uj."createdAt" AS "sinceDate"
            FROM "UserJob" uj
            WHERE 1=1
            ${scopeFilter}
        ),
        quiz_stats AS (
            SELECT
                b.id AS "userJobId",
                COALESCE(CAST(SUM(uq."totalScore") AS INTEGER), 0) AS "totalScore",
                COALESCE(CAST(SUM(uq."maxScore") AS INTEGER), 0) AS "maxScoreSum",
                COALESCE(CAST(COUNT(uq.id) AS INTEGER), 0) AS "completedQuizzes",
                MAX(uq."completedAt") AS "lastQuizAt"
            FROM base b
            LEFT JOIN "UserQuiz" uq
                ON uq."userJobId" = b.id
                AND uq.status = 'COMPLETED'
                ${fromFilter}
                ${toFilter}
            GROUP BY b.id
        ),
        ledger_stats AS (
            SELECT
                b.id AS "userJobId",
                COALESCE(CAST(SUM(cl.delta) AS INTEGER), 0) AS "diamonds"
            FROM base b
            LEFT JOIN "UserQuiz" uq
                ON uq."userJobId" = b.id
                AND uq.status = 'COMPLETED'
                ${fromFilter}
                ${toFilter}
            LEFT JOIN "CurrencyLedger" cl
                ON cl."refType" = 'UserQuiz'
                AND cl.currency = 'DIAMONDS'::"CurrencyType"
                AND cl."refId" = uq.id
            GROUP BY b.id
        ),
        answer_stats AS (
            SELECT
                b.id AS "userJobId",
                COALESCE(CAST(COUNT(uqa.id) AS INTEGER), 0) AS "questionsAnswered",
                COALESCE(CAST(SUM(CASE WHEN uqa."isCorrect" THEN 1 ELSE 0 END) AS INTEGER), 0) AS "correctCount"
            FROM base b
            LEFT JOIN "UserQuiz" uq
                ON uq."userJobId" = b.id
                AND uq.status = 'COMPLETED'
                ${fromFilter}
                ${toFilter}
            LEFT JOIN "UserQuizAnswer" uqa
                ON uqa."userQuizId" = uq.id
            GROUP BY b.id
        )
        SELECT
            b.id AS "userJobId",
            u.id AS "userId",
            u.firstname,
            u.lastname,
            ${jobIdSelect} AS "jobId",
            ${jobTitleSelect} AS "jobTitle",
            COALESCE(qs."totalScore", 0) AS "totalScore",
            COALESCE(qs."maxScoreSum", 0) AS "maxScoreSum",
            CASE
                WHEN COALESCE(qs."maxScoreSum", 0) > 0
                    THEN
                    ROUND(
                            (
                                100.0
                                    * COALESCE(qs."totalScore", 0)::double precision
                                    / NULLIF(qs."maxScoreSum"::double precision, 0)
                                )::numeric,
                            2
                    )::double precision
                ELSE 0
            END AS "percentage",
            COALESCE(qs."completedQuizzes", 0) AS "completedQuizzes",
            qs."lastQuizAt" AS "lastQuizAt",
            u.id AS "id",
            u.firstname AS "firstName",
            u.lastname AS "lastName",
            u."avatarUrl" AS "profilePictureUrl",
            COALESCE(ls."diamonds", 0) AS "diamonds",
            CAST(
                RANK() OVER (
                    ORDER BY
                        COALESCE(ls."diamonds", 0) DESC,
                        b."sinceDate" ASC
                )
                AS INTEGER
            ) AS "rank",
            COALESCE(ans."questionsAnswered", 0) AS "questionsAnswered",
            CASE
                WHEN COALESCE(ans."questionsAnswered", 0) > 0
                    THEN (ans."correctCount"::double precision / ans."questionsAnswered")
                ELSE 0
            END AS "performance",
            b."sinceDate"
        FROM base b
        JOIN "User" u ON u.id = b."userId"
        JOIN "UserJob" uj ON uj.id = b.id
        LEFT JOIN "Job" j ON j.id = uj."jobId"
        LEFT JOIN "JobFamily" jf ON jf.id = uj."jobFamilyId"
        LEFT JOIN quiz_stats qs ON qs."userJobId" = b.id
        LEFT JOIN ledger_stats ls ON ls."userJobId" = b.id
        LEFT JOIN answer_stats ans ON ans."userJobId" = b.id
        ORDER BY "rank" ASC;
    `;
    if (!rows.length || !lang) {
        return rows;
    }

    if (resolved.scope === UserJobScope.JOB_FAMILY) {
        const jobFamily = await prisma.jobFamily.findUnique({
            where: {id: resolved.jobFamilyId!},
            select: {id: true, name: true},
        });
        if (!jobFamily) {
            return rows;
        }
        const localizedJobFamily = await resolveFields({
            entity: 'JobFamily',
            entityId: jobFamily.id,
            fields: ['name'],
            lang,
            base: jobFamily,
        }) as typeof jobFamily;
        return rows.map((row) => ({
            ...row,
            jobTitle: localizedJobFamily.name,
        }));
    }

    const job = await prisma.job.findUnique({
        where: {id: resolved.jobId!},
        select: {id: true, title: true},
    });
    if (!job) {
        return rows;
    }
    const localizedJob = await resolveFields({
        entity: 'Job',
        entityId: job.id,
        fields: ['title'],
        lang,
        base: job,
    }) as typeof job;
    return rows.map((row) => ({
        ...row,
        jobTitle: localizedJob.title,
    }));
}

async function getRankingForJobLight({jobId, from, to, lang,}: GetRankingForJobParams): Promise<UserJobRankingRow[]> {
    const resolved = await resolveJobOrFamilyId(jobId);
    const scopeFilter = resolved.scope === UserJobScope.JOB_FAMILY
        ? Prisma.sql`AND uj.scope = ${UserJobScope.JOB_FAMILY}::"UserJobScope" AND uj."jobFamilyId" = ${resolved.jobFamilyId!}::uuid`
        : Prisma.sql`AND uj.scope = ${UserJobScope.JOB}::"UserJobScope" AND uj."jobId" = ${resolved.jobId!}::uuid`;
    const jobIdSelect = resolved.scope === UserJobScope.JOB_FAMILY
        ? Prisma.sql`jf.id`
        : Prisma.sql`uj."jobId"`;
    const jobTitleSelect = resolved.scope === UserJobScope.JOB_FAMILY
        ? Prisma.sql`jf.name`
        : Prisma.sql`j.title`;

    const fromFilter =
        from ? Prisma.sql`AND uq."completedAt" >= (${from}::timestamptz AT TIME ZONE 'UTC')` : Prisma.empty;
    const toFilter =
        to ? Prisma.sql`AND uq."completedAt" < (${to}::timestamptz AT TIME ZONE 'UTC')` : Prisma.empty;

    // language=SQL format=false
    const rows = await prisma.$queryRaw<UserJobRankingRow[]>`
        WITH base AS (
            SELECT
                uj.id,
                uj."userId",
                uj."createdAt" AS "sinceDate"
            FROM "UserJob" uj
            WHERE 1=1
            ${scopeFilter}
        ),
        quiz_stats AS (
            SELECT
                b.id AS "userJobId",
                COALESCE(CAST(SUM(uq."totalScore") AS INTEGER), 0) AS "totalScore",
                COALESCE(CAST(SUM(uq."maxScore") AS INTEGER), 0) AS "maxScoreSum",
                COALESCE(CAST(COUNT(uq.id) AS INTEGER), 0) AS "completedQuizzes",
                MAX(uq."completedAt") AS "lastQuizAt"
            FROM base b
            LEFT JOIN "UserQuiz" uq
                ON uq."userJobId" = b.id
                AND uq.status = 'COMPLETED'
                ${fromFilter}
                ${toFilter}
            GROUP BY b.id
        ),
        ledger_stats AS (
            SELECT
                b.id AS "userJobId",
                COALESCE(CAST(SUM(cl.delta) AS INTEGER), 0) AS "diamonds"
            FROM base b
            LEFT JOIN "UserQuiz" uq
                ON uq."userJobId" = b.id
                AND uq.status = 'COMPLETED'
                ${fromFilter}
                ${toFilter}
            LEFT JOIN "CurrencyLedger" cl
                ON cl."refType" = 'UserQuiz'
                AND cl.currency = 'DIAMONDS'::"CurrencyType"
                AND cl."refId" = uq.id
            GROUP BY b.id
        )
        SELECT
            b.id AS "userJobId",
            u.id AS "userId",
            u.firstname,
            u.lastname,
            ${jobIdSelect} AS "jobId",
            ${jobTitleSelect} AS "jobTitle",
            COALESCE(qs."totalScore", 0) AS "totalScore",
            COALESCE(qs."maxScoreSum", 0) AS "maxScoreSum",
            CASE
                WHEN COALESCE(qs."maxScoreSum", 0) > 0
                    THEN
                    ROUND(
                            (
                                100.0
                                    * COALESCE(qs."totalScore", 0)::double precision
                                    / NULLIF(qs."maxScoreSum"::double precision, 0)
                                )::numeric,
                            2
                    )::double precision
                ELSE 0
            END AS "percentage",
            COALESCE(qs."completedQuizzes", 0) AS "completedQuizzes",
            qs."lastQuizAt" AS "lastQuizAt",
            u.id AS "id",
            u.firstname AS "firstName",
            u.lastname AS "lastName",
            u."avatarUrl" AS "profilePictureUrl",
            COALESCE(ls."diamonds", 0) AS "diamonds",
            CAST(
                RANK() OVER (
                    ORDER BY
                        COALESCE(ls."diamonds", 0) DESC,
                        b."sinceDate" ASC
                )
                AS INTEGER
            ) AS "rank",
            0 AS "questionsAnswered",
            0 AS "performance",
            b."sinceDate"
        FROM base b
        JOIN "User" u ON u.id = b."userId"
        JOIN "UserJob" uj ON uj.id = b.id
        LEFT JOIN "Job" j ON j.id = uj."jobId"
        LEFT JOIN "JobFamily" jf ON jf.id = uj."jobFamilyId"
        LEFT JOIN quiz_stats qs ON qs."userJobId" = b.id
        LEFT JOIN ledger_stats ls ON ls."userJobId" = b.id
        ORDER BY "rank" ASC;
    `;

    if (!rows.length || !lang) {
        return rows;
    }

    if (resolved.scope === UserJobScope.JOB_FAMILY) {
        const jobFamily = await prisma.jobFamily.findUnique({
            where: {id: resolved.jobFamilyId!},
            select: {id: true, name: true},
        });
        if (!jobFamily) {
            return rows;
        }
        const localizedJobFamily = await resolveFields({
            entity: 'JobFamily',
            entityId: jobFamily.id,
            fields: ['name'],
            lang,
            base: jobFamily,
        }) as typeof jobFamily;
        return rows.map((row) => ({
            ...row,
            jobTitle: localizedJobFamily.name,
        }));
    }

    const job = await prisma.job.findUnique({
        where: {id: resolved.jobId!},
        select: {id: true, title: true},
    });
    if (!job) {
        return rows;
    }
    const localizedJob = await resolveFields({
        entity: 'Job',
        entityId: job.id,
        fields: ['title'],
        lang,
        base: job,
    }) as typeof job;
    return rows.map((row) => ({
        ...row,
        jobTitle: localizedJob.title,
    }));
}

export async function getPreviewCompetencyProfile(
    userId: string,
    userJobId: string,
    {
        from,
        to,
        timezone,
        lang = 'en',
    }: {from?: string; to?: string; timezone?: string; lang?: string},
): Promise<PreviewCompetencyProfile | null> {
    // This preview is intentionally cross-user for any authenticated caller.
    // Keep the full response shape here; ownership checks apply to private userJob flows only.
    const debugPreview = process.env.DEBUG_PREVIEW === '1';
    const debugStart = Date.now();
    const markStart = (label: string) => {
        if (!debugPreview) return 0;
        return Date.now();
    };
    const markEnd = (label: string, startAt: number) => {
        if (!debugPreview || !startAt) return;
        const delta = Date.now() - startAt;
        console.log(`[previewCompetencyProfile] ${label} ${delta}ms`);
    };

    let effectiveFrom = from;
    let effectiveTo = to;
    if (!effectiveFrom && !effectiveTo) {
        const window = buildUtcWindowForSharedPeriod('today');
        effectiveFrom = window.from;
        effectiveTo = window.to;
    }

    const cacheKey = `previewCompetencyProfile:${userJobId}:${lang || 'en'}:${effectiveFrom ?? 'null'}:${effectiveTo ?? 'null'}`;
    const redis = getRedisClient();
    const cacheStart = markStart('cache_get');
    if (redis) {
        try {
            const cached = await Promise.race<string | null>([
                redis.get(cacheKey),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), PREVIEW_COMPETENCY_CACHE_TIMEOUT_MS)),
            ]);
            markEnd('cache_get', cacheStart);
            if (cached) {
                try {
                    if (debugPreview) {
                        console.log(`[previewCompetencyProfile] cache_hit ${Date.now() - debugStart}ms`);
                    }
                    return JSON.parse(cached) as PreviewCompetencyProfile;
                } catch (err) {
                    console.error('Failed to parse previewCompetencyProfile cache', err);
                }
            }
        } catch (err) {
            markEnd('cache_get', cacheStart);
            console.error('Failed to fetch previewCompetencyProfile cache', err);
        }
    }

    const userJobStart = markStart('user_job_query');
    const userJob = await prisma.userJob.findUnique({
        where: {id: userJobId},
        select: {
            id: true,
            userId: true,
            scope: true,
            jobId: true,
            jobFamilyId: true,
        },
    });
    markEnd('user_job_query', userJobStart);

    if (!userJob) {
        return null;
    }

    const objectiveStart = markStart('objective');
    const objectivePromise = getActiveUserJobQuestGroup(
        userJob.id,
        undefined,
        lang,
        {readOnly: true},
    ).then((activeGroup) => {
        const objective = activeGroup
            ? {
                id: activeGroup.group.id,
                code: activeGroup.group.code,
                title: activeGroup.group.title,
                description: activeGroup.group.description ?? null,
                completionPercentage: activeGroup.completionPercentage,
                status: activeGroup.instance.status,
                periodStartAt: activeGroup.instance.periodStartAt,
                periodEndAt: activeGroup.instance.periodEndAt,
                requiredTotal: activeGroup.instance.requiredTotal,
                requiredCompleted: activeGroup.instance.requiredCompleted,
                optionalTotal: activeGroup.instance.optionalTotal,
                optionalCompleted: activeGroup.instance.optionalCompleted,
                completed: activeGroup.completed,
            }
            : null;
        markEnd('objective', objectiveStart);
        return objective;
    }).catch((err) => {
        markEnd('objective', objectiveStart);
        throw err;
    });

    const rankingTargetId = userJob.scope === UserJobScope.JOB
        ? userJob.jobId
        : userJob.jobFamilyId;
    const rankingStart = markStart('ranking');
    const rankingPromise = (async () => {
        const rankingRows = rankingTargetId
            ? await getRankingForJobLight({jobId: rankingTargetId, from: effectiveFrom, to: effectiveTo, lang})
            : [];
        return selectRankingNeighbors(rankingRows, userJob.id);
    })().finally(() => {
        markEnd('ranking', rankingStart);
    });

    const userPromise = prisma.user.findUnique({
        where: {id: userJob.userId},
        select: {
            id: true,
            firstname: true,
            lastname: true,
            avatarUrl: true,
            diamonds: true,
        },
    });

    const userKiviatsRawPromise = prisma.userJobKiviat.findMany({
        where: {userJobId: userJob.id},
        select: {
            id: true,
            userJobId: true,
            competenciesFamilyId: true,
            rawScore0to10: true,
            radarScore0to5: true,
            continuous0to10: true,
            masteryAvg0to1: true,
            level: true,
            competenciesFamily: {select: {id: true, name: true, slug: true}},
        },
    });

    const selectedJobsPromise = prisma.userJobSelectedJob.findMany({
        where: {userJobId: userJob.id, isSelected: true},
        select: {jobId: true},
    });

    const jobPromise = userJob.jobId
        ? prisma.job.findUnique({
            where: {id: userJob.jobId},
            select: {id: true, title: true, slug: true, description: true},
        })
        : Promise.resolve(null);

    const jobFamilyPromise = userJob.jobFamilyId
        ? prisma.jobFamily.findUnique({
            where: {id: userJob.jobFamilyId},
            select: {id: true, name: true, slug: true},
        })
        : Promise.resolve(null);

    const jobKiviatsPromise = userJob.scope === UserJobScope.JOB && userJob.jobId
        ? prisma.jobKiviat.findMany({
            where: {jobId: userJob.jobId},
            select: {
                id: true,
                jobId: true,
                competenciesFamilyId: true,
                level: true,
                rawScore0to10: true,
                radarScore0to5: true,
                continuous0to10: true,
                masteryAvg0to1: true,
                competenciesFamily: {select: {id: true, name: true, slug: true}},
            },
        })
        : Promise.resolve([]);

    const [
        user,
        userKiviatsRaw,
        selectedJobs,
        job,
        jobFamily,
        jobKiviatsRaw,
    ] = await Promise.all([
        userPromise,
        userKiviatsRawPromise,
        selectedJobsPromise,
        jobPromise,
        jobFamilyPromise,
        jobKiviatsPromise,
    ]);

    if (!user) {
        return null;
    }

    const selectedJobIds = selectedJobs.map((selection) => selection.jobId);

    const translationsStart = markStart('translations');
    const familyIds = new Set<string>();
    userKiviatsRaw.forEach((k) => familyIds.add(k.competenciesFamilyId));
    jobKiviatsRaw.forEach((k) => familyIds.add(k.competenciesFamilyId));

    const familyTranslationsPromise = lang && familyIds.size
        ? getTranslationsMap({
            entity: 'CompetenciesFamily',
            entityIds: Array.from(familyIds),
            fields: ['name', 'description'],
            lang,
        })
        : Promise.resolve(new Map<string, string>());

    const jobTranslationsPromise = lang && job
        ? getTranslationsMap({
            entity: 'Job',
            entityIds: [job.id],
            fields: ['title', 'description'],
            lang,
        })
        : Promise.resolve(new Map<string, string>());

    const jobFamilyTranslationsPromise = lang && jobFamily
        ? getTranslationsMap({
            entity: 'JobFamily',
            entityIds: [jobFamily.id],
            fields: ['name'],
            lang,
        })
        : Promise.resolve(new Map<string, string>());

    const [
        familyTranslations,
        jobTranslations,
        jobFamilyTranslations,
    ] = await Promise.all([
        familyTranslationsPromise,
        jobTranslationsPromise,
        jobFamilyTranslationsPromise,
    ]);
    markEnd('translations', translationsStart);

    const localizeFamily = (family: {id: string; name: string; slug: string}) => ({
        id: family.id,
        name: familyTranslations.get(`${family.id}::name`) ?? family.name,
        slug: family.slug,
    });

    let jobDefaults: JobKiviatDto[] = [];
    let jobInfo: PreviewCompetencyProfile['job'] = null;

    const userKiviatsStart = markStart('user_kiviats');
    const userKiviatsPromise = Promise.resolve(userKiviatsRaw.map((k) => ({
        id: k.id,
        userJobId: k.userJobId,
        competenciesFamilyId: k.competenciesFamilyId,
        level: k.level,
        rawScore0to10: k.rawScore0to10,
        radarScore0to5: k.radarScore0to5,
        continuous0to10: k.continuous0to10,
        masteryAvg0to1: k.masteryAvg0to1,
        competenciesFamily: localizeFamily(k.competenciesFamily),
    }))).then((result) => {
        markEnd('user_kiviats', userKiviatsStart);
        return result;
    });

    const jobDefaultsStart = markStart('job_defaults');
    const jobDefaultsPromise = (async () => {
        if (userJob.scope === UserJobScope.JOB && job) {
            jobInfo = {
                id: job.id,
                title: jobTranslations.get(`${job.id}::title`) ?? job.title,
                slug: job.slug,
                description: jobTranslations.get(`${job.id}::description`) ?? job.description,
                scope: UserJobScope.JOB,
            };
            jobDefaults = jobKiviatsRaw.map((k) => ({
                id: k.id,
                jobId: k.jobId ?? null,
                userJobId: null,
                competenciesFamilyId: k.competenciesFamilyId,
                level: k.level,
                rawScore0to10: k.rawScore0to10,
                radarScore0to5: k.radarScore0to5,
                continuous0to10: k.continuous0to10,
                masteryAvg0to1: k.masteryAvg0to1,
                competenciesFamily: localizeFamily(k.competenciesFamily),
            }));
            return;
        }

        if (userJob.scope === UserJobScope.JOB_FAMILY && jobFamily) {
            const localizedJobFamily = {
                id: jobFamily.id,
                name: jobFamilyTranslations.get(`${jobFamily.id}::name`) ?? jobFamily.name,
                slug: jobFamily.slug,
            };
            jobInfo = {
                id: localizedJobFamily.id,
                title: localizedJobFamily.name,
                slug: localizedJobFamily.slug,
                description: null,
                scope: UserJobScope.JOB_FAMILY,
            };

            if (selectedJobIds.length) {
                const topFamilyIds = await getTopCompetencyFamilyIdsForJobs(selectedJobIds, 5);
                jobDefaults = await buildFamilyKiviatsForJobs(
                    selectedJobIds,
                    topFamilyIds,
                    lang,
                    localizedJobFamily,
                ) as JobKiviatDto[];
            }
            return;
        }

        if (!job && selectedJobIds.length) {
            const fallbackJob = await prisma.job.findUnique({
                where: {id: selectedJobIds[0]},
                select: {id: true, title: true, slug: true, description: true},
            });
            if (!fallbackJob) {
                return;
            }

            const fallbackJobTranslations = lang
                ? await getTranslationsMap({
                    entity: 'Job',
                    entityIds: [fallbackJob.id],
                    fields: ['title', 'description'],
                    lang,
                })
                : new Map<string, string>();

            const fallbackKiviats = await prisma.jobKiviat.findMany({
                where: {jobId: fallbackJob.id},
                select: {
                    id: true,
                    jobId: true,
                    competenciesFamilyId: true,
                    level: true,
                    rawScore0to10: true,
                    radarScore0to5: true,
                    continuous0to10: true,
                    masteryAvg0to1: true,
                    competenciesFamily: {select: {id: true, name: true, slug: true}},
                },
            });

            const fallbackFamilyIds = new Set(fallbackKiviats.map((k) => k.competenciesFamilyId));
            const fallbackFamilyTranslations = lang && fallbackFamilyIds.size
                ? await getTranslationsMap({
                    entity: 'CompetenciesFamily',
                    entityIds: Array.from(fallbackFamilyIds),
                    fields: ['name', 'description'],
                    lang,
                })
                : new Map<string, string>();
            const localizeFallbackFamily = (family: {id: string; name: string; slug: string}) => ({
                id: family.id,
                name: fallbackFamilyTranslations.get(`${family.id}::name`) ?? family.name,
                slug: family.slug,
            });

            jobInfo = {
                id: fallbackJob.id,
                title: fallbackJobTranslations.get(`${fallbackJob.id}::title`) ?? fallbackJob.title,
                slug: fallbackJob.slug,
                description: fallbackJobTranslations.get(`${fallbackJob.id}::description`) ?? fallbackJob.description,
                scope: UserJobScope.JOB,
            };
            jobDefaults = fallbackKiviats.map((k) => ({
                id: k.id,
                jobId: k.jobId ?? null,
                userJobId: null,
                competenciesFamilyId: k.competenciesFamilyId,
                level: k.level,
                rawScore0to10: k.rawScore0to10,
                radarScore0to5: k.radarScore0to5,
                continuous0to10: k.continuous0to10,
                masteryAvg0to1: k.masteryAvg0to1,
                competenciesFamily: localizeFallbackFamily(k.competenciesFamily),
            }));
        }
    })().finally(() => {
        markEnd('job_defaults', jobDefaultsStart);
    });

    const [userKiviats, objective, ranking] = await Promise.all([
        userKiviatsPromise,
        objectivePromise,
        rankingPromise,
        jobDefaultsPromise,
    ]) as [
        UserJobKiviatDto[],
        PreviewCompetencyProfile['objective'],
        PreviewCompetencyProfile['ranking'],
        void,
    ];

    const profile: PreviewCompetencyProfile = {
        userJobId: userJob.id,
        job: jobInfo,
        user: {
            id: user.id,
            firstname: user.firstname,
            lastname: user.lastname,
            profilePictureUrl: user.avatarUrl ?? null,
            diamonds: user.diamonds,
        },
        objective,
        kiviats: {
            userJob: userKiviats,
            jobDefaults,
            families: (() => {
                const map = new Map<string, {id: string; name: string; slug: string}>();
                userKiviats.forEach((k) => {
                    const fam = k.competenciesFamily;
                    if (fam?.id) {
                        map.set(fam.id, {id: fam.id, name: fam.name, slug: fam.slug});
                    }
                });
                jobDefaults.forEach((k: any) => {
                    const fam = k?.competenciesFamily;
                    if (fam?.id) {
                        map.set(fam.id, {id: fam.id, name: fam.name, slug: fam.slug});
                    }
                });
                return Array.from(map.values());
            })(),
        },
        ranking,
    };

    if (redis) {
        const cacheSetStart = markStart('cache_set');
        Promise.race([
            redis.set(cacheKey, JSON.stringify(profile), {EX: PREVIEW_COMPETENCY_CACHE_TTL_SECONDS}),
            new Promise<void>((resolve) => setTimeout(resolve, PREVIEW_COMPETENCY_CACHE_TIMEOUT_MS)),
        ])
            .catch((err) => console.error('Failed to set previewCompetencyProfile cache', err))
            .finally(() => markEnd('cache_set', cacheSetStart));
    }

    if (debugPreview) {
        console.log(`[previewCompetencyProfile] total ${Date.now() - debugStart}ms`);
    }
    return profile;
}

type UserJobCompetencyProfile = {
    userJobId: string;
    job: {
        id: string;
        title: string;
        slug: string;
        description: string | null;
        competencyFamilies: {
            id: string;
            name: string;
        }[];
    };
    user: {
        id: string;
        firstname: string | null;
        lastname: string | null;
        email: string | null;
    };
    summary: {
        totalCompetencies: number;
        avgPercentage: number;
        strongCount: number; // ex: >= 70%
        weakCount: number;   // ex: < 40%
        lastQuizAt: Date | null;
    };
    competencies: Array<{
        competencyId: string;
        competencyFamiliesIds: string[];
        name: string;
        slug: string;
        type: string; // "HARD_SKILL" | "SOFT_SKILL"
        level: string; // enum Level
        percentage: number;
        currentScore: number;
        maxScore: number;
        attemptsCount: number;
        bestScore: number;
        lastQuizAt: Date | null;
        // mini historique pour graphe
        history: Array<{
            date: Date;
            score: number;
            maxScore: number;
            percentage: number;
        }>;
    }>;
    kiviats: any; // à typer plus précisément si besoin
};

// ce qui part en JSON vers le front
export type JobKiviatDto = {
    id: string;
    jobId: string | null;
    userJobId: string | null;
    competenciesFamilyId: string;
    level: string | null; // JobProgressionLevel en string
    rawScore0to10: number;
    radarScore0to5: number;
    continuous0to10: number;
    masteryAvg0to1: number;
    job?: any | null;
    userJob?: any | null;
    competenciesFamily?: any | null;
};

// Map<int, List<JobKiviat>> -> côté JSON : Record<number, JobKiviatDto[]>
export type JobKiviatSnapshotsDto = {
    [index: number]: JobKiviatDto[];
};

export async function getLastKiviatSnapshotsForUserJob(
    userJobId: string,
    jobIds: string[],
    count = 5, // nombre de kiviats à renvoyer
): Promise<JobKiviatSnapshotsDto> {
    // 1) Familles du job dans un ordre fixe
    const families = await prisma.competenciesFamily.findMany({
        where: {
            jobs: {
                some: { id: { in: jobIds } },
            },
        },
        orderBy: { slug: "asc" },
    });

    if (families.length === 0) {
        return {};
    }

    // 2) Historiques Kiviat pour ce userJob + ces familles
    const histories = await prisma.userJobKiviatHistory.findMany({
        where: {
            userJobKiviat: {
                userJobId,
                competenciesFamilyId: { in: families.map((f) => f.id) },
            },
        },
        include: {
            userJobKiviat: {
                include: {
                    competenciesFamily: true,
                    userJob: {
                        include: {
                            job: true,
                        },
                    },
                },
            },
        },
        orderBy: { createdAt: "desc" },
        // maximum théorique si tout est complet : count kiviats * 5 familles
        take: count * families.length,
    });

    if (histories.length === 0) {
        return {};
    }

    type HistoryWithIncludes = (typeof histories)[number];

    // 3) Grouper les lignes par userQuizId
    const byQuizId = new Map<
        string,
        { createdAt: Date; rows: HistoryWithIncludes[] }
    >();

    for (const h of histories) {
        const quizId = h.userQuizId;
        const existing = byQuizId.get(quizId);

        if (existing) {
            existing.rows.push(h);
            // on garde la date la plus récente pour trier
            if (h.createdAt > existing.createdAt) {
                existing.createdAt = h.createdAt;
            }
        } else {
            byQuizId.set(quizId, {
                createdAt: h.createdAt,
                rows: [h],
            });
        }
    }

    // 4) Trier les snapshots (plus récents en premier) et garder les `count` derniers
    const sortedSnapshots = Array.from(byQuizId.entries())
        .sort((a, b) => b[1].createdAt.getTime() - a[1].createdAt.getTime())
        .slice(0, count);

    const result: JobKiviatSnapshotsDto = {};

    // 5) Pour chaque snapshot, construire la liste [JobKiviat1..5] dans l'ordre des familles
    sortedSnapshots.forEach(([quizId, snapshot], index) => {
        const rowsByFamilyId = new Map<
            string,
            HistoryWithIncludes
        >(
            snapshot.rows.map((r) => [r.userJobKiviat.competenciesFamilyId, r]),
        );

        const list: JobKiviatDto[] = [];

        for (const family of families) {
            const row = rowsByFamilyId.get(family.id);
            if (!row) {
                // si une famille manque pour ce quiz, soit tu la skip,
                // soit tu pousses une valeur neutre (à toi de décider)
                continue;
            }

            const ujk = row.userJobKiviat;
            const userJob = ujk.userJob;

            list.push({
                id: row.id, // on utilise l'ID d'historique comme identifiant
                jobId: userJob?.jobId ?? null,
                userJobId: ujk.userJobId,
                competenciesFamilyId: ujk.competenciesFamilyId,
                level: ujk.level, // JobProgressionLevel en string
                rawScore0to10: row.rawScore0to10,
                radarScore0to5: row.radarScore0to5,
                continuous0to10: row.continuous0to10,
                masteryAvg0to1: row.masteryAvg0to1,
                job: userJob?.job ?? null,
                userJob: userJob ?? null,
                competenciesFamily: ujk.competenciesFamily ?? null,
            });
        }

        result[index] = list;
    });

    return result;
}

export const getUserJobCompetencyProfile = async (
    userId: string,
    userJobId: string,
    lang: string = 'en'
): Promise<UserJobCompetencyProfile> => { // si tu veux typer strictement
    const debugCompetencyProfile = process.env.DEBUG_COMPETENCIES_PROFILE === '1';
    const debugStart = Date.now();
    const markStart = (label: string) => {
        if (!debugCompetencyProfile) return 0;
        return Date.now();
    };
    const markEnd = (label: string, startAt: number) => {
        if (!debugCompetencyProfile || !startAt) return;
        const delta = Date.now() - startAt;
        console.log(`[competenciesProfile] ${label} ${delta}ms`);
    };

    const userJobStart = markStart('user_job_query');
    const userJob = await prisma.userJob.findFirst({
        where: {
            id: userJobId,
            userId,
        },
        include: {
            user: {
                select: {
                    id: true,
                    firstname: true,
                    lastname: true,
                    email: true,
                },
            },
            job: {
                select: {
                    id: true,
                    title: true,
                    slug: true,
                    description: true,
                    competenciesFamilies: {
                        select: {id: true, name: true},
                    },
                },
            },
            jobFamily: {
                select: {
                    id: true,
                    name: true,
                    slug: true,
                },
            },
            selectedJobs: {
                where: {isSelected: true},
                select: {jobId: true},
            },
        },
    });
    markEnd('user_job_query', userJobStart);

    if (!userJob) {
        throw buildServiceError("Aucun lien UserJob trouvé pour cet utilisateur et ce métier.", 404);
    }
    if (userJob.scope === UserJobScope.JOB_FAMILY) {
        const selectedJobIds = userJob.selectedJobs.map((sj) => sj.jobId);
        if (!selectedJobIds.length) {
            throw buildServiceError('Aucun métier sélectionné pour ce UserJob.', 400);
        }

        const competenciesQueryStart = markStart('competencies_query');
        const userJobCompetencies = await prisma.userJobCompetency.findMany({
            where: {
                userJobId: userJob.id,
            },
            include: {
                competency: {
                    select: {
                        id: true,
                        name: true,
                        slug: true,
                        type: true,
                        level: true,
                        families: {select: {id: true, name: true, slug: true}},
                    },
                },
            },
        });
        markEnd('competencies_query', competenciesQueryStart);

        type FamilyCompetencyHistoryRow = {
            competencyId: string;
            createdAt: Date;
            score: number;
            maxScore: number;
            percentage: number;
            totalScore: number;
            totalMaxScore: number;
            attemptsCount: number;
            bestScore: number;
            lastQuizAt: Date | null;
            historyRank: number;
        };

        const familyHistoriesStart = markStart('family_histories_query');
        const familyHistoryRows = await prisma.$queryRaw<FamilyCompetencyHistoryRow[]>(
            Prisma.sql`
                WITH filtered_histories AS (
                    SELECT
                        ujc."competencyId" AS "competencyId",
                        h."createdAt" AS "createdAt",
                        h."score" AS "score",
                        h."maxScore" AS "maxScore",
                        h."percentage" AS "percentage",
                        uq."completedAt" AS "completedAt"
                    FROM "UserJobCompetencyHistory" h
                    INNER JOIN "UserJobCompetency" ujc ON ujc."id" = h."userJobCompetencyId"
                    INNER JOIN "UserQuiz" uq ON uq."id" = h."userQuizId"
                    WHERE ujc."userJobId" = ${Prisma.sql`${userJob.id}::uuid`}
                      AND CASE
                            WHEN uq."jobsSnapshot" IS NULL THEN TRUE
                            WHEN jsonb_typeof(uq."jobsSnapshot") <> 'array' THEN TRUE
                            WHEN jsonb_array_length(uq."jobsSnapshot") = 0 THEN TRUE
                            ELSE EXISTS (
                                SELECT 1
                                FROM jsonb_array_elements_text(uq."jobsSnapshot") AS selected("jobId")
                                WHERE selected."jobId"::uuid IN (${Prisma.join(
                                    selectedJobIds.map((jobId) => Prisma.sql`${jobId}::uuid`)
                                )})
                            )
                        END
                ),
                ranked_histories AS (
                    SELECT
                        "competencyId",
                        "createdAt",
                        "score",
                        "maxScore",
                        "percentage",
                        SUM("score") OVER (PARTITION BY "competencyId") AS "totalScore",
                        SUM("maxScore") OVER (PARTITION BY "competencyId") AS "totalMaxScore",
                        COUNT(*) OVER (PARTITION BY "competencyId")::int AS "attemptsCount",
                        MAX("score") OVER (PARTITION BY "competencyId") AS "bestScore",
                        MAX(COALESCE("completedAt", "createdAt")) OVER (PARTITION BY "competencyId") AS "lastQuizAt",
                        ROW_NUMBER() OVER (PARTITION BY "competencyId" ORDER BY "createdAt" DESC) AS "historyRank"
                    FROM filtered_histories
                )
                SELECT
                    "competencyId",
                    "createdAt",
                    "score",
                    "maxScore",
                    "percentage",
                    "totalScore",
                    "totalMaxScore",
                    "attemptsCount",
                    "bestScore",
                    "lastQuizAt",
                    "historyRank"
                FROM ranked_histories
                WHERE "historyRank" <= ${COMPETENCY_PROFILE_HISTORY_RETURN_LIMIT}
                ORDER BY "competencyId" ASC, "createdAt" ASC
            `,
        );
        markEnd('family_histories_query', familyHistoriesStart);

        const historiesByCompetencyId = new Map<
            string,
            {
                totalScore: number;
                maxScore: number;
                attemptsCount: number;
                bestScore: number;
                lastQuizAt: Date | null;
                history: Array<{
                    date: Date;
                    score: number;
                    maxScore: number;
                    percentage: number;
                }>;
            }
        >();

        for (const row of familyHistoryRows) {
            const existing = historiesByCompetencyId.get(row.competencyId);
            if (existing) {
                existing.history.push({
                    date: row.createdAt,
                    score: row.score,
                    maxScore: row.maxScore,
                    percentage: row.percentage,
                });
                continue;
            }
            historiesByCompetencyId.set(row.competencyId, {
                totalScore: row.totalScore,
                maxScore: row.totalMaxScore,
                attemptsCount: Number(row.attemptsCount ?? 0),
                bestScore: row.bestScore,
                lastQuizAt: row.lastQuizAt,
                history: [{
                    date: row.createdAt,
                    score: row.score,
                    maxScore: row.maxScore,
                    percentage: row.percentage,
                }],
            });
        }

        const competencies = userJobCompetencies.map((ujc) => {
            const aggregate = historiesByCompetencyId.get(ujc.competencyId);
            const totalScore = aggregate?.totalScore ?? 0;
            const maxScore = aggregate?.maxScore ?? 0;
            const attemptsCount = aggregate?.attemptsCount ?? 0;
            const percentage = maxScore > 0 ? (totalScore / maxScore) * 100 : 0;
            const bestScore = aggregate?.bestScore ?? 0;
            const lastQuizAt = aggregate?.lastQuizAt ?? null;
            const history = aggregate?.history ?? [];

            return {
                competencyId: ujc.competencyId,
                competencyFamiliesIds: ujc.competency.families.map((f) => f.id),
                name: ujc.competency.name,
                slug: ujc.competency.slug,
                type: ujc.competency.type,
                level: ujc.competency.level,
                percentage,
                currentScore: totalScore,
                maxScore,
                attemptsCount,
                bestScore,
                lastQuizAt,
                history,
            };
        });

        const translationsStart = markStart('translations');
        const localizedCompetencies = await Promise.all(
            competencies.map(async (c) => {
                const loc = await resolveFields({
                    entity: 'Competency',
                    entityId: c.competencyId,
                    fields: ['name', 'description'],
                    lang,
                    base: {name: c.name, description: null},
                });
                return {...c, name: loc.name};
            })
        );

        const familyIds = new Set<string>();
        competencies.forEach((c) => c.competencyFamiliesIds.forEach((id) => familyIds.add(id)));

        if (!familyIds.size) {
            const jobs = await prisma.job.findMany({
                where: {id: {in: selectedJobIds}},
                select: {competenciesFamilies: {select: {id: true}}},
            });
            const familyCounts = new Map<string, number>();
            jobs.forEach((job) => {
                job.competenciesFamilies.forEach((family) => {
                    familyCounts.set(family.id, (familyCounts.get(family.id) ?? 0) + 1);
                });
            });
            Array.from(familyCounts.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .forEach(([familyId]) => familyIds.add(familyId));
        }

        const families = familyIds.size
            ? await prisma.competenciesFamily.findMany({
                where: {id: {in: Array.from(familyIds)}},
                select: {id: true, name: true, slug: true},
            })
            : [];

        const localizedFamilies = await Promise.all(
            families.map(async (f) => {
                const loc = await resolveFields({
                    entity: 'CompetenciesFamily',
                    entityId: f.id,
                    fields: ['name', 'description'],
                    lang,
                    base: f,
                });
                return {id: f.id, name: loc.name};
            })
        );

        const totalCompetencies = competencies.length;
        const avgPercentage =
            totalCompetencies > 0
                ? competencies.reduce((sum, c) => sum + c.percentage, 0) / totalCompetencies
                : 0;
        const strongCount = competencies.filter((c) => c.percentage >= 70).length;
        const weakCount = competencies.filter((c) => c.percentage < 40).length;
        const lastQuizAt =
            competencies.reduce<Date | null>((acc, c) => {
                if (!c.lastQuizAt) return acc;
                if (!acc || c.lastQuizAt > acc) return c.lastQuizAt;
                return acc;
            }, null) ?? null;

        const jobFamily = userJob.jobFamily;
        const localizedJobFamily = jobFamily
            ? await resolveFields({
                entity: 'JobFamily',
                entityId: jobFamily.id,
                fields: ['name'],
                lang,
                base: jobFamily,
            })
            : null;
        markEnd('translations', translationsStart);

        const profile: UserJobCompetencyProfile = {
            userJobId: userJob.id,
            job: {
                id: jobFamily?.id ?? userJob.id,
                title: localizedJobFamily?.name ?? 'Famille de metiers',
                slug: jobFamily?.slug ?? 'job-family',
                description: null,
                competencyFamilies: localizedFamilies,
            },
            user: {
                id: userJob.user.id,
                firstname: userJob.user.firstname,
                lastname: userJob.user.lastname,
                email: userJob.user.email,
            },
            summary: {
                totalCompetencies,
                avgPercentage,
                strongCount,
                weakCount,
                lastQuizAt,
            },
            competencies: localizedCompetencies,
            kiviats: {},
        };

        const kiviatsStart = markStart('kiviat_snapshots');
        profile.kiviats = await getLastKiviatSnapshotsForUserJob(userJob.id, selectedJobIds);
        markEnd('kiviat_snapshots', kiviatsStart);
        if (debugCompetencyProfile) {
            console.log(`[competenciesProfile] total ${Date.now() - debugStart}ms`);
        }

        return profile;
    }
    if (!userJob.job) {
        throw buildServiceError('Job manquant pour ce UserJob', 404);
    }

    const competenciesQueryStart = markStart('competencies_query');
    const userJobCompetencies = await prisma.userJobCompetency.findMany({
        where: {
            userJobId: userJob.id,
        },
        include: {
            competency: {
                select: {
                    id: true,
                    name: true,
                    slug: true,
                    type: true,
                    level: true,
                    families: {
                        select: {id: true},
                    }
                },
            },
            histories: {
                orderBy: {createdAt: "desc"},
                take: COMPETENCY_PROFILE_HISTORY_RETURN_LIMIT,
            },
        },
        orderBy: {
            percentage: "desc",
        },
    });
    markEnd('competencies_query', competenciesQueryStart);

    const competencies = userJobCompetencies.map((ujc) => {
        const history = [...ujc.histories]
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
            .map((h) => ({
                date: h.createdAt,
                score: h.score,
                maxScore: h.maxScore,
                percentage: h.percentage,
            }));

        return {
            competencyId: ujc.competencyId,
            competencyFamiliesIds: ujc.competency.families.map(f => f.id),
            name: ujc.competency.name,
            slug: ujc.competency.slug,
            type: ujc.competency.type,
            level: ujc.competency.level, // niveau théorique de la compétence
            percentage: ujc.percentage,
            currentScore: ujc.currentScore,
            maxScore: ujc.maxScore,
            attemptsCount: ujc.attemptsCount,
            bestScore: ujc.bestScore,
            lastQuizAt: ujc.lastQuizAt,
            history,
        };
    });

    const translationsStart = markStart('translations');
    const localizedCompetencies = await Promise.all(
        competencies.map(async (c) => {
            const loc = await resolveFields({
                entity: 'Competency',
                entityId: c.competencyId,
                fields: ['name', 'description'],
                lang,
                base: {name: c.name, description: null},
            });
            return {...c, name: loc.name};
        })
    );

    const localizedJob = await resolveFields({
        entity: 'Job',
        entityId: userJob.job.id,
        fields: ['title', 'description'],
        lang,
        base: userJob.job,
    });

    const localizedFamilies = await Promise.all(
        userJob.job.competenciesFamilies.map(async (f) => {
            const loc = await resolveFields({
                entity: 'CompetenciesFamily',
                entityId: f.id,
                fields: ['name', 'description'],
                lang,
                base: f,
            });
            return {id: f.id, name: loc.name};
        })
    );
    markEnd('translations', translationsStart);

    const totalCompetencies = competencies.length;

    const avgPercentage =
        totalCompetencies > 0
            ? competencies.reduce((sum, c) => sum + c.percentage, 0) /
            totalCompetencies
            : 0;

    const strongCount = competencies.filter((c) => c.percentage >= 70).length;
    const weakCount = competencies.filter((c) => c.percentage < 40).length;

    const lastQuizAt =
        competencies.reduce<Date | null>((acc, c) => {
            if (!c.lastQuizAt) return acc;
            if (!acc || c.lastQuizAt > acc) return c.lastQuizAt;
            return acc;
        }, null) ?? null;

    const kiviatsStart = markStart('kiviat_snapshots');
    const kiviats = await getLastKiviatSnapshotsForUserJob(userJob.id, [userJob.job.id]);
    markEnd('kiviat_snapshots', kiviatsStart);

    const profile: UserJobCompetencyProfile = {
        userJobId: userJob.id,
        job: {
            id: userJob.job.id,
            title: localizedJob.title,
            slug: localizedJob.slug,
            description: localizedJob.description,
            competencyFamilies: localizedFamilies,
        },
        user: {
            id: userJob.user.id,
            firstname: userJob.user.firstname,
            lastname: userJob.user.lastname,
            email: userJob.user.email,
        },
        summary: {
            totalCompetencies,
            avgPercentage,
            strongCount,
                weakCount,
                lastQuizAt,
            },
        competencies: localizedCompetencies,
        kiviats,
    };

    if (debugCompetencyProfile) {
        console.log(`[competenciesProfile] total ${Date.now() - debugStart}ms`);
    }

    return profile;
};

export const getCompetencyFamilyDetailsForUserJob = async (
    userId: string,
    userJobId: string,
    cfId: string,
    lang: string = 'en',
) => {
    const userJob = await getOwnedUserJobOrThrow(userId, userJobId, {
        select: {
            id: true,
            scope: true,
            jobId: true,
            jobFamilyId: true,
            job: {select: {id: true, title: true, description: true, slug: true}},
            jobFamily: {select: {id: true, name: true, slug: true}},
            selectedJobs: {where: {isSelected: true}, select: {jobId: true}},
        },
    });

    const family = await prisma.competenciesFamily.findUnique({
        where: {id: cfId},
    });
    if (!family) {
        throw buildServiceError('Competency Family not found', 404);
    }

    const jobIds =
        userJob.scope === UserJobScope.JOB
            ? userJob.jobId
                ? [userJob.jobId]
                : []
            : userJob.selectedJobs.map((selection: {jobId: string}) => selection.jobId);
    if (!jobIds.length) {
        throw buildServiceError('Aucun métier sélectionné pour ce UserJob.', 400);
    }

    const competencies = await prisma.competency.findMany({
        where: {
            jobs: {some: {id: {in: jobIds}}},
            families: {some: {id: cfId}},
        },
        select: {
            id: true,
            name: true,
            slug: true,
            description: true,
            type: true,
            level: true,
        },
    });

    const competencyIds = competencies.map((comp) => comp.id);
    const userStats = competencyIds.length
        ? await prisma.userJobCompetency.findMany({
            where: {
                userJobId: userJob.id,
                competencyId: {in: competencyIds},
            },
            select: {
                competencyId: true,
                rating: true,
                percentage: true,
                masteryNow: true,
                mastery30d: true,
                attemptsCount: true,
                bestScore: true,
                lastQuizAt: true,
            },
        })
        : [];
    const statsByCompetencyId = new Map(
        userStats.map((row) => [row.competencyId, row]),
    );

    const localizedJob =
        userJob.scope === UserJobScope.JOB && userJob.job
            ? await resolveFields({
                entity: 'Job',
                entityId: userJob.job.id,
                fields: ['title', 'description'],
                lang,
                base: userJob.job,
            })
            : null;

    const localizedJobFamily =
        userJob.scope === UserJobScope.JOB_FAMILY && userJob.jobFamily
            ? await resolveFields({
                entity: 'JobFamily',
                entityId: userJob.jobFamily.id,
                fields: ['name'],
                lang,
                base: userJob.jobFamily,
            })
            : null;

    const localizedFamily = await resolveFields({
        entity: 'CompetenciesFamily',
        entityId: family.id,
        fields: ['name', 'description'],
        lang,
        base: family,
    });

    const localizedCompetencies = await Promise.all(
        competencies.map(async (comp) => {
            const loc = await resolveFields({
                entity: 'Competency',
                entityId: comp.id,
                fields: ['name', 'description'],
                lang,
                base: {name: comp.name, description: comp.description ?? null},
            });
            const stats = statsByCompetencyId.get(comp.id);
            return {
                competencyId: comp.id,
                name: loc.name,
                slug: comp.slug,
                type: comp.type,
                level: comp.level,
                rating: stats?.rating ?? null,
                percentage: stats?.percentage ?? 0,
                masteryNow: stats?.masteryNow ?? 0,
                mastery30d: stats?.mastery30d ?? 0,
                attemptsCount: stats?.attemptsCount ?? 0,
                bestScore: stats?.bestScore ?? 0,
                lastQuizAt: stats?.lastQuizAt ?? null,
            };
        }),
    );

    return {
        userJobId: userJob.id,
        scope: userJob.scope,
        job: localizedJob,
        jobFamily: localizedJobFamily,
        family: localizedFamily,
        competencies: localizedCompetencies,
    };
};
