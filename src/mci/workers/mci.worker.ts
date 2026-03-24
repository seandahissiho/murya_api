import {popMciJob, publishRedisRealtimeEvent, type MciJob} from "../../config/redis";
import {JobEventName} from "../../analytics/events";
import {captureJobEvent} from "../../analytics/service";
import {failResourceGenerationRequest, toPublicResourceGenerationType} from "../../services/resource_generation.service";
import {handleArticleGeneration} from "./article.handler";
import {handlePodcastGeneration} from "./podcast.handler";
import {handleQuizGeneration, type MciHandlerEvent} from "./quiz.handler";
import {handleRiasecFeedback} from "./riasec.handler";
import {handleVideoGeneration} from "./video.handler";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const readStringField = (value: unknown): string | null => typeof value === "string" ? value : null;

export const processMciJob = async (job: MciJob): Promise<MciHandlerEvent> => {
    let completionEvent: MciHandlerEvent = null;
    try {
        switch (job.type) {
            case "quiz":
                completionEvent = await handleQuizGeneration(job);
                break;
            case "article":
                completionEvent = await handleArticleGeneration(job);
                break;
            case "podcast":
                completionEvent = await handlePodcastGeneration(job);
                break;
            case "video":
                completionEvent = await handleVideoGeneration(job);
                break;
            case "riasec_feedback":
                completionEvent = await handleRiasecFeedback(job);
                break;
            default:
                console.warn("[mci-worker] unknown job type", job);
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown worker error";
        captureJobEvent(
            JobEventName.mciGenerationFailed,
            {
                error_message: message,
                job_id: job.jobId ?? null,
                job_type: job.type,
                request_id: job.mode === "on_demand" ? job.requestId : null,
                status: "failed",
                user_id: job.userId,
                user_job_id: job.userJobId ?? null,
            },
        );
        if (job.mode === "on_demand") {
            const failed = await failResourceGenerationRequest(job.requestId, {
                errorCode: "WORKER_FAILED",
                errorMessage: message,
            });
            completionEvent = {
                eventType: "content.failed",
                payload: {
                    requestId: failed.request.id,
                    type: toPublicResourceGenerationType(failed.request.type),
                    message: failed.request.errorMessage ?? message,
                    refunded: failed.request.refunded,
                    wallet: failed.wallet,
                    errorCode: failed.request.errorCode,
                },
            };
        } else {
            throw error;
        }
    }

    if (completionEvent) {
        const payload = completionEvent.payload as Record<string, unknown>;
        captureJobEvent(
            JobEventName.mciGenerationCompleted,
            {
                job_id: job.jobId ?? readStringField(payload.jobId),
                job_type: job.type,
                request_id: (job.mode === "on_demand" ? job.requestId : null) ?? readStringField(payload.requestId),
                resource_id: readStringField(payload.resourceId),
                status: completionEvent.eventType,
                user_id: job.userId,
                user_job_id: job.userJobId ?? readStringField(payload.userJobId),
            },
        );
        await publishRedisRealtimeEvent({
            userId: job.userId,
            eventType: completionEvent.eventType,
            payload: completionEvent.payload,
        });
    }

    return completionEvent;
};

export const processNextMciJob = async (timeoutSeconds = 5) => {
    const job = await popMciJob(timeoutSeconds);
    if (!job) {
        return false;
    }

    await processMciJob(job);
    return true;
};

export const startMciWorker = () => {
    const loop = async () => {
        while (true) {
            try {
                const processed = await processNextMciJob(5);
                if (!processed) {
                    continue;
                }
            } catch (error) {
                console.error("[mci-worker] job failed", error);
                await sleep(1000);
            }
        }
    };

    loop().catch((error) => {
        console.error("[mci-worker] fatal error", error);
    });
};
