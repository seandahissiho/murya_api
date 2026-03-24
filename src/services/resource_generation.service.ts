import {
    LearningResourceType,
    Prisma,
    ResourceGenerationStatus,
    UserJobScope,
    UserJobStatus,
} from "@prisma/client";
import {z} from "zod";
import {enqueueMciJob, publishRedisRealtimeEvent} from "../config/redis";
import {prisma} from "../config/db";
import {MURYA_ERROR} from "../constants/errorCodes";
import {realtimeBus} from "../realtime/realtimeBus";
import {applyDiamondsLedgerDelta, getDiamondsBalance} from "../utils/currencyLedger";
import {ServiceError} from "../utils/serviceError";
import {loadAnalyticsActorContext} from "../analytics/context";
import {captureServerEvent} from "../analytics/service";
import {ServerEventName} from "../analytics/events";

const RESOURCE_GENERATION_TRANSACTION_RETRIES = 3;

const resourceGenerationPayloadSchema = z.object({
    type: z.enum(["article", "podcast", "video"]),
    topic: z.string().trim().min(1).max(255),
    level: z.string().trim().min(1).max(80),
}).strict();

export const RESOURCE_GENERATION_COSTS = {
    article: 1000,
    podcast: 2000,
    video: 3500,
} as const;

export type PublicResourceGenerationType = keyof typeof RESOURCE_GENERATION_COSTS;

type ResourceGenerationInput = z.infer<typeof resourceGenerationPayloadSchema>;

type CurrentUserJobContext = {
    id: string;
    scope: UserJobScope;
    jobId: string | null;
    jobFamilyId: string | null;
    job: {id: string; title: string; slug: string} | null;
    jobFamily: {id: string; name: string} | null;
    selectedJobs: Array<{
        jobId: string;
        isSelected: boolean;
        job: {id: string; title: string; slug: string};
    }>;
};

type ResourceGenerationState = {
    id: string;
    userId: string;
    userJobId: string;
    type: LearningResourceType;
    topic: string;
    level: string;
    lang: string;
    status: ResourceGenerationStatus;
    costDiamonds: number;
    refunded: boolean;
    resourceId: string | null;
    errorCode: string | null;
    errorMessage: string | null;
};

const isTransactionConflict = (err: unknown) =>
    typeof err === "object"
    && err !== null
    && "code" in err
    && (err as {code?: string}).code === "P2034";

const normalizeLangCode = (value?: string | null) => {
    const trimmed = (value ?? "").trim();
    return trimmed ? trimmed.toLowerCase() : "fr";
};

const toLearningResourceType = (type: PublicResourceGenerationType): LearningResourceType => {
    switch (type) {
        case "article":
            return LearningResourceType.ARTICLE;
        case "podcast":
            return LearningResourceType.PODCAST;
        case "video":
            return LearningResourceType.VIDEO;
    }
};

export const toPublicResourceGenerationType = (type: LearningResourceType): PublicResourceGenerationType => {
    switch (type) {
        case LearningResourceType.ARTICLE:
            return "article";
        case LearningResourceType.PODCAST:
            return "podcast";
        case LearningResourceType.VIDEO:
            return "video";
    }
};

const buildGenerationReceipt = (
    request: ResourceGenerationState,
    wallet: {diamonds: number},
) => ({
    requestId: request.id,
    status: request.status,
    type: toPublicResourceGenerationType(request.type),
    topic: request.topic,
    level: request.level,
    userJobId: request.userJobId,
    costDiamonds: request.costDiamonds,
    wallet,
});

const buildGenerationStatusResponse = (
    request: ResourceGenerationState,
    wallet?: {diamonds: number},
) => ({
    id: request.id,
    status: request.status,
    type: toPublicResourceGenerationType(request.type),
    topic: request.topic,
    level: request.level,
    resourceId: request.resourceId ?? undefined,
    errorCode: request.errorCode ?? undefined,
    errorMessage: request.errorMessage ?? undefined,
    refunded: request.refunded,
    wallet,
});

const emitRealtimeEvent = async (
    userId: string,
    eventType: "content.available" | "content.failed",
    payload: Record<string, unknown>,
) => {
    const published = await publishRedisRealtimeEvent({userId, eventType, payload});
    if (!published) {
        realtimeBus.publishToUser(userId, eventType, payload);
    }
};

const getCurrentUserJobContext = async (
    tx: any,
    userId: string,
): Promise<CurrentUserJobContext> => {
    const userJob = await tx.userJob.findFirst({
        where: {
            userId,
            status: UserJobStatus.CURRENT,
        },
        select: {
            id: true,
            scope: true,
            jobId: true,
            jobFamilyId: true,
            job: {
                select: {
                    id: true,
                    title: true,
                    slug: true,
                },
            },
            jobFamily: {
                select: {
                    id: true,
                    name: true,
                },
            },
            selectedJobs: {
                select: {
                    jobId: true,
                    isSelected: true,
                    job: {
                        select: {
                            id: true,
                            title: true,
                            slug: true,
                        },
                    },
                },
            },
        },
    });

    if (!userJob) {
        throw new ServiceError("Aucun parcours courant n'a été trouvé.", 404, MURYA_ERROR.NOT_FOUND);
    }

    return userJob;
};

