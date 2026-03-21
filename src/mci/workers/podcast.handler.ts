import type {MciJob} from "../../config/redis";
import {handleOnDemandPodcastGeneration} from "../../services/on_demand_generation.service";
import type {MciHandlerEvent} from "./quiz.handler";

export const handlePodcastGeneration = async (job: MciJob): Promise<MciHandlerEvent> => {
    if (job.mode === "on_demand") {
        return handleOnDemandPodcastGeneration(job);
    }

    throw new Error("Legacy podcast generation is not implemented");
};
