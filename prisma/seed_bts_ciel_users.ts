/* eslint-disable no-console */
import {CurrencyType, QuizQuestionType, QuizType} from '@prisma/client';
import {DateTime} from 'luxon';
import {prisma} from '../src/config/db';
import {register} from '../src/services/auth.services';
import {
    retrieveDailyQuizForJob,
    saveQuizAnswersAndComplete,
    setCurrentUserJobFamily,
} from '../src/services/user_jobs.services';

const JOB_FAMILY_NAME = 'BTS Ciel';
const TIMEZONE = 'Europe/Paris';
const LOCALE = 'fr';

const USERS = [
    {
        email: 'sebastien.biney@murya.app',
        password: 'SeedBtsCiel#1',
        firstname: 'Sébastien',
        lastname: 'Biney',
        avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/murya-c861b.firebasestorage.app/o/7616e48c518c94214b1eef37c878f9d4ded0b63d.jpg?alt=media&token=29f1f0fd-9b42-4a42-a6e3-e0380474e4db',
    },
    {
        email: 'jonathan.dahissiho@murya.app',
        password: 'SeedBtsCiel#2',
        firstname: 'Jonathan',
        lastname: 'Dahissiho',
        avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/murya-c861b.firebasestorage.app/o/ce924aca47d3891e52adea739a6bb64ad6bd641d.jpg?alt=media&token=65543425-fc83-4bff-936c-c2de8666dc75',
    },
    {
        email: 'arnaud.lissajoux@murya.app',
        password: 'SeedBtsCiel#3',
        firstname: 'Arnaud',
        lastname: 'Lissajoux',
        avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/murya-c861b.firebasestorage.app/o/f76d151531ebdbd180eea9d853fbcbff00c7a3cf.jpg?alt=media&token=4f032ee0-6b47-47b1-973c-246f7c932a8e',
    },
];

const randomInt = (min: number, max: number) =>
    Math.floor(Math.random() * (max - min + 1)) + min;

const pickOne = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)];

const parseBooleanEnv = (value: string | undefined) =>
    ["1", "true", "yes", "y", "on"].includes((value ?? "").toLowerCase());

const shouldResetExistingSeedState = () => {
    if (process.env.SEED_RESET_BTS_CIEL_USERS === undefined) {
        return true;
    }
    return parseBooleanEnv(process.env.SEED_RESET_BTS_CIEL_USERS);
};

const shuffle = <T>(items: T[]) => {
    const cloned = [...items];
    for (let i = cloned.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [cloned[i], cloned[j]] = [cloned[j], cloned[i]];
    }
    return cloned;
};

const buildQuestionsFromQuiz = (quiz: any) => {
    if (Array.isArray(quiz?.questions) && quiz.questions.length > 0) {
        return quiz.questions;
    }
    if (Array.isArray(quiz?.items) && quiz.items.length > 0) {
        return quiz.items.map((item: any) => ({
            ...item.question,
            timeLimitInSeconds: item.timeLimitOverrideS ?? item.question?.defaultTimeLimitS ?? 0,
        }));
    }
    return [];
};

type AnswerStrategy = 'random' | 'correct' | 'incorrect';

