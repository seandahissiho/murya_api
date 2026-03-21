import {popMciJob, publishRedisRealtimeEvent} from "../../config/redis";
import {failResourceGenerationRequest, toPublicResourceGenerationType} from "../../services/resource_generation.service";
import {handleArticleGeneration} from "./article.handler";
import {handlePodcastGeneration} from "./podcast.handler";
import {handleQuizGeneration, type MciHandlerEvent} from "./quiz.handler";
import {handleRiasecFeedback} from "./riasec.handler";
import {handleVideoGeneration} from "./video.handler";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const startMciWorker = () => {
    const loop = async () => {
        while (true) {
            try {
                const job = await popMciJob(5);
                if (!job) {
                    continue;
                }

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
                    if (job.mode === "on_demand") {
                        const message = error instanceof Error ? error.message : "Unknown worker error";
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
                    await publishRedisRealtimeEvent({
                        userId: job.userId,
                        eventType: completionEvent.eventType,
                        payload: completionEvent.payload,
                    });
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
