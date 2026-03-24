import {randomUUID} from "node:crypto";
import {
    CompetencyType,
    Level,
    LearningResourceScope,
    LearningResourceSource,
    LearningResourceType,
    ModuleStatus,
    ModuleVisibility,
    QuestCategory,
    QuestPeriod,
    QuestScope,
    JobProgressionLevel,
} from "@prisma/client";

type PrismaLike = {
    role: any;
    module: any;
    competenciesFamily: any;
    competency: any;
    jobFamily: any;
    job: any;
    jobKiviat: any;
    quiz: any;
    learningResource: any;
    questDefinition: any;
    user: any;
    quizQuestion: any;
    $transaction: any;
};

type ModuleBackup = {
    id: string;
    defaultOnLanding: boolean;
    status: ModuleStatus;
    visibility: ModuleVisibility;
};

export type CatalogFixture = {
    namespace: string;
    competencyFamily: {id: string; slug: string; name: string};
    competency: {id: string; slug: string; name: string};
    jobFamily: {id: string; slug: string; name: string};
    primaryJob: {id: string; slug: string; title: string};
    secondaryJob: {id: string; slug: string; title: string};
    extraModule: {id: string; slug: string; name: string};
    jobResource: {id: string; title: string};
};

const DEFAULT_LANDING_MODULES = [
    {slug: "daily-quiz", name: "Daily quiz"},
    {slug: "learning-resources", name: "Learning resources"},
    {slug: "leaderboard", name: "Leaderboard"},
];

const POSITIONING_LEVELS: JobProgressionLevel[] = [
    JobProgressionLevel.BEGINNER,
    JobProgressionLevel.JUNIOR,
    JobProgressionLevel.MIDLEVEL,
    JobProgressionLevel.SENIOR,
];

export class WorkflowFixtureManager {
    readonly namespace: string;

    private readonly prisma: PrismaLike;
    private readonly createdModuleIds = new Set<string>();
    private readonly createdQuestDefinitionIds = new Set<string>();
    private readonly createdQuizIds = new Set<string>();
    private readonly createdQuestionIds = new Set<string>();
    private readonly createdJobIds = new Set<string>();
    private readonly createdResourceIds = new Set<string>();
    private readonly createdUserIds = new Set<string>();
    private readonly createdUserEmails = new Set<string>();
    private createdCompetencyId: string | null = null;
    private createdCompetencyFamilyId: string | null = null;
    private createdJobFamilyId: string | null = null;
    private createdDefaultRole = false;
    private readonly moduleRestores: Array<{id: string; before: ModuleBackup}> = [];

    constructor(prisma: PrismaLike, namespace?: string) {
        this.prisma = prisma;
        this.namespace = namespace ?? `murya-it-${randomUUID().slice(0, 8)}`;
    }

    get emailDomain() {
        return `${this.namespace}.integration.test`;
    }

    trackUser(id: string, email?: string | null) {
        this.createdUserIds.add(id);
        if (email) {
            this.createdUserEmails.add(email);
        }
    }

    async ensureDefaultRole() {
        const existing = await this.prisma.role.findUnique({
            where: {name: "UNIDENTIFIED"},
            select: {id: true},
        });

        if (existing) {
            return existing;
        }

        const created = await this.prisma.role.create({
            data: {name: "UNIDENTIFIED"},
            select: {id: true},
        });
        this.createdDefaultRole = true;
        return created;
    }

    async ensureDefaultLandingModules() {
        const fixedSlugs = new Set(DEFAULT_LANDING_MODULES.map((module) => module.slug));
        const activeDefaults = await this.prisma.module.findMany({
            where: {
                defaultOnLanding: true,
                status: ModuleStatus.ACTIVE,
            },
            select: {
                id: true,
                slug: true,
                defaultOnLanding: true,
                status: true,
                visibility: true,
            },
        });

        for (const module of activeDefaults) {
            if (fixedSlugs.has(module.slug)) {
                continue;
            }
            this.moduleRestores.push({
                id: module.id,
                before: {
                    defaultOnLanding: module.defaultOnLanding,
                    status: module.status,
                    visibility: module.visibility,
                    id: module.id,
                },
            });
            await this.prisma.module.update({
                where: {id: module.id},
                data: {defaultOnLanding: false},
            });
        }

        for (const module of DEFAULT_LANDING_MODULES) {
            const existing = await this.prisma.module.findUnique({
                where: {slug: module.slug},
                select: {
                    id: true,
                    defaultOnLanding: true,
                    status: true,
                    visibility: true,
                },
            });

            if (!existing) {
                const created = await this.prisma.module.create({
                    data: {
                        slug: module.slug,
                        name: module.name,
                        description: `${this.namespace} ${module.name}`,
                        status: ModuleStatus.ACTIVE,
                        visibility: ModuleVisibility.PUBLIC,
                        defaultOnLanding: true,
                    },
                    select: {id: true},
                });
                this.createdModuleIds.add(created.id);
                continue;
            }

            const needsUpdate =
                existing.defaultOnLanding !== true
                || existing.status !== ModuleStatus.ACTIVE
                || existing.visibility !== ModuleVisibility.PUBLIC;

            if (!needsUpdate) {
                continue;
            }

            this.moduleRestores.push({
                id: existing.id,
                before: {
                    id: existing.id,
                    defaultOnLanding: existing.defaultOnLanding,
                    status: existing.status,
                    visibility: existing.visibility,
                },
            });

            await this.prisma.module.update({
                where: {id: existing.id},
                data: {
                    defaultOnLanding: true,
                    status: ModuleStatus.ACTIVE,
                    visibility: ModuleVisibility.PUBLIC,
                },
            });
        }
    }

