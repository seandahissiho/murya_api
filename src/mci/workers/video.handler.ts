import type {MciJob} from "../../config/redis";
import {handleOnDemandVideoGeneration} from "../../services/on_demand_generation.service";
import type {MciHandlerEvent} from "./quiz.handler";

export const handleVideoGeneration = async (job: MciJob): Promise<MciHandlerEvent> => {
    if (job.mode === "on_demand") {
        return handleOnDemandVideoGeneration(job);
    }

    throw new Error("Legacy video generation is not implemented");
};
