// src/kb/answerFromKB.ts
import { litellmClient } from "../llm/litellm-adapter";
import { searchInKB } from "./searchInKB";

export type AnswerFromKBInput = {
    query: string;
    topK?: number; // nb de chunks de contexte
};

export type AnswerFromKBResult = {
    answer: string;
    usedChunks: {
        documentTitle: string;
        chunkId: string;
        score: number;
        excerpt: string;
    }[];
};

/**
 * Mini agent RAG générique :
 * - utilise searchInKB pour récupérer des chunks pertinents
 * - passe les chunks + la question au LLM
 * - renvoie une réponse basée sur la KB
 */
export async function answerFromKB(
    input: AnswerFromKBInput
): Promise<AnswerFromKBResult> {
    const { query, topK = 5 } = input;

    if (!query || query.trim().length === 0) {
        throw new Error("Query is empty");
    }

    // 1) Récupérer les meilleurs chunks de la KB
    const kbResults = await searchInKB({ query, topK });

    if (kbResults.length === 0) {
        return {
            answer:
                "Je n'ai actuellement aucune connaissance enregistrée dans la base de connaissances pour répondre à cette question.",
            usedChunks: [],
        };
    }

    // 2) Construire le contexte texte pour le prompt
    const contextBlocks = kbResults.map((r, idx) => {
        const excerpt =
            r.text.length > 600 ? r.text.slice(0, 600) + "..." : r.text;

        return [
            `# Passage ${idx + 1}`,
            `Document: ${r.documentTitle}`,
            `Score: ${r.score.toFixed(4)}`,
            ``,
            excerpt,
        ].join("\n");
    });

    const contextText = contextBlocks.join("\n\n-----------------------------\n\n");

    // 3) Appel du LLM avec un prompt RAG strict
    const systemPrompt = `
Tu es un expert métier qui répond uniquement à partir des passages fournis dans le contexte.
Règles strictes :
- Ne PAS inventer d'informations qui ne sont pas dans le contexte.
- Si le contexte ne permet pas de répondre clairement, tu le dis explicitement.
- Tu peux synthétiser, reformuler, structurer, donner des exemples, mais toujours à partir du contexte.
- Réponds en français, de manière claire et pédagogique.
`.trim();

    const userPrompt = `
Question utilisateur :
"${query}"

Contexte (extraits de la base de connaissances) :
${contextText}

Consigne :
En t'appuyant uniquement sur ce contexte, réponds à la question de façon claire et structurée.
Si certaines parties de la réponse ne sont pas couvertes par le contexte, précise-le.
`.trim();

    let answer: string;
    try {
        answer = await litellmClient.chat([
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
        ], {
            temperature: 0.3,
        });
    } catch (error) {
        console.error("[answerFromKB] LLM call failed", error);
        answer = "Je n'ai pas pu générer de réponse à partir de la base de connaissances.";
    }

    // 4) Préparer un retour avec les chunks utilisés (pour debug / UI)
    const usedChunks = kbResults.map((r) => ({
        documentTitle: r.documentTitle,
        chunkId: r.chunkId,
        score: r.score,
        excerpt: r.text.length > 300 ? r.text.slice(0, 300) + "..." : r.text,
    }));

    return {
        answer,
        usedChunks,
    };
}
