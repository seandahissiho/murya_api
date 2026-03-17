import {Response} from "express";
import {MURYA_ERROR, type MuryaErrorCode} from "../constants/errorCodes";
import {sendResponse} from "./helpers";

export class ServiceError extends Error {
    status: number;
    code?: string;

    constructor(message: string, status: number, code?: string) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

export const resolveErrorCode = (statusCode: number, explicitCode?: string): MuryaErrorCode => {
    if (explicitCode) {
        return explicitCode as MuryaErrorCode;
    }
    if (statusCode === 401) {
        return MURYA_ERROR.AUTH_REQUIRED;
    }
    if (statusCode === 403) {
        return MURYA_ERROR.FORBIDDEN;
    }
    if (statusCode === 404) {
        return MURYA_ERROR.NOT_FOUND;
    }
    if (statusCode === 409) {
        return MURYA_ERROR.CONFLICT;
    }
    if (statusCode >= 500) {
        return MURYA_ERROR.INTERNAL_ERROR;
    }
    return MURYA_ERROR.INVALID_REQUEST;
};

export const sendHandledError = (
    res: Response,
    err: unknown,
    fallback: string,
) => {
    const statusCode = err instanceof ServiceError
        ? err.status
        : typeof (err as any)?.statusCode === "number"
            ? (err as any).statusCode
            : 500;
    const code = resolveErrorCode(statusCode, (err as any)?.code);

    if (statusCode >= 500) {
        console.error(fallback, err);
    }

    return sendResponse(res, statusCode, {code});
};
