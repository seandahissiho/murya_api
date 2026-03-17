import {NextFunction, Request, Response} from "express";
import * as moduleService from "../services/modules.services";
import {getSingleParam, sendResponse} from "../utils/helpers";
import {ServiceError} from "../utils/serviceError";
import {detectLanguage} from "../middlewares/i18n";
import {MURYA_ERROR} from "../constants/errorCodes";
import {sendHandledError} from "../utils/serviceError";
import {assertSelfOrAdmin} from "../utils/common";

const resolveAuthorizedUserId = (req: Request): string => {
    const targetUserId = getSingleParam(req.params.userId);
    if (!targetUserId) {
        throw new ServiceError("Requête invalide.", 400, MURYA_ERROR.INVALID_REQUEST);
    }

    return assertSelfOrAdmin(req, targetUserId);
};

export const listModules = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const includeParam = typeof req.query.include === "string" ? req.query.include : undefined;
        if (includeParam && includeParam !== "basic" && includeParam !== "full") {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const limitParam = typeof req.query.limit === "string" ? req.query.limit : undefined;
        const limit = limitParam !== undefined ? Number.parseInt(limitParam, 10) : undefined;
        if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
        const lang = await detectLanguage(req);

        const result = await moduleService.listModules({
            include: includeParam as "basic" | "full" | undefined,
            limit,
            cursor,
            lang,
        });
        return sendResponse(res, 200, result);
    } catch (err) {
        return sendHandledError(res, err, "listModules error:");
    }
};

export const listUserModules = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = resolveAuthorizedUserId(req);

        await moduleService.ensureUserExists(userId);
        const data = await moduleService.listUserModules(userId);
        return sendResponse(res, 200, {data});
    } catch (err) {
        return sendHandledError(res, err, "listUserModules error:");
    }
};

export const listUserLandingModules = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = resolveAuthorizedUserId(req);

        await moduleService.ensureUserExists(userId);
        const data = await moduleService.listUserLandingModules(userId);
        return sendResponse(res, 200, {data});
    } catch (err) {
        return sendHandledError(res, err, "listUserLandingModules error:");
    }
};

export const addUserLandingModule = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = resolveAuthorizedUserId(req);
        const moduleId = req.body?.moduleId;
        const order = req.body?.order;

        if (!moduleId || typeof moduleId !== "string") {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!Number.isInteger(order)) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        await moduleService.ensureUserExists(userId);
        const result = await moduleService.addUserLandingModule(userId, moduleId, order);
        return sendResponse(res, 200, result);
    } catch (err) {
        return sendHandledError(res, err, "addUserLandingModule error:");
    }
};

export const removeUserLandingModule = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = resolveAuthorizedUserId(req);
        const moduleId = getSingleParam(req.params.moduleId);

        if (!moduleId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        await moduleService.ensureUserExists(userId);
        const result = await moduleService.removeUserLandingModule(userId, moduleId);
        return sendResponse(res, 200, result);
    } catch (err) {
        return sendHandledError(res, err, "removeUserLandingModule error:");
    }
};

export const reorderUserLandingModules = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = resolveAuthorizedUserId(req);
        const orders = req.body?.orders;

        if (!Array.isArray(orders)) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const normalized = orders.map((item: any) => ({
            moduleId: item?.moduleId,
            order: item?.order,
        }));

        if (
            normalized.some(
                (item) => typeof item.moduleId !== "string" || !Number.isInteger(item.order),
            )
        ) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const moduleIdSet = new Set(normalized.map((item) => item.moduleId));
        if (moduleIdSet.size !== normalized.length) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        await moduleService.ensureUserExists(userId);
        const result = await moduleService.reorderUserLandingModules(userId, normalized);
        return sendResponse(res, 200, result);
    } catch (err) {
        return sendHandledError(res, err, "reorderUserLandingModules error:");
    }
};

export const listUserLandingModulesAudit = async (
    req: Request,
    res: Response,
    next: NextFunction,
    ) => {
    try {
        const userId = resolveAuthorizedUserId(req);

        const sinceParam = typeof req.query.since === "string" ? req.query.since : undefined;
        const sinceDate = sinceParam ? new Date(sinceParam) : undefined;
        if (sinceParam && (!sinceDate || Number.isNaN(sinceDate.getTime()))) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        await moduleService.ensureUserExists(userId);
        const events = await moduleService.listUserLandingModuleEvents(userId, sinceDate);
        return sendResponse(res, 200, {events});
    } catch (err) {
        return sendHandledError(res, err, "listUserLandingModulesAudit error:");
    }
};
