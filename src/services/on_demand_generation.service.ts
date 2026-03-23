import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
    LearningResourceType,
    Prisma,
    ResourceGenerationStatus,
    UserJobScope,
} from "@prisma/client";
import type {ZodSchema} from "zod";
import {prisma} from "../config/db";
import type {OnDemandMciJob} from "../config/redis";
import {searchInKB} from "../mci/kb/searchInKB";
import {litellmClient} from "../mci/llm/litellm-adapter";
import {articleOutputSchema, type ArticleOutput} from "../mci/schemas/article.schema";
import {podcastOutputSchema, type PodcastOutput} from "../mci/schemas/podcast.schema";
import {videoOutputSchema, type VideoOutput} from "../mci/schemas/video.schema";
import type {MciHandlerEvent} from "../mci/workers/quiz.handler";
import {synthesizeSpeechWithElevenLabsEu} from "./elevenlabs.service";
import {
    assertFfmpegAvailable,
    concatAudioFiles,
    createSilenceMp3,
    extractVideoThumbnail,
    muxVideoWithAudio,
    probeMediaDurationSeconds,
    renderSlidesVideo,
    type VideoSlideScene,
} from "./media_render.service";
import {uploadFileToObjectStorage} from "./object_storage.service";
import {
    markResourceGenerationProcessing,
} from "./resource_generation.service";

type GenerationRequestContext = {
    id: string;
    userId: string;
    userJobId: string;
    type: LearningResourceType;
    topic: string;
    level: string;
    lang: string;
    status: ResourceGenerationStatus;
    resourceId: string | null;
    userJob: {
        id: string;
        scope: UserJobScope;
        jobId: string | null;
        jobFamilyId: string | null;
        job: {id: string; title: string; slug: string} | null;
        jobFamily: {id: string; name: string} | null;
        selectedJobs: Array<{
            jobId: string;
            job: {id: string; title: string; slug: string};
        }>;
    };
};

type EventResource = {
    id: string;
    userJobId: string | null;
    scope: string;
    type: string;
    title: string;
    description: string | null;
};

const generationRequestContextSelect = {
    id: true,
    userId: true,
    userJobId: true,
    type: true,
    topic: true,
    level: true,
    lang: true,
    status: true,
    resourceId: true,
    userJob: {
        select: {
            id: true,
            scope: true,
            jobId: true,
            jobFamilyId: true,
            job: {
                select: {
                    id: true,
                    title: true,
                    slug: true,
                },
            },
            jobFamily: {
                select: {
                    id: true,
                    name: true,
                },
            },
            selectedJobs: {
                where: {isSelected: true},
                select: {
                    jobId: true,
                    job: {
                        select: {
                            id: true,
                            title: true,
                            slug: true,
                        },
                    },
                },
            },
        },
    },
} satisfies Prisma.ResourceGenerationRequestSelect;

const normalizeLangCode = (value?: string | null) => {
    const trimmed = (value ?? "").trim().toLowerCase();
    return trimmed || "fr";
};

const getActiveJobs = (request: GenerationRequestContext) => {
    if (request.userJob.scope === UserJobScope.JOB) {
        return request.userJob.job ? [request.userJob.job] : [];
    }

    return request.userJob.selectedJobs.map((selection) => selection.job);
};

const getTrackLabel = (request: GenerationRequestContext) => {
    const activeJobs = getActiveJobs(request);
    if (activeJobs.length > 0) {
        return activeJobs.map((job) => job.title).join(", ");
    }

    if (request.userJob.jobFamily?.name) {
        return request.userJob.jobFamily.name;
    }

    return "parcours métier Murya";
};

const formatGroundingResults = async (request: GenerationRequestContext) => {
    try {
        const activeJobs = getActiveJobs(request);
        const results = await searchInKB({
            query: `${request.topic}. Niveau ${request.level}. Parcours ${getTrackLabel(request)}.`,
            topK: 5,
            tagFilters: activeJobs.length > 0
                ? {jobs: activeJobs.map((job) => job.slug)}
                : undefined,
        });

        return results
            .slice(0, 4)
            .map((result, index) => {
                const text = result.text.replace(/\s+/g, " ").trim();
                const shortened = text.length > 700 ? `${text.slice(0, 697)}...` : text;
                return `Snippet ${index + 1} (${result.documentTitle || "KB"}): ${shortened}`;
            })
            .join("\n");
    } catch (error) {
        console.warn("[resource-generation] KB grounding skipped", error);
        return "";
    }
};