    async createCatalog(): Promise<CatalogFixture> {
        const competencyFamily = await this.prisma.competenciesFamily.create({
            data: {
                name: `${this.namespace} Competency family`,
                slug: `${this.namespace}-competency-family`,
                description: `${this.namespace} Competency family`,
            },
            select: {id: true, slug: true, name: true},
        });
        this.createdCompetencyFamilyId = competencyFamily.id;

        const competency = await this.prisma.competency.create({
            data: {
                name: `${this.namespace} Competency`,
                slug: `${this.namespace}-competency`,
                description: `${this.namespace} Competency`,
                type: CompetencyType.HARD_SKILL,
                level: Level.EASY,
                families: {
                    connect: [{id: competencyFamily.id}],
                },
            },
            select: {id: true, slug: true, name: true},
        });
        this.createdCompetencyId = competency.id;

        const jobFamily = await this.prisma.jobFamily.create({
            data: {
                name: `${this.namespace} Job family`,
                slug: `${this.namespace}-job-family`,
                description: `${this.namespace} Job family`,
            },
            select: {id: true, slug: true, name: true},
        });
        this.createdJobFamilyId = jobFamily.id;

        const primaryJob = await this.prisma.job.create({
            data: {
                jobFamilyId: jobFamily.id,
                title: `${this.namespace} Primary job`,
                slug: `${this.namespace}-primary-job`,
                description: `${this.namespace} Primary job`,
                competenciesFamilies: {
                    connect: [{id: competencyFamily.id}],
                },
                competencies: {
                    connect: [{id: competency.id}],
                },
            },
            select: {id: true, slug: true, title: true},
        });
        this.createdJobIds.add(primaryJob.id);

        const secondaryJob = await this.prisma.job.create({
            data: {
                jobFamilyId: jobFamily.id,
                title: `${this.namespace} Secondary job`,
                slug: `${this.namespace}-secondary-job`,
                description: `${this.namespace} Secondary job`,
                competenciesFamilies: {
                    connect: [{id: competencyFamily.id}],
                },
                competencies: {
                    connect: [{id: competency.id}],
                },
            },
            select: {id: true, slug: true, title: true},
        });
        this.createdJobIds.add(secondaryJob.id);

        await this.prisma.jobKiviat.createMany({
            data: [primaryJob.id, secondaryJob.id].flatMap((jobId) =>
                POSITIONING_LEVELS.map((level, index) => ({
                    jobId,
                    competenciesFamilyId: competencyFamily.id,
                    level,
                    rawScore0to10: 2 + index,
                    radarScore0to5: 1 + index,
                    continuous0to10: 2 + index,
                    masteryAvg0to1: 0.2 + index * 0.1,
                })),
            ),
            skipDuplicates: true,
        });

        for (let index = 0; index < 5; index += 1) {
            const quiz = await this.prisma.quiz.create({
                data: {
                    jobId: primaryJob.id,
                    title: `${this.namespace} Positioning quiz ${index + 1}`,
                    description: `${this.namespace} Positioning quiz ${index + 1}`,
                    level: Level.EASY,
                    type: "POSITIONING",
                    items: {
                        create: {
                            index: 0,
                            question: {
                                create: {
                                    competencyId: competency.id,
                                    text: `${this.namespace} Positioning question ${index + 1}`,
                                    level: Level.EASY,
                                    type: "single_choice",
                                    defaultTimeLimitS: 30,
                                    defaultPoints: 1,
                                    responses: {
                                        create: [
                                            {
                                                text: `${this.namespace} Correct answer ${index + 1}`,
                                                isCorrect: true,
                                                index: 0,
                                            },
                                            {
                                                text: `${this.namespace} Wrong answer ${index + 1}`,
                                                isCorrect: false,
                                                index: 1,
                                            },
                                        ],
                                    },
                                },
                            },
                        },
                    },
                },
                select: {
                    id: true,
                    items: {
                        select: {questionId: true},
                    },
                },
            });
            this.createdQuizIds.add(quiz.id);
            for (const item of quiz.items) {
                this.createdQuestionIds.add(item.questionId);
            }
        }

        const extraModule = await this.prisma.module.create({
            data: {
                slug: `${this.namespace}-custom-module`,
                name: `${this.namespace} Custom module`,
                description: `${this.namespace} Custom module`,
                status: ModuleStatus.ACTIVE,
                visibility: ModuleVisibility.PUBLIC,
                defaultOnLanding: false,
            },
            select: {id: true, slug: true, name: true},
        });
        this.createdModuleIds.add(extraModule.id);

        const jobResource = await this.prisma.learningResource.create({
            data: {
                scope: LearningResourceScope.JOB_DEFAULT,
                type: LearningResourceType.ARTICLE,
                source: LearningResourceSource.SYSTEM_DEFAULT,
                jobId: primaryJob.id,
                title: `${this.namespace} Resource`,
                slug: `${this.namespace}-resource`,
                description: `${this.namespace} Resource`,
                content: `${this.namespace} Resource content`,
            },
            select: {id: true, title: true},
        });
        this.createdResourceIds.add(jobResource.id);

        return {
            namespace: this.namespace,
            competencyFamily,
            competency,
            jobFamily,
            primaryJob,
            secondaryJob,
            extraModule,
            jobResource,
        };
    }

