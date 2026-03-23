import {CompetencyType, JobProgressionLevel, Level, QuizType} from '@prisma/client';
import {resolveFields} from '../i18n/translate';
import {prisma} from "../config/db";
import {MURYA_ERROR} from "../constants/errorCodes";
import {ServiceError} from "../utils/serviceError";

/**
 * Recherche de jobs avec support multilingue (lang = 'fr' ou 'en').
 */
export interface SearchOptions {
    page?: number;
    perPage?: number;
    lang?: string;
}

/**
 * Recherche de jobs avec pagination + multilingue
 */
export const searchJobs = async (
    query: string,
    {page = 1, perPage = 20, lang = 'en'}: SearchOptions = {},
) => {
    const skip = (page - 1) * perPage;

    const where: any = {
        AND: [
            {isActive: true},
        ],
        OR: [
            {title: {contains: query, mode: 'insensitive'}},
            {slug: {contains: query, mode: 'insensitive'}},
            {description: {contains: query, mode: 'insensitive'}},
            {
                jobFamily: {
                    name: {contains: query, mode: 'insensitive'},
                },
            },
        ],
    };

    const [jobs, total] = await Promise.all([
        prisma.job.findMany({
            where,
            orderBy: {title: 'asc'},
            // include: {jobFamily: true},
            skip,
            take: perPage,
        }),
        prisma.job.count({where}),
    ]);

    const localizedJobs = await Promise.all(
        jobs.map(async (job: any) => {
            const localizedJob = await resolveFields({
                entity: 'Job',
                entityId: job.id,
                fields: ['title', 'description'],
                lang,
                base: job,
            });

            const localizedJobFamily = job.jobFamily
                ? await resolveFields({
                    entity: 'JobFamily',
                    entityId: job.jobFamily.id,
                    fields: ['name'],
                    lang,
                    base: job.jobFamily,
                })
                : null;

            return {...localizedJob, jobFamily: localizedJobFamily};
        }),
    );

    return {
        items: localizedJobs,
        pagination: {
            page,
            perPage,
            total,
            totalPages: Math.ceil(total / perPage),
        },
    };
};

export const getJobsFamiliesAndSubFamilies = async ({page = 1, perPage = 20, lang = 'en'}: SearchOptions) => {
    const skip = (page - 1) * perPage;
    const [jobs, total] = await Promise.all([
        prisma.job.findMany({
            orderBy: {title: 'asc'},
            skip,
            take: perPage,
            include: {
                competenciesFamilies: true,
                competenciesSubfamilies: true,
                competencies: true,
            }
        }),
        prisma.job.count({}),
    ]);

    const localizedJobs = await Promise.all(
        jobs.map(async (job) => {
            const localizedJob = await resolveFields({
                entity: 'Job',
                entityId: job.id,
                fields: ['title', 'description'],
                lang,
                base: job,
            });

            const localizedCompetenciesFamilies = await resolveFields({
                entity: 'CompetenciesFamily',
                entityId: job.id,
                fields: ['name', 'description'],
                lang,
                base: job.competenciesFamilies,
            });

            const localizedCompetenciesSubfamilies = await resolveFields({
                entity: 'CompetenciesSubFamily',
                entityId: job.id,
                fields: ['name', 'description'],
                lang,
                base: job.competenciesSubfamilies,
            });

            const localizedCompetencies = await resolveFields({
                entity: 'Competency',
                entityId: job.id,
                fields: ['name'],
                lang,
                base: job.competencies,
            });


            return {...localizedJob, competenciesFamilies: localizedCompetenciesFamilies, competenciesSubfamilies: localizedCompetenciesSubfamilies, competencies: localizedCompetencies};
        }),
    );

    return {
        items: localizedJobs,
        pagination: {
            page,
            perPage,
            total,
            totalPages: Math.ceil(total / perPage),
        },
    };
}

/**
 * Récupère les détails d’un job, avec ses familles de compétences et compétences,
 * tout en appliquant les traductions selon la langue demandée.
 */