const buildSystemPrompt = (
    type: "article" | "podcast" | "video",
    lang: string,
) => {
    const base = [
        "You are Murya's pedagogical content engine.",
        "Generate grounded learning content for a user's current career track.",
        "Use the provided knowledge snippets when they are relevant.",
        "If the snippets are weak or missing, stay conservative and avoid invented sources or fake citations.",
        `Write the content in the requested language (${lang}).`,
        "Return only valid JSON matching the provided schema.",
    ];

    if (type === "article") {
        base.push("Produce a practical, well-structured markdown learning article.");
    } else if (type === "podcast") {
        base.push("Produce a spoken-word educational podcast script with natural segment boundaries.");
    } else {
        base.push("Produce a lightweight educational slide video storyboard with concise slides and clear narration.");
    }

    return base.join("\n");
};

const buildUserPrompt = async (
    type: "article" | "podcast" | "video",
    request: GenerationRequestContext,
) => {
    const grounding = await formatGroundingResults(request);
    const activeJobs = getActiveJobs(request);
    const jobList = activeJobs.length > 0
        ? activeJobs.map((job) => `- ${job.title} (${job.slug})`).join("\n")
        : "- No active job selected, rely on the job family context";
    const typeSpecific =
        type === "article"
            ? [
                "Constraints:",
                "- The markdown must be complete and directly readable in the app.",
                "- estimatedDurationSeconds should match realistic reading time.",
                "- Explain core ideas, operational steps, concrete examples, and common mistakes.",
                "- Keep the tone practical and confidence-building.",
            ].join("\n")
            : type === "podcast"
                ? [
                    "Constraints:",
                    "- Build a structured spoken script with segments that flow naturally when synthesized to speech.",
                    "- estimatedDurationSeconds should reflect a short educational episode.",
                    "- Each segment.text must be ready for TTS and should not contain stage directions or Markdown.",
                    "- fullTranscript must faithfully reflect the spoken script.",
                ].join("\n")
                : [
                    "Constraints:",
                    "- Build a v1 video made of narration plus generated slides only.",
                    "- Each scene needs a short slideTitle, 2-4 concise bullets, a clear narration, and a visualHint.",
                    "- durationSeconds should be realistic for the narration and slide readability.",
                    "- fullTranscript must faithfully reflect the spoken narration.",
                ].join("\n");

    return [
        `Requested format: ${type}`,
        `Topic: ${request.topic}`,
        `Difficulty / level: ${request.level}`,
        `Language: ${request.lang}`,
        `Current track: ${getTrackLabel(request)}`,
        "Active jobs:",
        jobList,
        "",
        grounding
            ? `Knowledge snippets:\n${grounding}`
            : "Knowledge snippets: none available, rely on general and safe domain knowledge.",
        "",
        typeSpecific,
    ].join("\n");
};

const buildFallbackArticleOutput = (request: GenerationRequestContext): ArticleOutput => {
    const isFrench = normalizeLangCode(request.lang).startsWith("fr");
    const trackLabel = getTrackLabel(request);

    return {
        title: isFrench
            ? `Guide pratique - ${request.topic}`
            : `Practical guide - ${request.topic}`,
        description: isFrench
            ? `Ressource de secours pour progresser sur ${request.topic} dans le parcours ${trackLabel}.`
            : `Fallback resource to improve on ${request.topic} within the ${trackLabel} track.`,
        markdown: isFrench
            ? [
                `## Objectif`,
                `Comprendre ${request.topic} dans le contexte du parcours ${trackLabel}, avec un niveau ${request.level}.`,
                "",
                "## Points cles",
                `- Revoir les notions de base reliees a ${request.topic}.`,
                "- Identifier les etapes de mise en oeuvre les plus concretes.",
                "- Verifier les erreurs frequentes et les points de controle.",
                "",
                "## Mise en pratique",
                "1. Reformuler le concept principal avec ses propres mots.",
                "2. Tester un cas simple puis un cas plus realiste.",
                "3. Noter ce qu'il faut verifier avant de reproduire la methode.",
            ].join("\n")
            : [
                "## Goal",
                `Understand ${request.topic} within the ${trackLabel} track at a ${request.level} level.`,
                "",
                "## Key points",
                `- Review the core concepts related to ${request.topic}.`,
                "- Identify the most practical execution steps.",
                "- Check the common mistakes and the validation checkpoints.",
                "",
                "## Practice",
                "1. Restate the main concept in your own words.",
                "2. Try a simple case and then a more realistic one.",
                "3. Write down what must be checked before repeating the method.",
            ].join("\n"),
        estimatedDurationSeconds: 240,
    };
};

