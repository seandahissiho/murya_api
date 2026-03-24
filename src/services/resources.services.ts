import {prisma} from '../config/db';
import {loadAnalyticsActorContext} from "../analytics/context";
import {ServerEventName} from "../analytics/events";
import {captureServerEvent} from "../analytics/service";
import {trackEvent} from './quests.services';
import {getTranslationsMap} from '../i18n/translate';
import {MURYA_ERROR} from "../constants/errorCodes";
import {ServiceError} from "../utils/serviceError";

const resolveTranslationValue = (
    translations: Map<string, string>,
    entityId: string,
    field: string,
    fallback: string | null | undefined,
) => {
    const value = translations.get(`${entityId}::${field}`);
    if (value !== undefined) {
        return value;
    }
    return fallback ?? null;
};

const buildResourceError = (message: string, status: number, code?: string) =>
    new ServiceError(message, status, code);

const resolveUserJobAccess = async (
    resource: {userJobId: string | null; jobId: string | null; jobFamilyId: string | null},
    userId: string,
): Promise<string | null> => {
    if (resource.userJobId) {
        const userJob = await prisma.userJob.findFirst({
            where: {id: resource.userJobId, userId},
            select: {id: true},
        });
        if (!userJob) {
            throw buildResourceError('Accès refusé.', 403, MURYA_ERROR.FORBIDDEN);
        }
        return userJob.id;
    }

    if (resource.jobId || resource.jobFamilyId) {
        const userJob = await prisma.userJob.findFirst({
            where: {
                userId,
                OR: [
                    ...(resource.jobId ? [{jobId: resource.jobId}] : []),
                    ...(resource.jobFamilyId ? [{jobFamilyId: resource.jobFamilyId}] : []),
                ],
            },
            select: {id: true},
        });
        if (!userJob) {
            throw buildResourceError('Accès refusé.', 403, MURYA_ERROR.FORBIDDEN);
        }
        return userJob.id;
    }

    return null;
};

const attachTranslations = async (
    resource: any,
    lang: string | undefined,
) => {
    if (!lang) {
        return resource;
    }
    const translations = await getTranslationsMap({
        entity: 'LearningResource',
        entityIds: [resource.id],
        fields: ['title', 'description', 'content'],
        lang,
    });
    return {
        ...resource,
        title: resolveTranslationValue(translations, resource.id, 'title', resource.title),
        description: resolveTranslationValue(translations, resource.id, 'description', resource.description),
        content: resolveTranslationValue(translations, resource.id, 'content', resource.content),
    };
};

export const collectResource = async (
    resourceId: string,
    userId: string,
    timezone?: string,
    lang: string = 'en',
) => {
    const resource = await prisma.learningResource.findUnique({
        where: {id: resourceId},
    });

    if (!resource) {
        throw buildResourceError('Ressource introuvable.', 404, MURYA_ERROR.NOT_FOUND);
    }

    if (!resource.userJobId) {
        throw buildResourceError('Ressource non collectable.', 409, MURYA_ERROR.CONFLICT);
    }

    const userJob = await prisma.userJob.findFirst({
        where: {id: resource.userJobId, userId},
        select: {id: true},
    });

    if (!userJob) {
        throw buildResourceError('Accès refusé.', 403, MURYA_ERROR.FORBIDDEN);
    }

    if (resource.collectedAt) {
        return resource;
    }

    const updated = await prisma.learningResource.update({
        where: {id: resource.id},
        data: {collectedAt: new Date()},
    });

    await trackEvent(userJob.id, 'RESOURCE_COLLECTED', {resourceId}, timezone, userId);
    captureServerEvent(
        ServerEventName.resourceCollected,
        await loadAnalyticsActorContext(userId),
        {
            job_family_id: updated.jobFamilyId ?? null,
            job_id: updated.jobId ?? null,
            resource_id: updated.id,
            user_job_id: updated.userJobId ?? null,
        },
    );

    if (!lang) {
        return updated;
    }

    const translations = await getTranslationsMap({
        entity: 'LearningResource',
        entityIds: [updated.id],
        fields: ['title', 'description', 'content'],
        lang,
    });

    return {
        ...updated,
        title: resolveTranslationValue(translations, updated.id, 'title', updated.title),
        description: resolveTranslationValue(translations, updated.id, 'description', updated.description),
        content: resolveTranslationValue(translations, updated.id, 'content', updated.content),
    };
};

