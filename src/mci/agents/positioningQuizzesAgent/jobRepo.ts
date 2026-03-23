import { prisma } from "../../lib/prisma";
import {
    getAcquisitionLevelWeight,
} from "./difficulty";
import {
    JobPositioningFamily,
    LoadedJobFamilyPositioningScope,
    LoadedJobPositioningScope,
    LoadedPositioningScope,
    PositioningGenerationScope,
    PositioningScopeCompetency,
    PositioningScopeFamilyRef,
    PositioningScopeJobRef,
} from "./types";

type JobCompetencyAssignment = {
    competency: {
        slug: string;
        name: string;
        description: string;
        acquisitionLevel?: string | null;
    };
    families: PositioningScopeFamilyRef[];
};

const EXPECTED_JOB_FAMILY_COUNT = 5;
const EXPECTED_COMPETENCIES_PER_FAMILY = 10;
const EXPECTED_TOTAL_COMPETENCIES =
    EXPECTED_JOB_FAMILY_COUNT * EXPECTED_COMPETENCIES_PER_FAMILY;

function sortFamilies(left: PositioningScopeFamilyRef, right: PositioningScopeFamilyRef) {
    return left.slug.localeCompare(right.slug, "en");
}

function buildPositioningScopeCompetency(input: {
    slug: string;
    name: string;
    description: string;
    acquisitionLevel?: string | null;
    sourceJobSlugs: string[];
    sourceFamilySlugs: string[];
    jobCount: number;
    familyCount: number;
}): PositioningScopeCompetency {
    return {
        slug: input.slug,
        name: input.name,
        description: input.description,
        acquisitionLevel: input.acquisitionLevel ?? null,
        sourceJobSlugs: [...input.sourceJobSlugs].sort((left, right) =>
            left.localeCompare(right, "en"),
        ),
        sourceFamilySlugs: [...input.sourceFamilySlugs].sort((left, right) =>
            left.localeCompare(right, "en"),
        ),
        importanceScore: {
            jobCount: input.jobCount,
            familyCount: input.familyCount,
            acquisitionWeight: getAcquisitionLevelWeight(input.acquisitionLevel),
        },
    };
}

function validateLoadedJobScope(scope: LoadedJobPositioningScope): LoadedJobPositioningScope {
    if (scope.families.length !== EXPECTED_JOB_FAMILY_COUNT) {
        throw new Error(
            `Job "${scope.slug}" must expose exactly ${EXPECTED_JOB_FAMILY_COUNT} families (found ${scope.families.length})`,
        );
    }

    const globalSlugs = new Set<string>();

    scope.families.forEach((family) => {
        if (family.competencies.length !== EXPECTED_COMPETENCIES_PER_FAMILY) {
            throw new Error(
                `Family "${family.slug}" for job "${scope.slug}" must expose exactly ${EXPECTED_COMPETENCIES_PER_FAMILY} competencies (found ${family.competencies.length})`,
            );
        }

        const familySlugs = new Set<string>();
        family.competencies.forEach((competency) => {
            if (familySlugs.has(competency.slug)) {
                throw new Error(
                    `Family "${family.slug}" for job "${scope.slug}" contains duplicate competency slug "${competency.slug}"`,
                );
            }
            familySlugs.add(competency.slug);

            if (globalSlugs.has(competency.slug)) {
                throw new Error(
                    `Job "${scope.slug}" contains duplicate competency slug "${competency.slug}" across families`,
                );
            }
            globalSlugs.add(competency.slug);
        });
    });

    if (globalSlugs.size !== EXPECTED_TOTAL_COMPETENCIES) {
        throw new Error(
            `Job "${scope.slug}" must expose exactly ${EXPECTED_TOTAL_COMPETENCIES} distinct competency slugs (found ${globalSlugs.size})`,
        );
    }

    return {
        ...scope,
        competencies: scope.families.flatMap((family) => family.competencies),
    };
}

function validateLoadedJobFamilyScope(
    scope: LoadedJobFamilyPositioningScope,
): LoadedJobFamilyPositioningScope {
    const uniqueCompetencies = new Set(scope.competencies.map((competency) => competency.slug));
    if (scope.competencies.length !== EXPECTED_TOTAL_COMPETENCIES) {
        throw new Error(
            `Job family "${scope.slug}" must retain exactly ${EXPECTED_TOTAL_COMPETENCIES} competencies after ranking (found ${scope.competencies.length})`,
        );
    }
    if (uniqueCompetencies.size !== scope.competencies.length) {
        throw new Error(
            `Job family "${scope.slug}" contains duplicate competency slugs after ranking`,
        );
    }

    return scope;
}

