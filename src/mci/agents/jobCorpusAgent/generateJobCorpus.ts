// src/agents/jobCorpusAgent/generateJobCorpus.ts
import {openai} from "../../lib/openai";
import {jobJsonSchema, JobJsonValidated} from "./schema";
import {toSnakeCase} from "../../lib/toSnakeCase";
import {getChunksByJob} from "../../kb/getChunksByTags";
import {searchInKB} from "../../kb/searchInKB";
import {ZodError} from "zod";
import * as readline from "readline";
import {qaCheckJobCorpusExpertWithLLM} from "./qaCheckJobCorpusExpertWithLLM";
import {
    DatabaseCompetency,
    DatabaseFamilySubFamilyCompetency,
    DatabaseSubFamilyCompetency, DuplicateCheckResult,
    DuplicateDecision, GenerateJobCorpusInput
} from "./types";
import {qaCheckJobCorpusWithLLM} from "./qaCheckJobCorpusWithLLM";
import {fixLanguageInJobCorpusWithLLM} from "./languageReviewer";

const API_BASE_URL = process.env.API_BASE_URL!;
const API_KEY_HEADER_NAME = "x-api-key";
const API_KEY_VALUE = process.env.MURYA_API_KEY ?? "";

type NearDuplicateSlugWarning = {
    type: "existing" | "internal"; // collision avec le catalogue ou interne au corpus
    slug: string;                  // slug généré
    otherSlug: string;             // slug existant ou autre slug généré
    similarity: number;            // score Jaro-Winkler
};

// export async function qaCheckJobCorpusWithLLM(
//     job: JobJsonValidated,
// ): Promise<QaCheckResult> {
//     const rulesToCheck = `
// RÈGLES À VÉRIFIER SUR L'OBJET JSON :
//
// 1. STRUCTURE MÉTIER
// - Il doit y avoir exactement 5 "families".
// - Pour chaque "family":
//   - le champ "name" est un seul mot (sans espace).
//   - le champ "subFamilies" contient 1 ou 2 sous-familles maximum.
//
// 2. SOUS-FAMILLES
// - Pour chaque sous-famille :
//   - "name" est un seul mot (sans espace).
//   - "name" est différent du "name" de la famille parente.
//   - "competencies" contient au moins 1 compétence.
//
// 3. COMPÉTENCES
// - Chaque compétence a :
//   - "kind" ∈ {"SavoirFaire", "SavoirEtre"}.
//   - "name" commence par un verbe d'action (taxonomie de Bloom).
//   - "slug" est au format snake_case (^[a-z0-9_]+$).
//   - "description" ≤ 45 caractères.
// - À L'ÉCHELLE D'UN MÊME MÉTIER (tout l'objet JSON), chaque "slug"
//   de compétence doit être UNIQUE :
//   - le même "slug" ne doit pas apparaître deux fois dans
//     job.families[*].subFamilies[*].competencies[*].
//
// 4. RÉPARTITION DES COMPÉTENCES
// - Pour chaque famille :
//   - la somme des compétences de toutes les sous-familles = exactement 10.
//   - la sous-famille A peut avoir X compétences et la sous-famille B (éventuelle) 10 - X.
//   - il doit y avoir AU TOTAL au moins 2 compétences avec "kind" = "SavoirEtre"
//     en additionnant toutes les sous-familles de cette famille.
//   - IMPORTANT : il N'EXISTE AUCUNE règle "au moins 2 SavoirEtre PAR SOUS-FAMILLE".
//     Une sous-famille peut avoir 0 SavoirEtre sans que ce soit une erreur,
//     dès lors que la famille, elle, en a au moins 2 au total.
//
// 5. GÉNÉRICITÉ DES COMPÉTENCES
// - Les "name" et "slug" doivent décrire des compétences GÉNÉRIQUES,
//   pas des cas ultra-contextuels (canal, type de contenu, etc.).
// - Si une compétence reste valable en enlevant un complément comme
//   "du_contenu", "du_produit", "du_service", "de_l_equipe", "de_la_marque":
//   alors elle doit être formulée sans ce complément.
// - Exemples :
//   - Mauvais : "porter_une_vision_inspirante_du_contenu"
//   - Bon    : "porter_une_vision_inspirante"
// - Le contexte (contenu, produit, équipe, etc.) doit être mis dans
//   "description", pas dans le "slug".
//
// 6. COHÉRENCE GLOBALE
// - Aucune famille, sous-famille ou compétence ne doit être vide.
// - Dans UNE MÊME sous-famille, il ne doit pas y avoir deux compétences avec le même "slug" (doublon exact local).
// - Dans UNE MÊME famille, il ne doit pas y avoir deux sous-familles avec le même "name" (doublon exact local).
// - Dans UNE MÊME famille, le "name" d'une sous-famille doit être différent du "name" de la famille.
// - À L'ÉCHELLE DU MÉTIER ENTIER (toutes familles et sous-familles confondues),
//   chaque "slug" de compétence doit être UNIQUE : un même "slug" ne doit pas être
//   utilisé deux fois dans job.families[*].subFamilies[*].competencies[*].
// `.trim();
//
//     const systemPrompt = `
// Tu es un expert en modélisation de compétences et en contrôle qualité.
//
// RÔLE :
// - Tu reçois un objet JSON déjà validé techniquement (structure, types).
// - Ton travail est UNIQUEMENT de vérifier si certaines RÈGLES MÉTIER
//   sont respectées ou non.
//
// TRÈS IMPORTANT :
// - Tu NE DOIS PAS corriger ni réécrire l'objet JSON.
// - Tu NE DOIS PAS proposer de nouvelle version du JSON.
// - Tu NE DOIS PAS inventer de nouvelles compétences.
// - Tu fais UNIQUEMENT une REVUE QUALITÉ des règles métier.
//
// CONTRAINTES SUR LES RÈGLES :
// - Tu dois appliquer STRICTEMENT et UNIQUEMENT les règles listées
//   dans "RÈGLES À VÉRIFIER SUR L'OBJET JSON".
// - Tu n'as PAS le droit d'inventer de variantes ou de règles supplémentaires.
// - EN PARTICULIER : il n'existe AUCUNE règle "au moins 2 SavoirEtre par sous-famille".
//   Le seul critère est : au moins 2 SavoirEtre AU NIVEAU DE LA FAMILLE (toutes
//   les sous-familles cumulées).
//
// RÈGLE DE SORTIE CRITIQUE :
// - Si TOUTES les règles sont respectées, tu dois répondre EXACTEMENT :
//   ${QA_SUCCESS_TOKEN}
// - Tu n'as PAS LE DROIT de produire des bullet points si toutes les règles sont respectées.
// - Les bullet points doivent décrire UNIQUEMENT des RÈGLES NON RESPECTÉES.
// - Tu NE DOIS PAS mentionner les règles qui sont bien respectées.
// - Ne produis JAMAIS de bullet point pour dire qu'une règle est conforme.
// `.trim();
//
//     const userPrompt = `
// RÈGLES À VÉRIFIER (MÉTIER) :
// ${rulesToCheck}
//
// OBJET JSON GÉNÉRÉ (JOB CORPUS) :
// ${JSON.stringify(job, null, 2)}
//
// INSTRUCTIONS DE RÉPONSE RAPPEL :
// - Si tout est correct : répondre ${QA_SUCCESS_TOKEN} et RIEN D'AUTRE.
// - Sinon : répondre uniquement par des bullet points "- ...", SANS mentionner les règles respectées.
// `.trim();
//
//     try {
//         const completion = await openai.chat.completions.create({
//             model: "gpt-5.1",
//             temperature: 0,
//             messages: [
//                 {role: "system", content: systemPrompt},
//                 {role: "user", content: userPrompt},
//             ],
//         });
//
//         const raw = (completion.choices[0]?.message?.content || "").trim();
//
//         // Cas succès strict
//         if (raw === QA_SUCCESS_TOKEN) {
//             return {ok: true};
//         }
//
//         // Sinon on considère que c'est une liste de bullet points décrivant les problèmes
//         const feedback = [
//             "La vérification qualité automatique a détecté des violations de règles métier.",
//             "Corrige ces points précis dans ta prochaine réponse :",
//             "",
//             raw,
//         ].join("\n");
//
//         return {ok: false, feedbackForModel: feedback};
//     } catch (error) {
//         console.error("Erreur lors du QA LLM sur le corpus métier :", error);
//
//         // En cas d'erreur d'appel, on choisit : soit on bloque, soit on passe sans QA.
//         // Ici on choisit strict = si QA impossible, on considère que ce n'est pas OK.
//         return {
//             ok: false,
//             feedbackForModel:
//                 "La vérification qualité (QA) automatique a échoué (erreur technique). Tu dois revérifier l'ensemble des règles métier et renvoyer un JSON qui les respecte strictement.",
//         };
//     }
// }