export const getJobDetails = async (jobId: string, lang: string = 'en') => {
    const job = await prisma.job.findUnique({
        where: {id: jobId},
        include: {
            jobFamily: true,
            competenciesFamilies: {
                include: {
                    competencies: true,
                    subFamilies: true,
                },
            },
            competencies: {
                include: {
                    families: {
                        include: {
                            competencies: true,
                            subFamilies: true,
                        },
                    },
                },
            },
            kiviats: true,
        },
    });

    if (!job) return null;

    // Localiser le job
    const localizedJob = await resolveFields({
        entity: 'Job',
        entityId: job.id,
        fields: ['title', 'description'],
        lang,
        base: job,
    });

    // Localiser la JobFamily
    const localizedJobFamily = job.jobFamily
        ? await resolveFields({
            entity: 'JobFamily',
            entityId: job.jobFamily.id,
            fields: ['name'],
            lang,
            base: job.jobFamily,
        })
        : null;

    // Localiser les familles de compétences
    const localizedFamilies = await Promise.all(
        job.competenciesFamilies.map(async (fam) => {
            const locFam = await resolveFields({
                entity: 'CompetenciesFamily',
                entityId: fam.id,
                fields: ['name', 'description'],
                lang,
                base: fam,
            });

            return {
                ...locFam,
                subFamilies: fam.subFamilies,
                competencies: fam.competencies,
            };
        }),
    );

    // Localiser les compétences
    const localizedCompetencies = await Promise.all(
        job.competencies.map(async (comp) => {
            return await resolveFields({
                entity: 'Competency',
                entityId: comp.id,
                fields: ['name'],
                lang,
                base: comp,
            });
        }),
    );

    return {
        id: localizedJob.id,
        scope: 'JOB',
        ...localizedJob,
        jobFamily: localizedJobFamily,
        competenciesFamilies: localizedFamilies,
        competencies: localizedCompetencies,
        kiviats: job.kiviats,
    };
};

export const getJobFamilyDetails = async (jobFamilyId: string, lang: string = 'en') => {
    const jobFamily = await prisma.jobFamily.findUnique({
        where: {id: jobFamilyId},
        include: {
            jobs: {
                include: {
                    competenciesFamilies: true,
                },
            },
        },
    });

    if (!jobFamily) return null;

    const localizedJobFamily = await resolveFields({
        entity: 'JobFamily',
        entityId: jobFamily.id,
        fields: ['name'],
        lang,
        base: jobFamily,
    });

    const localizedJobs = await Promise.all(
        jobFamily.jobs.map(async (job) => {
            const localizedJob = await resolveFields({
                entity: 'Job',
                entityId: job.id,
                fields: ['title', 'description'],
                lang,
                base: job,
            });
            return {...job, ...localizedJob};
        }),
    );

    const familyCounts = new Map<string, number>();
    jobFamily.jobs.forEach((job) => {
        job.competenciesFamilies.forEach((family) => {
            familyCounts.set(family.id, (familyCounts.get(family.id) ?? 0) + 1);
        });
    });

    const topFamilyIds = Array.from(familyCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([familyId]) => familyId);

    const families = topFamilyIds.length
        ? await prisma.competenciesFamily.findMany({
            where: {id: {in: topFamilyIds}},
            include: {
                subFamilies: true,
            },
        })
        : [];

    const localizedFamilies = await Promise.all(
        families.map(async (family) => {
            const localizedFamily = await resolveFields({
                entity: 'CompetenciesFamily',
                entityId: family.id,
                fields: ['name', 'description'],
                lang,
                base: family,
            });
            return {...family, ...localizedFamily};
        }),
    );

    const subFamilies = await prisma.competenciesSubFamily.findMany({
        where: {familyId: {in: topFamilyIds}},
    });

    const localizedSubFamilies = await Promise.all(
        subFamilies.map(async (subFamily) => {
            const localizedSubFamily = await resolveFields({
                entity: 'CompetenciesSubFamily',
                entityId: subFamily.id,
                fields: ['name', 'description'],
                lang,
                base: subFamily,
            });
            return {...subFamily, ...localizedSubFamily};
        }),
    );

    const jobIds = jobFamily.jobs.map((job) => job.id);
    const competenciesById = new Map<string, any>();
    for (const familyId of topFamilyIds) {
        const jobsWithCompetencies = await prisma.job.findMany({
            where: {id: {in: jobIds}},
            select: {
                competencies: {
                    where: {families: {some: {id: familyId}}},
                    include: {families: true, subFamilies: true},
                },
            },
        });

        const competencyCounts = new Map<string, number>();
        const familyCompetenciesById = new Map<string, any>();
        for (const job of jobsWithCompetencies) {
            for (const comp of job.competencies) {
                competencyCounts.set(comp.id, (competencyCounts.get(comp.id) ?? 0) + 1);
                if (!familyCompetenciesById.has(comp.id)) {
                    familyCompetenciesById.set(comp.id, comp);
                }
            }
        }

        const topCompetencyIds = Array.from(competencyCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([id]) => id);

        for (const compId of topCompetencyIds) {
            const comp = familyCompetenciesById.get(compId);
            if (comp) {
                competenciesById.set(compId, comp);
            }
        }
    }

    const competencies = Array.from(competenciesById.values());
    const localizedCompetencies = await Promise.all(
        competencies.map(async (comp) => {
            const localized = await resolveFields({
                entity: 'Competency',
                entityId: comp.id,
                fields: ['name', 'description'],
                lang,
                base: comp,
            });
            return {...comp, ...localized};
        }),
    );

    const jobKiviats = await prisma.jobKiviat.findMany({
        where: {
            jobId: {in: jobIds},
            competenciesFamilyId: {in: topFamilyIds},
        },
        select: {
            competenciesFamilyId: true,
            level: true,
            radarScore0to5: true,
        },
    });

    const levels = [
        JobProgressionLevel.BEGINNER,
        JobProgressionLevel.JUNIOR,
        JobProgressionLevel.MIDLEVEL,
        JobProgressionLevel.SENIOR,
    ];

    const kiviats = topFamilyIds.flatMap((familyId) => {
        return levels.map((level) => {
            const values = jobKiviats
                .filter((k) => k.competenciesFamilyId === familyId && k.level === level)
                .map((k) => Number(k.radarScore0to5));
            const radarScore0to5 = values.length
                ? values.reduce((sum, v) => sum + v, 0) / values.length
                : 0;
            const continuous0to10 = radarScore0to5 * 2;
            return {
                id: `${familyId}:${level}`,
                jobId: null,
                jobFamilyId: jobFamily.id,
                userJobId: null,
                competenciesFamilyId: familyId,
                level,
                rawScore0to10: continuous0to10,
                radarScore0to5,
                continuous0to10,
                masteryAvg0to1: continuous0to10 / 10,
                jobFamily: {id: jobFamily.id, name: localizedJobFamily.name, slug: jobFamily.slug},
                competenciesFamily: localizedFamilies.find((f) => f.id === familyId) ?? null,
            };
        });
    });

    return {
        id: jobFamily.id,
        scope: 'JOB_FAMILY',
        title: localizedJobFamily.name,
        description: null,
        jobs: localizedJobs,
        competenciesFamilies: localizedFamilies,
        competenciesSubFamilies: localizedSubFamilies,
        competencies: localizedCompetencies,
        kiviats,
    };
};

