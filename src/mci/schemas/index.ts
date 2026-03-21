import {articleOutputSchema} from "./article.schema";
import {podcastOutputSchema} from "./podcast.schema";
import {quizOutputSchema} from "./quiz.schema";
import {videoOutputSchema} from "./video.schema";

export const mciStructuredSchemaRegistry = {
    article: articleOutputSchema,
    podcast: podcastOutputSchema,
    video: videoOutputSchema,
    quiz: quizOutputSchema,
} as const;
