import type {MciJob} from "../../config/redis";
import type {MciHandlerEvent} from "./quiz.handler";

export const handleRiasecFeedback = async (_job: MciJob): Promise<MciHandlerEvent> => {
    throw new Error("RIASEC feedback generation is not implemented yet");
};
