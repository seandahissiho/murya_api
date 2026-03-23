import { ZodError } from "zod";
import { openai } from "../../lib/openai";
import {
    ResponsesForCompetencyValidated,
    responsesForCompetencySchema,
} from "./schemas";
import {
    LoadedPositioningScope,
    QuestionCore,
    ResponseCore,
    PositioningScopeCompetency,
} from "./types";

type GenerateResponsesForCompetencyInput = {
    scope: LoadedPositioningScope;
    competency: PositioningScopeCompetency;
    questions: QuestionCore[];
    kbContext: string;
};

function validateBatchAgainstInput(
    inputQuestions: QuestionCore[],
    validated: ResponsesForCompetencyValidated,
): Map<string, ResponseCore[]> {
    const expectedById = new Map(
        inputQuestions.map((question) => [question.id, question]),
    );

    const responsesByQuestionId = new Map<string, ResponseCore[]>();

    for (const question of validated.questions) {
        const expected = expectedById.get(question.questionId);
        if (!expected) {
            throw new Error(
                `Responses batch references unknown question "${question.questionId}"`,
            );
        }

        if (expected.difficulty !== question.difficulty) {
            throw new Error(
                `Responses batch difficulty mismatch for question "${question.questionId}"`,
            );
        }

        responsesByQuestionId.set(
            question.questionId,
            question.responses.map((response) => ({
                text: response.text,
                isCorrect: response.isCorrect,
                metadata: response.metadata ?? null,
            })),
        );
    }

    if (responsesByQuestionId.size !== inputQuestions.length) {
        throw new Error(
            `Responses batch must cover exactly ${inputQuestions.length} questions`,
        );
    }

    return responsesByQuestionId;
}

export async function generateResponsesForCompetency(
    input: GenerateResponsesForCompetencyInput,
): Promise<Map<string, ResponseCore[]>> {
    const { scope, competency, questions, kbContext } = input;

    const questionsSummary = questions
        .map(
            (question) => [
                `- questionId: ${question.id}`,
                `  difficulty: ${question.difficulty}`,
                `  text: ${question.text}`,
                `  timeLimitInSeconds: ${question.timeLimitInSeconds}`,
            ].join("\n"),
        )
        .join("\n");

    const systemPrompt = `
Tu es un expert en pédagogie.
Pour un lot de 4 questions d'une même compétence, tu dois générer les réponses QCM.
`.trim();

    const rulesPrompt = `
SCOPE :
- kind: ${scope.kind}
- title: ${scope.title}
- slug: ${scope.slug}
- description: ${scope.description}

COMPÉTENCE :
- slug: ${competency.slug}
- name: ${competency.name}
- description: ${competency.description}

QUESTIONS :
${questionsSummary}

CONTEXTE KB (extraits pertinents) :
${kbContext}

CONTRAT JSON :

{
  "competencySlug": "string",
  "questions": [
    {
      "questionId": "string",
      "difficulty": "EASY|MEDIUM|DIFFICULT|EXPERT",
      "responses": [
        {
          "text": "string",
          "isCorrect": true,
          "metadata": null
        }
      ]
    }
  ]
}

RÈGLES :

1. Génère exactement 4 blocs, un par question fournie.
2. Chaque bloc doit garder le bon "questionId" et la bonne "difficulty".
3. Chaque question doit avoir exactement 4 réponses.
4. Exactement 1 réponse correcte par question.
5. Les 3 distracteurs doivent être plausibles et la difficulté doit croître avec la question.
6. Toutes les réponses sont en français et font 100 caractères maximum.

Réponds uniquement avec le JSON final.
`.trim();

    const maxRetries = 5;
    const previousErrors: string[] = [];

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const completion = await openai.chat.completions.create({
            model: "gpt-5.1",
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: rulesPrompt },
                ...(previousErrors.length > 0
                    ? [
                        {
                            role: "user" as const,
                            content: `Corrige les erreurs suivantes :\n${previousErrors.join("\n")}`,
                        },
                    ]
                    : []),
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
            previousErrors.push("JSON invalide");
            if (attempt === maxRetries) {
                throw new Error(
                    `LLM returned invalid JSON for responses of competency "${competency.slug}" after ${maxRetries} attempts`,
                );
            }
            continue;
        }

        try {
            const validated = responsesForCompetencySchema.parse(
                parsed,
            ) as ResponsesForCompetencyValidated;

            if (validated.competencySlug !== competency.slug) {
                throw new Error(
                    `Responses batch competencySlug "${validated.competencySlug}" must equal "${competency.slug}"`,
                );
            }

            return validateBatchAgainstInput(questions, validated);
        } catch (error) {
            if (error instanceof ZodError || error instanceof Error) {
                previousErrors.push(error.message);
                if (attempt === maxRetries) {
                    throw error;
                }
                continue;
            }
            throw error;
        }
    }

    throw new Error(
        `Failed to generate responses for competency "${competency.slug}" after ${maxRetries} attempts`,
    );
}

export async function generateResponsesForQuestion(input: {
    scope: LoadedPositioningScope;
    competency: PositioningScopeCompetency;
    question: QuestionCore;
    kbContext: string;
}): Promise<ResponseCore[]> {
    throw new Error(
        `generateResponsesForQuestion is deprecated for positioning quizzes. Use generateResponsesForCompetency for competency "${input.competency.slug}".`,
    );
}
