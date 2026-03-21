// src/agents/positioning/generateResponsesForQuestion.ts
import {openai} from "../../lib/openai";
import {responsesForQuestionSchema, ResponsesForQuestionValidated,} from "./schemas";
import {QuestionCore, ResponseCore} from "./types";
import {ZodError} from "zod";
import {getChunksByCompetency, KBTaggedChunk} from "../../kb/getChunksByTags";
import {searchInKB} from "../../kb/searchInKB";

type GenerateResponsesInput = {
    jobTitle: string;
    jobSlug: string;
    jobDescription: string;
    competencyName: string;
    competencyDescription: string;
    competencySlug: string;
    question: QuestionCore;
};

async function buildKnowledgeBaseContext(
    jobTitle: string,
    jobSlug: string,
    competencyName: string,
    competencySlug: string,
    competencyDescription: string,
    question: QuestionCore
): Promise<string> {
    let kbChunks: any = await getChunksByCompetency(competencySlug, 8);

    if (kbChunks.length === 0) {
        const searchQuery = `Passages utiles pour générer des réponses QCM (${jobTitle}, compétence ${competencyName}/${competencySlug}) : ${competencyDescription}. Question: ${question.text}`;

        const searchResults = await searchInKB({
            query: searchQuery,
            topK: 8,
            tagFilters: { jobs: [jobSlug], competencies: [competencySlug] },
        });

        kbChunks = searchResults.map((r, idx) => ({
            chunkId: r.chunkId,
            documentId: r.documentId,
            documentTitle: r.documentTitle,
            indexInDoc: idx,
            text: r.text,
            tags: { jobTags: [jobSlug], competencyTags: [competencySlug] },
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

export async function generateResponsesForQuestion(
    input: GenerateResponsesInput
): Promise<ResponseCore[]> {
    const {
        jobTitle,
        jobSlug,
        jobDescription,
        competencyName,
        competencyDescription,
        competencySlug,
        question,
    } = input;

    const kbContext = await buildKnowledgeBaseContext(
        jobTitle,
        jobSlug,
        competencyName,
        competencySlug,
        competencyDescription,
        question
    );

    const systemPrompt = `
Tu es un expert en pédagogie.
Pour une question donnée, tu dois générer 4 propositions de réponse :
exactement 1 correcte et 3 distracteurs plausibles.
`.trim();

    const rulesPrompt = `
MÉTIER :
- ${jobTitle}
- Description : ${jobDescription}

COMPÉTENCE :
- ${competencyName}
- slug: ${competencySlug}
- Description : ${competencyDescription}

QUESTION :
- id: ${question.id}
- difficulty: ${question.difficulty}
- text: ${question.text}
- time limit (seconds): ${question.timeLimitInSeconds}

CONTEXTE KB (extraits pertinents) :
${kbContext}

CONTRAT JSON :

{
  "questionId": "string",
  "questionText": "string",
  "difficulty": "EASY|MEDIUM|DIFFICULT|EXPERT",
  "competencySlug": "string (slug de la compétence snake_case)",
  "responses": [
    {
      "text": "string (max 100 caractères, formulation concise adaptée à un QCM)",
      "isCorrect": true|false,
      "metadata": null
    },
    {
      "text": "string (max 100 caractères, formulation concise adaptée à un QCM)",
      "isCorrect": true|false,
      "metadata": null
    },
    {
      "text": "string (max 100 caractères, formulation concise adaptée à un QCM)",
      "isCorrect": true|false,
      "metadata": null
    },
    {
      "text": "string (max 100 caractères, formulation concise adaptée à un QCM)",
      "isCorrect": true|false,
      "metadata": null
    },
  ]
}

RÈGLES :

1. EXACTEMENT 1 réponse doit avoir "isCorrect": true.
2. Les 3 autres doivent être fausses mais PLAUSIBLES.
3. L'ambiguïté doit augmenter avec la difficulté :
   - EASY : distracteurs assez clairement faux.
   - MEDIUM : distracteurs crédibles mais avec un défaut important.
   - DIFFICULT / EXPERT : distracteurs très proches de la bonne réponse
     (nuance, détail, condition manquante, etc.).
4. Réponses courtes, claires, en français, chacune faisant au maximum 100 caractères.
`.trim();

    const maxRetries = 50;

    const errorLogs: string[] = [];

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const errorContext = errorLogs.length > 0 ? `\nContexte des erreurs précédentes:\n${errorLogs.join("\n")}` : "";

        const messages: any = [
            {role: "system", content: systemPrompt},
            {role: "user", content: rulesPrompt},
        ].concat(errorLogs.length > 0 ? [{role: "user", content: errorContext}] : []);
        const completion = await openai.chat.completions.create({
            model: "gpt-5.1",
            messages: messages,
            temperature: 0.6,
        });

        let raw = completion.choices[0]?.message?.content || "";
        raw = raw.trim();
        if (raw.startsWith("```")) {
            raw = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
        }

        let parsed: any;
        try {
            parsed = JSON.parse(raw);
        } catch (e: any) {
            errorLogs.push(e.toString());
            console.error(
                `Erreur parse JSON responses (tentative ${attempt}/${maxRetries}):`,
                e
            );
            console.error("Brut:", raw);
            if (attempt === maxRetries) {
                console.warn(
                    `Skip génération de réponses pour la question ${question.id}: JSON invalide après ${maxRetries} tentatives.`
                );
                return []; // ⬅️ on renvoie un tableau vide
                // throw new Error(
                //     `LLM returned invalid JSON for responses after ${maxRetries} attempts`
                // );
            }
            continue;
        }

        try {
            const validated = responsesForQuestionSchema.parse(
                parsed
            ) as ResponsesForQuestionValidated;

            const responses: ResponseCore[] = validated.responses.map((r: any) => ({
                text: r.text,
                isCorrect: r.isCorrect,
                metadata: r.metadata ?? null,
            }));

            return responses;
        } catch (error) {
            if (error instanceof ZodError) {
                errorLogs.push(error.message);
                console.warn(
                    `Validation Zod échouée pour les réponses (tentative ${attempt}/${maxRetries}):`,
                    error.message
                );
                if (attempt === maxRetries) {
                    console.warn(
                        `Skip génération de réponses pour la question ${question.id}: JSON invalide après ${maxRetries} tentatives.`
                    );
                    return []; // ⬅️ on renvoie un tableau vide
                    // throw error;
                }
                continue;
            }
            return []; // ⬅️ on renvoie un tableau vide
            // throw error;
        }
    }
    console.warn(
        `Skip génération de réponses pour la question ${question.id}: JSON invalide après ${maxRetries} tentatives.`
    );
    return []; // ⬅️ on renvoie un tableau vide

    // throw new Error(
    //     `Failed to generate responses after ${maxRetries} attempts`
    // );
}