const buildAnswerPayload = (
    quiz: any,
    strategyByQuestionId?: Map<string, AnswerStrategy>,
    defaultStrategy: AnswerStrategy = 'random',
) => {
    const questions = buildQuestionsFromQuiz(quiz);
    if (!questions.length) {
        throw new Error('Aucune question disponible pour le quiz.');
    }

    return questions.map((question: any) => {
        const responses = Array.isArray(question.responses)
            ? (question.responses as Array<{id: string; isCorrect?: boolean}>)
            : [];
        const responseIds: string[] = [];
        let freeTextAnswer: string | undefined;
        const strategy = strategyByQuestionId?.get(question.id) ?? defaultStrategy;

        switch (question.type) {
            case QuizQuestionType.single_choice:
            case QuizQuestionType.true_false: {
                if (!responses.length) {
                    throw new Error(`Reponses manquantes pour la question ${question.id}`);
                }
                if (strategy === 'correct') {
                    const correct = responses.find((r) => r.isCorrect);
                    responseIds.push((correct ?? responses[0]).id);
                } else if (strategy === 'incorrect') {
                    const incorrect = responses.find((r) => !r.isCorrect);
                    responseIds.push((incorrect ?? responses[0]).id);
                } else {
                    responseIds.push(pickOne(responses).id);
                }
                break;
            }
            case QuizQuestionType.multiple_choice: {
                if (!responses.length) {
                    throw new Error(`Reponses manquantes pour la question ${question.id}`);
                }
                const correctIds = responses.filter((r) => r.isCorrect).map((r) => r.id);
                if (strategy === 'correct') {
                    responseIds.push(...correctIds);
                } else if (strategy === 'incorrect') {
                    const incorrectResponses = responses.filter((r) => !r.isCorrect);
                    if (incorrectResponses.length) {
                        responseIds.push(pickOne(incorrectResponses).id);
                    } else if (correctIds.length > 1) {
                        responseIds.push(...correctIds.slice(0, correctIds.length - 1));
                    } else {
                        responseIds.push(...correctIds);
                    }
                } else {
                    const subsetSize = randomInt(1, responses.length);
                    responseIds.push(...shuffle(responses).slice(0, subsetSize).map((r) => r.id));
                }
                break;
            }
            case QuizQuestionType.short_answer:
            case QuizQuestionType.fill_in_the_blank: {
                const accepted = Array.isArray(question.metadata?.acceptedAnswers)
                    ? question.metadata.acceptedAnswers
                    : [];
                if (strategy === 'correct') {
                    freeTextAnswer = accepted.length
                        ? String(pickOne(accepted))
                        : `reponse-${Math.random().toString(36).slice(2, 8)}`;
                } else if (strategy === 'incorrect') {
                    const fallback = `reponse-${Math.random().toString(36).slice(2, 8)}`;
                    if (!accepted.length) {
                        freeTextAnswer = fallback;
                    } else {
                        let candidate = fallback;
                        const normalizedAccepted = accepted.map((value: string) => String(value).trim().toLowerCase());
                        while (normalizedAccepted.includes(candidate.trim().toLowerCase())) {
                            candidate = `reponse-${Math.random().toString(36).slice(2, 8)}`;
                        }
                        freeTextAnswer = candidate;
                    }
                } else {
                    const useAccepted = accepted.length > 0 && Math.random() < 0.6;
                    freeTextAnswer = useAccepted
                        ? String(pickOne(accepted))
                        : `reponse-${Math.random().toString(36).slice(2, 8)}`;
                }
                break;
            }
            default: {
                if (responses.length) {
                    if (strategy === 'correct') {
                        const correct = responses.find((r) => r.isCorrect);
                        responseIds.push((correct ?? responses[0]).id);
                    } else if (strategy === 'incorrect') {
                        const incorrect = responses.find((r) => !r.isCorrect);
                        responseIds.push((incorrect ?? responses[0]).id);
                    } else {
                        responseIds.push(pickOne(responses).id);
                    }
                } else {
                    freeTextAnswer = `reponse-${Math.random().toString(36).slice(2, 8)}`;
                }
            }
        }

        const baseLimit =
            Number(question.timeLimitInSeconds ?? question.defaultTimeLimitS ?? 20) || 20;
        const timeToAnswer = Math.max(1, Math.round(baseLimit * (0.3 + Math.random())));

        return {
            questionId: question.id,
            responseIds,
            freeTextAnswer,
            timeToAnswer,
        };
    });
};

