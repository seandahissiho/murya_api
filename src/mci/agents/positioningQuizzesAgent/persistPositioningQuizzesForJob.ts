// src/agents/positioningQuizzesAgent/persistPositioningQuizzesForJob.ts
import "dotenv/config";
import {BuiltQuizWithQuestions, JobWithCompetencies, QuestionWithResponses} from "./types";
import {buildAllPositioningQuizzesForJob} from "./buildAllPositioningQuizzesForJob";

const API_BASE_URL =
    process.env.API_BASE_URL!;

const API_KEY_HEADER_NAME = "x-api-key"; // adapte si besoin
const API_KEY_VALUE = process.env.MURYA_API_KEY ?? "";

function nowIso() {
    return new Date().toISOString();
}

export interface PersistResult {
    jobTitle: string;
    slug: string;
    quizzesCount: number;
    status: number;
    ok: boolean;
    url: string;
}

/**
 * Génère les 5 quizzes de positionnement pour un job
 * puis les envoie à l'API Murya :
 *
 * POST /jobs/:slug/positioning-quizzes
 *
 * Body = le résultat de buildAllPositioningQuizzesForJob
 */
export async function persistPositioningQuizzesForJob(
    slug: string,
    jobObject?: JobWithCompetencies
): Promise<PersistResult> {
    const globalStart = Date.now();
    console.log(
        `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] START for job "${slug}"`
    );

    // 1) Construire tous les quizzes de positionnement via l'agent 2
    const buildStart = Date.now();
    const quizzesResult = await buildAllPositioningQuizzesForJob(
        slug,
        jobObject
    );

    const buildDuration = Date.now() - buildStart;

    console.log(
        `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] Built ${quizzesResult.quizzes.length} quizzes for "${quizzesResult.jobTitle}" (${quizzesResult.slug}) in ${buildDuration} ms`
    );

    // 2) Appel API Murya
    const url = `${API_BASE_URL}/jobs/${encodeURIComponent(
        quizzesResult.slug
    )}/positioning-quizzes`;

    // 🔥 On retire les "id" des questions avant d'envoyer à Murya
    const sanitizedQuizzes = quizzesResult.quizzes.map((quiz: BuiltQuizWithQuestions) => {
        return {
            index: quiz.index,
            title: quiz.title,
            description: quiz.description,
            questions: quiz.questions.map((q: QuestionWithResponses) => {
                const { id, ...rest } = q; // on enlève l'id
                return rest;               // rest contient text, competencySlug, difficulty, timeLimitInSeconds, points, responses, etc.
            }),
        };
    });


    const payload = {
        jobTitle: quizzesResult.jobTitle,
        slug: quizzesResult.slug,
        quizzes: sanitizedQuizzes,
    };

    console.log(
        `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] POST ${url}`
    );
    console.log(
        `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] Payload summary: quizzes=${payload.quizzes.length}`
    );

    const fetchStart = Date.now();
    const res = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            ...(API_KEY_VALUE ? { [API_KEY_HEADER_NAME]: API_KEY_VALUE } : {}),
        },
        body: JSON.stringify(payload),
    });
    const fetchDuration = Date.now() - fetchStart;

    let responseText: string | null = null;

    if (!res.ok) {
        try {
            responseText = await res.text();
        } catch {
            responseText = null;
        }
        console.error(
            `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] ERROR POST ${url} status=${res.status} in ${fetchDuration} ms`
        );
        if (responseText) {
            console.error(
                `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] Response body: ${responseText}`
            );
        }

        const totalDuration = Date.now() - globalStart;

        throw new Error(
            `Failed to persist positioning quizzes for job "${quizzesResult.slug}" (status=${res.status}, totalDuration=${totalDuration} ms)`
        );
    }

    try {
        responseText = await res.text();
    } catch {
        responseText = null;
    }

    const totalDuration = Date.now() - globalStart;

    console.log(
        `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] SUCCESS POST ${url} status=${res.status} in ${fetchDuration} ms`
    );
    if (responseText) {
        console.log(
            `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] Response body: ${responseText}`
        );
    }

    console.log(
        `[Agent2][persistPositioningQuizzesForJob][${nowIso()}] END for job "${quizzesResult.jobTitle}" (${quizzesResult.slug}) -> quizzes=${quizzesResult.quizzes.length}, totalDuration=${totalDuration} ms`
    );

    return {
        jobTitle: quizzesResult.jobTitle,
        slug: quizzesResult.slug,
        quizzesCount: quizzesResult.quizzes.length,
        status: res.status,
        ok: res.ok,
        url,
    };
}