/**
 * Récupère les détails d’une famille de compétences liée à un job.
 */
export const getCompetencyFamilyDetailsForJob = async (
    jobId: string,
    cfId: string,
    lang: string = 'en',
) => {
    const job = await prisma.job.findUnique({where: {id: jobId}});
    if (!job) {
        const jobFamily = await prisma.jobFamily.findUnique({
            where: {id: jobId},
            select: {id: true},
        });
        if (!jobFamily) {
            throw new Error('Job not found');
        }
        return await getCompetencyFamilyDetailsForJobFamily(jobFamily.id, cfId, lang);
    }

    const family = await prisma.competenciesFamily.findUnique({
        where: {id: cfId},
    });
    if (!family) throw new Error('Competency Family not found');

    const competencies = await prisma.competency.findMany({
        where: {
            jobs: {some: {id: jobId}},
            families: {some: {id: cfId}},
        },
    });

    const localizedJob = await resolveFields({
        entity: 'Job',
        entityId: job.id,
        fields: ['title', 'description'],
        lang,
        base: job,
    });

    const localizedFamily = await resolveFields({
        entity: 'CompetenciesFamily',
        entityId: family.id,
        fields: ['name', 'description'],
        lang,
        base: family,
    });

    const localizedCompetencies = await Promise.all(
        competencies.map((comp) =>
            resolveFields({
                entity: 'Competency',
                entityId: comp.id,
                fields: ['name'],
                lang,
                base: comp,
            }),
        ),
    );

    return {
        job: localizedJob,
        family: localizedFamily,
        competencies: localizedCompetencies,
    };
};