function extractFamiliesFromCompetencyRecord(competency: any): PositioningScopeFamilyRef[] {
    const familyMap = new Map<string, PositioningScopeFamilyRef>();

    for (const family of competency.families ?? []) {
        familyMap.set(family.slug, {
            id: family.id,
            slug: family.slug,
            name: family.name,
        });
    }

    for (const subFamily of competency.subFamilies ?? []) {
        const family = subFamily.family;
        if (!family) {
            continue;
        }
        familyMap.set(family.slug, {
            id: family.id,
            slug: family.slug,
            name: family.name,
        });
    }

    return Array.from(familyMap.values()).sort(sortFamilies);
}

function extractJobCompetencyAssignments(job: any): JobCompetencyAssignment[] {
    const assignments = new Map<string, JobCompetencyAssignment>();

    for (const relation of job.jobSubfamilyCompetencies ?? []) {
        const competency = relation.competency;
        const family = relation.subFamily?.family;
        if (!competency || !family) {
            continue;
        }

        const existing = assignments.get(competency.slug);
        const familyRef: PositioningScopeFamilyRef = {
            id: family.id,
            slug: family.slug,
            name: family.name,
        };

        if (existing) {
            const families = new Map(existing.families.map((item) => [item.slug, item]));
            families.set(familyRef.slug, familyRef);
            existing.families = Array.from(families.values()).sort(sortFamilies);
            continue;
        }

        assignments.set(competency.slug, {
            competency: {
                slug: competency.slug,
                name: competency.name,
                description:
                    competency.description
                    ?? `Compétence associée au métier ${job.title} (description manquante).`,
                acquisitionLevel: competency.level ?? null,
            },
            families: [familyRef],
        });
    }

    for (const competency of job.competencies ?? []) {
        const existing = assignments.get(competency.slug);
        const families = extractFamiliesFromCompetencyRecord(competency);

        if (existing) {
            const familyMap = new Map(existing.families.map((item) => [item.slug, item]));
            families.forEach((family) => familyMap.set(family.slug, family));
            existing.families = Array.from(familyMap.values()).sort(sortFamilies);
            continue;
        }

        assignments.set(competency.slug, {
            competency: {
                slug: competency.slug,
                name: competency.name,
                description:
                    competency.description
                    ?? `Compétence associée au métier ${job.title} (description manquante).`,
                acquisitionLevel: competency.level ?? null,
            },
            families,
        });
    }

    return Array.from(assignments.values()).sort((left, right) =>
        left.competency.slug.localeCompare(right.competency.slug, "en"),
    );
}

export function rankJobFamilyCompetencies(
    competencies: PositioningScopeCompetency[],
): PositioningScopeCompetency[] {
    return [...competencies].sort((left, right) => {
        const jobCountDiff =
            right.importanceScore.jobCount - left.importanceScore.jobCount;
        if (jobCountDiff !== 0) {
            return jobCountDiff;
        }

        const familyCountDiff =
            right.importanceScore.familyCount - left.importanceScore.familyCount;
        if (familyCountDiff !== 0) {
            return familyCountDiff;
        }

        const acquisitionWeightDiff =
            right.importanceScore.acquisitionWeight
            - left.importanceScore.acquisitionWeight;
        if (acquisitionWeightDiff !== 0) {
            return acquisitionWeightDiff;
        }

        return left.slug.localeCompare(right.slug, "en");
    });
}

