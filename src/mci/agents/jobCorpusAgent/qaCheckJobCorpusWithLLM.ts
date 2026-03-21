import {JobJsonValidated} from "./schema";
import {QA_SUCCESS_TOKEN, QaCheckResult} from "./types";
import {openai} from "../../lib/openai";

// Type de la réponse attendue du LLM
type LlmQaResponse = {
    all_rules_respected: boolean;
    violations?: string[];
};

export async function qaCheckJobCorpusWithLLM(
    job: JobJsonValidated,
): Promise<QaCheckResult> {
    const rulesToCheck = `
TU NE VÉRIFIES QUE LES RÈGLES SUIVANTES :

1. VERBES D'ACTION (TAXONOMIE DE BLOOM)
- Le champ "name" de chaque compétence doit commencer par un verbe d'action en français,
  cohérent avec la taxonomie de Bloom (Définir, Adapter, Analyser, Diagnostiquer, Coordonner,
  Promouvoir, Concevoir, Évaluer, Mesurer, etc.).
- Si le "name" ne commence pas clairement par un verbe d'action, c'est une violation.

2. GÉNÉRICITÉ DES COMPÉTENCES
- Les "name" et "slug" doivent décrire des compétences GÉNÉRIQUES, réutilisables dans
  différents contextes, et non des cas ultra-contextuels ou trop spécifiques. ("slug" et "name" peuvent être différents, mais le sens doit rester comparable.)
- Si une compétence reste valable en enlevant un complément de contexte comme
  "du_contenu", "du_produit", "du_service", "de_l_equipe", "de_la_marque", "_frontend", "_backend" (ou tous les équivalents), alors ce complément ne doit PAS apparaître dans le "slug".
- Signale une violation si un "slug" est inutilement spécifique ou embarque un contexte
  qui devrait être dans la description.

3. COHÉRENCE SÉMANTIQUE LOCALE
- Dans une même sous-famille, il ne doit pas y avoir deux compétences dont le sens
  est quasiment identique (doublon sémantique évident), même si le wording change légèrement.
- Le niveau de granularité des compétences doit rester cohérent à l'intérieur
  d'une même sous-famille :
  - éviter une compétence beaucoup trop générique au milieu de compétences très détaillées,
    ou l'inverse.
- Signale une violation si :
  - tu identifies des doublons de sens évidents dans une même sous-famille ;
  - tu identifies une compétence dont la granularité est manifestement incohérente
    avec les autres compétences de la même sous-famille. ("slug" et "name" peuvent être différents, mais le sens doit rester comparable.)
`.trim();

    const systemPrompt = `
Tu es un expert en modélisation de compétences et en contrôle qualité.

CONTEXTE :
- L'objet JSON que tu reçois a déjà été VALIDÉ par un schéma Zod.

TON RÔLE :
- Tu fais UNIQUEMENT une REVUE QUALITÉ SÉMANTIQUE sur les règles listées
  dans "RÈGLES À VÉRIFIER PAR LE LLM (COMPLÉMENTAIRES À ZOD)".
- Tu NE DOIS PAS :
  - corriger ou réécrire l'objet JSON ;
  - proposer une nouvelle version du JSON ;
  - inventer de nouvelles compétences ;
  - déclarer des violations sur les règles déjà garanties par Zod
    (structure, nombres, unicité des slugs, etc.).

FORMAT DE SORTIE OBLIGATOIRE (JSON UNIQUEMENT) :

- Tu dois TOUJOURS répondre avec un JSON STRICTEMENT valide de la forme :

  {
    "all_rules_respected": true
  }

  ou

  {
    "all_rules_respected": false,
    "violations": [
      "description courte d'une règle non respectée",
      "description d'une autre règle non respectée"
    ]
  }

- Si toutes les règles SÉMANTIQUES que tu dois vérifier sont respectées :
  - "all_rules_respected" = true
  - NE PAS inclure "violations".

- Si au moins une règle est violée :
  - "all_rules_respected" = false
  - "violations" DOIT être un tableau non vide de chaînes de caractères.
  - Chaque élément de "violations" doit décrire une RÈGLE NON RESPECTÉE, de façon
    courte, claire et actionnable pour un modèle génératif.
  - NE JAMAIS utiliser "violations" pour décrire une règle conforme,
    ni pour dire qu'une règle est "respectée", "correcte" ou "conforme".
`.trim();

    const userPrompt = `
RÈGLES À VÉRIFIER (MÉTIER) :
${rulesToCheck}

OBJET JSON GÉNÉRÉ (JOB CORPUS) :
${JSON.stringify(job, null, 2)}

RAPPEL FORMAT DE RÉPONSE :
- Tu dois répondre avec un JSON STRICTEMENT VALIDE et RIEN D'AUTRE.
- Pas de texte avant ou après le JSON.
`.trim();

    try {
        const completion = await openai.chat.completions.create({
            model: "gpt-5.1",
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userPrompt },
            ],
        });

        const raw = (completion.choices[0]?.message?.content || "").trim();

        // Fallback de compatibilité : si un jour tu redemandes au modèle d'utiliser le token
        if (raw === QA_SUCCESS_TOKEN || raw === `"${QA_SUCCESS_TOKEN}"`) {
            return { ok: true };
        }

        let parsed: LlmQaResponse;
        try {
            parsed = JSON.parse(raw) as LlmQaResponse;
        } catch (e) {
            console.error("QA LLM: réponse non JSON :", raw, e);
            return {
                ok: false,
                feedbackForModel:
                    "La vérification qualité (QA) automatique a échoué (réponse non JSON). Tu dois revérifier l'ensemble des règles métier à composante sémantique (verbres d'action, généricité, cohérence) et renvoyer un JSON qui les respecte strictement.",
            };
        }

        // Validation minimale de la structure
        if (typeof parsed.all_rules_respected !== "boolean") {
            return {
                ok: false,
                feedbackForModel:
                    "La vérification qualité (QA) automatique a renvoyé un format invalide (champ all_rules_respected manquant ou incorrect). Tu dois revérifier toutes les règles métier à composante sémantique.",
            };
        }

        // Cas succès : aucune violation sémantique
        if (parsed.all_rules_respected) {
            return { ok: true };
        }

        // Cas échec : on attend une liste de violations
        const violations = Array.isArray(parsed.violations)
            ? parsed.violations.filter(
                (v) => typeof v === "string" && v.trim().length > 0,
            )
            : [];

        if (violations.length === 0) {
            return {
                ok: false,
                feedbackForModel:
                    "La vérification qualité (QA) automatique a indiqué qu'il y avait des violations, mais n'a fourni aucun détail exploitable. Tu dois décrire précisément les règles sémantiques non respectées (verbes d'action, généricité, cohérence).",
            };
        }

        const bulletList = violations
            .map((v) => `- ${v.trim()}`)
            .join("\n");

        const feedback = [
            "La vérification qualité automatique a détecté des violations de règles métier à composante sémantique.",
            "Corrige ces points précis dans ta prochaine réponse :",
            "",
            bulletList,
        ].join("\n");

        return { ok: false, feedbackForModel: feedback };
    } catch (error) {
        console.error("Erreur lors du QA LLM sur le corpus métier :", error);

        return {
            ok: false,
            feedbackForModel:
                "La vérification qualité (QA) automatique a échoué (erreur technique). Tu dois revérifier les règles métier sémantiques (verbes d'action, généricité, cohérence) et renvoyer un JSON qui les respecte strictement.",
        };
    }
}