const generateStructuredContent = async <T>({
    type,
    request,
    schema,
    maxTokens,
}: {
    type: "article" | "podcast" | "video";
    request: GenerationRequestContext;
    schema: ZodSchema<T>;
    maxTokens: number;
}) => {
    return litellmClient.chatStructured(
        [
            {role: "system", content: buildSystemPrompt(type, request.lang)},
            {role: "user", content: await buildUserPrompt(type, request)},
        ],
        schema,
        {
            model: process.env.LITELLM_CHAT_MODEL ?? process.env.OPENAI_MODEL,
            temperature: 0.35,
            maxTokens,
        },
    );
};

const buildEventFromResource = (
    requestId: string,
    resource: EventResource,
): MciHandlerEvent => ({
    eventType: "content.available",
    payload: {
        requestId,
        resourceId: resource.id,
        userJobId: resource.userJobId,
        scope: resource.scope,
        type: resource.type,
        title: resource.title,
        description: resource.description,
        auto_display: true,
    },
});

const loadEventResource = async (resourceId: string) => {
    return prisma.learningResource.findUnique({
        where: {id: resourceId},
        select: {
            id: true,
            userJobId: true,
            scope: true,
            type: true,
            title: true,
            description: true,
        },
    });
};

const loadRequestContextOrThrow = async (requestId: string): Promise<GenerationRequestContext> => {
    const request = await prisma.resourceGenerationRequest.findUnique({
        where: {id: requestId},
        select: generationRequestContextSelect,
    });

    if (!request) {
        throw new Error(`ResourceGenerationRequest not found: ${requestId}`);
    }

    return request;
};

const prepareRequestForHandling = async (requestId: string) => {
    const request = await loadRequestContextOrThrow(requestId);
    if (request.status === ResourceGenerationStatus.COMPLETED && request.resourceId) {
        const existingResource = await loadEventResource(request.resourceId);
        if (existingResource) {
            return {request, existingEvent: buildEventFromResource(request.id, existingResource)};
        }
    }

    if (request.status === ResourceGenerationStatus.FAILED) {
        return {request, existingEvent: null};
    }

    if (request.status === ResourceGenerationStatus.QUEUED) {
        await markResourceGenerationProcessing(request.id);
    }

    return {request, existingEvent: null};
};

const buildStorageKey = (requestId: string, filename: string) => `resources/${requestId}/${filename}`;

