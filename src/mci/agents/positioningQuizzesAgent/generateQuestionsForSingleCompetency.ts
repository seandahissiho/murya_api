import { ZodError } from "zod";
import { openai } from "../../lib/openai";
import { Difficulty } from "./difficulty";
import {
    QuestionsForOneCompetencyValidated,
    questionsForOneCompetencySchema,
} from "./schemas";
import {
    LoadedPositioningScope,
    PositioningScopeCompetency,
} from "./types";

export interface QuestionCoreRaw {
    text: string;
    competencySlug: string;
    difficulty: Difficulty;
    timeLimitInSeconds: number;
}

type GenerateQuestionsForSingleCompetencyInput = {
    scope: LoadedPositioningScope;
    competency: PositioningScopeCompetency;
    kbContext: string;
};

export async function generateQuestionsForSingleCompetency(
    input: GenerateQuestionsForSingleCompetencyInput,
): Promise<QuestionCoreRaw[]> {
    const { scope, competency, kbContext } = input;

    const systemPrompt = `
Tu es un expert en pédagogie et en conception de questions de quiz métiers.
Ta mission : générer uniquement les 4 variantes de questions pour une compétence précise.
`.trim();

    const rulesPrompt = `
CONTEXTE KB (extraits pertinents) :
${kbContext}

SCOPE :
- kind: ${scope.kind}
- title: ${scope.title}
- slug: ${scope.slug}
- description: ${scope.description}

COMPÉTENCE CIBLE :
- slug: ${competency.slug}
- name: ${competency.name}
- description: ${competency.description}
- acquisitionLevel: ${competency.acquisitionLevel ?? "MEDIUM"}

CONTRAT JSON À RESPECTER :

{
  "scopeTitle": "string",
  "scopeSlug": "string",
  "competency": {
    "slug": "string",
    "name": "string",
    "description": "string"
  },
  "questions": [
    {
      "competencySlug": "string",
      "difficulty": "EASY|MEDIUM|DIFFICULT|EXPERT",
      "text": "string",
      "averageAnswerTimeSeconds": 10
    }
  ]
}

RÈGLES :

1. Génère exactement 4 questions pour la compétence "${competency.slug}".
2. Génère exactement 1 question par difficulté : EASY, MEDIUM, DIFFICULT, EXPERT.
3. Toutes les questions doivent garder "competencySlug" = "${competency.slug}".
4. Les questions sont en français, concises, adaptées à un QCM, sans proposer de réponse.
5. "text" doit faire 150 caractères maximum.
6. "averageAnswerTimeSeconds" doit être un entier entre 10 et 60.
7. La difficulté doit monter de façon claire entre EASY et EXPERT.

Réponds uniquement avec le JSON final.
`.trim();

    const maxRetries = 5;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const completion = await openai.chat.completions.create({
            model: "gpt-5.1",
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: rulesPrompt },
            ],
            temperature: 0,
        });

        let raw = completion.choices[0]?.message?.content ?? "";
        raw = raw.trim();
        if (raw.startsWith("```")) {
            raw = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch (error) {
            if (attempt === maxRetries) {
                throw new Error(
                    `LLM returned invalid JSON for questions of competency "${competency.slug}" after ${maxRetries} attempts`,
                );
            }
            continue;
        }

        try {
            const validated = questionsForOneCompetencySchema.parse(
                parsed,
            ) as QuestionsForOneCompetencyValidated;

            return validated.questions.map((question) => ({
                text: question.text,
                competencySlug: question.competencySlug,
                difficulty: question.difficulty,
                timeLimitInSeconds: question.averageAnswerTimeSeconds,
            }));
        } catch (error) {
            if (error instanceof ZodError) {
                if (attempt === maxRetries) {
                    throw error;
                }
                continue;
            }
            throw error;
        }
    }

    throw new Error(
        `Failed to generate questions for competency "${competency.slug}" after ${maxRetries} attempts`,
    );
}