function formatErrorForModel(error: unknown): string {
    if (error instanceof ZodError) {
        const issues = error.issues.map((issue, idx) => {
            const path = issue.path.join(".");
            return `${idx + 1}. Path: "${path}" — ${issue.message}`;
        });
        return [
            "Erreur de validation du JSON (Zod) :",
            "Les problèmes suivants ont été détectés :",
            ...issues,
        ].join("\n");
    }

    if (error instanceof Error) {
        return `Erreur: ${error.message}`;
    }

    return `Erreur inconnue: ${String(error)}`;
}

function jaroWinklerSimilarity(a: string, b: string): number {
    if (a === b) return 1;

    const maxDistance = Math.floor(Math.max(a.length, b.length) / 2) - 1;
    const aMatches = new Array(a.length).fill(false);
    const bMatches = new Array(b.length).fill(false);

    let matches = 0;
    let transpositions = 0;

    for (let i = 0; i < a.length; i++) {
        const start = Math.max(0, i - maxDistance);
        const end = Math.min(i + maxDistance + 1, b.length);
        for (let j = start; j < end; j++) {
            if (bMatches[j] || a[i] !== b[j]) continue;
            aMatches[i] = true;
            bMatches[j] = true;
            matches++;
            break;
        }
    }

    if (matches === 0) return 0;

    let k = 0;
    for (let i = 0; i < a.length; i++) {
        if (!aMatches[i]) continue;
        while (!bMatches[k]) k++;
        if (a[i] !== b[k]) transpositions++;
        k++;
    }

    const m = matches;
    const jaro = (m / a.length + m / b.length + (m - transpositions / 2) / m) / 3;

    let prefix = 0;
    const maxPrefix = 4;
    while (prefix < Math.min(maxPrefix, a.length, b.length) && a[prefix] === b[prefix]) {
        prefix++;
    }

    const winklerBoost = 0.1 * prefix * (1 - jaro);
    return jaro + winklerBoost;
}

function detectNearDuplicateSlugs({
                                      newSlugs,
                                      existingSlugs,
                                      similarityThreshold = 0.92,
                                  }: {
    newSlugs: string[];
    existingSlugs: string[];
    similarityThreshold?: number;
}): NearDuplicateSlugWarning[] {
    const warnings: NearDuplicateSlugWarning[] = [];
    const uniqNew = Array.from(new Set(newSlugs));

    // 1) collisions avec le catalogue existant
    for (const slug of uniqNew) {
        for (const existing of existingSlugs) {
            if (slug === existing) continue; // l'unicité exacte est gérée ailleurs
            const similarity = jaroWinklerSimilarity(slug, existing);
            if (similarity >= similarityThreshold) {
                warnings.push({
                    type: "existing",
                    slug,
                    otherSlug: existing,
                    similarity,
                });
            }
        }
    }

    // 2) quasi-doublons internes dans le corpus généré
    for (let i = 0; i < uniqNew.length; i++) {
        for (let j = i + 1; j < uniqNew.length; j++) {
            const a = uniqNew[i];
            const b = uniqNew[j];
            const similarity = jaroWinklerSimilarity(a, b);
            if (similarity >= similarityThreshold) {
                warnings.push({
                    type: "internal",
                    slug: a,
                    otherSlug: b,
                    similarity,
                });
            }
        }
    }

    return warnings;
}


function isInteractiveTerminal(): boolean {
    return !!process.stdin.isTTY && !!process.stdout.isTTY;
}

function askYesNo(question: string): Promise<boolean> {
    // true  = on accepte d'IGNORER le doublon (on passe outre)
    // false = on garde le doublon comme erreur à renvoyer au LLM
    return new Promise((resolve) => {
        if (!isInteractiveTerminal() || process.env.MURYA_NON_INTERACTIVE === "1") {
            // En environnement non interactif (CI / serveur), on se comporte
            // comme avant et on considère que le doublon est un problème.
            return resolve(false);
        }

        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });

        rl.question(`${question} [o/N] `, (answer) => {
            rl.close();
            const normalized = answer.trim().toLowerCase();
            const yes =
                normalized === "o" ||
                normalized === "oui" ||
                normalized === "y" ||
                normalized === "yes";
            resolve(yes);
        });
    });
}