const buildJonathanStrategy = async (
    userId: string,
    targetId: string,
    quizzesToComplete: number,
    scope: 'job' | 'jobFamily',
) => {
    await retrieveDailyQuizForJob(targetId, userId, LOCALE);
    const userJob = scope === 'jobFamily'
        ? await prisma.userJob.findUnique({
            where: {userId_jobFamilyId: {userId, jobFamilyId: targetId}},
            select: {id: true},
        })
        : await prisma.userJob.findUnique({
            where: {userId_jobId: {userId, jobId: targetId}},
            select: {id: true},
        });

    if (!userJob) {
        throw new Error(`UserJob introuvable pour le seed BTS Ciel (Jonathan / ${scope}).`);
    }

    const assigned = await prisma.userQuiz.findMany({
        where: {userJobId: userJob.id, type: QuizType.POSITIONING, isActive: true},
        orderBy: {index: 'asc'},
        take: quizzesToComplete,
        include: {
            quiz: {
                include: {
                    items: {
                        include: {
                            question: {include: {responses: true}},
                        },
                    },
                },
            },
        },
    });

    const questionsWithPoints: Array<{questionId: string; points: number}> = [];
    for (const uq of assigned) {
        for (const item of uq.quiz.items) {
            const points = item.pointsOverride ?? item.question.defaultPoints ?? 0;
            if (points > 0) {
                questionsWithPoints.push({questionId: item.questionId, points});
            }
        }
    }
    const totalMaxScore = questionsWithPoints.reduce((sum, q) => sum + q.points, 0);
    let wrongPointsTarget = Math.round(totalMaxScore * 0.05);
    if (totalMaxScore >= 20 && wrongPointsTarget === 0) {
        wrongPointsTarget = 1;
    }
    const sorted = [...questionsWithPoints].sort((a, b) => a.points - b.points);
    const wrongIds = new Set<string>();
    let remaining = wrongPointsTarget;
    for (const entry of sorted) {
        if (remaining <= 0) break;
        wrongIds.add(entry.questionId);
        remaining -= entry.points;
    }
    const strategyByQuestionId = new Map<string, AnswerStrategy>(
        questionsWithPoints.map((q) => [q.questionId, 'correct']),
    );
    for (const qid of wrongIds) {
        strategyByQuestionId.set(qid, 'incorrect');
    }
    return strategyByQuestionId;
};

const buildSeedCompletionTimes = (quizzesToComplete: number) => {
    const now = DateTime.now().setZone(TIMEZONE).startOf('second');
    const dayStart = now.startOf('day').plus({seconds: 1});
    const availableSpanSeconds = Math.max(0, Math.floor(now.diff(dayStart, 'seconds').seconds));
    const slotCount = Math.max(quizzesToComplete - 1, 1);
    const spacingSeconds = quizzesToComplete <= 1
        ? 0
        : Math.max(1, Math.floor(availableSpanSeconds / slotCount));
    const earliest = quizzesToComplete <= 1
        ? now
        : now.minus({seconds: spacingSeconds * (quizzesToComplete - 1)});
    const start = earliest < dayStart ? dayStart : earliest;

    return Array.from({length: quizzesToComplete}, (_, index) =>
        start.plus({seconds: spacingSeconds * index}).toUTC().toISO() ?? new Date().toISOString(),
    );
};

const resetSeedUserState = async (
    userId: string,
    jobFamilyId: string,
    jobId: string,
) => {
    const userJobs = await prisma.userJob.findMany({
        where: {
            userId,
            OR: [{jobFamilyId}, {jobId}],
        },
        select: {id: true},
    });
    const userJobIds = userJobs.map((userJob) => userJob.id);
    if (!userJobIds.length) {
        return;
    }

    const userQuizzes = await prisma.userQuiz.findMany({
        where: {userJobId: {in: userJobIds}},
        select: {id: true},
    });
    const userQuizIds = userQuizzes.map((quiz) => quiz.id);

    await prisma.$transaction(async (tx) => {
        if (userQuizIds.length) {
            await tx.currencyLedger.deleteMany({
                where: {
                    userId,
                    currency: CurrencyType.DIAMONDS,
                    refType: 'UserQuiz',
                    refId: {in: userQuizIds},
                },
            });
        }

        await tx.userQuestGroup.deleteMany({
            where: {
                userId,
                OR: [
                    {userJobId: {in: userJobIds}},
                    {userJobId: null},
                ],
            },
        });
        await tx.userQuest.deleteMany({where: {userId}});
        await tx.userJob.deleteMany({
            where: {id: {in: userJobIds}},
        });

        const remainingDiamonds = await tx.currencyLedger.aggregate({
            where: {
                userId,
                currency: CurrencyType.DIAMONDS,
            },
            _sum: {delta: true},
        });

        await tx.user.update({
            where: {id: userId},
            data: {diamonds: remainingDiamonds._sum.delta ?? 0},
        });
    });
};