export const getCompetencyFamilyDetailsForJobFamily = async (
    jobFamilyId: string,
    cfId: string,
    lang: string = 'en',
) => {
    const jobFamily = await prisma.jobFamily.findUnique({
        where: {id: jobFamilyId},
        select: {id: true, name: true, slug: true},
    });
    if (!jobFamily) {
        throw new Error('JobFamily not found');
    }

    const jobs = await prisma.job.findMany({
        where: {jobFamilyId},
        select: {
            competencies: {
                where: {families: {some: {id: cfId}}},
                include: {families: true, subFamilies: true},
            },
        },
    });

    const competencyCounts = new Map<string, number>();
    const competenciesById = new Map<string, any>();
    for (const job of jobs) {
        for (const comp of job.competencies) {
            competencyCounts.set(comp.id, (competencyCounts.get(comp.id) ?? 0) + 1);
            if (!competenciesById.has(comp.id)) {
                competenciesById.set(comp.id, comp);
            }
        }
    }

    const topCompetencyIds = Array.from(competencyCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([id]) => id);

    const competencies = topCompetencyIds
        .map((id) => competenciesById.get(id))
        .filter(Boolean);

    const localizedCompetencies = await Promise.all(
        competencies.map((comp) =>
            resolveFields({
                entity: 'Competency',
                entityId: comp.id,
                fields: ['name'],
                lang,
                base: comp,
            }),
        ),
    );

    const family = await prisma.competenciesFamily.findUnique({
        where: {id: cfId},
    });
    if (!family) {
        throw new Error('Competency Family not found');
    }

    const localizedFamily = await resolveFields({
        entity: 'CompetenciesFamily',
        entityId: family.id,
        fields: ['name', 'description'],
        lang,
        base: family,
    });

    return {
        scope: 'JOB_FAMILY',
        jobFamily: {id: jobFamily.id, name: jobFamily.name, slug: jobFamily.slug},
        family: localizedFamily,
        competencies: localizedCompetencies,
    };
};

export interface CompetencyDto {
    kind?: string;
    name: string;
    slug?: string;
    acquisitionLevel?: string;
    family?: string;
    subFamily?: string;
    description?: string;
}

export interface CompetencySubFamilyDto {
    name: string;
    competencies?: CompetencyDto[];
}

export interface CompetencyFamilyDto {
    name: string;
    subFamilies?: CompetencySubFamilyDto[];
    competencies?: CompetencyDto[];
}

export interface JobCompetencyPayload {
    jobTitle: string;
    slug?: string;
    jobDescription?: string;
    families?: CompetencyFamilyDto[];
}

export interface PositioningQuizResponsePayload {
    text: string;
    isCorrect: boolean;
    metadata?: any;
    index: number;
}

export interface PositioningQuizQuestionPayload {
    id?: string;
    text: string;
    competencySlug: string;
    difficulty: string;
    timeLimitInSeconds: number;
    points: number;
    mediaUrl?: string | null;
    metadata?: any;
    index: number;
    responses: PositioningQuizResponsePayload[];
}

export interface PositioningQuizPayload {
    index: number;
    title: string;
    description?: string;
    questions: PositioningQuizQuestionPayload[];
}

export interface PositioningQuizImportPayload {
    title?: string;
    jobTitle?: string;
    slug?: string;
    quizzes: PositioningQuizPayload[];
}

type CompetencyCandidate = {
    name: string;
    normalizedName: string;
    source: 'payload' | 'database';
    context?: string;
};

type NearDuplicateWarning = {
    first: CompetencyCandidate;
    second: CompetencyCandidate;
    similarity: number;
};

const MIN_DAILY_COMPETENCY_COUNT = 10;

const levenshteinDistance = (a: string, b: string): number => {
    const dp: number[][] = Array.from({length: a.length + 1}, (_, i) =>
        Array.from({length: b.length + 1}, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
    );

    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            dp[i][j] = Math.min(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + cost,
            );
        }
    }

    return dp[a.length][b.length];
};

const similarityScore = (a: string, b: string): number => {
    const maxLength = Math.max(a.length, b.length);
    if (maxLength === 0) return 1;

    const distance = levenshteinDistance(a, b);
    return 1 - distance / maxLength;
};

const detectNearDuplicateCompetencies = (
    payloadCompetencies: CompetencyCandidate[],
    existingCompetencies: CompetencyCandidate[],
    threshold: number = 0.82,
): NearDuplicateWarning[] => {
    const warnings: NearDuplicateWarning[] = [];

    const checkPair = (first: CompetencyCandidate, second: CompetencyCandidate) => {
        if (first.normalizedName === second.normalizedName) return;
        const score = similarityScore(first.normalizedName, second.normalizedName);
        if (score >= threshold) {
            warnings.push({
                first,
                second,
                similarity: Number(score.toFixed(2)),
            });
        }
    };

    // Compare payload entries with each other.
    for (let i = 0; i < payloadCompetencies.length; i++) {
        for (let j = i + 1; j < payloadCompetencies.length; j++) {
            checkPair(payloadCompetencies[i], payloadCompetencies[j]);
        }
    }

    // Compare payload entries with existing database competencies.
    for (const payload of payloadCompetencies) {
        for (const existing of existingCompetencies) {
            checkPair(payload, existing);
        }
    }

    return warnings;
};