const createLearningResourceForRequest = async ({
    request,
    title,
    description,
    content,
    languageCode,
    estimatedDuration,
    mediaUrl,
    thumbnailUrl,
    metadata,
}: {
    request: GenerationRequestContext;
    title: string;
    description: string;
    content: string;
    languageCode: string;
    estimatedDuration: number;
    mediaUrl?: string;
    thumbnailUrl?: string;
    metadata?: Record<string, unknown>;
}) => {
    return prisma.$transaction(async (tx) => {
        const latestRequest = await tx.resourceGenerationRequest.findUnique({
            where: {id: request.id},
            select: {
                id: true,
                status: true,
                resourceId: true,
            },
        });

        if (!latestRequest) {
            throw new Error(`ResourceGenerationRequest not found: ${request.id}`);
        }

        if (latestRequest.status === ResourceGenerationStatus.COMPLETED && latestRequest.resourceId) {
            const existingResource = await tx.learningResource.findUnique({
                where: {id: latestRequest.resourceId},
                select: {
                    id: true,
                    userJobId: true,
                    scope: true,
                    type: true,
                    title: true,
                    description: true,
                },
            });

            if (!existingResource) {
                throw new Error(`LearningResource not found for completed request: ${request.id}`);
            }

            return existingResource;
        }

        const resource = await tx.learningResource.create({
            data: {
                scope: "USER_JOB",
                type: request.type,
                source: "AI_GENERATED",
                title,
                description,
                content,
                mediaUrl,
                thumbnailUrl,
                languageCode,
                estimatedDuration,
                metadata: {
                    generationRequestId: request.id,
                    requestId: request.id,
                    topic: request.topic,
                    level: request.level,
                    ...(metadata ?? {}),
                },
                userJob: {
                    connect: {id: request.userJobId},
                },
                ...(request.userJob.jobId
                    ? {
                        job: {
                            connect: {id: request.userJob.jobId},
                        },
                    }
                    : request.userJob.jobFamilyId
                        ? {
                            jobFamily: {
                                connect: {id: request.userJob.jobFamilyId},
                            },
                        }
                        : {}),
                createdBy: {
                    connect: {id: request.userId},
                },
            },
            select: {
                id: true,
                userJobId: true,
                scope: true,
                type: true,
                title: true,
                description: true,
            },
        });

        await tx.resourceGenerationRequest.update({
            where: {id: request.id},
            data: {
                status: ResourceGenerationStatus.COMPLETED,
                resourceId: resource.id,
                completedAt: new Date(),
                errorCode: null,
                errorMessage: null,
            },
        });

        return resource;
    });
};

const normalizePodcastOutput = (output: PodcastOutput, fallbackLang: string): PodcastOutput => {
    const segments = [...output.segments]
        .sort((left, right) => left.index - right.index)
        .map((segment) => ({
            ...segment,
            text: segment.text.trim(),
        }));

    return {
        ...output,
        languageCode: normalizeLangCode(output.languageCode) || fallbackLang,
        segments,
        fullTranscript: output.fullTranscript.trim() || segments.map((segment) => segment.text).join(" "),
    };
};

const normalizeVideoOutput = (output: VideoOutput, fallbackLang: string): VideoOutput => {
    const scenes = [...output.scenes]
        .sort((left, right) => left.index - right.index)
        .map((scene) => ({
            ...scene,
            slideTitle: scene.slideTitle.trim(),
            bullets: scene.bullets.map((bullet) => bullet.trim()).filter(Boolean),
            narration: scene.narration.trim(),
            visualHint: scene.visualHint.trim(),
        }));

    return {
        ...output,
        languageCode: normalizeLangCode(output.languageCode) || fallbackLang,
        scenes,
        fullTranscript: output.fullTranscript.trim() || scenes.map((scene) => scene.narration).join(" "),
    };
};

const resolveMediaGenerationConcurrency = () => {
    const parsed = Number.parseInt(process.env.MCI_MEDIA_SEGMENT_CONCURRENCY ?? "3", 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
        return 3;
    }
    return Math.min(parsed, 6);
};

const mapWithConcurrency = async <T, R>(
    items: T[],
    concurrency: number,
    mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
    if (items.length === 0) {
        return [];
    }

    const resolvedConcurrency = Math.max(1, Math.min(concurrency, items.length));
    const results = new Array<R>(items.length);
    let nextIndex = 0;

    await Promise.all(Array.from({length: resolvedConcurrency}, async () => {
        while (true) {
            const currentIndex = nextIndex;
            nextIndex += 1;

            if (currentIndex >= items.length) {
                return;
            }

            results[currentIndex] = await mapper(items[currentIndex], currentIndex);
        }
    }));

    return results;
};

