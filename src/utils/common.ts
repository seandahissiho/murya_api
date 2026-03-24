// Middleware to check validation results
import {validationResult} from "express-validator";
import {NextFunction, Request, Response} from "express";
import {timingSafeEqual} from "node:crypto";
import jwt from "jsonwebtoken";
import {prisma} from "../config/db";
import {permissions_action, permissions_entity} from "@prisma/client";
import {sendResponse} from "./helpers";
import {MURYA_ERROR} from "../constants/errorCodes";
import {ServiceError} from "./serviceError";
import {buildAnalyticsAuthContract} from "../analytics/auth";

type JwtActorPayload = {
    userId?: string;
    userRole?: string;
    isAdmin?: boolean;
};

const buildActorPermissions = (
    permissions: Array<{ entity: permissions_entity; action: permissions_action }>,
) => permissions.map(({entity, action}) => ({entity, action}));

const INTERNAL_API_KEY_HEADER = "x-api-key";

const hasValidInternalApiKey = (req: Request): boolean => {
    const configuredApiKey = process.env.MURYA_API_KEY?.trim();
    const providedApiKey = req.header(INTERNAL_API_KEY_HEADER)?.trim();

    if (!configuredApiKey || !providedApiKey) {
        return false;
    }

    const configuredBuffer = Buffer.from(configuredApiKey);
    const providedBuffer = Buffer.from(providedApiKey);

    if (configuredBuffer.length !== providedBuffer.length) {
        return false;
    }

    return timingSafeEqual(configuredBuffer, providedBuffer);
};

export const assertSelfOrAdmin = (req: Request, targetUserId: string) => {
    const actor = req.user;

    if (!actor?.userId) {
        throw new ServiceError("Authentification requise.", 401, MURYA_ERROR.AUTH_REQUIRED);
    }

    if (actor.userId !== targetUserId && !actor.isAdmin) {
        throw new ServiceError("Accès refusé.", 403, MURYA_ERROR.FORBIDDEN);
    }

    return targetUserId;
};

export const authenticateToken = async (
        req: Request,
        res: Response,
        next: NextFunction,
    ) => {
        const token = req.header("Authorization")?.split(" ")[1];

        if (!token) {
            return sendResponse(res, 401, {
                code: MURYA_ERROR.AUTH_REQUIRED,
            });
        }

        try {
            const decoded = jwt.verify(token, process.env.JWT_SECRET as string) as JwtActorPayload;

            // Check if the user exists in the database
            const userId = decoded.userId;
            const userRoleId = decoded.userRole;

            if (!userId || !userRoleId) {
                return sendResponse(res, 401, {
                    code: MURYA_ERROR.AUTH_REQUIRED,
                });
            }

            const user = await prisma.user.findUnique({
                where: {id: userId},
                select: {
                    id: true,
                    email: true,
                    phone: true,
                    deviceId: true,
                    roleId: true,
                    isAdmin: true,
                    isActive: true,
                    preferredLangCode: true,
                    companies: {
                        select: {companyId: true},
                    },
                    role: {
                        select: {
                            id: true,
                            permissions: {
                                select: {entity: true, action: true},
                            },
                        },
                    },
                },
            });

            if (!user) {
                return sendResponse(res, 401, {
                    code: MURYA_ERROR.AUTH_REQUIRED,
                });
            }

            if (!user.isActive) {
                return sendResponse(res, 403, {
                    code: MURYA_ERROR.FORBIDDEN,
                });
            }

            if (!user.role) {
                return sendResponse(res, 403, {
                    code: MURYA_ERROR.FORBIDDEN,
                });
            }

            if (!Array.isArray(user.role.permissions)) {
                return sendResponse(res, 403, {
                    code: MURYA_ERROR.FORBIDDEN,
                });
            }

            const authContract = buildAnalyticsAuthContract({
                email: user.email,
                phone: user.phone,
                deviceId: user.deviceId,
            });

            req.user = {
                authMode: authContract.authMode,
                deviceId: user.deviceId,
                email: user.email,
                isTempAccount: authContract.isTempAccount,
                userId: user.id,
                userRole: user.role.id,
                isAdmin: user.isAdmin,
                phone: user.phone,
                preferredLangCode: user.preferredLangCode,
                companyIds: user.companies.map((membership) => membership.companyId),
                permissions: buildActorPermissions(user.role.permissions),
            };

            next();
        } catch
            (error) {
            return sendResponse(res, 401, {
                code: MURYA_ERROR.AUTH_REQUIRED,
            });
        }
    }