async function askModelDecisionForDuplicate(
    dup: NearDuplicateSlugWarning
): Promise<DuplicateDecision> {
    const systemPrompt = `
Tu es un expert en modélisation de compétences professionnelles.

CONTEXTE :
- On construit un référentiel transverse valable pour de nombreux métiers.
- Les slugs de compétences sont en snake_case.
- On cherche des slugs GÉNÉRIQUES (ex: "porter_une_vision_inspirante") et on veut éviter
  les variantes trop contextuelles (ex: "porter_une_vision_inspirante_du_contenu").
- On a parfois des différences purement techniques liées à la façon de générer les slugs
  (apostrophes, accents, underscores, etc.).

TA TÂCHE :
On te donne deux slugs très similaires et un score de similarité (0 à 1).

Tu dois décider si :
- Ces deux slugs décrivent des compétences suffisamment DIFFÉRENTES
  -> on garde les deux : renvoie "IGNORE".
- Ou s'ils décrivent en pratique la MÊME compétence, avec une variation de contexte / formulation
  -> on considère que c'est un DOUBLON fonctionnel :
     - soit on demande au LLM de corriger : "REJECT"
     - soit on peut corriger automatiquement par simple remplacement de slug : "REPLACE".

DÉFINITIONS IMPORTANTES :
- "IGNORE"  = les deux slugs sont assez différents pour exister tous les deux dans la base
              comme compétences distinctes.
- "REJECT"  = les deux slugs sont trop proches ou mal structurés, et tu considères qu'il faut
              que le LLM régénère une compétence ou un slug vraiment distinct (pas de correction
              automatique possible).
- "REPLACE" = les deux slugs décrivent la MÊME compétence générique, et la différence est
              PUREMENT technique (apostrophes, accents, underscores, petites variantes de
              translittération) ou cosmétique. Dans ce cas, on peut remplacer automatiquement
              le slug le moins bon par le slug canonique existant.

RÈGLES PRATIQUES :
- Si l'un des slugs est quasiment l'autre avec 1 ou 2 mots en plus qui précisent
  un contexte (ex: "du_contenu", "du_produit", "de_l_equipe", "de_la_marque", etc.),
  alors renvoie "REJECT" (on ne veut pas créer une variante contextuelle).
- Si la similarité est très élevée (par exemple >= 0.93) et que la différence principale
  vient uniquement de la manière d'écrire (apostrophes, accents, underscores, "d_une" vs "dune",
  "l_avancement" vs "lavancement", etc.) et que la compétence de fond est LA MÊME,
  alors renvoie "REPLACE".
- Pour un type_de_collision = "existing" :
  - "REPLACE" signifie : réutiliser le slug EXISTANT (slug_2) comme slug canonique.
- Ne renvoie "IGNORE" que si, pour un humain, on considérerait vraiment qu'il s'agit
  de deux compétences distinctes dans un référentiel.
- Réponds STRICTEMENT par un seul mot MAJUSCULE :
  - "IGNORE" ou "REJECT" ou "REPLACE".
`.trim();

    const userPrompt = `
type_de_collision: ${dup.type}
slug_1: "${dup.slug}"
slug_2: "${dup.otherSlug}"
similarite: ${dup.similarity.toFixed(2)}

Réponds STRICTEMENT par IGNORE, REJECT ou REPLACE, sans autre mot.
`.trim();

    try {
        const completion = await openai.chat.completions.create({
            model: "gpt-5.1",
            temperature: 0,
            top_p: 0.3,
            messages: [
                {role: "system", content: systemPrompt},
                {role: "user", content: userPrompt},
            ],
        });

        const raw = completion.choices[0]?.message?.content || "";
        const normalized = raw.trim().toUpperCase();

        if (/^IGNORE\b/.test(normalized)) return "IGNORE";
        if (/^REPLACE\b/.test(normalized)) return "REPLACE";
        if (/^REJECT\b/.test(normalized)) return "REJECT";
    } catch (error) {
        console.error(
            "Erreur lors de la décision LLM sur un doublon de slug :",
            error
        );
    }

    // En cas de doute / erreur, on reste strict : mieux vaut considérer que c'est un doublon.
    return "REJECT";
}


// async function reviewNearDuplicateSlugsInteractively(
//     duplicates: NearDuplicateSlugWarning[]
// ): Promise<{ accepted: NearDuplicateSlugWarning[]; rejected: NearDuplicateSlugWarning[] }> {
//     const accepted: NearDuplicateSlugWarning[] = [];
//     const rejected: NearDuplicateSlugWarning[] = [];
//
//     for (const dup of duplicates) {
//         const baseMsg =
//             dup.type === "existing"
//                 ? `Slug généré "${dup.slug}" est très proche du slug EXISTANT "${dup.otherSlug}" (similarité ${dup.similarity.toFixed(
//                     2
//                 )})`
//                 : `Les slugs générés "${dup.slug}" et "${dup.otherSlug}" semblent quasi-doublons (similarité ${dup.similarity.toFixed(
//                     2
//                 )})`;
//
//         // 1) D'abord : avis du LLM
//         const modelDecision = await askModelDecisionForDuplicate(dup);
//
//         if (modelDecision === "REJECT") {
//             // Le modèle dit : c'est un vrai problème → on REJECT directement,
//             // sans te poser la question.
//             console.info(
//                 `Doublon automatiquement REJETÉ par le modèle : ${baseMsg}`
//             );
//             rejected.push(dup);
//             continue;
//         }
//
//         // 2) Le modèle propose d'IGNORER → tu as le dernier mot
//         const keep = true;
//         //     await askYesNo(
//         //     `${baseMsg}\n> Le modèle suggère d'IGNORER ce doublon. Es-tu d'accord ? (o = ignorer, N = le renvoyer au LLM)`
//         // );
//
//         if (keep) {
//             // On ignore l'avertissement (lignes "validées")
//             accepted.push(dup);
//         } else {
//             // Tu n'es pas d'accord → ça reste un problème, renvoyé au LLM
//             rejected.push(dup);
//         }
//     }
//
//     return {accepted, rejected};
// }

function _buildSetFromApiResponse(data: any): any {
    const result: DatabaseFamilySubFamilyCompetency[] = [];
    const payload = data.data;
    const familySlugs = new Set<string>();
    const subFamilySlugs = new Set<string>();
    const competencySlugs = new Set<string>();

    for (const familyItem of payload) {
        const family: DatabaseFamilySubFamilyCompetency = {
            familyName: familyItem.name,
            familySlug: familyItem.slug,
            familyDescription: familyItem.description,
            subFamilies: []
        };
        for (const subFamilyItem of familyItem.children) {
            const subFamily: DatabaseSubFamilyCompetency = {
                subFamilyName: subFamilyItem.name,
                subFamilySlug: subFamilyItem.slug,
                subFamilyDescription: subFamilyItem.description,
                competencies: []
            }
            for (const compItem of subFamilyItem.competencies) {
                const competency: DatabaseCompetency = {
                    kind: compItem.kind,
                    name: compItem.name,
                    slug: compItem.slug,
                    acquisitionLevel: compItem.level
                }
                competencySlugs.add(competency.slug);
                subFamily.competencies.push(competency);
            }
            subFamilySlugs.add(subFamily.subFamilySlug);
            family.subFamilies.push(subFamily);
        }
        familySlugs.add(family.familySlug);
        result.push(family);
    }

    return {
        json: result,
        familySlugs: Array.from(familySlugs),
        subFamilySlugs: Array.from(subFamilySlugs),
        competencySlugs: Array.from(competencySlugs),
    };
}

async function getAllExistingFamiliesAndSubFamiliesWithCompetencies(): Promise<any> {
    const url = `${API_BASE_URL.replace(/\/$/, "")}/competencies/families-subfamilies`;
    const res = await fetch(url, {
        method: "GET",
        headers: {
            "Content-Type": "application/json",
            ...(API_KEY_VALUE ? {[API_KEY_HEADER_NAME]: API_KEY_VALUE} : {}),
        },
    });
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
            `Failed to fetch families and sub-families with competencies from API (${url}): ${res.status} ${res.statusText} - ${text}`
        );
    }

    let data: unknown;
    try {
        data = await res.json();
        return _buildSetFromApiResponse(data)
    } catch {
        throw new Error("Invalid JSON response while fetching families and sub-families from API");
    }
}