export const generatePodcastAudio = async ({
    request,
    output,
    tempDir,
}: {
    request: GenerationRequestContext;
    output: PodcastOutput;
    tempDir: string;
}) => {
    const segmentArtifacts = await mapWithConcurrency(
        output.segments,
        resolveMediaGenerationConcurrency(),
        async (segment) => {
            const speech = await synthesizeSpeechWithElevenLabsEu({
                text: segment.text,
                languageCode: output.languageCode,
                voiceHint: segment.voiceHint,
            });
            const segmentPath = path.join(tempDir, `segment-${String(segment.index).padStart(2, "0")}.mp3`);
            const pausePath = (segment.pauseMs ?? 0) > 0
                ? path.join(tempDir, `pause-${String(segment.index).padStart(2, "0")}.mp3`)
                : null;

            await Promise.all([
                fs.writeFile(segmentPath, speech.audioBuffer),
                pausePath
                    ? createSilenceMp3(pausePath, Math.max(0.05, (segment.pauseMs ?? 0) / 1000))
                    : Promise.resolve(),
            ]);

            return {
                index: segment.index,
                segmentPath,
                pausePath,
                voiceId: speech.voiceId,
            };
        },
    );

    const orderedArtifacts = [...segmentArtifacts].sort((left, right) => left.index - right.index);
    const audioPartPaths = orderedArtifacts.flatMap((artifact) =>
        artifact.pausePath
            ? [artifact.segmentPath, artifact.pausePath]
            : [artifact.segmentPath],
    );
    const voiceIds = orderedArtifacts.map((artifact) => artifact.voiceId);

    const finalAudioPath = path.join(tempDir, "podcast.mp3");
    await concatAudioFiles(audioPartPaths, finalAudioPath);
    const duration = Math.round(await probeMediaDurationSeconds(finalAudioPath));

    const uploaded = await uploadFileToObjectStorage({
        key: buildStorageKey(request.id, "podcast.mp3"),
        filePath: finalAudioPath,
        contentType: "audio/mpeg",
    });

    return {
        finalAudioPath,
        durationSeconds: duration,
        uploaded,
        voiceIds: Array.from(new Set(voiceIds)),
    };
};

export const generateVideoAssets = async ({
    request,
    output,
    tempDir,
}: {
    request: GenerationRequestContext;
    output: VideoOutput;
    tempDir: string;
}) => {
    await assertFfmpegAvailable();

    const sceneArtifacts = await mapWithConcurrency(
        output.scenes,
        resolveMediaGenerationConcurrency(),
        async (scene) => {
            const speech = await synthesizeSpeechWithElevenLabsEu({
                text: scene.narration,
                languageCode: output.languageCode,
                voiceHint: null,
            });
            const audioPath = path.join(tempDir, `scene-audio-${String(scene.index).padStart(2, "0")}.mp3`);
            await fs.writeFile(audioPath, speech.audioBuffer);

            const actualDuration = await probeMediaDurationSeconds(audioPath);
            return {
                index: scene.index,
                audioPath,
                voiceId: speech.voiceId,
                slideScene: {
                    index: scene.index,
                    slideTitle: scene.slideTitle,
                    bullets: scene.bullets,
                    visualHint: scene.visualHint,
                    durationSeconds: Math.max(scene.durationSeconds, Number(actualDuration.toFixed(3))),
                } satisfies VideoSlideScene,
            };
        },
    );

    const orderedArtifacts = [...sceneArtifacts].sort((left, right) => left.index - right.index);
    const audioPartPaths = orderedArtifacts.map((artifact) => artifact.audioPath);
    const voiceIds = orderedArtifacts.map((artifact) => artifact.voiceId);
    const slideScenes = orderedArtifacts.map((artifact) => artifact.slideScene);

    const narrationPath = path.join(tempDir, "narration.mp3");
    const slidesPath = path.join(tempDir, "slides.mp4");
    const videoPath = path.join(tempDir, "video.mp4");
    const thumbnailPath = path.join(tempDir, "thumbnail.jpg");

    await Promise.all([
        concatAudioFiles(audioPartPaths, narrationPath),
        renderSlidesVideo(slideScenes, slidesPath),
    ]);
    await muxVideoWithAudio({
        videoPath: slidesPath,
        audioPath: narrationPath,
        outputPath: videoPath,
    });
    const [rawDurationSeconds] = await Promise.all([
        probeMediaDurationSeconds(videoPath),
        extractVideoThumbnail({
            videoPath,
            outputPath: thumbnailPath,
        }),
    ]);

    const [videoUpload, thumbnailUpload] = await Promise.all([
        uploadFileToObjectStorage({
            key: buildStorageKey(request.id, "video.mp4"),
            filePath: videoPath,
            contentType: "video/mp4",
        }),
        uploadFileToObjectStorage({
            key: buildStorageKey(request.id, "thumbnail.jpg"),
            filePath: thumbnailPath,
            contentType: "image/jpeg",
        }),
    ]);
    const durationSeconds = Math.round(rawDurationSeconds);

    return {
        durationSeconds,
        slideScenes,
        videoUpload,
        thumbnailUpload,
        voiceIds: Array.from(new Set(voiceIds)),
    };
};