const mapKindToType = (kind?: string): CompetencyType => {
    if (kind?.toLowerCase() === 'savoiretre') return CompetencyType.SOFT_SKILL;
    return CompetencyType.HARD_SKILL;
};

const mapAcquisitionToLevel = (level?: string): Level => {
    const normalized = level?.toLowerCase();
    if (normalized === 'facile') return Level.EASY;
    if (normalized === 'difficile') return Level.HARD;
    if (normalized === 'expert') return Level.EXPERT;
    return Level.MEDIUM;
};

const difficultyToLevel = (difficulty?: string): Level => {
    const normalized = difficulty?.toUpperCase();
    if (normalized === 'EASY') return Level.EASY;
    if (normalized === 'MEDIUM') return Level.MEDIUM;
    if (normalized === 'HARD' || normalized === 'DIFFICULT') return Level.HARD;
    if (normalized === 'EXPERT') return Level.EXPERT;
    return Level.MEDIUM;
};

const pickHighestLevel = (levels: Level[]): Level => {
    const weights: Record<Level, number> = {
        [Level.EASY]: 1,
        [Level.MEDIUM]: 2,
        [Level.HARD]: 3,
        [Level.EXPERT]: 4,
        [Level.MIX]: 0,
    };

    return levels.reduce<Level>((best, current) => {
        return weights[current] > weights[best] ? current : best;
    }, Level.EASY);
};

const collectUniqueCompetencySlugs = (payload: JobCompetencyPayload) => {
    const uniqueSlugs = new Set<string>();

    for (const family of payload.families ?? []) {
        for (const competency of family.competencies ?? []) {
            const slug = competency.slug?.trim();
            if (slug) {
                uniqueSlugs.add(slug);
            }
        }

        for (const subFamily of family.subFamilies ?? []) {
            for (const competency of subFamily.competencies ?? []) {
                const slug = competency.slug?.trim();
                if (slug) {
                    uniqueSlugs.add(slug);
                }
            }
        }
    }

    return uniqueSlugs;
};

const assertMinimumDailyCompetencies = (payload: JobCompetencyPayload) => {
    const uniqueSlugs = collectUniqueCompetencySlugs(payload);

    if (uniqueSlugs.size < MIN_DAILY_COMPETENCY_COUNT) {
        throw new ServiceError(
            `A job must expose at least ${MIN_DAILY_COMPETENCY_COUNT} unique competencies to support daily quiz generation (found: ${uniqueSlugs.size})`,
            400,
            MURYA_ERROR.INVALID_REQUEST,
        );
    }
};

