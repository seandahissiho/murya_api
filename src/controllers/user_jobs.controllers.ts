import {NextFunction, Request, Response} from "express";
import * as jobService from "../services/user_jobs.services";
import {getSingleParam, sendResponse} from "../utils/helpers";
import {generateMarkdownArticleForLastQuiz} from "../services/generateMarkdownArticleForLastQuiz";
import {detectLanguage} from "../middlewares/i18n";
import {MURYA_ERROR} from "../constants/errorCodes";
import {sendHandledError} from "../utils/serviceError";
import {buildAnalyticsActorContextFromRequest} from "../analytics/context";
import {captureServerEvent} from "../analytics/service";
import {ServerEventName} from "../analytics/events";
import {buildUtcWindowForSharedPeriod, DEFAULT_SHARED_TIMEZONE, isSharedPeriod} from "../utils/timezone";

const UTC_DATETIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const LOCAL_DATETIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/;

const normalizeDateTimeQueryParam = (value?: string): string | undefined | null => {
    if (value === undefined) {
        return undefined;
    }

    if (UTC_DATETIME_REGEX.test(value)) {
        return value;
    }

    if (LOCAL_DATETIME_REGEX.test(value)) {
        return `${value}Z`;
    }

    return null;
};

export const retrieveCurrentUserJob = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const lang = await detectLanguage(req);
        const userJob = await jobService.getCurrentUserJob(userId, lang);
        if (!userJob) {
            return sendResponse(res, 200, {data: null});
            // return sendResponse(res, 404, {error: 'Aucun job utilisateur actuel trouvé.'});
        }

        return sendResponse(res, 200, {data: userJob});
    } catch (err) {
        console.error('retrieveCurrentUserJob error:', err);
        return sendResponse(res, 500, {
            code: MURYA_ERROR.INTERNAL_ERROR,
        });
    }
}

export const setCurrentUserJob = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const jobId = getSingleParam(req.params.jobId);

        if (!jobId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const lang = await detectLanguage(req);
        const userJob = await jobService.setCurrentUserJob(userId, jobId, lang);
        if (!userJob) {
            return sendResponse(res, 404, {code: MURYA_ERROR.NOT_FOUND});
        }

        captureServerEvent(
            ServerEventName.currentJobSet,
            buildAnalyticsActorContextFromRequest(req.user),
            {
                job_id: userJob.job?.id ?? jobId,
                lang,
                request_id: req.requestId ?? null,
                scope: userJob.scope,
                user_job_id: userJob.id,
            },
        );

        return sendResponse(res, 200, {data: userJob});
    } catch (err) {
        return sendHandledError(res, err, 'setCurrentUserJob error:');
    }
}

export const setCurrentUserJobFamily = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const jobFamilyId = getSingleParam(req.params.jobFamilyId);

        if (!jobFamilyId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const lang = await detectLanguage(req);
        const userJob = await jobService.setCurrentUserJobFamily(userId, jobFamilyId, lang);
        if (!userJob) {
            return sendResponse(res, 404, {code: MURYA_ERROR.NOT_FOUND});
        }

        captureServerEvent(
            ServerEventName.jobFamilySet,
            buildAnalyticsActorContextFromRequest(req.user),
            {
                job_family_id: userJob.jobFamily?.id ?? jobFamilyId,
                lang,
                request_id: req.requestId ?? null,
                scope: userJob.scope,
                user_job_id: userJob.id,
            },
        );

        return sendResponse(res, 200, {data: userJob});
    } catch (err) {
        return sendHandledError(res, err, 'setCurrentUserJobFamily error:');
    }
}

export const updateUserJobFamilySelection = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const userJobId = getSingleParam(req.params.userJobId);
        const selectedJobIds = req.body?.selectedJobIds;

        if (!userJobId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }
        if (!Array.isArray(selectedJobIds)) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const selections = await jobService.updateUserJobFamilySelection(userId, userJobId, selectedJobIds);

        captureServerEvent(
            ServerEventName.jobFamilySelectionUpdated,
            buildAnalyticsActorContextFromRequest(req.user),
            {
                request_id: req.requestId ?? null,
                selected_job_ids: selections
                    .filter((selection: any) => selection.isSelected)
                    .map((selection: any) => selection.jobId),
                user_job_id: userJobId,
            },
        );

        return sendResponse(res, 200, {data: selections});
    } catch (err) {
        return sendHandledError(res, err, 'updateUserJobFamilySelection error:');
    }
}