export async function loadPositioningScopeForJob(
    slug: string,
): Promise<LoadedJobPositioningScope> {
    const job: any = await prisma.job.findUnique({
        where: { slug },
        include: {
            competenciesFamilies: true,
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
        throw new Error(`Job not found for slug "${slug}"`);
    }

    const familyRefs = [...(job.competenciesFamilies ?? [])]
        .map((family: any) => ({
            id: family.id,
            slug: family.slug,
            name: family.name,
        }))
        .sort(sortFamilies);

    const familiesBySlug = new Map(
        familyRefs.map((family) => [
            family.slug,
            {
                id: family.id,
                slug: family.slug,
                name: family.name,
                competencies: [] as PositioningScopeCompetency[],
            },
        ]),
    );

    const globalFamilyByCompetencySlug = new Map<string, string>();

    extractJobCompetencyAssignments(job).forEach((assignment) => {
        if (assignment.families.length === 0) {
            throw new Error(
                `Competency "${assignment.competency.slug}" for job "${slug}" has no family`,
            );
        }

        if (assignment.families.length > 1) {
            throw new Error(
                `Competency "${assignment.competency.slug}" for job "${slug}" belongs to multiple families`,
            );
        }

        const family = assignment.families[0];
        const familyBucket = familiesBySlug.get(family.slug);
        if (!familyBucket) {
            return;
        }

        const existingFamilySlug = globalFamilyByCompetencySlug.get(
            assignment.competency.slug,
        );
        if (existingFamilySlug && existingFamilySlug !== family.slug) {
            throw new Error(
                `Competency "${assignment.competency.slug}" for job "${slug}" appears in multiple families`,
            );
        }
        globalFamilyByCompetencySlug.set(assignment.competency.slug, family.slug);

        familyBucket.competencies.push(
            buildPositioningScopeCompetency({
                slug: assignment.competency.slug,
                name: assignment.competency.name,
                description: assignment.competency.description,
                acquisitionLevel: assignment.competency.acquisitionLevel ?? null,
                sourceJobSlugs: [job.slug],
                sourceFamilySlugs: [family.slug],
                jobCount: 1,
                familyCount: 1,
            }),
        );
    });

    const scope: LoadedJobPositioningScope = {
        kind: "JOB",
        slug: job.slug,
        title: job.title,
        description:
            job.description
            ?? `Modèle de compétences pour le métier ${job.title}.`,
        jobId: job.id,
        families: familyRefs.map((family) => {
            const familyBucket = familiesBySlug.get(family.slug);
            if (!familyBucket) {
                throw new Error(
                    `Missing competency bucket for family "${family.slug}"`,
                );
            }

            return {
                ...familyBucket,
                competencies: [...familyBucket.competencies].sort((left, right) =>
                    left.slug.localeCompare(right.slug, "en"),
                ),
            };
        }),
        competencies: [],
    };

    return validateLoadedJobScope(scope);
}

export async function loadPositioningScopeForJobFamily(
    slug: string,
): Promise<LoadedJobFamilyPositioningScope> {
    const jobFamily: any = await prisma.jobFamily.findUnique({
        where: { slug },
        include: {
            jobs: {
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
                orderBy: {
                    slug: "asc",
                },
            },
        },
    });

    if (!jobFamily) {
        throw new Error(`Job family not found for slug "${slug}"`);
    }

    const jobs: PositioningScopeJobRef[] = jobFamily.jobs.map((job: any) => ({
        id: job.id,
        slug: job.slug,
        title: job.title,
        description:
            job.description
            ?? `Modèle de compétences pour le métier ${job.title}.`,
    }));

    const aggregated = new Map<
        string,
        {
            slug: string;
            name: string;
            description: string;
            acquisitionLevel?: string | null;
            jobs: Map<string, string>;
            families: Map<string, string>;
        }
    >();

    jobFamily.jobs.forEach((job: any) => {
        extractJobCompetencyAssignments(job).forEach((assignment) => {
            const existing = aggregated.get(assignment.competency.slug);
            if (!existing) {
                aggregated.set(assignment.competency.slug, {
                    slug: assignment.competency.slug,
                    name: assignment.competency.name,
                    description: assignment.competency.description,
                    acquisitionLevel: assignment.competency.acquisitionLevel ?? null,
                    jobs: new Map([[job.slug, job.slug]]),
                    families: new Map(
                        assignment.families.map((family) => [family.slug, family.slug]),
                    ),
                });
                return;
            }

            existing.jobs.set(job.slug, job.slug);
            assignment.families.forEach((family) =>
                existing.families.set(family.slug, family.slug),
            );
            if (
                getAcquisitionLevelWeight(assignment.competency.acquisitionLevel)
                > getAcquisitionLevelWeight(existing.acquisitionLevel)
            ) {
                existing.acquisitionLevel = assignment.competency.acquisitionLevel ?? null;
            }
        });
    });

    const rankedCompetencies = rankJobFamilyCompetencies(
        Array.from(aggregated.values()).map((entry) =>
            buildPositioningScopeCompetency({
                slug: entry.slug,
                name: entry.name,
                description: entry.description,
                acquisitionLevel: entry.acquisitionLevel ?? null,
                sourceJobSlugs: Array.from(entry.jobs.keys()),
                sourceFamilySlugs: Array.from(entry.families.keys()),
                jobCount: entry.jobs.size,
                familyCount: entry.families.size,
            }),
        ),
    );

    const scope: LoadedJobFamilyPositioningScope = {
        kind: "JOB_FAMILY",
        slug: jobFamily.slug,
        title: jobFamily.name,
        description:
            jobFamily.description
            ?? `Modèle de compétences pour la famille de métiers ${jobFamily.name}.`,
        jobFamilyId: jobFamily.id,
        jobs,
        competencies: rankedCompetencies.slice(0, EXPECTED_TOTAL_COMPETENCIES),
    };

    return validateLoadedJobFamilyScope(scope);
}

export async function loadPositioningScope(
    scope: PositioningGenerationScope,
): Promise<LoadedPositioningScope> {
    if (scope.kind === "JOB") {
        return loadPositioningScopeForJob(scope.slug);
    }

    return loadPositioningScopeForJobFamily(scope.slug);
}

export function validateLoadedPositioningScope(
    scope: LoadedPositioningScope,
): LoadedPositioningScope {
    if (scope.kind === "JOB") {
        return validateLoadedJobScope(scope);
    }

    return validateLoadedJobFamilyScope(scope);
}