async function checkDuplicateCompetencySlugs(
    job: JobJsonValidated,
    allNewSlugs: string[],
    existingSlugs: string[],
    attempt: number,
    maxRetries: number,
    previousErrorsForModel: string[]
): Promise<DuplicateCheckResult> {
    const nearDuplicateCandidates = detectNearDuplicateSlugs({
        newSlugs: allNewSlugs,
        existingSlugs,
    });

    if (nearDuplicateCandidates.length === 0) {
        return {shouldRetry: false, replacements: []};
    }

    const accepted: NearDuplicateSlugWarning[] = [];
    const rejected: NearDuplicateSlugWarning[] = [];
    const replacements: { from: string; to: string }[] = [];

    for (const dup of nearDuplicateCandidates) {
        const baseMsg =
            dup.type === "existing"
                ? `Slug généré "${dup.slug}" est très proche du slug EXISTANT "${dup.otherSlug}" (similarité ${dup.similarity.toFixed(
                    2
                )})`
                : `Les slugs générés "${dup.slug}" et "${dup.otherSlug}" semblent quasi-doublons (similarité ${dup.similarity.toFixed(
                    2
                )})`;

        const modelDecision = await askModelDecisionForDuplicate(dup);

        // Cas REPLACE — ON L'AUTORISE POUR LES COMPÉTENCES (type "existing")
        if (modelDecision === "REPLACE") {
            if (dup.type === "existing") {
                console.info(
                    `Doublon automatiquement REMPLACÉ par le modèle : ${baseMsg}\n` +
                    `→ le slug "${dup.slug}" sera remplacé par "${dup.otherSlug}".`
                );
                remapSlugInJob(job, dup.slug, dup.otherSlug);
                replacements.push({from: dup.slug, to: dup.otherSlug});
                continue; // doublon traité localement → pas de retry pour celui-là
            } else {
                // Pour un doublon interne, REPLACE est ambigu → on le traite comme REJECT
                console.warn(
                    `Décision REPLACE ignorée pour un doublon interne, traité comme REJECT : ${baseMsg}`
                );
            }
        }

        if (modelDecision === "REJECT") {
            console.info(`Doublon automatiquement REJETÉ par le modèle : ${baseMsg}`);
            rejected.push(dup);
            continue;
        }

        // IGNORE → éventuelle validation manuelle
        const keep = true;
        //     await askYesNo(
        //     `${baseMsg}\n> Le modèle suggère d'IGNORER ce doublon. Es-tu d'accord ? (o = ignorer, N = le renvoyer au LLM)`
        // );

        if (keep) {
            accepted.push(dup);
        } else {
            rejected.push(dup);
        }
    }

    if (accepted.length > 0) {
        console.info(
            `Quasi-doublons validés manuellement (ignorés comme erreurs) :\n- ${accepted
                .map(
                    (d) =>
                        `"${d.slug}" ~ "${d.otherSlug}" (${d.similarity.toFixed(2)})`
                )
                .join("\n- ")}`
        );
    }

    if (rejected.length > 0) {
        const details = rejected
            .map((d) =>
                d.type === "existing"
                    ? `Slug "${d.slug}" est très proche du slug existant "${d.otherSlug}" (similarité ${d.similarity.toFixed(
                        2
                    )})`
                    : `Les slugs générés "${d.slug}" et "${d.otherSlug}" semblent quasi-doublons (similarité ${d.similarity.toFixed(
                        2
                    )})`
            )
            .join("\n- ");

        const msg = [
            "Des quasi-doublons de compétences ont été détectés et NON validés manuellement :",
            "- " + details,
            "",
            "Corrige en réutilisant les slugs existants pertinents ou en créant de nouvelles compétences vraiment distinctes.",
        ].join("\n");

        previousErrorsForModel.push(msg);
        console.warn("Near duplicates detected (rejetés) :", msg);

        if (attempt === maxRetries) {
            throw new Error(
                `Potential quasi-duplicate competencies detected after ${maxRetries} attempts:\n${details}`
            );
        }

        return {shouldRetry: true, replacements};
    }

    return {shouldRetry: false, replacements};
}

// utilitaire
function remapSlugInJob(
    job: JobJsonValidated,
    fromSlug: string,
    toSlug: string
): void {
    for (const fam of job.families) {
        for (const sub of fam.subFamilies) {
            for (const comp of sub.competencies) {
                if (comp.slug === fromSlug) {
                    comp.slug = toSlug;
                }
            }
        }
    }
}

async function checkDuplicateFamilyOrSubfamilySlugs(
    allNewSlugs: string[],
    existingSlugs: string[],
    attempt: number,
    maxRetries: number,
    previousErrorsForModel: string[],
    label: "family" | "subFamily"
): Promise<boolean> {
    const nearDuplicateCandidates = detectNearDuplicateSlugs({
        newSlugs: allNewSlugs,
        existingSlugs,
    });

    if (nearDuplicateCandidates.length === 0) {
        return false; // aucun souci → pas de retry nécessaire
    }

    const accepted: NearDuplicateSlugWarning[] = [];
    const rejected: NearDuplicateSlugWarning[] = [];

    for (const dup of nearDuplicateCandidates) {
        const baseMsg =
            dup.type === "existing"
                ? `Slug généré "${dup.slug}" est très proche du slug EXISTANT "${dup.otherSlug}" (similarité ${dup.similarity.toFixed(
                    2
                )})`
                : `Les slugs générés "${dup.slug}" et "${dup.otherSlug}" semblent quasi-doublons (similarité ${dup.similarity.toFixed(
                    2
                )})`;

        const modelDecision = await askModelDecisionForDuplicate(dup);

        // Pour familles/sous-familles : on ignore REPLACE → on le traite comme REJECT
        if (modelDecision === "REJECT" || modelDecision === "REPLACE") {
            console.info(
                `Doublon de ${label} automatiquement REJETÉ par le modèle : ${baseMsg}`
            );
            rejected.push(dup);
            continue;
        }

        // IGNORE → on peut garder la même logique interactive si tu veux
        const keep = true;
        // await askYesNo(
        //     `${baseMsg}\n> Le modèle suggère d'IGNORER ce doublon de ${label}. Es-tu d'accord ? (o = ignorer, N = le renvoyer au LLM)`
        // );

        if (keep) {
            accepted.push(dup);
        } else {
            rejected.push(dup);
        }
    }

    if (accepted.length > 0) {
        console.info(
            `Quasi-doublons de ${label} validés manuellement (ignorés comme erreurs) :\n- ${accepted
                .map(
                    (d) =>
                        `"${d.slug}" ~ "${d.otherSlug}" (${d.similarity.toFixed(2)})`
                )
                .join("\n- ")}`
        );
    }

    if (rejected.length > 0) {
        const details = rejected
            .map((d) =>
                d.type === "existing"
                    ? `Slug "${d.slug}" est très proche du slug EXISTANT "${d.otherSlug}" (similarité ${d.similarity.toFixed(
                        2
                    )})`
                    : `Les slugs générés "${d.slug}" et "${d.otherSlug}" semblent quasi-doublons (similarité ${d.similarity.toFixed(
                        2
                    )})`
            )
            .join("\n- ");

        const msg = [
            `Des quasi-doublons de ${label}s ont été détectés et NON validés manuellement :`,
            "- " + details,
            "",
            "Corrige en réutilisant les slugs existants pertinents ou en créant de nouvelles familles/sous-familles vraiment distinctes.",
        ].join("\n");

        previousErrorsForModel.push(msg);
        console.warn(`Near duplicates ${label} detected (rejetés) :`, msg);

        if (attempt === maxRetries) {
            throw new Error(
                `Potential quasi-duplicate ${label} slugs detected after ${maxRetries} attempts:\n${details}`
            );
        }

        return true; // on doit relancer le LLM
    }

    return false; // rien à corriger pour ces slugs
}

