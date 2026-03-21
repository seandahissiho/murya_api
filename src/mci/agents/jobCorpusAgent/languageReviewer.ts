import {jobJsonSchema, JobJsonValidated} from "./schema";
import {openai} from "../../lib/openai";

export async function fixLanguageInJobCorpusWithLLM(
    job: JobJsonValidated,
    language: "fr" | "en"
): Promise<JobJsonValidated> {
    const languageLabel = language === "fr" ? "français" : "anglais";

    const systemPrompt = `
Tu es un correcteur expert en langue ${languageLabel} ET un gardien de schéma JSON strict.

RÔLE :
- Tu reçois un objet JSON représentant un référentiel de compétences déjà valide techniquement.
- Tu dois UNIQUEMENT corriger la langue (orthographe, grammaire, accords, accents, typographie)
  dans la langue cible : ${languageLabel}.
- Tu dois absolument préserver la structure, les clés, les types, les tableaux, l'ordre et les slugs.

TRÈS IMPORTANT :
- Tu NE DOIS PAS changer :
  - les clés JSON,
  - les types de champs,
  - la structure des tableaux,
  - les slugs (champ "slug" partout),
  - les valeurs des enums ("kind", "acquisitionLevel", etc.).
- Tu NE DOIS PAS ajouter, supprimer ou réordonner des compétences, familles ou sous-familles.
- Tu NE DOIS PAS traduire vers une autre langue que ${languageLabel}.
- Tu NE DOIS PAS inventer de nouvelles compétences.

CHAMPS QUE TU PEUX CORRIGER :
- jobTitle
- jobDescription
- families[i].name           (un seul mot, sans espace ; tu corriges la faute sans ajouter d'espace)
- families[i].subFamilies[j].name (un seul mot, sans espace)
- families[i].subFamilies[j].competencies[k].name
- families[i].subFamilies[j].competencies[k].description

CONTRAINTES SPÉCIFIQUES :
- Pour les champs "name" de famille / sous-famille :
  - ils doivent rester des "OneWord" (pas d'espace).
  - Exemple : "Coordiation" -> "Coordination", "Cooperation" -> "Coopération".
- Pour les champs "name" et "description" des compétences :
  - tu corriges orthographe, accords, accents, ponctuation,
  - tu gardes le même sens et le même niveau de langage (professionnel).
- Tu dois conserver STRICTEMENT toutes les valeurs "slug" (ne JAMAIS les modifier).
- Si tout est déjà correct, tu renvoies le JSON strictement identique.

FORMAT DE RÉPONSE :
- Tu dois répondre UNIQUEMENT avec du JSON valide (UTF-8) correspondant
  au même schéma que l'objet reçu, avec les corrections appliquées si nécessaire.
- AUCUN texte avant ou après le JSON.
`.trim();

    const userPrompt = `
LANGUE CIBLE : ${languageLabel}

OBJET JSON À RELIRE ET CORRIGER (UNIQUEMENT SUR LA LANGUE) :
${JSON.stringify(job, null, 2)}

RAPPEL :
- Corrige uniquement la langue dans les champs autorisés.
- Ne change jamais les slugs, la structure, les enums, ni le nombre d'éléments.
- Réponds UNIQUEMENT avec le JSON corrigé.
`.trim();

    try {
        const completion = await openai.chat.completions.create({
            model: "gpt-5.1",
            temperature: 0.1,
            response_format: { type: "json_object" },
            messages: [
                {role: "system", content: systemPrompt},
                {role: "user", content: userPrompt},
            ],
        });

        let raw = (completion.choices[0]?.message?.content || "").trim();

        // Nettoyage éventuel des ```json
        if (raw.startsWith("```")) {
            raw = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
        }

        const parsed = JSON.parse(raw);

        // On revérifie le schéma pour être sûr qu'il n'a pas cassé la structure
        const validated = jobJsonSchema.parse(parsed) as JobJsonValidated;

        return validated;
    } catch (error) {
        console.error("Erreur lors de la correction linguistique LLM :", error);
        // En cas d'erreur, on joue la sécurité : on renvoie le job original non corrigé
        return job;
    }
}
