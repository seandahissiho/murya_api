import {SearchOptions} from "./jobs.services";
import {getTranslationsMap, resolveFields} from "../i18n/translate";
import {prisma} from "../config/db";

export const searchCompetencies = async (
    query: string,
    {page = 1, perPage = 20, lang = 'en'}: SearchOptions = {},
) => {
    const skip = (page - 1) * perPage;
    const where: any = {
        OR: [
            {name: {contains: query, mode: 'insensitive'}},
            {slug: {contains: query, mode: 'insensitive'}},
        ],
    };

    const [total, competencies] = await Promise.all([
        prisma.competency.count({where}),
        prisma.competency.findMany({
            where,
            skip,
            take: perPage,
            orderBy: {name: 'asc'},
        }),
    ]);

    const localizedCompetencies = await Promise.all(
        competencies.map(async (competency: any) => {
            const localizedCompetency = await resolveFields({
                entity: 'Competency',
                entityId: competency.id,
                fields: ['name', 'description'],
                lang,
                base: competency,
            });
            return localizedCompetency;
        }),
    );

    return {
        total,
        page,
        perPage,
        competencies: localizedCompetencies,
    }
};

export const getCompetenciesFamiliesAndSubFamilies = async (lang: string = 'en') => {
    const families = await prisma.competenciesFamily.findMany({
        // where subFamilies is not empty
        where: {
            subFamilies: {
                some: {},
            }
        },
        select: {
            id: true,
            name: true,
            slug: true,
            description: true,
            subFamilies: {
                select: {
                    id: true,
                    name: true,
                    slug: true,
                    description: true,
                    competencies: {
                        select: {
                            id: true,
                            name: true,
                            slug: true,
                            description: true,
                        },
                        orderBy: {name: 'asc'},
                    },
                },
                orderBy: {name: 'asc'},
            },
        },
        orderBy: {name: 'asc'},
    });

    const familyIds = families.map((family: any) => family.id);
    const subFamilies = families.flatMap((family: any) => family.subFamilies);
    const subFamilyIds = subFamilies.map((subFamily: any) => subFamily.id);
    const competencies = subFamilies.flatMap((subFamily: any) => subFamily.competencies);
    const competencyIds = competencies.map((competency: any) => competency.id);

    const [familyTranslations, subFamilyTranslations, competencyTranslations] = await Promise.all([
        familyIds.length
            ? getTranslationsMap({
                entity: 'CompetenciesFamily',
                entityIds: familyIds,
                fields: ['name', 'description'],
                lang,
            })
            : new Map<string, string>(),
        subFamilyIds.length
            ? getTranslationsMap({
                entity: 'CompetenciesSubFamily',
                entityIds: subFamilyIds,
                fields: ['name', 'description'],
                lang,
            })
            : new Map<string, string>(),
        competencyIds.length
            ? getTranslationsMap({
                entity: 'Competency',
                entityIds: competencyIds,
                fields: ['name', 'description'],
                lang,
            })
            : new Map<string, string>(),
    ]);

    const localizedFamilies = families.map((family: any) => ({
        id: family.id,
        name: familyTranslations.get(`${family.id}::name`) ?? family.name,
        slug: family.slug,
        description: familyTranslations.get(`${family.id}::description`) ?? family.description,
        subFamilies: family.subFamilies.map((subFamily: any) => ({
            id: subFamily.id,
            name: subFamilyTranslations.get(`${subFamily.id}::name`) ?? subFamily.name,
            slug: subFamily.slug,
            description: subFamilyTranslations.get(`${subFamily.id}::description`) ?? subFamily.description,
            competencies: subFamily.competencies.map((competency: any) => ({
                id: competency.id,
                name: competencyTranslations.get(`${competency.id}::name`) ?? competency.name,
                slug: competency.slug,
                description: competencyTranslations.get(`${competency.id}::description`) ?? competency.description,
            })),
        })),
    }));

    return localizedFamilies;
};

export const getCompetenciesFamilies = async (lang: string = 'en') => {
    return [];
};