const selectResourceGenerationState = {
    id: true,
    userId: true,
    userJobId: true,
    type: true,
    topic: true,
    level: true,
    lang: true,
    status: true,
    costDiamonds: true,
    refunded: true,
    resourceId: true,
    errorCode: true,
    errorMessage: true,
} satisfies Prisma.ResourceGenerationRequestSelect;

const getResourceGenerationStateOrThrow = async (
    userId: string,
    requestId: string,
): Promise<ResourceGenerationState> => {
    const request = await prisma.resourceGenerationRequest.findFirst({
        where: {
            id: requestId,
            userId,
        },
        select: selectResourceGenerationState,
    });

    if (!request) {
        throw new ServiceError("Demande de génération introuvable.", 404, MURYA_ERROR.NOT_FOUND);
    }

    return request;
};

const resolveIdempotentRequest = async (
    tx: any,
    userId: string,
    idempotencyKey: string,
    input: ResourceGenerationInput,
) => {
    const existing = await tx.resourceGenerationRequest.findUnique({
        where: {
            userId_idempotencyKey: {
                userId,
                idempotencyKey,
            },
        },
        select: selectResourceGenerationState,
    });

    if (!existing) {
        return null;
    }

    if (
        existing.topic !== input.topic
        || existing.level !== input.level
        || existing.type !== toLearningResourceType(input.type)
    ) {
        throw new ServiceError("Cette clé d'idempotence est déjà utilisée pour une autre demande.", 409, MURYA_ERROR.CONFLICT);
    }

    return existing;
};

export const requestResourceGeneration = async (
    userId: string,
    rawInput: unknown,
    idempotencyKey: string,
    requestLang?: string | null,
) => {
    if (!idempotencyKey?.trim()) {
        throw new ServiceError("Idempotency-Key manquant.", 400, MURYA_ERROR.IDEMPOTENCY_REQUIRED);
    }

    const parsed = resourceGenerationPayloadSchema.safeParse(rawInput);
    if (!parsed.success) {
        throw new ServiceError("Payload de génération invalide.", 400, MURYA_ERROR.INVALID_REQUEST);
    }

    const input = parsed.data;
    const lang = normalizeLangCode(requestLang);
    const costDiamonds = RESOURCE_GENERATION_COSTS[input.type];

    let result:
        | {
            request: ResourceGenerationState;
            wallet: {diamonds: number};
            shouldEnqueue: boolean;
            idempotent: boolean;
        }
        | undefined;

    try {
        for (let attempt = 1; attempt <= RESOURCE_GENERATION_TRANSACTION_RETRIES; attempt += 1) {
            try {
                result = await prisma.$transaction(async (tx) => {
                    const existing = await resolveIdempotentRequest(tx, userId, idempotencyKey, input);
                    if (existing) {
                        const diamonds = await getDiamondsBalance(tx, userId);
                        return {
                            request: existing,
                            wallet: {diamonds},
                            shouldEnqueue: false,
                            idempotent: true,
                        };
                    }

                    const userJob = await getCurrentUserJobContext(tx, userId);
                    const diamonds = await getDiamondsBalance(tx, userId);
                    if (diamonds < costDiamonds) {
                        throw new ServiceError("Diamants insuffisants.", 409, MURYA_ERROR.NOT_ENOUGH_DIAMONDS);
                    }

                    const request = await tx.resourceGenerationRequest.create({
                        data: {
                            userId,
                            userJobId: userJob.id,
                            type: toLearningResourceType(input.type),
                            topic: input.topic,
                            level: input.level,
                            lang,
                            status: ResourceGenerationStatus.QUEUED,
                            costDiamonds,
                            idempotencyKey,
                        },
                        select: selectResourceGenerationState,
                    });

                    const updatedBalance = await applyDiamondsLedgerDelta(tx, {
                        userId,
                        delta: -costDiamonds,
                        reason: "RESOURCE_GENERATION_REQUEST",
                        refType: "ResourceGenerationRequest",
                        refId: request.id,
                    });

                    return {
                        request,
                        wallet: {diamonds: updatedBalance},
                        shouldEnqueue: true,
                        idempotent: false,
                    };
                }, {
                    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                });
                break;
            } catch (error) {
                if (isTransactionConflict(error) && attempt < RESOURCE_GENERATION_TRANSACTION_RETRIES) {
                    continue;
                }
                throw error;
            }
        }
    } catch (error: any) {
        if (error?.code === "P2002") {
            const existing = await prisma.resourceGenerationRequest.findUnique({
                where: {
                    userId_idempotencyKey: {
                        userId,
                        idempotencyKey,
                    },
                },
                select: selectResourceGenerationState,
            });
            if (existing) {
                const wallet = {diamonds: await getDiamondsBalance(prisma, userId)};
                return buildGenerationReceipt(existing, wallet);
            }
        }
        throw error;
    }

    if (!result) {
        throw new ServiceError("Conflit de transaction lors de la création de la demande.", 409, MURYA_ERROR.CONFLICT);
    }

    if (!result.shouldEnqueue) {
        return buildGenerationReceipt(result.request, result.wallet);
    }

    let enqueued = false;
    try {
        enqueued = await enqueueMciJob({
            mode: "on_demand",
            type: input.type,
            userId,
            userJobId: result.request.userJobId,
            requestId: result.request.id,
            topic: input.topic,
            level: input.level,
            lang,
        });
    } catch (error) {
        console.error("[resource-generation] enqueue failed", error);
    }

    if (!enqueued) {
        const failed = await failResourceGenerationRequest(result.request.id, {
            errorCode: "ENQUEUE_FAILED",
            errorMessage: "Impossible d'enregistrer la génération dans la file Redis.",
            notify: true,
        });

        return buildGenerationReceipt(failed.request, failed.wallet);
    }

    captureServerEvent(
        ServerEventName.resourceGenerationRequested,
        await loadAnalyticsActorContext(userId),
        {
            lang,
            request_id: result.request.id,
            status: result.request.status,
            user_job_id: result.request.userJobId,
        },
    );

    return buildGenerationReceipt(result.request, result.wallet);
};