function normalizeCompetencyContextSuffixes(
    job: JobJsonValidated
): JobJsonValidated {
    // 1) Listes de base (articles + noyaux de contexte)

    const CONTEXT_ARTICLES = [
        "du",
        "de",
        "de_la",
        "de_l",
        "des",
        "d_un",
        "dun",
        "d_une",
        "dune",
    ];

    const CONTENU_EQUIVS = [
        "contenu",
        "contenus",
        "content",
        "content_marketing",
        "copy",
        "copywriting",
        "contenu_editorial",
        "contenu_marketing",
        "contenu_pedagogique",
        "contenu_video",
        "contenu_social",
        "ressources",
        "assets",
    ];

    const PRODUIT_EQUIVS = [
        "produit",
        "produits",
        "product",
        "product_digital",
        "product_tech",
        "offre",
        "offre_produit",
        "solution",
        "solution_produit",
        "plateforme",
        "plateforme_produit",
        "application",
        "app",
        "app_web",
        "app_mobile",
        "site",
        "site_web",
        "logiciel",
        "saas",
    ];

    const SERVICE_EQUIVS = [
        "service",
        "services",
        "offre_service",
        "prestation",
        "prestation_de_service",
        "support",
        "support_client",
        "service_client",
        "customer_support",
        "helpdesk",
        "assistance",
    ];

    const EQUIPE_EQUIVS = [
        "equipe",
        "equipe_produit",
        "equipe_marketing",
        "equipe_technique",
        "team",
        "product_team",
        "marketing_team",
        "tech_team",
        "squad",
        "tribe",
        "crew",
        "groupe",
        "staff",
        "cellule",
    ];

    const MARQUE_EQUIVS = [
        "marque",
        "image_de_marque",
        "univers_de_marque",
        "territoire_de_marque",
        "plateforme_de_marque",
        "brand",
        "branding",
        "brand_platform",
    ];

    const FRONTEND_EQUIVS = [
        "frontend",
        "front_end",
        "front",
        "client_side",
        "cote_client",
        "ui",
        "interface",
        "interface_utilisateur",
        "app_web",
        "app_front",
        "webapp",
        "web",
        "mobile",
        "app_mobile",
    ];

    const BACKEND_EQUIVS = [
        "backend",
        "back_end",
        "back",
        "server_side",
        "cote_serveur",
        "serveur",
        "api",
        "apis",
        "service_backend",
        "microservice",
        "data_layer",
        "database",
        "base_de_donnees",
        "infra",
        "infrastructure",
        "systeme",
    ];

    // 2) Construction des suffixes de contexte

    const NOUNS_WITH_ARTICLE = [
        ...CONTENU_EQUIVS,
        ...PRODUIT_EQUIVS,
        ...SERVICE_EQUIVS,
        ...EQUIPE_EQUIVS,
        ...MARQUE_EQUIVS,
    ];

    const NOUNS_WITHOUT_ARTICLE = [
        ...FRONTEND_EQUIVS,
        ...BACKEND_EQUIVS,
    ];

    // Ex: "du_contenu", "de_l_equipe", "des_services", etc.
    const COMPLEMENTS_WITH_ARTICLE = new Set(
        CONTEXT_ARTICLES.flatMap((article) =>
            NOUNS_WITH_ARTICLE.map((noun) => `${article}_${noun}`)
        )
    );

    // Ex: "frontend", "front_end", "backend", "back_end", etc.
    const COMPLEMENTS_WITHOUT_ARTICLE = new Set(NOUNS_WITHOUT_ARTICLE);

    // 3) Helper local pour enlever le suffixe de contexte d'un slug
    function stripContextComplementFromSlug(slug: string): string {
        let result = slug;

        // a) Cas "avec article" : _du_contenu, _de_l_equipe, _de_la_marque, ...
        for (const complement of COMPLEMENTS_WITH_ARTICLE) {
            const suffix = `_${complement}`;
            if (result.length > suffix.length && result.endsWith(suffix)) {
                return result.slice(0, -suffix.length);
            }
        }

        // b) Cas "sans article" : _frontend, _backend, _front_end, ...
        for (const noun of COMPLEMENTS_WITHOUT_ARTICLE) {
            const suffix = `_${noun}`;
            if (result.length > suffix.length && result.endsWith(suffix)) {
                return result.slice(0, -suffix.length);
            }
        }

        return result;
    }

    // 4) Application à tous les slugs de compétences du job
    for (const family of job.families) {
        for (const subFamily of family.subFamilies) {
            for (const competency of subFamily.competencies) {
                competency.slug = stripContextComplementFromSlug(competency.slug);
            }
        }
    }

    return job;
}

