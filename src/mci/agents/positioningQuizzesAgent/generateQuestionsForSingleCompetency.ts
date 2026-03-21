// src/agents/positioning/generateQuestionsForSingleCompetency.ts
import {openai} from "../../lib/openai";
import {questionsForOneCompetencySchema, QuestionsForOneCompetencyValidated,} from "./schemas";
import {BackendCompetency, JobWithCompetencies} from "./types";
import {Difficulty} from "./difficulty";
import {ZodError} from "zod";
import {getChunksByCompetency, KBTaggedChunk} from "../../kb/getChunksByTags";
import {searchInKB} from "../../kb/searchInKB";

export interface QuestionCoreRaw {
    text: string;
    competencySlug: string;
    difficulty: Difficulty;
    timeLimitInSeconds: number;
}

async function buildKnowledgeBaseContext(
    job: JobWithCompetencies,
    competency: BackendCompetency
): Promise<string> {
    let kbChunks: any = await getChunksByCompetency(competency.slug, 8);

    if (kbChunks.length === 0) {
        const searchQuery = `Contexte métier pour ${job.jobTitle}, compétence ${competency.name} (${competency.slug}): ${competency.description}`;

        const searchResults = await searchInKB({
            query: searchQuery,
            topK: 10,
            tagFilters: { jobs: [job.slug], competencies: [competency.slug] },
        });

        kbChunks = searchResults.map((r, idx) => ({
            chunkId: r.chunkId,
            documentId: r.documentId,
            documentTitle: r.documentTitle,
            indexInDoc: idx,
            text: r.text,
            tags: { jobTags: [job.slug], competencyTags: [competency.slug] },
        }));
    }

    const contextBlocks = kbChunks.map((chunk: KBTaggedChunk, idx: number) => {
        const excerpt =
            chunk.text.length > 900 ? `${chunk.text.slice(0, 900)}...` : chunk.text;

        return [
            `# Passage ${idx + 1}`,
            `Document: ${chunk.documentTitle}`,
            ``,
            excerpt,
        ].join("\n");
    });

    return (
        contextBlocks.join("\n\n-----------------------------\n\n") ||
        "(Aucun contexte spécifique n'est disponible, base-toi sur ta connaissance métier générale.)"
    );
}

export async function generateQuestionsForSingleCompetency(
    job: JobWithCompetencies,
    competency: BackendCompetency
): Promise<QuestionCoreRaw[]> {
    const kbContext = await buildKnowledgeBaseContext(job, competency);

    const systemPrompt = `
Tu es un expert en pédagogie et en conception de questions de quiz pour des métiers.
Ta mission : générer UNIQUEMENT des questions (sans réponses) pour UNE compétence précise d'un métier.
`.trim();

    const rulesPrompt = `
CONTEXTE KB (extraits pertinents) :
${kbContext}

MÉTIER :
- ${job.jobTitle}
- Description : ${job.jobDescription}

COMPÉTENCE CIBLE :
- slug: ${competency.slug} (slug de la compétence!!!, snake_case)
- name: ${competency.name}
- description: ${competency.description}

CONTRAT JSON À RESPECTER :

{
  "jobTitle": "string",
  "slug": "string",
  "competency": {
    "slug": "string (slug de la compétence, snake_case identique à celui fourni!!!)",
    "name": "string",
    "description": "string"
  },
  "questions": [
    {
      "competencySlug": "string (slug, snake_case identique à celui fourni!!!)",
      "difficulty": "EASY|MEDIUM|DIFFICULT|EXPERT",
      "text": "string (énoncé de la question de QCM en français, max 150 caractères)",
      "averageAnswerTimeSeconds": "integer (temps moyen estimé en secondes pour répondre au QCM)"
    }
  ]
}

RÈGLES :

1. POUR CETTE COMPÉTENCE UNIQUEMENT (slug="${competency.slug}") :
   - Génère EXACTEMENT 4 questions :
     - 1 question avec difficulty = "EASY"
     - 1 question avec difficulty = "MEDIUM"
     - 1 question avec difficulty = "DIFFICULT"
     - 1 question avec difficulty = "EXPERT"
   - Pour TOUTES les questions, "competencySlug" doit être exactement "${competency.slug}".

2. QUESTIONS :
   - Toutes les questions sont destinées à un QCM : énoncé concis et sans réponse incluse.
   - "text" doit être une question claire, en français, liée à cette compétence, et faire 150 caractères maximum.
   - EASY : cas simple, peu ambigu, contexte basique.
   - MEDIUM : situation réaliste, quelques pièges.
   - DIFFICULT : cas complexe, plusieurs paramètres / contraintes.
   - EXPERT : cas très subtil, orientation stratégie / arbitrage difficile.
   - Pour chaque question, fournis "averageAnswerTimeSeconds" : le temps moyen estimé (en secondes, valeur entière entre 10 et 60) qu’une personne du niveau correspondant mettrait pour répondre au QCM.

3. MÉTIER :
   - "jobTitle" = "${job.jobTitle}"
   - "slug" = "${job.slug}"

Réponds UNIQUEMENT avec le JSON final, sans texte autour.
`.trim();

    const maxRetries = 5;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const completion = await openai.chat.completions.create({
            model: "gpt-5.1",
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: rulesPrompt },
            ],
            temperature: 0.5,
        });

        let raw = completion.choices[0]?.message?.content || "";
        raw = raw.trim();
        if (raw.startsWith("```")) {
            raw = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
        }

        let parsed: any;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            console.error(
                `Erreur parse JSON pour les questions de la compétence "${competency.slug}" (tentative ${attempt}/${maxRetries}):`,
                e
            );
            console.error("Brut:", raw);
            if (attempt === maxRetries) {
                throw new Error(
                    `LLM returned invalid JSON for questions of competency "${competency.slug}" after ${maxRetries} attempts`
                );
            }
            continue;
        }

        try {
            const validated = questionsForOneCompetencySchema.parse(
                parsed
            ) as QuestionsForOneCompetencyValidated;

            const questions: QuestionCoreRaw[] = validated.questions.map((q) => ({
                text: q.text,
                competencySlug: q.competencySlug,
                difficulty: q.difficulty as Difficulty,
                timeLimitInSeconds: q.averageAnswerTimeSeconds,
            }));

            return questions;
        } catch (error) {
            if (error instanceof ZodError) {
                console.warn(
                    `Validation Zod échouée pour la compétence "${competency.slug}" (tentative ${attempt}/${maxRetries}):`,
                    error.message
                );
                if (attempt === maxRetries) {
                    throw error;
                }
                continue;
            }
            throw error;
        }
    }

    throw new Error(
        `Failed to generate questions for competency "${competency.slug}" after ${maxRetries} attempts`
    );
}
