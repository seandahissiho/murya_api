import {getJobWithCompetencies} from "./jobRepo";
import {JobWithCompetencies, QuestionCore} from "./types";
import {generateQuestionsForSingleCompetency, QuestionCoreRaw,} from "./generateQuestionsForSingleCompetency";

function nowIso() {

    return new Date().toISOString();
}

export async function generateQuestionsForJob(
    slug: string,
    jobObject?: JobWithCompetencies
): Promise<QuestionCore[]> {

    const globalStart = Date.now();
    console.log(
        `[Agent2][generateQuestionsForJob][${nowIso()}] START for job "${slug}"`
    );

    // 1) Récupérer le job + les compétences via l'API Murya
    const job = jobObject ?? await getJobWithCompetencies(slug);
    console.log(
        `[Agent2][generateQuestionsForJob][${nowIso()}] Loaded job "${job.jobTitle}" (${job.slug}) with ${job.competencies.length} competencies`
    );

    const allQuestions: QuestionCore[] = [];
    let counter = 1;

    // 2) Boucle sur chaque compétence, appelée une par une
    for (let i = 0; i < job.competencies.length; i++) {
        const competency = job.competencies[i];
        const compStart = Date.now();

        console.log(
            `[Agent2][generateQuestionsForJob][${nowIso()}] [${i + 1}/${
                job.competencies.length
            }] Generating questions for competency "${competency.slug}" ("${
                competency.name
            }")`
        );

        const rawQuestions: QuestionCoreRaw[] =
            await generateQuestionsForSingleCompetency(job, competency);

        const compDuration = Date.now() - compStart;
        console.log(
            `[Agent2][generateQuestionsForJob][${nowIso()}] [${i + 1}/${
                job.competencies.length
            }] Done competency "${competency.slug}" -> ${
                rawQuestions.length
            } questions in ${compDuration} ms`
        );

        for (const q of rawQuestions) {
            allQuestions.push({
                id: `q_${String(counter++).padStart(4, "0")}`,
                text: q.text,
                competencySlug: q.competencySlug,
                difficulty: q.difficulty,
                timeLimitInSeconds: q.timeLimitInSeconds,
            });
        }
    }

    const totalDuration = Date.now() - globalStart;
    console.log(
        `[Agent2][generateQuestionsForJob][${nowIso()}] END for job "${job.jobTitle}" (${job.slug}) -> ${allQuestions.length} questions generated in ${totalDuration} ms`
    );

    return allQuestions;
}