export const createJobWithCompetencies = async (payload: any) => {
    const jobSlug = payload.slug;

    return prisma.$transaction(async (tx) => {

        const payloadCompetencies: CompetencyCandidate[] = [];
        for (const family of payload.families ?? []) {
            for (const competency of family.competencies ?? []) {
                const normalizedCompetencyName = competency.slug;
                payloadCompetencies.push({
                    name: competency.name,
                    normalizedName: normalizedCompetencyName,
                    source: 'payload',
                    context: family.name,
                });
            }
            for (const subFamily of family.subFamilies ?? []) {
                for (const competency of subFamily.competencies ?? []) {
                    const normalizedCompetencyName = competency.slug;
                    payloadCompetencies.push({
                        name: competency.name,
                        normalizedName: normalizedCompetencyName,
                        source: 'payload',
                        context: `${family.name} > ${subFamily.name}`,
                    });
                }
            }
        }

        const existingCompetencies = await tx.competency.findMany({
            select: {id: true, name: true, slug: true},
        });

        const nearDuplicateWarnings = detectNearDuplicateCompetencies(
            payloadCompetencies,
            existingCompetencies.map((comp) => ({
                name: comp.name,
                normalizedName: comp.slug,
                source: 'database',
            })),
        );

        if (nearDuplicateWarnings.length) {
            console.warn(
                'Near-duplicate competencies detected (similarity >= 0.82):',
                nearDuplicateWarnings,
            );
        }

        const familyCount = payload.families?.length ?? 0;
        if (familyCount !== 5) {
            throw new ServiceError(
                `A job must be linked to exactly 5 CompetenciesFamily (found: ${familyCount})`,
                400,
                MURYA_ERROR.INVALID_REQUEST,
            );
        }

        assertMinimumDailyCompetencies(payload);

        const job = await tx.job.upsert({
            where: {slug: jobSlug},
            update: {
                title: payload.jobTitle,
                description: payload.jobDescription,
                // disconnect all relations first
                competenciesFamilies: {
                    set: [],
                },
                competenciesSubfamilies: {
                    set: [],
                },
                competencies: {
                    set: [],
                }
            },
            create: {
                title: payload.jobTitle,
                slug: jobSlug,
                description: payload.jobDescription,
            },
        });


        const familyIds = new Set<string>();
        const subFamilyIds = new Set<string>();
        const competencyIds = new Set<string>();

        for (const family of payload.families ?? []) {
            const familySlug = family.slug;

            const familyRecord = await tx.competenciesFamily.upsert({
                where: {slug: familySlug},
                update: {
                    name: family.name,
                    jobs: {
                        connect: {id: job.id},
                    },
                },
                create: {
                    name: family.name,
                    slug: familySlug,
                    jobs: {
                        connect: {id: job.id},
                    },
                },
            });


            familyIds.add(familyRecord.id);

            const familyCompetencyIds = new Set<string>();
            const familySubFamilyIds = new Set<string>();
            for (const competency of family.competencies ?? []) {
                const normalizedCompetencyName = competency.slug;
                const competencyRecord = await tx.competency.upsert({
                    where: {slug: normalizedCompetencyName},
                    update: {
                        name: competency.name,
                        type: mapKindToType(competency.kind),
                        level: mapAcquisitionToLevel(competency.acquisitionLevel),
                    },
                    create: {
                        name: competency.name,
                        slug: normalizedCompetencyName,
                        type: mapKindToType(competency.kind),
                        level: mapAcquisitionToLevel(competency.acquisitionLevel),
                    },
                });

                await tx.competency.update({
                    where: {id: competencyRecord.id},
                    data: {
                        families: {
                            connect: [
                                {id: familyRecord.id},
                            ],
                        },
                        jobs: {connect: {id: job.id}},
                    },
                });
                familyCompetencyIds.add(competencyRecord.id);
                competencyIds.add(competencyRecord.id);
            }
            for (const subFamily of family.subFamilies ?? []) {
                const subFamilyNormalized = subFamily.slug;
                const subFamilyRecord = await tx.competenciesSubFamily.upsert({
                    where: {slug: subFamilyNormalized},
                    update: {
                        name: subFamily.name,
                        familyId: familyRecord.id,
                    },
                    create: {
                        name: subFamily.name,
                        slug: subFamilyNormalized,
                        familyId: familyRecord.id,
                    },
                });

                familySubFamilyIds.add(subFamilyRecord.id);
                subFamilyIds.add(subFamilyRecord.id);

                const subFamilyCompetencyIds = new Set<string>();
                for (const competency of subFamily.competencies ?? []) {
                    const normalizedCompetencyName = competency.slug;
                    const competencyRecord = await tx.competency.upsert({
                        where: {slug: normalizedCompetencyName},
                        update: {
                            name: competency.name,
                            type: mapKindToType(competency.kind),
                            level: mapAcquisitionToLevel(competency.acquisitionLevel),
                        },
                        create: {
                            name: competency.name,
                            slug: normalizedCompetencyName,
                            type: mapKindToType(competency.kind),
                            level: mapAcquisitionToLevel(competency.acquisitionLevel),
                        },
                    });

                    await tx.competency.update({
                        where: {id: competencyRecord.id},
                        data: {
                            families: {
                                connect: [
                                    {id: familyRecord.id},
                                ],
                            },
                            subFamilies: {
                                connect: [
                                    {id: subFamilyRecord.id},
                                ],
                            },
                            jobs: {connect: {id: job.id}},
                            jobSubfamilyCompetencies: {
                                upsert: {
                                    where: {
                                        jobId_competencyId: {
                                            jobId: job.id,
                                            competencyId: competencyRecord.id,
                                        }
                                    },
                                    update: {
                                        jobId: job.id,
                                        subFamilyId: subFamilyRecord.id,
                                    },
                                    create: {
                                        jobId: job.id,
                                        subFamilyId: subFamilyRecord.id,
                                    }
                                },
                            }
                        },
                    });
                    subFamilyCompetencyIds.add(competencyRecord.id)
                    familyCompetencyIds.add(competencyRecord.id);
                    competencyIds.add(competencyRecord.id);
                }

                // connect competencies to subFamily
                await tx.competenciesSubFamily.update({
                    where: {id: subFamilyRecord.id},
                    data: {
                        competencies: {
                            connect: Array.from(subFamilyCompetencyIds).map((id) => ({id})),
                        },
                    },
                });
            }

            if (familySubFamilyIds.size) {
                // connect sub-families to family
                await tx.competenciesFamily.update({
                    where: {id: familyRecord.id},
                    data: {
                        subFamilies: {
                            connect: Array.from(familySubFamilyIds).map((id) => ({id})),
                        },
                    },
                });
            }

            // connect competencies to family
            await tx.competenciesFamily.update({
                where: {id: familyRecord.id},
                data: {
                    competencies: {
                        connect: Array.from(familyCompetencyIds).map((id) => ({id})),
                    },
                },
            });
        }

        await tx.job.update({
            where: {id: job.id},
            data: {
                competenciesFamilies: {
                    connect: Array.from(familyIds).map((id) => ({id})),
                },
                competenciesSubfamilies: {
                    connect: Array.from(subFamilyIds).map((id) => ({id})),
                },
                competencies: {
                    connect: Array.from(competencyIds).map((id) => ({id})),
                }
            },
        });

        const jobWithRelations = await tx.job.findUnique({
            where: {id: job.id},
            include: {
                competenciesFamilies: true,
                competenciesSubfamilies: true,
                competencies: true,
            },
        });
        return jobWithRelations;
    });
};

