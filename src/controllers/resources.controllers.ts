import {NextFunction, Request, Response} from 'express';
import {getSingleParam, sendResponse} from '../utils/helpers';
import * as resourceService from '../services/resources.services';
import * as resourceGenerationService from '../services/resource_generation.service';
import {detectLanguage} from "../middlewares/i18n";
import {MURYA_ERROR} from "../constants/errorCodes";
import {sendHandledError} from "../utils/serviceError";

export const collectResource = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const resourceId = getSingleParam(req.params.id);
        const timezone = typeof req.body.timezone === 'string'
            ? req.body.timezone
            : undefined;

        if (!resourceId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const lang = await detectLanguage(req);
        const resource = await resourceService.collectResource(resourceId, userId, timezone, lang);
        return sendResponse(res, 200, {data: resource});
    } catch (err) {
        console.error('collectResource error:', err);
        return sendResponse(res, 400, {
            code: MURYA_ERROR.INVALID_REQUEST,
        });
    }
};

export const openResource = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const resourceId = getSingleParam(req.params.id);
        const timezone = typeof req.body.timezone === 'string'
            ? req.body.timezone
            : undefined;

        if (!resourceId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const lang = await detectLanguage(req);
        const data = await resourceService.openResource(resourceId, userId, timezone, lang);
        return sendResponse(res, 200, {data});
    } catch (err) {
        console.error('openResource error:', err);
        return sendResponse(res, 400, {
            code: MURYA_ERROR.INVALID_REQUEST,
        });
    }
};

export const readResource = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const resourceId = getSingleParam(req.params.id);
        const timezone = typeof req.body.timezone === 'string'
            ? req.body.timezone
            : undefined;
        const progress = typeof req.body.progress === 'number'
            ? req.body.progress
            : undefined;

        if (!resourceId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const lang = await detectLanguage(req);
        const data = await resourceService.markResourceRead(resourceId, userId, timezone, lang, progress);
        return sendResponse(res, 200, {data});
    } catch (err) {
        console.error('readResource error:', err);
        return sendResponse(res, 400, {
            code: MURYA_ERROR.INVALID_REQUEST,
        });
    }
};

export const likeResource = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const resourceId = getSingleParam(req.params.id);
        const timezone = typeof req.body.timezone === 'string'
            ? req.body.timezone
            : undefined;
        const like = typeof req.body.like === 'boolean'
            ? req.body.like
            : undefined;

        if (!resourceId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }
        if (like === undefined) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const lang = await detectLanguage(req);
        const data = await resourceService.likeResource(resourceId, userId, like, timezone, lang);
        return sendResponse(res, 200, {data});
    } catch (err) {
        console.error('likeResource error:', err);
        return sendResponse(res, 400, {
            code: MURYA_ERROR.INVALID_REQUEST,
        });
    }
};

export const generateResource = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const idempotencyKey = req.get("Idempotency-Key") || req.get("idempotency-key");
        const lang = await detectLanguage(req);
        const receipt = await resourceGenerationService.requestResourceGeneration(
            userId,
            req.body,
            idempotencyKey ?? "",
            lang,
        );

        if (receipt.status === "FAILED") {
            return res.status(503).json(receipt);
        }

        return sendResponse(res, 202, receipt);
    } catch (err) {
        return sendHandledError(res, err, "generateResource error:");
    }
};

export const getGenerationStatus = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const requestId = getSingleParam(req.params.requestId);

        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }
        if (!requestId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const status = await resourceGenerationService.getResourceGenerationStatus(userId, requestId);
        return sendResponse(res, 200, status);
    } catch (err) {
        return sendHandledError(res, err, "getGenerationStatus error:");
    }
};