    async createPositioningQuestDefinitions() {
        for (let index = 0; index < 5; index += 1) {
            const definition = await this.prisma.questDefinition.create({
                data: {
                    code: `${this.namespace.toUpperCase().replace(/-/g, "_")}_POSITIONING_${index + 1}`,
                    title: `${this.namespace} Positioning quest ${index + 1}`,
                    description: `${this.namespace} Positioning quest ${index + 1}`,
                    period: QuestPeriod.ONCE,
                    category: QuestCategory.BRANCH,
                    scope: QuestScope.USER_JOB,
                    eventKey: "QUIZ_COMPLETED",
                    targetCount: 1,
                    meta: {
                        quizType: "POSITIONING",
                        quizIndex: index + 1,
                        oneShot: true,
                    },
                    isActive: true,
                },
                select: {id: true},
            });
            this.createdQuestDefinitionIds.add(definition.id);
        }
    }

    async cleanup() {
        const userIds = Array.from(this.createdUserIds);
        if (userIds.length > 0) {
            await this.prisma.user.deleteMany({
                where: {id: {in: userIds}},
            });
        }

        const dynamicQuizzes = await this.prisma.quiz.findMany({
            where: {
                OR: [
                    {title: {startsWith: this.namespace}},
                    this.createdJobIds.size > 0
                        ? {jobId: {in: Array.from(this.createdJobIds)}}
                        : undefined,
                    this.createdJobFamilyId
                        ? {jobFamilyId: this.createdJobFamilyId}
                        : undefined,
                ].filter(Boolean) as any,
            },
            select: {
                id: true,
                items: {
                    select: {questionId: true},
                },
            },
        });
        for (const quiz of dynamicQuizzes) {
            this.createdQuizIds.add(quiz.id);
            for (const item of quiz.items) {
                this.createdQuestionIds.add(item.questionId);
            }
        }

        const quizIds = Array.from(this.createdQuizIds);
        if (quizIds.length > 0) {
            await this.prisma.quiz.deleteMany({
                where: {id: {in: quizIds}},
            });
        }

        const questionIds = Array.from(this.createdQuestionIds);
        if (questionIds.length > 0) {
            await this.prisma.quizQuestion.deleteMany({
                where: {id: {in: questionIds}},
            });
        }

        if (this.createdCompetencyId) {
            await this.prisma.quizQuestion.deleteMany({
                where: {competencyId: this.createdCompetencyId},
            });
        }

        const resourceIds = Array.from(this.createdResourceIds);
        if (resourceIds.length > 0) {
            await this.prisma.learningResource.deleteMany({
                where: {id: {in: resourceIds}},
            });
        }

        const questDefinitionIds = Array.from(this.createdQuestDefinitionIds);
        if (questDefinitionIds.length > 0) {
            await this.prisma.questDefinition.deleteMany({
                where: {id: {in: questDefinitionIds}},
            });
        }

        const jobIds = Array.from(this.createdJobIds);
        if (jobIds.length > 0) {
            await this.prisma.job.deleteMany({
                where: {id: {in: jobIds}},
            });
        }

        if (this.createdCompetencyId) {
            await this.prisma.competency.deleteMany({
                where: {id: this.createdCompetencyId},
            });
        }

        if (this.createdCompetencyFamilyId) {
            await this.prisma.competenciesFamily.deleteMany({
                where: {id: this.createdCompetencyFamilyId},
            });
        }

        if (this.createdJobFamilyId) {
            await this.prisma.jobFamily.deleteMany({
                where: {id: this.createdJobFamilyId},
            });
        }

        const createdModuleIds = Array.from(this.createdModuleIds);
        if (createdModuleIds.length > 0) {
            await this.prisma.module.deleteMany({
                where: {id: {in: createdModuleIds}},
            });
        }

        for (const restore of this.moduleRestores.reverse()) {
            await this.prisma.module.update({
                where: {id: restore.id},
                data: {
                    defaultOnLanding: restore.before.defaultOnLanding,
                    status: restore.before.status,
                    visibility: restore.before.visibility,
                },
            });
        }

        if (this.createdDefaultRole) {
            await this.prisma.role.deleteMany({
                where: {name: "UNIDENTIFIED"},
            });
        }
    }
}