export const getJobLeaderboard = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const jobId = getSingleParam(req.params.jobId);

        if (!jobId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const rawFromParam = typeof req.query.from === 'string' ? req.query.from : undefined;
        const rawToParam = typeof req.query.to === 'string' ? req.query.to : undefined;
        const period = typeof req.query.period === 'string' && isSharedPeriod(req.query.period)
            ? req.query.period
            : undefined;

        const normalizedFrom = normalizeDateTimeQueryParam(rawFromParam);
        const normalizedTo = normalizeDateTimeQueryParam(rawToParam);

        if (normalizedFrom === null) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        if (normalizedTo === null) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const periodWindow = !normalizedFrom && !normalizedTo && period
            ? buildUtcWindowForSharedPeriod(period)
            : null;
        const effectiveFrom = periodWindow?.from ?? normalizedFrom;
        const effectiveTo = periodWindow?.to ?? normalizedTo;

        const ranking = await jobService.getRankingForJob({
            jobId,
            from: effectiveFrom,
            to: effectiveTo,
            lang: await detectLanguage(req),
        });

        return sendResponse(res, 200, {
            data: {
                jobId,
                from: effectiveFrom ?? null,
                to: effectiveTo ?? null,
                period: period ?? null,
                timezone: periodWindow?.timezone ?? (period ? DEFAULT_SHARED_TIMEZONE : null),
                count: ranking.length,
                results: ranking,
            }
        });


        // return res.json({
        //     jobId,
        //     from: fromDate ?? null,
        //     to: toDate ?? null,
        //     count: ranking.length,
        //     results: ranking,
        // });
    } catch (error) {
        console.error('Error fetching leaderboard', error);
        return sendResponse(res, 500, {
            code: MURYA_ERROR.INTERNAL_ERROR,
        });
    }
}

export const getCompetencyFamilyDetailsForUserJob = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const userJobId = getSingleParam(req.params.userJobId);
        const cfId = getSingleParam(req.params.cfId);

        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }
        if (!userJobId || !cfId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const details = await jobService.getCompetencyFamilyDetailsForUserJob(
            userId,
            userJobId,
            cfId,
            await detectLanguage(req),
        );

        return sendResponse(res, 200, {data: details});
    } catch (err) {
        return sendHandledError(res, err, 'getCompetencyFamilyDetailsForUserJob error:');
    }
}


// retrieveDailyQuizForJob
export const retrieveDailyQuizForJob = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const targetId = getSingleParam(req.params.jobId);
        const timezone = typeof req.query.timezone === "string" ? req.query.timezone : undefined;
        if (!targetId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const quiz = await jobService.retrieveDailyQuizForJob(targetId, userId, await detectLanguage(req), timezone);
        if (quiz === undefined) {
            return sendResponse(res, 404, {code: MURYA_ERROR.NOT_FOUND});
        }

        return sendResponse(res, 200, {data: quiz});
    } catch (err) {
        return sendHandledError(res, err, 'retrieveDailyQuizForJob error:');
    }
}

// saveDailyQuizAnswers
export const saveDailyQuizAnswers = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const targetId = getSingleParam(req.params.jobId);
        const quizId = getSingleParam(req.params.quizId);
        const answers = req.body.answers;
        const doneAt : any = typeof req.body.doneAt === 'string' ? req.body.doneAt : undefined;
        const timezone = typeof req.body.timezone === 'string' ? req.body.timezone : undefined;

        if (doneAt && !UTC_DATETIME_REGEX.test(doneAt)) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }


        if (!targetId || !quizId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }
        if (!answers || !Array.isArray(answers) || answers.length === 0) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        for (const answer of answers) {
            if (!answer?.questionId) {
                return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
            }
            if (typeof answer.timeToAnswer !== 'number') {
                return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
            }
            const hasResponseIds = Array.isArray(answer.responseIds) && answer.responseIds.length > 0;
            const hasFreeText = typeof answer.freeTextAnswer === 'string' && answer.freeTextAnswer.trim().length > 0;
            if (!hasResponseIds && !hasFreeText) {
                return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
            }
        }

        const lang = await detectLanguage(req);
        const result = await jobService.saveQuizAnswersAndComplete(
            targetId,
            quizId,
            userId,
            answers,
            doneAt,
            timezone,
            lang,
        );
        if (!result.wasAlreadyCompleted) {
            captureServerEvent(
                ServerEventName.quizCompleted,
                buildAnalyticsActorContextFromRequest(req.user),
                {
                    article_enqueue_status: result.articleEnqueueStatus ?? null,
                    job_id: result.jobId ?? targetId,
                    lang,
                    quiz_id: result.quizId ?? quizId,
                    quiz_type: result.type ?? null,
                    request_id: req.requestId ?? null,
                    user_job_id: result.userJobId ?? null,
                },
            );
        }
        return sendResponse(res, 200, {data: result});
    } catch (err) {
        console.error('saveDailyQuizAnswers error:', err);
        const statusCode = typeof (err as any)?.statusCode === 'number' ? (err as any).statusCode : 500;
        const code =
            (err as any)?.code ??
            (statusCode === 401
                ? MURYA_ERROR.AUTH_REQUIRED
                : statusCode === 403
                    ? MURYA_ERROR.FORBIDDEN
                    : statusCode === 404
                        ? MURYA_ERROR.NOT_FOUND
                        : statusCode === 409
                            ? MURYA_ERROR.CONFLICT
                            : statusCode >= 500
                                ? MURYA_ERROR.INTERNAL_ERROR
                                : MURYA_ERROR.INVALID_REQUEST);
        return sendResponse(res, statusCode, {
            code,
        });
    }
};