;

export const checkPermissions = (
    allowedPermissions: {
        entities: permissions_entity[];
        actions: permissions_action[];
    }[],
) => {
    return async (req: Request, res: Response, next: NextFunction) => {
        const actor = req.user;
        if (!actor?.userId)
            return sendResponse(res, 401, {
                code: MURYA_ERROR.AUTH_REQUIRED,
            });

        try {
            if (actor.isAdmin) return next();
            if (!Array.isArray(actor.permissions) || actor.permissions.length === 0) {
                return sendResponse(res, 403, {
                    code: MURYA_ERROR.FORBIDDEN,
                });
            }

            const userPermissions = actor.permissions.reduce(
                (acc, {entity, action}) => {
                    let entityObj = acc.find((e) => e.entity === entity);
                    if (!entityObj) {
                        entityObj = {entity, actions: []};
                        acc.push(entityObj);
                    }
                    if (!entityObj.actions.includes(action)) {
                        entityObj.actions.push(action);
                    }
                    return acc;
                },
                [] as { entity: permissions_entity; actions: permissions_action[] }[],
            );

            const checkEntitiesUserPermissions = allowedPermissions.every(
                ({entities, actions}) => {
                    const foundEntity = userPermissions.find(
                        (item: any) => entities.includes(item.entity),
                    );
                    return (
                        foundEntity &&
                        foundEntity.actions.length >= actions.length &&
                        actions.every((action) => foundEntity.actions.includes(action))
                    );
                },
            );

            if (!checkEntitiesUserPermissions) {
                // log the route that was accessed
                console.log("Unauthorized access to route: ", req.originalUrl);
                return sendResponse(res, 403, {
                    code: MURYA_ERROR.FORBIDDEN,
                });
            }

            next();
        } catch (error) {
            console.log(error);
            return sendResponse(res, 500, {
                code: MURYA_ERROR.INTERNAL_ERROR,
            });
        }
    };
};

export const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
    const actor = req.user;
    if (!actor?.userId) {
        return sendResponse(res, 401, {
            code: MURYA_ERROR.AUTH_REQUIRED,
        });
    }

    try {
        if (!actor.isAdmin) {
            return sendResponse(res, 403, {
                code: MURYA_ERROR.FORBIDDEN,
            });
        }
        return next();
    } catch (error) {
        console.log(error);
        return sendResponse(res, 500, {
            code: MURYA_ERROR.INTERNAL_ERROR,
        });
    }
};

export const requireAdminOrInternalApiKey = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    if (hasValidInternalApiKey(req)) {
        return next();
    }

    return authenticateToken(req, res, async () => {
        const actor = req.user;
        if (!actor?.userId) {
            return sendResponse(res, 401, {
                code: MURYA_ERROR.AUTH_REQUIRED,
            });
        }

        if (!actor.isAdmin) {
            return sendResponse(res, 403, {
                code: MURYA_ERROR.FORBIDDEN,
            });
        }

        return next();
    });
};

const checkValidationResult = (req: Request, res: Response, next: NextFunction) => {
    const result = validationResult(req);
    if (!result.isEmpty()) {
        return res.status(400).json({code: MURYA_ERROR.INVALID_REQUEST});
    }
    next();
};

export default checkValidationResult;
