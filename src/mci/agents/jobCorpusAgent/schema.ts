// src/agents/jobCorpusAgent/jobJsonSchema.ts
import { z } from "zod";

export const competencyKindSchema = z.enum(["SavoirFaire", "SavoirEtre"]);
export const acquisitionLevelSchema = z.enum([
    "Facile",
    "Moyen",
    "Difficile",
    "Expert",
]);

// OneWord = pas d'espace
const oneWordSchema = z
    .string()
    .min(1)
    .refine((val) => !/\s/.test(val), {
        message: "Must be a single word (no spaces)",
    });

const slugSchema = z
    .string()
    .min(3)
    .refine((val) => /^[a-z0-9_]+$/.test(val), {
        message:
            "slug must be snake_case: lowercase letters, digits, underscores only",
    });

export const competencySchema = z.object({
    kind: competencyKindSchema,
    name: z.string().min(3),
    slug: slugSchema,
    acquisitionLevel: acquisitionLevelSchema,
    description: z.string().min(5).max(45), // <= 45 caractères
    // NOTE: plus de `family` / `subFamily` ici.
});

export const competenciesSubFamilySchema = z.object({
    name: oneWordSchema,
    slug: slugSchema,
    competencies: z.array(competencySchema).min(1),
});

export const competenciesFamilySchema = z.object({
    name: oneWordSchema,
    slug: slugSchema,
    subFamilies: z.array(competenciesSubFamilySchema).min(1).max(2),
});

export const jobJsonSchema = z
    .object({
        jobTitle: z.string().min(2),
        jobDescription: z.string().min(10),
        slug: slugSchema,
        families: z.array(competenciesFamilySchema),
    })
    .superRefine((job, ctx) => {
        // 0) nom de famille unique
        const familyNames = new Set<string>();
        job.families.forEach((fam, famIndex) => {
            if (familyNames.has(fam.name)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Family name "${fam.name}" is duplicated. Each family.name must be unique.`,
                    path: ["families", famIndex, "name"],
                });
            } else {
                familyNames.add(fam.name);
            }
        });

        // 1) 5 CompetenciesFamily exactement
        if (job.families.length !== 5) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "There must be exactly 5 competency families.",
                path: ["families"],
            });
        }

        job.families.forEach((fam, famIndex) => {
            const allComps = fam.subFamilies.flatMap((sf) => sf.competencies);

            // 2) 10 compétences par CompetenciesFamily
            if (allComps.length !== 10) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Family "${fam.name}" must contain exactly 10 competencies (found ${allComps.length}).`,
                    path: ["families", famIndex, "subFamilies"],
                });
            }

            // 3) au moins 2 SavoirEtre par CompetenciesFamily
            const savoirEtreCount = allComps.filter(
                (c) => c.kind === "SavoirEtre"
            ).length;
            if (savoirEtreCount < 2) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: [
                        `Family "${fam.name}" must contain at least 2 competencies of kind "SavoirEtre".`,
                        `Pour corriger : dans cette famille, choisis 1 ou 2 compétences de type "SavoirFaire" parmi les moins prioritaires,`,
                        `supprime-les et crée à leur place 1 ou 2 nouvelles compétences de type "SavoirEtre" (en modifiant "kind", "name", "description" et éventuellement "slug" pour ces compétences).`,
                        `Le nombre total de compétences dans la famille doit rester exactement 10 : tu remplaces des compétences, tu n'en ajoutes pas.`
                    ].join(" "),
                    path: ["families", famIndex, "subFamilies"],
                });
            }

            // 4) noms de sous-famille différents du nom de la CompetenciesFamily
            const subNames = new Set<string>();
            fam.subFamilies.forEach((sub, subIndex) => {
                if (sub.name === fam.name) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Sub-family "${sub.name}" must be different from its family "${fam.name}".`,
                        path: ["families", famIndex, "subFamilies", subIndex, "name"],
                    });
                }

                // 4bis) noms de sous-famille uniques dans une même famille
                if (subNames.has(sub.name)) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Sub-family name "${sub.name}" is duplicated in family "${fam.name}".`,
                        path: ["families", famIndex, "subFamilies", subIndex, "name"],
                    });
                } else {
                    subNames.add(sub.name);
                }

                // 5) unicité des slugs de compétences dans UNE même sous-famille
                const compSlugs = new Set<string>();
                sub.competencies.forEach((comp, compIndex) => {
                    if (compSlugs.has(comp.slug)) {
                        ctx.addIssue({
                            code: z.ZodIssueCode.custom,
                            message: `Duplicate competency slug "${comp.slug}" in sub-family "${sub.name}". Slugs must be unique within a sub-family.`,
                            path: [
                                "families",
                                famIndex,
                                "subFamilies",
                                subIndex,
                                "competencies",
                                compIndex,
                                "slug",
                            ],
                        });
                    } else {
                        compSlugs.add(comp.slug);
                    }
                });
            });
        });

        // 6) UNICITÉ GLOBALE DES SLUGS DE COMPÉTENCE DANS LE JOB ENTIER
        const globalSlugMap = new Map<
            string,
            { famIndex: number; subIndex: number; compIndex: number }[]
        >();

        job.families.forEach((fam, famIndex) => {
            fam.subFamilies.forEach((sub, subIndex) => {
                sub.competencies.forEach((comp, compIndex) => {
                    const list =
                        globalSlugMap.get(comp.slug) ?? [];
                    list.push({ famIndex, subIndex, compIndex });
                    globalSlugMap.set(comp.slug, list);
                });
            });
        });

        for (const [slug, occurrences] of globalSlugMap.entries()) {
            if (occurrences.length > 1) {
                // On signale chaque occurrence à partir de la 2ème
                occurrences.forEach(({ famIndex, subIndex, compIndex }, idx) => {
                    if (idx === 0) return; // on laisse la première comme "référence"
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Competency slug "${slug}" is duplicated across the job. Each competency slug must be unique for a given job (50 distinct competencies).`,
                        path: [
                            "families",
                            famIndex,
                            "subFamilies",
                            subIndex,
                            "competencies",
                            compIndex,
                            "slug",
                        ],
                    });
                });
            }
        }
    });

export type JobJsonValidated = z.infer<typeof jobJsonSchema>;
