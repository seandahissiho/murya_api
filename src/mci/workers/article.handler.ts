import type {MciJob} from "../../config/redis";
import {generateMarkdownArticleForLastQuiz} from "../../services/generateMarkdownArticleForLastQuiz";
import {handleOnDemandArticleGeneration} from "../../services/on_demand_generation.service";
import type {MciHandlerEvent} from "./quiz.handler";

export const handleArticleGeneration = async (job: MciJob): Promise<MciHandlerEvent> => {
    if (job.mode === "on_demand") {
        return handleOnDemandArticleGeneration(job);
    }

    if (!job.userJobId) {
        throw new Error("MCI article job requires userJobId");
    }

    const resource = await generateMarkdownArticleForLastQuiz(job.userJobId, job.userId, undefined, {
        notify: false,
    });

    if (!resource || typeof resource !== "object" || !("id" in resource)) {
        return null;
    }

    return {
        eventType: "content.available",
        payload: {
            resourceId: resource.id,
            userJobId: job.userJobId,
            scope: resource.scope,
            type: resource.type,
            title: resource.title,
            description: resource.description ?? null,
            auto_display: true,
        },
    };
};