const withTempDir = async <T>(prefix: string, task: (tempDir: string) => Promise<T>) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    try {
        return await task(tempDir);
    } finally {
        await fs.rm(tempDir, {recursive: true, force: true});
    }
};

export const handleOnDemandArticleGeneration = async (job: OnDemandMciJob): Promise<MciHandlerEvent> => {
    const {request, existingEvent} = await prepareRequestForHandling(job.requestId);
    if (existingEvent || request.status === ResourceGenerationStatus.FAILED) {
        return existingEvent;
    }

    let output: ArticleOutput;
    try {
        output = await generateStructuredContent<ArticleOutput>({
            type: "article",
            request,
            schema: articleOutputSchema,
            maxTokens: 2200,
        });
    } catch (error) {
        console.warn("[resource-generation] using fallback on-demand article output", error);
        output = buildFallbackArticleOutput(request);
    }

    const resource = await createLearningResourceForRequest({
        request,
        title: output.title,
        description: output.description,
        content: output.markdown,
        languageCode: normalizeLangCode(request.lang),
        estimatedDuration: output.estimatedDurationSeconds,
        metadata: {
            requestId: request.id,
        },
    });

    return buildEventFromResource(request.id, resource);
};

export const handleOnDemandPodcastGeneration = async (job: OnDemandMciJob): Promise<MciHandlerEvent> => {
    const {request, existingEvent} = await prepareRequestForHandling(job.requestId);
    if (existingEvent || request.status === ResourceGenerationStatus.FAILED) {
        return existingEvent;
    }

    const rawOutput = await generateStructuredContent<PodcastOutput>({
        type: "podcast",
        request,
        schema: podcastOutputSchema,
        maxTokens: 2600,
    });
    const output = normalizePodcastOutput(rawOutput, request.lang);

    const resource = await withTempDir(`murya-podcast-${request.id}-`, async (tempDir) => {
        const audio = await generatePodcastAudio({request, output, tempDir});

        return createLearningResourceForRequest({
            request,
            title: output.title,
            description: output.description,
            content: output.fullTranscript,
            languageCode: output.languageCode,
            estimatedDuration: audio.durationSeconds || output.estimatedDurationSeconds,
            mediaUrl: audio.uploaded.url,
            metadata: {
                ttsProvider: "ElevenLabs EU",
                voiceId: audio.voiceIds[0] ?? null,
                voiceIds: audio.voiceIds,
                storageKey: audio.uploaded.key,
                segments: output.segments,
            },
        });
    });

    return buildEventFromResource(request.id, resource);
};

export const handleOnDemandVideoGeneration = async (job: OnDemandMciJob): Promise<MciHandlerEvent> => {
    const {request, existingEvent} = await prepareRequestForHandling(job.requestId);
    if (existingEvent || request.status === ResourceGenerationStatus.FAILED) {
        return existingEvent;
    }

    const rawOutput = await generateStructuredContent<VideoOutput>({
        type: "video",
        request,
        schema: videoOutputSchema,
        maxTokens: 3200,
    });
    const output = normalizeVideoOutput(rawOutput, request.lang);

    const resource = await withTempDir(`murya-video-${request.id}-`, async (tempDir) => {
        const video = await generateVideoAssets({request, output, tempDir});

        return createLearningResourceForRequest({
            request,
            title: output.title,
            description: output.description,
            content: JSON.stringify({
                fullTranscript: output.fullTranscript,
                scenes: output.scenes,
            }),
            languageCode: output.languageCode,
            estimatedDuration: video.durationSeconds || output.estimatedDurationSeconds,
            mediaUrl: video.videoUpload.url,
            thumbnailUrl: video.thumbnailUpload.url,
            metadata: {
                ttsProvider: "ElevenLabs EU",
                voiceId: video.voiceIds[0] ?? null,
                voiceIds: video.voiceIds,
                scenes: video.slideScenes,
                storageKey: video.videoUpload.key,
                thumbnailStorageKey: video.thumbnailUpload.key,
            },
        });
    });

    return buildEventFromResource(request.id, resource);
};