export const getJobDetailsByName = async (slug: string, lang: string = 'en') => {
    const job = await prisma.job.findUnique({
        where: {slug: slug},
        select: {id: true},
    });

    if (!job) return null;

    return await getJobDetails(job.id, lang);
}

type PositioningImportScopeKind = 'JOB' | 'JOB_FAMILY';

type NormalizedPositioningQuizImportPayload = {
    title: string;
    slug: string;
    quizzes: PositioningQuizPayload[];
};

type PositioningImportTarget = {
    kind: PositioningImportScopeKind;
    id: string;
    slug: string;
    title: string;
    quizWhere:
        | { jobId: string; type: QuizType }
        | { jobFamilyId: string; type: QuizType };
    quizData:
        | { jobId: string; type: QuizType; isActive: boolean }
        | { jobFamilyId: string; type: QuizType; isActive: boolean };
    competencyWhere:
        | { slug: { in: string[] }; jobs: { some: { id: string } } }
        | { slug: { in: string[] }; jobs: { some: { jobFamilyId: string } } };
};

const normalizePositioningQuizImportPayload = (
    payload: PositioningQuizImportPayload,
): NormalizedPositioningQuizImportPayload => {
    const title = payload.title ?? payload.jobTitle;
    if (!title) {
        throw new Error('Positioning quiz import payload is missing title');
    }

    if (!payload.slug) {
        throw new Error('Positioning quiz import payload is missing slug');
    }

    if (!Array.isArray(payload.quizzes) || payload.quizzes.length === 0) {
        throw new Error('Positioning quiz import payload must contain quizzes');
    }

    for (const quiz of payload.quizzes) {
        if (!Number.isInteger(quiz.index)) {
            throw new Error('Each quiz must contain an integer index');
        }

        if (!Array.isArray(quiz.questions) || quiz.questions.length === 0) {
            throw new Error(`Quiz ${quiz.index} must contain questions`);
        }

        for (const question of quiz.questions) {
            if (!Number.isInteger(question.index)) {
                throw new Error(`Question "${question.text}" is missing index`);
            }

            if (!Array.isArray(question.responses) || question.responses.length !== 4) {
                throw new Error(
                    `Question "${question.text}" must contain exactly 4 responses`,
                );
            }

            for (const response of question.responses) {
                if (!Number.isInteger(response.index)) {
                    throw new Error(
                        `Response "${response.text}" for question "${question.text}" is missing index`,
                    );
                }
            }
        }
    }

    return {
        title,
        slug: payload.slug,
        quizzes: payload.quizzes,
    };
};

