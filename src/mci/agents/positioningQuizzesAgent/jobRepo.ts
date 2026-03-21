// src/agents/positioning/jobRepo.ts
import { prisma } from "../../lib/prisma";
import { JobWithCompetencies, BackendCompetency } from "./types";

export async function getJobWithCompetencies(
    manualSlug: string
): Promise<JobWithCompetencies> {
    const job = await prisma.job.findUnique({
        where: { slug: manualSlug },
        include: {
            jobSubfamilyCompetencies: {
                include: {
                    competency: true,
                    subFamily: {
                        include: {
                            family: true,
                        },
                    },
                },
            },
            competencies: {
                include: {
                    families: true,
                    subFamilies: {
                        include: {
                            family: true,
                        },
                    },
                },
            },
        },
    });

    if (!job) {
        throw new Error(`Job not found for slug "${manualSlug}"`);
    }

    const jobTitle = job.title;
    const slug = job.slug;
    const jobDescription =
        job.description
        ?? `Modèle de compétences pour le métier ${jobTitle}.`;

    const competencyMap = new Map<string, BackendCompetency>();

    for (const relation of job.jobSubfamilyCompetencies) {
        const competency = relation.competency;
        competencyMap.set(competency.slug, {
            slug: competency.slug,
            name: competency.name,
            description:
                competency.description
                ?? `Compétence associée au métier ${jobTitle} (description manquante).`,
            acquisitionLevel: competency.level,
        });
    }

    for (const competency of job.competencies) {
        if (competencyMap.has(competency.slug)) {
            continue;
        }
        competencyMap.set(competency.slug, {
            slug: competency.slug,
            name: competency.name,
            description:
                competency.description
                ?? `Compétence associée au métier ${jobTitle} (description manquante).`,
            acquisitionLevel: competency.level,
        });
    }

    const competencies = Array.from(competencyMap.values()).sort((a, b) =>
        a.name.localeCompare(b.name, "fr"),
    );

    if (competencies.length === 0) {
        throw new Error(`No competencies found for job "${slug}"`);
    }

    const jobWithCompetencies: JobWithCompetencies = {
        jobTitle,
        slug: slug,
        jobDescription,
        competencies,
    };

    return jobWithCompetencies;
}