export const listLearningResourcesForUserJob = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const userJobId = getSingleParam(req.params.userJobId);

        if (!userJobId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const resources = await jobService.listLearningResourcesForUserJob(userJobId, userId, await detectLanguage(req));
        return sendResponse(res, 200, {data: resources});
    } catch (err) {
        return sendHandledError(res, err, 'listLearningResourcesForUserJob error:');
    }
};

// getUserJob
export const getUserJob = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const jobId = getSingleParam(req.params.jobId);

        if (!jobId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const userJob = await jobService.getUserJob(jobId, userId, await detectLanguage(req));
        if (!userJob) {
            return sendResponse(res, 404, {code: MURYA_ERROR.NOT_FOUND});
        }

        return sendResponse(res, 200, {data: userJob});
    } catch (err) {
        console.error('getUserJob error:', err);
        const statusCode = typeof (err as any)?.statusCode === 'number' ? (err as any).statusCode : 500;
        const code =
            (err as any)?.code ??
            (statusCode === 401
                ? MURYA_ERROR.AUTH_REQUIRED
                : statusCode === 403
                    ? MURYA_ERROR.FORBIDDEN
                    : statusCode === 404
                        ? MURYA_ERROR.NOT_FOUND
                        : statusCode === 409
                            ? MURYA_ERROR.CONFLICT
                            : statusCode >= 500
                                ? MURYA_ERROR.INTERNAL_ERROR
                                : MURYA_ERROR.INVALID_REQUEST);
        return sendResponse(res, statusCode, {
            code,
        });
    }
};


export const getUserJobCompetencyProfileHandler = async (req: Request, res: Response, next: NextFunction) => {
    const userId = (req as any).user?.userId;
    const userJobId = getSingleParam(req.params.userJobId); // ou query/body

    try {
        if (!userJobId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }
        const profile = await jobService.getUserJobCompetencyProfile(userId, userJobId, await detectLanguage(req));
        sendResponse(res, 200, {data: profile});
    } catch (e: any) {
        return sendHandledError(res, e, 'getUserJobCompetencyProfileHandler error:');
    }
};

export const previewCompetencyProfile = async (req: Request, res: Response, next: NextFunction) => {
    const userId = (req as any).user?.userId;
    const userJobId = getSingleParam(req.params.userJobId);
    const rawFromParam = typeof req.query.from === 'string' ? req.query.from : undefined;
    const rawToParam = typeof req.query.to === 'string' ? req.query.to : undefined;
    const timezone = typeof req.query.timezone === 'string' ? req.query.timezone : undefined;
    const period = typeof req.query.period === 'string' && isSharedPeriod(req.query.period)
        ? req.query.period
        : undefined;

    try {
        if (!userJobId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const normalizedFrom = normalizeDateTimeQueryParam(rawFromParam);
        const normalizedTo = normalizeDateTimeQueryParam(rawToParam);
        if (normalizedFrom === null) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (normalizedTo === null) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }

        const periodWindow = !normalizedFrom && !normalizedTo && period
            ? buildUtcWindowForSharedPeriod(period)
            : null;

        const profile = await jobService.getPreviewCompetencyProfile(
            userId,
            userJobId,
            {
                from: periodWindow?.from ?? normalizedFrom,
                to: periodWindow?.to ?? normalizedTo,
                timezone,
                lang: await detectLanguage(req),
            },
        );
        if (!profile) {
            return sendResponse(res, 404, {code: MURYA_ERROR.NOT_FOUND});
        }
        return sendResponse(res, 200, {data: profile});
    } catch (e: any) {
        console.error('previewCompetencyProfile error:', e);
        return sendResponse(res, 500, {
            code: MURYA_ERROR.INTERNAL_ERROR,
        });
    }
};

// generateMarkdownArticleForLastQuiz
export const generateMarkdownArticleForLastQuiz2 = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.userId;
        const userJobId = getSingleParam(req.params.userJobId);

        if (!userJobId) {
            return sendResponse(res, 400, {code: MURYA_ERROR.INVALID_REQUEST});
        }
        if (!userId) {
            return sendResponse(res, 401, {code: MURYA_ERROR.AUTH_REQUIRED});
        }

        const lang = await detectLanguage(req);
        const article = await generateMarkdownArticleForLastQuiz(userJobId, userId, lang);
        return sendResponse(res, 200, {data: article});
    } catch (err) {
        return sendHandledError(res, err, 'generateMarkdownArticleForLastQuiz error:');
    }
};