export const getResourceGenerationStatus = async (
    userId: string,
    requestId: string,
) => {
    const request = await getResourceGenerationStateOrThrow(userId, requestId);
    const wallet = request.refunded || request.status === ResourceGenerationStatus.COMPLETED
        ? {diamonds: await getDiamondsBalance(prisma, userId)}
        : undefined;

    return buildGenerationStatusResponse(request, wallet);
};

export const markResourceGenerationProcessing = async (requestId: string) => {
    return prisma.resourceGenerationRequest.update({
        where: {id: requestId},
        data: {
            status: ResourceGenerationStatus.PROCESSING,
            startedAt: new Date(),
            errorCode: null,
            errorMessage: null,
        },
        select: selectResourceGenerationState,
    });
};

export const markResourceGenerationCompleted = async (
    requestId: string,
    resourceId: string,
) => {
    return prisma.resourceGenerationRequest.update({
        where: {id: requestId},
        data: {
            status: ResourceGenerationStatus.COMPLETED,
            resourceId,
            completedAt: new Date(),
            errorCode: null,
            errorMessage: null,
        },
        select: selectResourceGenerationState,
    });
};

export const publishContentAvailableEvent = async (
    userId: string,
    payload: {
        requestId: string;
        resourceId: string;
        userJobId: string;
        scope: string;
        type: string;
        title: string;
        description: string | null;
        auto_display: boolean;
    },
) => {
    await emitRealtimeEvent(userId, "content.available", payload);
};

export const publishContentFailedEvent = async (
    userId: string,
    payload: {
        requestId: string;
        type: PublicResourceGenerationType;
        message: string;
        refunded: boolean;
        wallet: {diamonds: number};
        errorCode?: string | null;
    },
) => {
    await emitRealtimeEvent(userId, "content.failed", payload);
};

export const failResourceGenerationRequest = async (
    requestId: string,
    {
        errorCode,
        errorMessage,
        notify = false,
    }: {
        errorCode: string;
        errorMessage: string;
        notify?: boolean;
    },
) => {
    const result = await prisma.$transaction(async (tx) => {
        const existing = await tx.resourceGenerationRequest.findUnique({
            where: {id: requestId},
            select: selectResourceGenerationState,
        });

        if (!existing) {
            throw new Error(`ResourceGenerationRequest not found: ${requestId}`);
        }

        if (existing.status === ResourceGenerationStatus.COMPLETED) {
            const wallet = {diamonds: await getDiamondsBalance(tx, existing.userId)};
            return {request: existing, wallet};
        }

        let walletDiamonds: number | null = null;
        if (!existing.refunded) {
            walletDiamonds = await applyDiamondsLedgerDelta(tx, {
                userId: existing.userId,
                delta: existing.costDiamonds,
                reason: "RESOURCE_GENERATION_REFUND",
                refType: "ResourceGenerationRefund",
                refId: existing.id,
            });
        }

        const request = await tx.resourceGenerationRequest.update({
            where: {id: requestId},
            data: {
                status: ResourceGenerationStatus.FAILED,
                refunded: true,
                errorCode,
                errorMessage,
                failedAt: new Date(),
            },
            select: selectResourceGenerationState,
        });

        const wallet = walletDiamonds === null
            ? {diamonds: await getDiamondsBalance(tx, existing.userId)}
            : {diamonds: walletDiamonds};

        return {request, wallet};
    });

    if (notify) {
        await publishContentFailedEvent(result.request.userId, {
            requestId: result.request.id,
            type: toPublicResourceGenerationType(result.request.type),
            message: result.request.errorMessage ?? errorMessage,
            refunded: result.request.refunded,
            wallet: result.wallet,
            errorCode: result.request.errorCode,
        });
    }

    return result;
};
