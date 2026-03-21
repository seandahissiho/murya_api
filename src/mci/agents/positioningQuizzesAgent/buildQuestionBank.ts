// src/agents/positioning/buildQuestionBank.ts
import { PositioningDifficulty } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { getJobWithCompetencies } from "./jobRepo";
import { generateQuestionsForJob } from "./generateQuestionsForJob";
import {
    JobWithCompetencies,
    QuestionBankJson,
    QuestionCore,
    QuestionWithResponses,
} from "./types";
import { DIFFICULTY_POINTS } from "./difficulty";
import { generateResponsesForQuestion } from "./generateResponsesForQuestion";

function nowIso() {
    return new Date().toISOString();
}

export async function buildQuestionBankJson(
    slug: string,
    jobObject?: JobWithCompetencies
): Promise<QuestionBankJson> {
    const globalStart = Date.now();
    console.log(
        `[Agent2][buildQuestionBankJson][${nowIso()}] START for job "${slug}"`
    );

    // 0) Récupérer le job + compétences
    const jobFetchStart = Date.now();
    const job = jobObject ?? await getJobWithCompetencies(slug);
    const jobFetchDuration = Date.now() - jobFetchStart;

    console.log(
        `[Agent2][buildQuestionBankJson][${nowIso()}] Loaded job "${job.jobTitle}" (${job.slug}) with ${job.competencies.length} competencies in ${jobFetchDuration} ms`
    );

    // 1) Générer toutes les questions (sans réponses)
    const questionsStart = Date.now();
    const questionCores: QuestionCore[] = await generateQuestionsForJob(slug, job);
    const questionsDuration = Date.now() - questionsStart;

    console.log(
        `[Agent2][buildQuestionBankJson][${nowIso()}] Generated ${questionCores.length} questions (without answers) in ${questionsDuration} ms`
    );

    // Map slug -> compétence pour donner contexte à l’agent réponses
    const competencyBySlug = new Map(
        job.competencies.map((c) => [c.slug, c])
    );

    const questionsWithResponses: QuestionWithResponses[] = [];

    // 2) Pour chaque question, générer les réponses
    let idx = 0;
    const responsesGlobalStart = Date.now();

    for (const q of questionCores) {
        idx++;
        const qStart = Date.now();

        const comp: any = competencyBySlug.get(q.competencySlug);
        if (!comp) {
            console.error(
                `[Agent2][buildQuestionBankJson][${nowIso()}] ERROR: No competency found for slug "${q.competencySlug}" while generating responses (questionId=${q.id})`
            );
            throw new Error(
                `No competency found for slug "${q.competencySlug}" while generating responses`
            );
        }

        console.log(
            `[Agent2][buildQuestionBankJson][${nowIso()}] [Q ${idx}/${questionCores.length}] Generating responses for question "${q.id}" (slug="${q.competencySlug}", difficulty="${q.difficulty}")`
        );

        const responses = await generateResponsesForQuestion({
            jobTitle: job.jobTitle,
            jobSlug: job.slug,
            jobDescription: job.jobDescription,
            competencyName: comp.name,
            competencyDescription: comp.description,
            competencySlug: comp.slug,
            question: q,
        });

        const qDuration = Date.now() - qStart;
        console.log(
            `[Agent2][buildQuestionBankJson][${nowIso()}] [Q ${idx}/${questionCores.length}] Done question "${q.id}" -> ${responses.length} responses in ${qDuration} ms`
        );

        if (responses.length === 4) {
            questionsWithResponses.push({
                id: q.id,
                text: q.text,
                competencySlug: q.competencySlug,
                competencyLevel: comp.acquisitionLevel ?? null,
                difficulty: q.difficulty,
                timeLimitInSeconds: q.timeLimitInSeconds, // DIFFICULTY_TIME_LIMIT[q.difficulty],
                points: DIFFICULTY_POINTS[q.difficulty],
                mediaUrl: null,
                metadata: null,
                responses,
            });
        }
    }

    const responsesGlobalDuration = Date.now() - responsesGlobalStart;
    console.log(
        `[Agent2][buildQuestionBankJson][${nowIso()}] Generated responses for ${questionsWithResponses.length} questions in ${responsesGlobalDuration} ms`
    );

    // 3) QuestionBankJson finale
    const bank: QuestionBankJson = {
        jobTitle: job.jobTitle,
        slug: job.slug,
        questions: questionsWithResponses,
    };

    // Stats de répartition des difficultés
    const diffCounts: Record<string, number> = {};
    for (const q of bank.questions) {
        diffCounts[q.difficulty] = (diffCounts[q.difficulty] || 0) + 1;
    }

    await persistQuestionBank(bank);

    const totalDuration = Date.now() - globalStart;
    console.log(
        `[Agent2][buildQuestionBankJson][${nowIso()}] END for job "${job.jobTitle}" (${job.slug})`
    );
    console.log(
        `[Agent2][buildQuestionBankJson][${nowIso()}] Summary: ${bank.questions.length} questions, difficulties=${JSON.stringify(
            diffCounts
        )}, totalDuration=${totalDuration} ms`
    );

    return bank;
}

async function persistQuestionBank(bank: QuestionBankJson) {
    const persistStart = Date.now();
    console.log(
        `[Agent2][buildQuestionBankJson][${nowIso()}] Persisting question bank for job "${bank.slug}" (${bank.questions.length} questions)`
    );

    await prisma.$transaction(async (tx) => {
        await tx.positioningResponse.deleteMany({
            where: { question: { jobSlug: bank.slug } },
        });
        await tx.positioningQuestion.deleteMany({
            where: { jobSlug: bank.slug },
        });

        for (const q of bank.questions) {
            await tx.positioningQuestion.create({
                data: {
                    id: q.id,
                    jobSlug: bank.slug,
                    jobTitle: bank.jobTitle,
                    competencySlug: q.competencySlug,
                    difficulty: q.difficulty as PositioningDifficulty,
                    text: q.text,
                    timeLimitInSeconds: q.timeLimitInSeconds,
                    points: q.points,
                    mediaUrl: q.mediaUrl,
                    metadata: q.metadata ?? undefined,
                    responses: {
                        create: q.responses.map((r) => ({
                            text: r.text,
                            isCorrect: r.isCorrect,
                            metadata: r.metadata ?? undefined,
                        })),
                    },
                },
            });
        }
    });

    const duration = Date.now() - persistStart;
    console.log(
        `[Agent2][buildQuestionBankJson][${nowIso()}] Persisted question bank for "${bank.slug}" in ${duration} ms`
    );
}