export const openResource = async (
    resourceId: string,
    userId: string,
    timezone?: string,
    lang: string = 'en',
) => {
    const resource = await prisma.learningResource.findUnique({
        where: {id: resourceId},
    });

    if (!resource) {
        throw buildResourceError('Ressource introuvable.', 404, MURYA_ERROR.NOT_FOUND);
    }

    const userJobId = await resolveUserJobAccess(
        {userJobId: resource.userJobId, jobId: resource.jobId, jobFamilyId: resource.jobFamilyId},
        userId,
    );

    const now = new Date();
    const upserted = await prisma.userLearningResource.upsert({
        where: {userId_resourceId: {userId, resourceId}},
        create: {
            userId,
            resourceId,
            openedAt: now,
            lastViewedAt: now,
            viewsCount: 1,
        },
        update: {
            lastViewedAt: now,
            viewsCount: {increment: 1},
        },
    });

    const userState = upserted.openedAt
        ? upserted
        : await prisma.userLearningResource.update({
            where: {id: upserted.id},
            data: {openedAt: now},
        });

    await trackEvent(userJobId, 'RESOURCE_OPENED', {resourceId}, timezone, userId);

    const localized = await attachTranslations(resource, lang);

    return {
        resource: localized,
        userState,
    };
};

export const markResourceRead = async (
    resourceId: string,
    userId: string,
    timezone?: string,
    lang: string = 'en',
    progress?: number,
) => {
    const resource = await prisma.learningResource.findUnique({
        where: {id: resourceId},
    });

    if (!resource) {
        throw buildResourceError('Ressource introuvable.', 404, MURYA_ERROR.NOT_FOUND);
    }

    const userJobId = await resolveUserJobAccess(
        {userJobId: resource.userJobId, jobId: resource.jobId, jobFamilyId: resource.jobFamilyId},
        userId,
    );

    const existingUserState = await prisma.userLearningResource.findUnique({
        where: {userId_resourceId: {userId, resourceId}},
        select: {openedAt: true, readAt: true},
    });
    const wasReadBefore = !!existingUserState?.readAt;
    const now = new Date();
    const updateData: Record<string, unknown> = {
        lastViewedAt: now,
        viewsCount: {increment: 1},
    };
    if (progress !== undefined) {
        updateData.progress = progress;
    }

    const upserted = await prisma.userLearningResource.upsert({
        where: {userId_resourceId: {userId, resourceId}},
        create: {
            userId,
            resourceId,
            openedAt: now,
            readAt: now,
            lastViewedAt: now,
            viewsCount: 1,
            ...(progress !== undefined ? {progress} : {}),
        },
        update: updateData,
    });

    let userState = upserted;
    if (!userState.readAt || !userState.openedAt) {
        userState = await prisma.userLearningResource.update({
            where: {id: upserted.id},
            data: {
                readAt: userState.readAt ?? now,
                openedAt: userState.openedAt ?? now,
            },
        });
    }

    await trackEvent(userJobId, 'RESOURCE_READ', {resourceId}, timezone, userId);
    if (!wasReadBefore) {
        captureServerEvent(
            ServerEventName.resourceMarkedRead,
            await loadAnalyticsActorContext(userId),
            {
                job_family_id: resource.jobFamilyId ?? null,
                job_id: resource.jobId ?? null,
                resource_id: resource.id,
                user_job_id: resource.userJobId ?? userJobId,
            },
        );
    }

    const localized = await attachTranslations(resource, lang);

    return {
        resource: localized,
        userState,
    };
};

export const likeResource = async (
    resourceId: string,
    userId: string,
    like: boolean,
    timezone?: string,
    lang: string = 'en',
) => {
    const resource = await prisma.learningResource.findUnique({
        where: {id: resourceId},
    });

    if (!resource) {
        throw buildResourceError('Ressource introuvable.', 404, MURYA_ERROR.NOT_FOUND);
    }

    const userJobId = await resolveUserJobAccess(
        {userJobId: resource.userJobId, jobId: resource.jobId, jobFamilyId: resource.jobFamilyId},
        userId,
    );

    const previousUserState = await prisma.userLearningResource.findUnique({
        where: {userId_resourceId: {userId, resourceId}},
        select: {isLikedAt: true},
    });
    const now = new Date();
    const likedAt = like ? now : null;
    const upserted = await prisma.userLearningResource.upsert({
        where: {userId_resourceId: {userId, resourceId}},
        create: {
            userId,
            resourceId,
            isLikedAt: likedAt,
        },
        update: {
            isLikedAt: likedAt,
        },
    });

    if (like) {
        await trackEvent(userJobId, 'RESOURCE_LIKED', {resourceId}, timezone, userId);
        if (!previousUserState?.isLikedAt) {
            captureServerEvent(
                ServerEventName.resourceLiked,
                await loadAnalyticsActorContext(userId),
                {
                    job_family_id: resource.jobFamilyId ?? null,
                    job_id: resource.jobId ?? null,
                    resource_id: resource.id,
                    user_job_id: resource.userJobId ?? userJobId,
                },
            );
        }
    } else {
        await trackEvent(userJobId, 'RESOURCE_UNLIKED', {resourceId}, timezone, userId);
    }

    const localized = await attachTranslations(resource, lang);

    return {
        resource: localized,
        userState: upserted,
    };
};