const completePositioningQuizzes = async (
    targetId: string,
    userId: string,
    quizzesToComplete: number,
    strategyByQuestionId?: Map<string, AnswerStrategy>,
    defaultStrategy: AnswerStrategy = 'random',
) => {
    const completionTimes = buildSeedCompletionTimes(quizzesToComplete);
    for (let i = 0; i < quizzesToComplete; i += 1) {
        const quiz = await retrieveDailyQuizForJob(targetId, userId, LOCALE);
        if (!quiz) {
            throw new Error(`Quiz introuvable pour ${userId} (index ${i + 1}).`);
        }
        const answers = buildAnswerPayload(quiz, strategyByQuestionId, defaultStrategy);
        const doneAt = completionTimes[i] ?? DateTime.now().setZone(TIMEZONE).toUTC().toISO();
        await saveQuizAnswersAndComplete(targetId, quiz.id, userId, answers, doneAt, TIMEZONE, LOCALE);
    }
};

const ensureSeedUser = async (
    email: string,
    password: string,
    firstname: string,
    lastname: string,
    avatarUrl: string,
) => {
    const existing = await prisma.user.findUnique({
        where: {email},
    });
    const user = existing ?? (await register(email, undefined, undefined, password)).user;

    if (user.firstname !== firstname || user.lastname !== lastname || user.avatarUrl !== avatarUrl) {
        return prisma.user.update({
            where: {id: user.id},
            data: {firstname, lastname, avatarUrl},
        });
    }

    return user;
};

export async function seedBtsCielUsers() {
    const jobFamily = await prisma.jobFamily.findFirst({
        where: {name: JOB_FAMILY_NAME},
        select: {id: true, name: true},
    });
    if (!jobFamily) {
        throw new Error(`Famille de metiers introuvable: ${JOB_FAMILY_NAME}`);
    }

    const operateurJob = await prisma.job.findFirst({
        where: {slug: 'operateur-cybersecurite'},
        select: {id: true, title: true},
    });
    if (!operateurJob) {
        throw new Error('Metier introuvable pour operateur-cybersecurite.');
    }

    const canGenerateDaily = parseBooleanEnv(process.env.SEED_ENABLE_DAILY_QUIZZES);
    const resetExistingSeedState = shouldResetExistingSeedState();

    for (const userSeed of USERS) {
        const user = await ensureSeedUser(
            userSeed.email,
            userSeed.password,
            userSeed.firstname,
            userSeed.lastname,
            userSeed.avatarUrl,
        );

        if (resetExistingSeedState) {
            await resetSeedUserState(user.id, jobFamily.id, operateurJob.id);
        }

        await setCurrentUserJobFamily(user.id, jobFamily.id, LOCALE);

        const targetQuizzes = randomInt(1, 5);
        const quizzesToComplete = canGenerateDaily ? targetQuizzes : Math.min(targetQuizzes, 4);
        const isJonathan = userSeed.email === 'jonathan.dahissiho@murya.app';

        let familyStrategyByQuestionId: Map<string, AnswerStrategy> | undefined;
        let jobStrategyByQuestionId: Map<string, AnswerStrategy> | undefined;
        if (isJonathan) {
            familyStrategyByQuestionId = await buildJonathanStrategy(
                user.id,
                jobFamily.id,
                quizzesToComplete,
                'jobFamily',
            );
            jobStrategyByQuestionId = await buildJonathanStrategy(
                user.id,
                operateurJob.id,
                quizzesToComplete,
                'job',
            );
        }

        if (quizzesToComplete < targetQuizzes) {
            console.log(
                `WARN ${userSeed.email}: ${targetQuizzes} demandes, reduit a ${quizzesToComplete} (generation quotidienne non configuree).`,
            );
        }

        await completePositioningQuizzes(
            jobFamily.id,
            user.id,
            quizzesToComplete,
            familyStrategyByQuestionId,
            isJonathan ? 'correct' : 'random',
        );

        await completePositioningQuizzes(
            operateurJob.id,
            user.id,
            quizzesToComplete,
            jobStrategyByQuestionId,
            isJonathan ? 'correct' : 'random',
        );

        console.log(`Seeded ${quizzesToComplete} quizzes pour ${userSeed.email} (JobFamily + Job)`);
    }

    console.log('Seed BTS Ciel users termine');
}

if (require.main === module) {
    seedBtsCielUsers()
    .catch((err) => {
        console.error('Seed BTS Ciel users failed', err);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
}