export async function generateJobCorpus(
    input: GenerateJobCorpusInput
): Promise<JobJsonValidated> {
    const {jobTitle, jobDescription, language = "fr"} = input;

    if (!jobTitle || jobTitle.trim().length === 0) {
        throw new Error("jobTitle is required");
    }

    // 1) On calcule le slug nous-mêmes (source of truth)
    const slug = toSnakeCase(jobTitle);

    const {
        json: _,
        familySlugs: existingCompetencyFamilies,
        subFamilySlugs: existingCompetencySubFamilies,
        competencySlugs: existingCompetencySlugs,
    } = await getAllExistingFamiliesAndSubFamiliesWithCompetencies();


    // 2) On essaie d'abord de récupérer du contexte ciblé via les tags Job
    let kbChunks: any = await getChunksByJob(slug, 10);

    // Fallback : si rien de taggé, on utilise une recherche sémantique plus générale
    if (kbChunks.length === 0) {
        const searchQuery =
            language === "fr"
                ? `métier de ${jobTitle} dans le monde professionnel, responsabilités, missions, compétences clés`
                : `the job of ${jobTitle} in a company: responsibilities, missions, key skills`;

        const searchResults = await searchInKB({query: searchQuery, topK: 10});

        kbChunks = searchResults.map((r, idx) => ({
            chunkId: r.chunkId,
            documentId: r.documentId,
            documentTitle: r.documentTitle,
            indexInDoc: idx,
            text: r.text,
            tags: {jobTags: [slug], competencyTags: []},
        }));
    }

    // 3) On construit le contexte à injecter dans le prompt
    const contextBlocks: any[] =
        kbChunks.map((c: any, idx: any) => {
            const excerpt =
                c.text.length > 900 ? c.text.slice(0, 900) + "..." : c.text;

            return [
                `# Passage ${idx + 1}`,
                `Document: ${c.documentTitle}`,
                ``,
                excerpt,
            ].join("\n");
        });

    const contextText =
        contextBlocks.length > 0
            ? contextBlocks.join("\n\n-----------------------------\n\n")
            : "(Aucun contexte spécifique n'est disponible, base-toi sur ta connaissance métier générale.)";

    // const existingCompetencyFamiliesText =
    //     existingCompetencyFamilies.length > 0
    //         ? existingCompetencyFamilies.join(", ")
    //         : "(Aucune famille de compétences n'est enregistrée en base)";
    //
    // const existingCompetencySubFamiliesText =
    //     existingCompetencySubFamilies.length > 0
    //         ? existingCompetencySubFamilies.join(", ")
    //         : "(Aucune sous-famille de compétences n'est enregistrée en base)";

    const existingCompetenciesText =
        existingCompetencySlugs.length > 0
            ? existingCompetencySlugs.join(", ")
            : "(Aucune compétence n'est enregistrée en base)";


    // 4) On prépare le contrat JSON à montrer au modèle
    const jsonContract = `
{
  "jobTitle": "string",
  "jobDescription": "string",
  "slug": "string",
  "families": [
    {
      "name": "OneWord",
      "slug": "string (snake_case: lowercase, digits, underscores only)",
      "subFamilies": [
        {
          "name": "OneWord",
          "slug": "string (snake_case: lowercase, digits, underscores only)",
          "competencies": [
            {
              "kind": "SavoirFaire|SavoirEtre",
              "name": "string",
              "slug": "string (snake_case: lowercase, digits, underscores only)",
              "acquisitionLevel": "Facile|Moyen|Difficile|Expert",
              "description": "string (<= 45 caractères)"
            }
          ]
        }
      ]
    }
  ]
}
`.trim();

    // 5) Prompts
    const systemPrompt = `
Tu es un expert en ressources humaines, en ingénierie de compétences
et en pédagogie basée sur la taxonomie de Bloom.

Ta mission :
- Construire un modèle de compétences structuré pour un métier donné.
- Respecter STRICTEMENT un contrat JSON fourni et des règles métier.
- T’appuyer sur la taxonomie de Bloom pour formuler les compétences
  avec des verbes d’action observables.

RÈGLE ABSOLUE :
Tu réponds UNIQUEMENT avec du JSON valide (UTF-8), sans aucun texte,
sans commentaire, sans explication autour.
`.trim();

    const rulesPrompt = `
RÈGLES MÉTIER À RESPECTER STRICTEMENT :

1. STRUCTURE GLOBALE
- Le JSON racine doit contenir :
  - "jobTitle": le titre du métier (texte libre, avec espaces)
  - "jobDescription": une description claire et synthétique du métier
  - "slug": le nom normalisé en snake_case (lowercase, underscores)
  - "families": exactement 5 familles de compétences (CompetenciesFamily)

2. FAMILLES (CompetenciesFamily)
- "families" doit contenir exactement 5 objets.
- Chaque "family" a :
  - "name": un seul mot (OneWord, sans espaces).
    Exemple: "Vision", "Execution", "Analyse".
  - "subFamilies": un tableau de 1 à 2 sous-familles (max 2).

3. SOUS-FAMILLES
- Chaque sous-famille a :
  - "name": un seul mot (OneWord, sans espaces), différent du "name" de sa famille.
  - Une sous-famille ne peut pas être une famille :
    family.name != subFamily.name.
  - "competencies": une liste de compétences.

// Remplace le bloc 4 dans rulesPrompt par :
4. COMPÉTENCES (Competency)
- Chaque compétence a :
  - "kind": "SavoirFaire" ou "SavoirEtre".
  - "name": une phrase courte en français, formulée avec un verbe d’action observable (taxonomie de Bloom).
    Exemple : "Analyser les besoins utilisateurs".
  - "slug": une version snake_case du name (minuscules, chiffres, underscores uniquement).
    Exemple: "Définir la vision produit" -> "definir_la_vision_produit".
  - "acquisitionLevel": un seul niveau parmi :
    - "Facile", "Moyen", "Difficile", "Expert".
  - "description": description très courte de la compétence (45 caractères maximum), clarifiant l’intention.

- Le rattachement d’une compétence à une famille / sous-famille
  est défini UNIQUEMENT par sa position dans la structure :
  - families[i].subFamilies[j].competencies[k]
  ⇒ la compétence est liée à la sous-famille j, elle-même liée à la famille i.

5. RÉPARTITION DES COMPÉTENCES
- Pour chaque famille :
  - Le total des compétences (en sommant toutes les sous-familles) doit être EXACTEMENT 10.
  - la sous-famille A peut avoir X nombre de compétences et la sous-famille B (quand necéssaire #ApporteUnNiveauDeDétailsSupplémentaire) 10 - X.
  - Il doit y avoir AU MOINS 2 compétences de kind "SavoirEtre" dans la famille.

5 bis. RÉUTILISATION DU CATALOGUE EXISTANT
- Catalogue actuel des compétences (slug) :
${existingCompetenciesText}
- Toujours privilégier une compétence existante du catalogue quand elle
  couvre le besoin. N'invente pas de variation orthographique.
- Ne crée une nouvelle compétence (nouveau slug) que si aucune compétence existante ne correspond ; dans ce cas, assure-toi que le slug n'existe pas déjà dans la liste ci-dessus.
- NE PAS UTILISER UNE COMPÉTENCE EXISTANTE SI ELLE NE CORRESPOND PAS PARFAITEMENT AU MÉTIER ${input.jobTitle}!.
RÈGLE IMPORTANTE SUR LES SLUGS :
- Si tu réutilises une compétence existante, tu dois copier EXACTEMENT son "slug" depuis le catalogue (sans le recalculer).
- Ne réinvente JAMAIS un slug "proche" (ex: mobiliser_autour_dune_vision) si un slug quasi identique existe déjà (mobiliser_autour_d_une_vision) :
  tu dois reprendre le slug du catalogue tel quel.

5 ter. UNICITÉ DES COMPÉTENCES DANS UN MÊME MÉTIER
- Dans le JSON d'un même métier (l'objet que tu génères ici), chaque "slug" de compétence doit être UNIQUE.
- Tu ne dois JAMAIS utiliser la même valeur de "slug" deux fois, même dans des familles ou sous-familles différentes.
- Si tu as besoin d'exprimer une compétence transversale, tu choisis la famille / sous-famille la plus pertinente pour ce métier et tu ne la dupliques pas ailleurs dans ce JSON.

6. COMPÉTENCES GÉNÉRIQUES (TRÈS IMPORTANT)
- Les "name" et "slug" des compétences doivent être GÉNÉRIQUES et réutilisables dans plusieurs contextes métiers.
- La compétence doit décrire le geste professionnel de fond, pas uniquement un cas d’usage ultra-spécifique (canal, support, type de contenu, etc.).

EXEMPLES :
- Mauvais (trop contextuel) :
  - "porter une vision inspirante du contenu"
  - slug: "porter_une_vision_inspirante_du_contenu"
- Bon (générique) :
  - "porter une vision inspirante"
  - slug: "porter_une_vision_inspirante"
  - et la description peut préciser le contexte (ex: "pour les contenus éditoriaux").

RÈGLES À SUIVRE :
- Si la compétence reste valable même en enlevant un complément comme "du_contenu", "du_produit", "du_service", "de_l_equipe", "de_la_marque", alors il faut supprimer ce complément et formuler la compétence de façon générique.
- En cas d’hésitation, choisis toujours la version la plus GÉNÉRALE du geste professionnel


7. TAXONOMIE DE BLOOM
- Les compétences doivent respecter la taxonomie de Bloom.
- Utiliser des verbes d’action adaptés au niveau cognitif visé :
  - Mémoriser / Comprendre : "identifier", "décrire", "expliquer"…
  - Appliquer : "utiliser", "mettre_en_oeuvre", "appliquer"…
  - Analyser : "analyser", "comparer", "diagnostiquer"…
  - Évaluer : "évaluer", "prioriser", "trancher"…
  - Créer : "concevoir", "imaginer", "structurer", "synthétiser"…
- Chaque "name" doit commencer par un verbe d’action
  (pas un simple nom statique).
- Le choix de "acquisitionLevel" doit être cohérent avec
  la complexité cognitive :
  - "Facile": surtout Mémoriser / Comprendre.
  - "Moyen": plutôt Appliquer / Analyser simple.
  - "Difficile": Analyser / Évaluer.
  - "Expert": Évaluer / Créer.

8. CONTRAINTES TECHNIQUES
- "slug" doit être au format snake_case (^[a-z0-9_]+$).
- Tous les "slug" doivent être au format snake_case (^[a-z0-9_]+$).
- Les champs "name" des familles et sous-familles ne doivent pas contenir d’espaces.
- Aucun tiret "-" n’est autorisé dans les slug ou slug, uniquement des underscores "_".
- Tu dois respecter EXACTEMENT la structure et les types indiqués dans le contrat JSON ci-dessous :

CONTRAT JSON (structure exacte à suivre) :
${jsonContract}

IMPORTANT :
- "jobTitle" = "${jobTitle}"
- "jobDescription" = ${
        jobDescription
            ? `"${jobDescription}"`
            : `"Une description métier claire en français."`
    }
- "slug" doit être exactement "${slug}"
`.trim();

    const userPrompt = `
MÉTIER CIBLE :
- jobTitle: "${jobTitle}"
- slug: "${slug}"
${jobDescription ? `- jobDescription: "${jobDescription}"` : ""}

CONTEXTE MÉTIER (extraits de la base de connaissances Murya) :
${contextText}

CATALOGUE DES COMPÉTENCES EXISTANTES (slugs) :
${existingCompetenciesText}

TA TÂCHE :
En t'appuyant sur le métier et le contexte ci-dessus, génère un modèle
de compétences complet pour ce métier, en respectant STRICTEMENT :
- le contrat JSON donné,
- les règles métier ci-dessus,
- le format snake_case pour tous les champs "slug" (job, familles, sous-familles, compétences),
- la contrainte de 5 familles, 10 compétences par famille,
- au moins 2 compétences "SavoirEtre" par famille,
- des descriptions de compétence <= 45 caractères,
- une formulation de chaque compétence alignée sur la taxonomie de Bloom (verbes d’action observables).
- et des compétences FORMULÉES DE MANIÈRE GÉNÉRIQUE (pas de variantes "du_contenu", "du_produit", "de_l_equipe", etc. si la compétence de fond est la même).

RÈGLE ABSOLUE :
Réponds UNIQUEMENT avec le JSON final, sans texte ni commentaire autour.
`.trim();

    // === 6) Boucle de retry avec feedback à l'IA ===
    const maxRetries = 15;
    const previousErrorsForModel: string[] = [];
    let lastGeneratedJsonForRetry: string | undefined;

    const retryHardConstraint = `
RAPPEL CRITIQUE POUR LES CORRECTIONS :

- Tu n'as PAS le droit de changer le nombre de familles (toujours 5).
- Tu n'as PAS le droit de changer le nombre de sous-familles par famille (1 ou 2).
- Tu n'as PAS le droit de changer le nombre total de compétences par famille (TOUJOURS 10).
- Tu n'as PAS le droit d'ajouter de nouvelles compétences ni de dupliquer des compétences existantes.
- Pour corriger les erreurs ci-dessous, tu dois UNIQUEMENT :
  - modifier les champs "kind", "name", "description" d'une compétence existante,
  - éventuellement remplacer une compétence par une autre en RÉUTILISANT un slot existant,
  - réutiliser des slugs de ton catalogue si c'est pertinent, mais sans en dupliquer dans le même job.
- Tu dois donc conserver EXACTEMENT 50 compétences au total (5 familles x 10).
`.trim();


    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const feedbackMessages: { role: "user"; content: string }[] = [];

            if (previousErrorsForModel.length > 0) {
                feedbackMessages.push({
                    role: "user",
                    content: [
                        retryHardConstraint,
                        "",
                        "IMPORTANT : Les tentatives précédentes ont échoué pour les raisons suivantes.",
                        "Corrige TOUTES ces erreurs en respectant STRICTEMENT les contraintes ci-dessus.",
                        "",
                        previousErrorsForModel[previousErrorsForModel.length - 1],
                    ].join("\n"),
                });
            }

            if (lastGeneratedJsonForRetry) {
                feedbackMessages.push({
                    role: "user",
                    content: [
                        "Voici la DERNIÈRE VERSION JSON du corpus métier que tu as générée.",
                        "TU DOIS PARTIR DE CETTE VERSION et la CORRIGER SANS CHANGER",
                        "LE NOMBRE D'ÉLÉMENTS (5 familles, 10 compétences par famille).",
                        "",
                        "DERNIER_JOB_CORPUS_JSON :",
                        lastGeneratedJsonForRetry,
                    ].join("\n"),
                });
            }

            const messages: any = [
                {role: "system", content: systemPrompt},
                {role: "user", content: rulesPrompt},
                ...feedbackMessages,
                {role: "user", content: userPrompt},
            ];

            console.log(`\n---${jobTitle} Tentative #${attempt} ---`);

            const temperature = attempt === 1 ? 0.3 : 0.2;
            const completion = await openai.chat.completions.create({
                model: "gpt-5.1",
                messages: messages,
                response_format: { type: "json_object" },
                temperature: temperature,
            });

            let raw = completion.choices[0]?.message?.content || "";

            // Nettoyage éventuel du ```json
            raw = raw.trim();
            if (raw.startsWith("```")) {
                raw = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
            }

            let parsed: any;
            try {
                parsed = JSON.parse(raw);
                lastGeneratedJsonForRetry = raw;
            } catch (e) {
                // JSON invalide : on échec, on réessaie
                const err = e as Error;
                const formatted = [
                    "Le JSON retourné n'était pas valide à la tentative #" +
                    attempt,
                    `Message: ${err.message}`,
                    "Rappels :",
                    "- Tu dois répondre UNIQUEMENT avec du JSON valide.",
                    "- Aucune balise, aucun texte autour.",
                ].join("\n");

                previousErrorsForModel.push(formatted);
                console.error("Erreur parse JSON sortie LLM:", err);
                console.error("Sortie brute (extrait):", raw.slice(0, 500));

                if (attempt === maxRetries) {
                    throw new Error(
                        `LLM returned invalid JSON after ${maxRetries} attempts`
                    );
                }

                // On passe à la tentative suivante
                continue;
            }

            // Validation stricte avec Zod
            let validated = jobJsonSchema.parse(parsed) as JobJsonValidated;

            validated = normalizeCompetencyContextSuffixes(validated);

            // On force le slug racine (source of truth)
            validated.slug = slug;

            // Vérification "hard" : unicité globale des slugs de compétences dans le job
            const slugCounts = new Map<string, number>();

            for (const fam of validated.families) {
                for (const sub of fam.subFamilies) {
                    for (const comp of sub.competencies) {
                        const current = slugCounts.get(comp.slug) ?? 0;
                        slugCounts.set(comp.slug, current + 1);
                    }
                }
            }

            const duplicatedSlugs = Array.from(slugCounts.entries())
                .filter(([, count]) => count > 1)
                .map(([slug]) => slug);

            if (duplicatedSlugs.length > 0) {
                const msg = [
                    "Des doublons EXACTS de compétences (même slug) ont été détectés dans un même métier :",
                    "- " + duplicatedSlugs.join("\n- "),
                    "",
                    "Dans un même métier, chaque slug de compétence doit être unique. " +
                    "Corrige en remplaçant les doublons par des compétences distinctes.",
                ].join("\n");

                previousErrorsForModel.push(msg);

                console.warn("Exact duplicate competency slugs detected in job:", duplicatedSlugs);

                // si on est à la dernière tentative → on jette une erreur finale
                if (attempt === maxRetries) {
                    throw new Error(
                        `Exact duplicate competency slugs detected after ${maxRetries} attempts:\n${duplicatedSlugs.join(
                            ", "
                        )}`
                    );
                }

                // sinon on relance la boucle en donnant le feedback au modèle
                continue;
            }


            // 6.x) QA LLM sur les règles métier (avant duplication)
            const qaResult = await qaCheckJobCorpusWithLLM(validated);

            if (!qaResult.ok) {
                if (qaResult.feedbackForModel) {
                    previousErrorsForModel.push(
                        [
                            `Tentative #${attempt} : certaines règles métier ne sont pas respectées.`,
                            qaResult.feedbackForModel,
                        ].join("\n\n")
                    );
                }

                console.error("QA LLM a détecté des problèmes de règles métier.");

                if (attempt === maxRetries) {
                    throw new Error(
                        `generateJobCorpus failed after ${maxRetries} attempts: QA LLM rules not satisfied.`
                    );
                }

                // On relance le LLM avec le feedback ajouté dans previousErrorsForModel
                continue;
            }


            // Détection des quasi-doublons
            const allNewFamilySlugs = validated.families.map((fam: any) =>
                fam.slug
            );

            const allNewSubFamilySlugs = validated.families.flatMap((fam: any) =>
                fam.subFamilies.map((sub: any) => sub.slug)
            );

            const allNewCompetencySlugs = validated.families.flatMap((fam: any) =>
                fam.subFamilies.flatMap((sub: any) =>
                    sub.competencies.map((c: any) => c.slug) // ici OK, slug existe bien dans le contrat
                )
            );

// 1) Familles
            const hasRejectedFamilyDup = await checkDuplicateFamilyOrSubfamilySlugs(
                allNewFamilySlugs,
                existingCompetencyFamilies,
                attempt,
                maxRetries,
                previousErrorsForModel,
                "family"
            );

// 2) Sous-familles
            const hasRejectedSubFamilyDup = await checkDuplicateFamilyOrSubfamilySlugs(
                allNewSubFamilySlugs,
                existingCompetencySubFamilies,
                attempt,
                maxRetries,
                previousErrorsForModel,
                "subFamily"
            );

// 3) Compétences (avec REPLACE / remap)
            const competencyDupResult = await checkDuplicateCompetencySlugs(
                validated,
                allNewCompetencySlugs,
                existingCompetencySlugs,
                attempt,
                maxRetries,
                previousErrorsForModel
            );

            if (competencyDupResult.replacements.length > 0) {
                console.info(
                    "Slug replacements applied automatically:\n" +
                    competencyDupResult.replacements
                        .map((r) => `- "${r.from}" -> "${r.to}"`)
                        .join("\n")
                );
            }


// Si au moins un type de slug a des doublons NON résolus → retry
            if (
                hasRejectedFamilyDup ||
                hasRejectedSubFamilyDup ||
                competencyDupResult.shouldRetry
            ) {
                continue;
            }

            // 6.y) QA EXPERT MÉTIER (pertinence / cohérence métier globale)
            const qaExpert = await qaCheckJobCorpusExpertWithLLM({
                jobTitle,
                jobDescription,
                slug,
                corpus: validated,
            });

            if (!qaExpert.ok && qaExpert.replacements.length > 0) {
                const feedback = qaExpert.replacements
                    .map(r => {
                        const fromPart = r.from ? ` (actuel: "${r.from}")` : "";
                        return [
                            `Chemin: ${r.path}`,
                            `Champ: ${r.field}`,
                            `Remplacer ${fromPart} par: "${r.to}"`,
                        ].join("\n");
                    })
                    .join("\n\n");

                previousErrorsForModel.push(
                    [
                        `Tentative #${attempt} : corrections demandées par la QA EXPERT métier (uniquement des remplacements) :`,
                        feedback,
                    ].join("\n\n")
                );

                if (attempt === maxRetries) {
                    throw new Error(
                        `generateJobCorpus failed after ${maxRetries} attempts: QA EXPERT métier not satisfied.`
                    );
                }

                continue;
            }


            // 7) Dernière passe : correction linguistique (orthographe / grammaire)
            const fixedLanguageJob = await fixLanguageInJobCorpusWithLLM(
                validated,
                language
            );

            // Par sécurité, on revalide une dernière fois après correction
            const finalValidated = jobJsonSchema.parse(
                fixedLanguageJob
            ) as JobJsonValidated;

            return finalValidated;
        } catch (error) {
            const formatted = formatErrorForModel(error);

            previousErrorsForModel.push(
                [
                    `Tentative #${attempt} échouée :`,
                    formatted,
                    // lastGeneratedJsonForRetry
                    //     ? `Extrait du dernier JSON généré:\n${lastGeneratedJsonForRetry.slice(
                    //         0,
                    //         500
                    //     )}`
                    //     : "",
                ]
                    .filter(Boolean)
                    .join("\n\n")
            );

            console.error(
                `generateJobCorpus tentative #${attempt} échouée :`,
                error
            );

            if (attempt === maxRetries) {
                if (error instanceof Error) {
                    throw new Error(
                        `generateJobCorpus failed after ${maxRetries} attempts. Last error: ${error.message}`
                    );
                }
                throw new Error(
                    `generateJobCorpus failed after ${maxRetries} attempts.`
                );
            }
        }
    }

    // Théoriquement inatteignable
    throw new Error("Unreachable: generateJobCorpus loop exited unexpectedly");
}