const resolvePositioningImportTarget = async (
    tx: any,
    kind: PositioningImportScopeKind,
    slug: string,
    competencySlugs: string[],
): Promise<PositioningImportTarget> => {
    if (kind === 'JOB') {
        const job = await tx.job.findUnique({where: {slug}});
        if (!job) {
            throw new Error(`Job not found: ${slug}`);
        }

        return {
            kind,
            id: job.id,
            slug: job.slug,
            title: job.title,
            quizWhere: {
                jobId: job.id,
                type: QuizType.POSITIONING,
            },
            quizData: {
                jobId: job.id,
                type: QuizType.POSITIONING,
                isActive: true,
            },
            competencyWhere: {
                slug: {in: competencySlugs},
                jobs: {some: {id: job.id}},
            },
        };
    }

    const jobFamily = await tx.jobFamily.findUnique({where: {slug}});
    if (!jobFamily) {
        throw new Error(`JobFamily not found: ${slug}`);
    }

    return {
        kind,
        id: jobFamily.id,
        slug: jobFamily.slug,
        title: jobFamily.name,
        quizWhere: {
            jobFamilyId: jobFamily.id,
            type: QuizType.POSITIONING,
        },
        quizData: {
            jobFamilyId: jobFamily.id,
            type: QuizType.POSITIONING,
            isActive: true,
        },
        competencyWhere: {
            slug: {in: competencySlugs},
            jobs: {some: {jobFamilyId: jobFamily.id}},
        },
    };
};

const savePositioningQuizzes = async (
    kind: PositioningImportScopeKind,
    payload: PositioningQuizImportPayload,
) => {
    const normalizedPayload = normalizePositioningQuizImportPayload(payload);
    const competencySlugs = Array.from(
        new Set(
            normalizedPayload.quizzes.flatMap((quiz) =>
                quiz.questions.map((question) => question.competencySlug),
            ),
        ),
    );

    return prisma.$transaction(async (tx) => {
        const target = await resolvePositioningImportTarget(
            tx,
            kind,
            normalizedPayload.slug,
            competencySlugs,
        );

        await tx.quiz.updateMany({
            where: target.quizWhere,
            data: {
                isActive: false,
            },
        });

        const competencies = competencySlugs.length
            ? await tx.competency.findMany({
                where: target.competencyWhere,
                select: {
                    id: true,
                    slug: true,
                },
            })
            : [];

        const competencyMap = new Map(
            competencies.map((competency) => [competency.slug, competency.id]),
        );

        competencySlugs.forEach((competencySlug) => {
            if (!competencyMap.has(competencySlug)) {
                throw new Error(
                    `Compétence introuvable pour le slug "${competencySlug}" dans le scope ${kind} "${normalizedPayload.slug}"`,
                );
            }
        });

        const createdQuizzes = [];
        const sortedQuizzes = [...normalizedPayload.quizzes].sort(
            (left, right) => left.index - right.index,
        );

        for (const quizPayload of sortedQuizzes) {
            const sortedQuestions = [...quizPayload.questions].sort(
                (left, right) => left.index - right.index,
            );
            const questionLevels = sortedQuestions.map((question) =>
                difficultyToLevel(question.difficulty),
            );
            const quizLevel = pickHighestLevel(questionLevels);

            const createdQuiz = await tx.quiz.create({
                data: {
                    ...target.quizData,
                    positioningIndex: quizPayload.index,
                    title: quizPayload.title,
                    description: quizPayload.description ?? '',
                    level: quizLevel,
                    items: {
                        create: sortedQuestions.map((question) => {
                            const competencyId = competencyMap.get(question.competencySlug);
                            if (!competencyId) {
                                throw new Error(
                                    `Compétence introuvable pour le slug "${question.competencySlug}"`,
                                );
                            }

                            return {
                                index: question.index,
                                question: {
                                    create: {
                                        text: question.text,
                                        competencyId,
                                        defaultTimeLimitS: question.timeLimitInSeconds,
                                        defaultPoints: question.points,
                                        level: difficultyToLevel(question.difficulty),
                                        mediaUrl: question.mediaUrl ?? '',
                                        metadata: question.metadata ?? undefined,
                                        responses: {
                                            create: [...question.responses]
                                                .sort((left, right) => left.index - right.index)
                                                .map((response) => ({
                                                    text: response.text,
                                                    metadata: response.metadata ?? undefined,
                                                    isCorrect: response.isCorrect,
                                                    index: response.index,
                                                })),
                                        },
                                    },
                                },
                            };
                        }),
                    },
                },
                include: {
                    items: {
                        include: {
                            question: {
                                include: {
                                    responses: true,
                                },
                            },
                        },
                        orderBy: {index: 'asc'},
                    },
                },
            });

            createdQuizzes.push(createdQuiz);
        }

        return {
            scope: kind,
            slug: target.slug,
            title: target.title,
            quizzes: createdQuizzes,
        };
    });
};

export const savePositioningQuizzesForJob = async (
    payload: PositioningQuizImportPayload,
) => {
    return savePositioningQuizzes('JOB', payload);
};

export const savePositioningQuizzesForJobFamily = async (
    payload: PositioningQuizImportPayload,
) => {
    return savePositioningQuizzes('JOB_FAMILY', payload);
};
