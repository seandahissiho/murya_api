import "../src/config/env";
import {randomUUID} from "node:crypto";
import {appendFile, mkdir, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {parseArgs} from "node:util";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | {[key: string]: JsonValue};

type HttpResult = {
    status: number;
    body: any;
    text: string;
    headers: Record<string, string>;
    durationMs: number;
    url: string;
};

type QuizQuestionPayload = {
    id: string;
    text?: string;
    type?: string;
    responses?: Array<{
        id: string;
        text?: string;
        isCorrect?: boolean;
    }>;
};

type QuizPayload = {
    id: string;
    type: string;
    title?: string;
    description?: string;
    questions?: QuizQuestionPayload[];
};

type JobPayload = {
    id: string;
    slug?: string;
    title?: string;
    description?: string;
};

type LearningResourcePayload = {
    id: string;
    userJobId?: string | null;
    scope?: string | null;
    type?: string | null;
    source?: string | null;
    title?: string | null;
    description?: string | null;
    metadata?: Record<string, unknown> | null;
    createdAt?: string | null;
    updatedAt?: string | null;
};

type ResourceGenerationStatusPayload = {
    id: string;
    status: string;
    type: string;
    topic: string;
    level: string;
    resourceId?: string;
    errorCode?: string;
    errorMessage?: string;
    refunded?: boolean;
    wallet?: {
        diamonds?: number;
    };
};

type AuthTokens = {
    access_token: string;
    refresh_token: string;
};

type LoggerLevel = "INFO" | "WARN" | "ERROR";

const DEFAULT_BASE_URL = process.env.API_BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? "8080"}`;
const DEFAULT_POSITIONING_COUNT = 5;
const DEFAULT_DAILY_COUNT = 5;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_POLL_TIMEOUT_MS = 120_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

class FlowLogger {
    private sequence = 0;
    private writeChain: Promise<void> = Promise.resolve();

    constructor(private readonly filePath: string) {}

    async log(level: LoggerLevel, event: string, details: Record<string, unknown> = {}) {
        const entry = {
            ts: new Date().toISOString(),
            seq: ++this.sequence,
            level,
            event,
            ...details,
        };
        const line = JSON.stringify(entry);
        console.log(line);
        this.writeChain = this.writeChain.then(async () => {
            await appendFile(this.filePath, `${line}\n`, "utf8");
        });
        await this.writeChain;
    }

    async close() {
        await this.writeChain;
    }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const maskSecret = (value: string) => {
    if (!value) {
        return value;
    }
    if (value.length <= 10) {
        return "***";
    }
    return `${value.slice(0, 6)}...${value.slice(-4)}`;
};

const sanitizeForLogs = (value: unknown, depth = 0): JsonValue => {
    if (value === undefined) {
        return null;
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") {
        return value;
    }
    if (typeof value === "string") {
        if (value.startsWith("Bearer ")) {
            return `Bearer ${maskSecret(value.slice("Bearer ".length))}`;
        }
        if (
            value.length > 40
            && (
                value.includes(".")
                || value.toLowerCase().includes("token")
                || value.toLowerCase().includes("password")
            )
        ) {
            return maskSecret(value);
        }
        return value;
    }
    if (depth >= 6) {
        return "[MaxDepth]";
    }
    if (Array.isArray(value)) {
        return value.map((item) => sanitizeForLogs(item, depth + 1));
    }
    if (typeof value === "object") {
        const output: {[key: string]: JsonValue} = {};
        for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
            if (/(authorization|token|password|refresh_token|access_token)/i.test(key) && typeof raw === "string") {
                output[key] = maskSecret(raw);
                continue;
            }
            output[key] = sanitizeForLogs(raw, depth + 1);
        }
        return output;
    }
    return String(value);
};

const parseJsonBody = (text: string) => {
    if (!text) {
        return null;
    }
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
};

const toHeaderRecord = (headers?: HeadersInit) => {
    if (!headers) {
        return {};
    }
    return Object.fromEntries(new Headers(headers).entries());
};

const buildHeaders = (options?: {token?: string; lang?: string; json?: boolean}) => ({
    ...(options?.json ? {"Content-Type": "application/json"} : {}),
    ...(options?.token ? {Authorization: `Bearer ${options.token}`} : {}),
    ...(options?.lang ? {"Accept-Language": options.lang} : {}),
});

const ensureStatus = (result: HttpResult, allowedStatuses: number[], label: string) => {
    if (allowedStatuses.includes(result.status)) {
        return;
    }
    throw new Error(
        `${label} returned unexpected status ${result.status}. Body=${JSON.stringify(sanitizeForLogs(result.body))}`,
    );
};

const httpJson = async (
    logger: FlowLogger,
    baseUrl: string,
    pathname: string,
    init: RequestInit | undefined,
    label: string,
    responseBodyForLogs?: (body: any) => unknown,
) => {
    const url = new URL(pathname, baseUrl).toString();
    const requestHeaders = toHeaderRecord(init?.headers);
    const requestBody = typeof init?.body === "string" ? parseJsonBody(init.body) : init?.body ?? null;
    const startedAt = Date.now();

    await logger.log("INFO", "http.request", {
        label,
        method: init?.method ?? "GET",
        url,
        headers: sanitizeForLogs(requestHeaders),
        body: sanitizeForLogs(requestBody),
    });

    let response: Response;
    try {
        response = await fetch(url, init);
    } catch (error) {
        await logger.log("ERROR", "http.network_error", {
            label,
            url,
            error: error instanceof Error ? error.message : String(error),
        });
        throw error;
    }

    const text = await response.text();
    const durationMs = Date.now() - startedAt;
    const body = parseJsonBody(text);
    const result: HttpResult = {
        status: response.status,
        body,
        text,
        headers: Object.fromEntries(response.headers.entries()),
        durationMs,
        url,
    };

    await logger.log("INFO", "http.response", {
        label,
        status: result.status,
        durationMs,
        url,
        headers: sanitizeForLogs(result.headers),
        body: sanitizeForLogs(
            responseBodyForLogs
                ? responseBodyForLogs(result.body)
                : result.body,
        ),
    });

    return result;
};

const sanitizeDeviceIdForPath = (deviceId: string) => deviceId.replace(/[^a-zA-Z0-9_-]+/g, "-");

const buildDefaultLogFile = (deviceId: string) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return path.join(os.tmpdir(), `murya-device-journey-${sanitizeDeviceIdForPath(deviceId)}-${stamp}.ndjson`);
};

const printHelp = () => {
    console.log(`
Usage:
  npm run flow:device-journey -- [options]

Options:
  --base-url=http://127.0.0.1:8080
  --device-id=my-real-device-id
  --job-id=<uuid>
  --job-slug=<slug>
  --job-query=<text>
  --timezone=UTC
  --lang=fr
  --positioning-count=5
  --daily-count=5
  --poll-interval-ms=2000
  --poll-timeout-ms=120000
  --positioning-auto-articles
  --daily-on-demand-articles
  --daily-article-level=intermediate
  --log-file=/tmp/murya-device-journey.ndjson
  --skip-sse
  --help

Notes:
  - Sans --device-id, le script crée un utilisateur frais via un deviceId aléatoire.
  - Sans --job-id ni --job-slug, le script choisit le premier job actif via /api/jobs?query=.
  - Les daily sont complétés avec des doneAt répartis sur plusieurs jours pour contourner proprement le garde-fou "1 daily par jour".
  - --positioning-auto-articles attend qu'un article post-quiz soit bien persisté après chaque quiz de positionnement.
  - --daily-on-demand-articles déclenche un article on-demand après chaque daily puis attend sa complétion.
`);
};

const buildQuizAnswers = (quiz: QuizPayload) => {
    const questions = Array.isArray(quiz.questions) ? quiz.questions : [];
    return questions.map((question) => {
        const responses = Array.isArray(question.responses) ? question.responses : [];
        const correctResponses = responses.filter((response) => response.isCorrect);
        const selectedResponses = correctResponses.length > 0 ? correctResponses : responses.slice(0, 1);

        if (selectedResponses.length === 0) {
            throw new Error(`Question ${question.id} has no answer options`);
        }

        return {
            questionId: question.id,
            timeToAnswer: 5,
            responseIds: selectedResponses.map((response) => response.id),
        };
    });
};

const summarizeQuiz = (quiz: QuizPayload | null) => {
    if (!quiz) {
        return null;
    }
    return {
        id: quiz.id,
        type: quiz.type,
        title: quiz.title ?? null,
        description: quiz.description ?? null,
        questionCount: Array.isArray(quiz.questions) ? quiz.questions.length : 0,
        questions: Array.isArray(quiz.questions)
            ? quiz.questions.map((question, index) => ({
                index,
                id: question.id,
                text: question.text ?? null,
                type: question.type ?? null,
                responseCount: Array.isArray(question.responses) ? question.responses.length : 0,
                responses: Array.isArray(question.responses)
                    ? question.responses.map((response) => ({
                        id: response.id,
                        text: response.text ?? null,
                        isCorrect: response.isCorrect ?? null,
                    }))
                    : [],
            }))
            : [],
    };
};

const getResourceRequestId = (resource: LearningResourcePayload) => {
    const metadata = resource.metadata;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        return null;
    }

    const requestId = metadata.requestId ?? metadata.generationRequestId;
    return typeof requestId === "string" && requestId.trim()
        ? requestId
        : null;
};

const summarizeResource = (resource: LearningResourcePayload | null) => {
    if (!resource) {
        return null;
    }

    return {
        id: resource.id,
        userJobId: resource.userJobId ?? null,
        scope: resource.scope ?? null,
        type: resource.type ?? null,
        source: resource.source ?? null,
        title: resource.title ?? null,
        description: resource.description ?? null,
        requestId: getResourceRequestId(resource),
        createdAt: resource.createdAt ?? null,
        updatedAt: resource.updatedAt ?? null,
    };
};

const summarizeResourcesListBody = (body: any) => {
    const resources = Array.isArray(body?.data)
        ? (body.data as LearningResourcePayload[])
        : [];

    return {
        count: resources.length,
        items: resources.slice(0, 5).map((resource) => summarizeResource(resource)),
    };
};

const summarizeGenerationStatus = (status: ResourceGenerationStatusPayload | null) => {
    if (!status) {
        return null;
    }

    return {
        id: status.id,
        status: status.status,
        type: status.type,
        topic: status.topic,
        level: status.level,
        resourceId: status.resourceId ?? null,
        errorCode: status.errorCode ?? null,
        errorMessage: status.errorMessage ?? null,
        refunded: status.refunded ?? null,
        wallet: status.wallet ?? null,
    };
};

const isUserJobAiArticle = (resource: LearningResourcePayload, userJobId: string) =>
    resource.userJobId === userJobId
    && resource.type === "ARTICLE"
    && resource.source === "AI_GENERATED";

const listUserJobResources = async (
    logger: FlowLogger,
    baseUrl: string,
    token: string,
    userJobId: string,
    lang: string,
    label: string,
) => {
    const result = await httpJson(
        logger,
        baseUrl,
        `/api/userJobs/${encodeURIComponent(userJobId)}/resources`,
        {
            headers: buildHeaders({token, lang}),
        },
        label,
        summarizeResourcesListBody,
    );
    ensureStatus(result, [200], label);

    return Array.isArray(result.body?.data)
        ? (result.body.data as LearningResourcePayload[])
        : [];
};

const pollForAutoArticleResource = async (args: {
    logger: FlowLogger;
    baseUrl: string;
    token: string;
    userJobId: string;
    lang: string;
    pollIntervalMs: number;
    timeoutMs: number;
    beforeCount: number;
    label: string;
}) => {
    const {logger, baseUrl, token, userJobId, lang, pollIntervalMs, timeoutMs, beforeCount, label} = args;
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;

    while (Date.now() <= deadline) {
        attempt += 1;
        const resources = await listUserJobResources(
            logger,
            baseUrl,
            token,
            userJobId,
            lang,
            `${label}.resources.attempt_${attempt}`,
        );
        const matching = resources.filter((resource) =>
            isUserJobAiArticle(resource, userJobId) && !getResourceRequestId(resource),
        );

        if (matching.length > beforeCount) {
            const resource = matching[0] ?? null;
            await logger.log("INFO", "resource.auto_article.ready", {
                label,
                attempt,
                observedCount: matching.length,
                resource: sanitizeForLogs(summarizeResource(resource)),
            });
            if (resource) {
                return resource;
            }
        }

        await logger.log("INFO", "resource.auto_article.pending", {
            label,
            attempt,
            beforeCount,
            observedCount: matching.length,
        });
        await sleep(pollIntervalMs);
    }

    throw new Error(`Timed out waiting for auto-generated article on userJob ${userJobId}`);
};

const pollForGenerationStatus = async (args: {
    logger: FlowLogger;
    baseUrl: string;
    token: string;
    requestId: string;
    pollIntervalMs: number;
    timeoutMs: number;
    label: string;
}) => {
    const {logger, baseUrl, token, requestId, pollIntervalMs, timeoutMs, label} = args;
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;

    while (Date.now() <= deadline) {
        attempt += 1;
        const result = await httpJson(
            logger,
            baseUrl,
            `/api/resources/generations/${encodeURIComponent(requestId)}`,
            {
                headers: buildHeaders({token}),
            },
            `${label}.attempt_${attempt}`,
            (body) => summarizeGenerationStatus(body as ResourceGenerationStatusPayload),
        );
        ensureStatus(result, [200], `${label}.attempt_${attempt}`);

        const status = (result.body ?? null) as ResourceGenerationStatusPayload | null;
        if (!status) {
            await logger.log("WARN", "resource.generation_status.empty", {
                label,
                attempt,
                requestId,
            });
            await sleep(pollIntervalMs);
            continue;
        }

        if (status.status === "COMPLETED") {
            await logger.log("INFO", "resource.generation_status.completed", {
                label,
                attempt,
                requestId,
                status: sanitizeForLogs(summarizeGenerationStatus(status)),
            });
            return status;
        }

        if (status.status === "FAILED") {
            throw new Error(
                `Resource generation failed for ${requestId}: ${status.errorCode ?? "UNKNOWN"} ${status.errorMessage ?? ""}`.trim(),
            );
        }

        await logger.log("INFO", "resource.generation_status.pending", {
            label,
            attempt,
            requestId,
            status: sanitizeForLogs(summarizeGenerationStatus(status)),
        });
        await sleep(pollIntervalMs);
    }

    throw new Error(`Timed out waiting for generation request ${requestId}`);
};

const pollForOnDemandArticleResource = async (args: {
    logger: FlowLogger;
    baseUrl: string;
    token: string;
    userJobId: string;
    lang: string;
    requestId: string;
    pollIntervalMs: number;
    timeoutMs: number;
    label: string;
}) => {
    const {logger, baseUrl, token, userJobId, lang, requestId, pollIntervalMs, timeoutMs, label} = args;
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;

    while (Date.now() <= deadline) {
        attempt += 1;
        const resources = await listUserJobResources(
            logger,
            baseUrl,
            token,
            userJobId,
            lang,
            `${label}.resources.attempt_${attempt}`,
        );
        const matching = resources.find((resource) =>
            isUserJobAiArticle(resource, userJobId)
            && getResourceRequestId(resource) === requestId,
        );

        if (matching) {
            await logger.log("INFO", "resource.on_demand_article.ready", {
                label,
                attempt,
                requestId,
                resource: sanitizeForLogs(summarizeResource(matching)),
            });
            return matching;
        }

        await logger.log("INFO", "resource.on_demand_article.pending", {
            label,
            attempt,
            requestId,
        });
        await sleep(pollIntervalMs);
    }

    throw new Error(`Timed out waiting for on-demand article resource ${requestId}`);
};

const buildOnDemandArticleTopic = (job: JobPayload, quiz: QuizPayload, index: number) => {
    const firstQuestion = Array.isArray(quiz.questions) ? quiz.questions[0] : null;
    const questionText = firstQuestion?.text?.trim();
    if (questionText) {
        return questionText.slice(0, 255);
    }

    const jobTitle = job.title?.trim() || job.slug?.trim() || "parcours Murya";
    return `Approfondissement daily ${index + 1} pour ${jobTitle}`.slice(0, 255);
};

const buildDailyDoneAtValues = (dailyCount: number) => {
    const now = new Date();
    return Array.from({length: dailyCount}, (_, index) => {
        const remainingDays = dailyCount - index - 1;
        const target = new Date(now.getTime() - remainingDays * DAY_MS);
        target.setUTCMilliseconds(0);
        return target.toISOString();
    });
};

const startRealtimeLogger = async (logger: FlowLogger, baseUrl: string, token: string) => {
    const controller = new AbortController();
    const url = new URL("/api/realtime/stream", baseUrl).toString();

    await logger.log("INFO", "sse.connect.request", {
        url,
        authorization: `Bearer ${maskSecret(token)}`,
    });

    const response = await fetch(url, {
        headers: {
            Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
    });

    await logger.log("INFO", "sse.connect.response", {
        url,
        status: response.status,
        headers: sanitizeForLogs(Object.fromEntries(response.headers.entries())),
    });

    if (response.status !== 200) {
        throw new Error(`Realtime stream returned status ${response.status}`);
    }

    const reader = response.body?.getReader();
    if (!reader) {
        throw new Error("Realtime stream body is not readable");
    }

    const done = (async () => {
        const decoder = new TextDecoder();
        let buffer = "";

        try {
            while (true) {
                const {value, done: streamDone} = await reader.read();
                if (streamDone) {
                    await logger.log("WARN", "sse.stream.closed", {url});
                    return;
                }

                buffer += decoder.decode(value, {stream: true});
                const chunks = buffer.split("\n\n");
                buffer = chunks.pop() ?? "";

                for (const chunk of chunks) {
                    const lines = chunk
                        .split("\n")
                        .map((line) => line.trim())
                        .filter(Boolean);

                    let eventName: string | null = null;
                    let dataPayload: unknown = null;

                    for (const line of lines) {
                        if (line.startsWith("event:")) {
                            eventName = line.slice("event:".length).trim();
                        }
                        if (line.startsWith("data:")) {
                            dataPayload = parseJsonBody(line.slice("data:".length).trim());
                        }
                    }

                    await logger.log("INFO", "sse.event", {
                        event: eventName ?? "message",
                        payload: sanitizeForLogs(dataPayload),
                    });
                }
            }
        } catch (error) {
            const aborted = controller.signal.aborted;
            await logger.log(aborted ? "INFO" : "WARN", "sse.reader.stopped", {
                aborted,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    })();

    return {
        close: () => controller.abort(),
        done,
    };
};

const resolveJob = async (
    logger: FlowLogger,
    baseUrl: string,
    lang: string,
    options: {
        jobId?: string;
        jobSlug?: string;
        jobQuery?: string;
    },
) => {
    if (options.jobId) {
        const result = await httpJson(
            logger,
            baseUrl,
            `/api/jobs/${encodeURIComponent(options.jobId)}`,
            {
                headers: buildHeaders({lang}),
            },
            "job.resolve.by_id",
        );
        ensureStatus(result, [200], "job.resolve.by_id");
        return result.body?.data as JobPayload;
    }

    if (options.jobSlug) {
        const result = await httpJson(
            logger,
            baseUrl,
            `/api/jobs/by_name/${encodeURIComponent(options.jobSlug)}`,
            {
                headers: buildHeaders({lang}),
            },
            "job.resolve.by_slug",
        );
        ensureStatus(result, [200], "job.resolve.by_slug");
        return result.body?.data as JobPayload;
    }

    const query = options.jobQuery ?? "";
    const result = await httpJson(
        logger,
        baseUrl,
        `/api/jobs?query=${encodeURIComponent(query)}&page=1&perPage=20`,
        {
            headers: buildHeaders({lang}),
        },
        "job.resolve.search",
    );
    ensureStatus(result, [200], "job.resolve.search");

    const items = Array.isArray(result.body?.data?.items) ? result.body.data.items : [];
    await logger.log("INFO", "job.resolve.candidates", {
        count: items.length,
        items: sanitizeForLogs(items.map((item: JobPayload) => ({
            id: item.id,
            slug: item.slug ?? null,
            title: item.title ?? null,
        }))),
    });

    const selected = items[0] as JobPayload | undefined;
    if (!selected?.id) {
        throw new Error("No active job returned by /api/jobs");
    }
    return selected;
};

const pollForQuiz = async (
    logger: FlowLogger,
    baseUrl: string,
    token: string,
    jobId: string,
    timezone: string,
    lang: string,
    expectedType: "POSITIONING" | "DAILY",
    pollIntervalMs: number,
    timeoutMs: number,
    label: string,
) => {
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;

    while (Date.now() <= deadline) {
        attempt += 1;
        const result = await httpJson(
            logger,
            baseUrl,
            `/api/userJobs/${encodeURIComponent(jobId)}/quiz?timezone=${encodeURIComponent(timezone)}`,
            {
                headers: buildHeaders({token, lang, json: true}),
            },
            `${label}.attempt_${attempt}`,
        );

        if (result.status === 404) {
            await logger.log("WARN", "quiz.poll.not_found", {
                label,
                attempt,
                expectedType,
            });
        } else if (result.status === 200) {
            const quiz = (result.body?.data ?? null) as QuizPayload | null;
            if (!quiz) {
                await logger.log("INFO", "quiz.poll.pending", {
                    label,
                    attempt,
                    expectedType,
                    reason: "Endpoint returned data=null",
                });
            } else if (quiz.type === expectedType) {
                await logger.log("INFO", "quiz.poll.ready", {
                    label,
                    attempt,
                    expectedType,
                    quiz: sanitizeForLogs(summarizeQuiz(quiz)),
                });
                return quiz;
            } else {
                await logger.log("WARN", "quiz.poll.unexpected_type", {
                    label,
                    attempt,
                    expectedType,
                    actualType: quiz.type,
                    quiz: sanitizeForLogs(summarizeQuiz(quiz)),
                });
            }
        } else {
            await logger.log("WARN", "quiz.poll.unexpected_status", {
                label,
                attempt,
                expectedType,
                status: result.status,
                body: sanitizeForLogs(result.body),
            });
        }

        await sleep(pollIntervalMs);
    }

    throw new Error(`Timed out waiting for ${expectedType} quiz on job ${jobId}`);
};

const parsePositiveInteger = (value: string | undefined, fallback: number, label: string) => {
    if (value === undefined) {
        return fallback;
    }
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`${label} must be a positive integer`);
    }
    return parsed;
};

const main = async () => {
    const {values} = parseArgs({
        options: {
            "base-url": {type: "string"},
            "device-id": {type: "string"},
            "job-id": {type: "string"},
            "job-slug": {type: "string"},
            "job-query": {type: "string"},
            timezone: {type: "string"},
            lang: {type: "string"},
            "positioning-count": {type: "string"},
            "daily-count": {type: "string"},
            "poll-interval-ms": {type: "string"},
            "poll-timeout-ms": {type: "string"},
            "positioning-auto-articles": {type: "boolean"},
            "daily-on-demand-articles": {type: "boolean"},
            "daily-article-level": {type: "string"},
            "log-file": {type: "string"},
            "skip-sse": {type: "boolean"},
            help: {type: "boolean"},
        },
        allowPositionals: false,
    });

    if (values.help) {
        printHelp();
        return;
    }

    const deviceId = values["device-id"] ?? `codex-device-${randomUUID()}`;
    const logFile = values["log-file"] ?? buildDefaultLogFile(deviceId);
    const positioningCount = parsePositiveInteger(
        values["positioning-count"],
        DEFAULT_POSITIONING_COUNT,
        "positioning-count",
    );
    const dailyCount = parsePositiveInteger(
        values["daily-count"],
        DEFAULT_DAILY_COUNT,
        "daily-count",
    );
    const pollIntervalMs = parsePositiveInteger(
        values["poll-interval-ms"],
        DEFAULT_POLL_INTERVAL_MS,
        "poll-interval-ms",
    );
    const pollTimeoutMs = parsePositiveInteger(
        values["poll-timeout-ms"],
        DEFAULT_POLL_TIMEOUT_MS,
        "poll-timeout-ms",
    );
    const baseUrl = values["base-url"] ?? DEFAULT_BASE_URL;
    const timezone = values.timezone ?? "UTC";
    const lang = values.lang ?? "fr";
    const positioningAutoArticles = values["positioning-auto-articles"] ?? false;
    const dailyOnDemandArticles = values["daily-on-demand-articles"] ?? false;
    const dailyArticleLevel = values["daily-article-level"] ?? "intermediate";

    await mkdir(path.dirname(logFile), {recursive: true});
    await writeFile(logFile, "", "utf8");

    const logger = new FlowLogger(logFile);
    let realtime: Awaited<ReturnType<typeof startRealtimeLogger>> | null = null;

    try {
        await logger.log("INFO", "flow.start", {
            baseUrl,
            deviceId,
            timezone,
            lang,
            positioningCount,
            dailyCount,
            pollIntervalMs,
            pollTimeoutMs,
            positioningAutoArticles,
            dailyOnDemandArticles,
            dailyArticleLevel,
            logFile,
            jobId: values["job-id"] ?? null,
            jobSlug: values["job-slug"] ?? null,
            jobQuery: values["job-query"] ?? null,
            skipSse: values["skip-sse"] ?? false,
        });

        const health = await httpJson(logger, baseUrl, "/api/health", undefined, "healthcheck");
        ensureStatus(health, [200], "healthcheck");

        const register = await httpJson(
            logger,
            baseUrl,
            "/api/auth/register",
            {
                method: "POST",
                headers: buildHeaders({lang, json: true}),
                body: JSON.stringify({
                    deviceId,
                    timezone,
                }),
            },
            "auth.register_device",
        );
        ensureStatus(register, [201], "auth.register_device");

        const tokens = (register.body?.data ?? null) as AuthTokens | null;
        if (!tokens?.access_token || !tokens?.refresh_token) {
            throw new Error("auth.register_device did not return tokens");
        }

        const me = await httpJson(
            logger,
            baseUrl,
            "/api/auth/me",
            {
                headers: buildHeaders({token: tokens.access_token, lang}),
            },
            "auth.me",
        );
        ensureStatus(me, [200], "auth.me");

        const userId = me.body?.data?.id as string | undefined;
        if (!userId) {
            throw new Error("auth.me did not return a user id");
        }

        if (!values["skip-sse"]) {
            realtime = await startRealtimeLogger(logger, baseUrl, tokens.access_token);
        }

        const job = await resolveJob(logger, baseUrl, lang, {
            jobId: values["job-id"],
            jobSlug: values["job-slug"],
            jobQuery: values["job-query"],
        });

        if (!job?.id) {
            throw new Error("Failed to resolve a job to run the journey");
        }

        await logger.log("INFO", "job.selected", {
            job: sanitizeForLogs({
                id: job.id,
                slug: job.slug ?? null,
                title: job.title ?? null,
            }),
        });

        const setCurrent = await httpJson(
            logger,
            baseUrl,
            `/api/userJobs/current/${encodeURIComponent(job.id)}`,
            {
                method: "POST",
                headers: buildHeaders({token: tokens.access_token, lang}),
            },
            "userJob.set_current",
        );
        ensureStatus(setCurrent, [200], "userJob.set_current");

        const currentTrack = await httpJson(
            logger,
            baseUrl,
            "/api/userJobs/current",
            {
                headers: buildHeaders({token: tokens.access_token, lang}),
            },
            "userJob.get_current",
        );
        ensureStatus(currentTrack, [200], "userJob.get_current");
        const userJobId = currentTrack.body?.data?.id as string | undefined;
        if (!userJobId) {
            throw new Error("userJob.get_current did not return a userJob id");
        }

        await logger.log("INFO", "userJob.current.selected", {
            userJobId,
            scope: currentTrack.body?.data?.scope ?? null,
            status: currentTrack.body?.data?.status ?? null,
            jobId: currentTrack.body?.data?.jobId ?? null,
            jobFamilyId: currentTrack.body?.data?.jobFamilyId ?? null,
        });

        for (let index = 0; index < positioningCount; index += 1) {
            const autoArticleCountBefore = positioningAutoArticles
                ? (
                    await listUserJobResources(
                        logger,
                        baseUrl,
                        tokens.access_token,
                        userJobId,
                        lang,
                        `positioning.article_baseline.${index + 1}`,
                    )
                ).filter((resource) =>
                    isUserJobAiArticle(resource, userJobId) && !getResourceRequestId(resource),
                ).length
                : 0;

            const quiz = await pollForQuiz(
                logger,
                baseUrl,
                tokens.access_token,
                job.id,
                timezone,
                lang,
                "POSITIONING",
                pollIntervalMs,
                pollTimeoutMs,
                `positioning.fetch.${index + 1}`,
            );

            if (index === 0 && quiz.type !== "POSITIONING") {
                throw new Error(
                    "Expected a fresh POSITIONING quiz for the first step. Use a new deviceId if this user already has progress.",
                );
            }

            await logger.log("INFO", "quiz.positioning.received", {
                index: index + 1,
                quiz: sanitizeForLogs(summarizeQuiz(quiz)),
            });

            const answers = buildQuizAnswers(quiz);
            await logger.log("INFO", "quiz.answers.built", {
                quizId: quiz.id,
                quizType: quiz.type,
                questionCount: Array.isArray(quiz.questions) ? quiz.questions.length : 0,
                answersPreview: sanitizeForLogs(answers),
            });

            const completion = await httpJson(
                logger,
                baseUrl,
                `/api/userJobs/${encodeURIComponent(job.id)}/quiz/${encodeURIComponent(quiz.id)}`,
                {
                    method: "POST",
                    headers: buildHeaders({token: tokens.access_token, lang, json: true}),
                    body: JSON.stringify({answers}),
                },
                `positioning.complete.${index + 1}`,
            );
            ensureStatus(completion, [200], `positioning.complete.${index + 1}`);

            await logger.log("INFO", "quiz.positioning.completed", {
                index: index + 1,
                quizId: quiz.id,
                completion: sanitizeForLogs(completion.body?.data ?? null),
            });

            if (positioningAutoArticles) {
                const articleStatus = completion.body?.data?.articleEnqueueStatus ?? null;
                const inlineArticleId = typeof completion.body?.data?.generatedArticle === "string"
                    ? completion.body.data.generatedArticle
                    : null;

                await logger.log("INFO", "resource.auto_article.expectation", {
                    index: index + 1,
                    quizId: quiz.id,
                    articleEnqueueStatus: articleStatus,
                    generatedArticle: inlineArticleId,
                    autoArticleCountBefore,
                });

                let resource: LearningResourcePayload | null;
                if (inlineArticleId) {
                    resource = (await listUserJobResources(
                        logger,
                        baseUrl,
                        tokens.access_token,
                        userJobId,
                        lang,
                        `positioning.article_inline_verify.${index + 1}`,
                    )).find((candidate) => candidate.id === inlineArticleId) ?? null;

                    if (!resource) {
                        throw new Error(
                            `Inline generated article ${inlineArticleId} was not found in /api/userJobs/${userJobId}/resources`,
                        );
                    }
                } else {
                    resource = await pollForAutoArticleResource({
                        logger,
                        baseUrl,
                        token: tokens.access_token,
                        userJobId,
                        lang,
                        pollIntervalMs,
                        timeoutMs: pollTimeoutMs,
                        beforeCount: autoArticleCountBefore,
                        label: `positioning.auto_article.${index + 1}`,
                    });
                }

                await logger.log("INFO", "resource.auto_article.verified", {
                    index: index + 1,
                    quizId: quiz.id,
                    resource: sanitizeForLogs(summarizeResource(resource)),
                });
            }
        }

        const dailyDoneAtValues = buildDailyDoneAtValues(dailyCount);
        for (let index = 0; index < dailyCount; index += 1) {
            const quiz = await pollForQuiz(
                logger,
                baseUrl,
                tokens.access_token,
                job.id,
                timezone,
                lang,
                "DAILY",
                pollIntervalMs,
                pollTimeoutMs,
                `daily.fetch.${index + 1}`,
            );

            await logger.log("INFO", "quiz.daily.received", {
                index: index + 1,
                quiz: sanitizeForLogs(summarizeQuiz(quiz)),
                doneAt: dailyDoneAtValues[index],
            });

            const answers = buildQuizAnswers(quiz);
            await logger.log("INFO", "quiz.answers.built", {
                quizId: quiz.id,
                quizType: quiz.type,
                questionCount: Array.isArray(quiz.questions) ? quiz.questions.length : 0,
                answersPreview: sanitizeForLogs(answers),
            });

            const completion = await httpJson(
                logger,
                baseUrl,
                `/api/userJobs/${encodeURIComponent(job.id)}/quiz/${encodeURIComponent(quiz.id)}`,
                {
                    method: "POST",
                    headers: buildHeaders({token: tokens.access_token, lang, json: true}),
                    body: JSON.stringify({
                        answers,
                        doneAt: dailyDoneAtValues[index],
                        timezone,
                    }),
                },
                `daily.complete.${index + 1}`,
            );
            ensureStatus(completion, [200], `daily.complete.${index + 1}`);

            await logger.log("INFO", "quiz.daily.completed", {
                index: index + 1,
                quizId: quiz.id,
                completion: sanitizeForLogs(completion.body?.data ?? null),
            });

            if (dailyOnDemandArticles) {
                const topic = buildOnDemandArticleTopic(job, quiz, index);
                const idempotencyKey = `dj-article-${index + 1}-${Date.now()}-${randomUUID().slice(0, 8)}`;

                const generation = await httpJson(
                    logger,
                    baseUrl,
                    "/api/resources/generate",
                    {
                        method: "POST",
                        headers: {
                            ...buildHeaders({token: tokens.access_token, lang, json: true}),
                            "Idempotency-Key": idempotencyKey,
                        },
                        body: JSON.stringify({
                            type: "article",
                            topic,
                            level: dailyArticleLevel,
                        }),
                    },
                    `daily.article.generate.${index + 1}`,
                );
                ensureStatus(generation, [202], `daily.article.generate.${index + 1}`);

                const requestId = generation.body?.requestId as string | undefined;
                if (!requestId) {
                    throw new Error(`daily.article.generate.${index + 1} did not return requestId`);
                }

                await logger.log("INFO", "resource.on_demand_article.requested", {
                    index: index + 1,
                    quizId: quiz.id,
                    requestId,
                    topic,
                    level: dailyArticleLevel,
                    receipt: sanitizeForLogs(generation.body ?? null),
                });

                const generationStatus = await pollForGenerationStatus({
                    logger,
                    baseUrl,
                    token: tokens.access_token,
                    requestId,
                    pollIntervalMs,
                    timeoutMs: pollTimeoutMs,
                    label: `daily.article.status.${index + 1}`,
                });

                const resource = await pollForOnDemandArticleResource({
                    logger,
                    baseUrl,
                    token: tokens.access_token,
                    userJobId,
                    lang,
                    requestId,
                    pollIntervalMs,
                    timeoutMs: pollTimeoutMs,
                    label: `daily.article.resource.${index + 1}`,
                });

                await logger.log("INFO", "resource.on_demand_article.verified", {
                    index: index + 1,
                    quizId: quiz.id,
                    requestId,
                    generationStatus: sanitizeForLogs(summarizeGenerationStatus(generationStatus)),
                    resource: sanitizeForLogs(summarizeResource(resource)),
                });
            }
        }

        await logger.log("INFO", "flow.completed", {
            userId,
            userJobId,
            deviceId,
            job: sanitizeForLogs({
                id: job.id,
                slug: job.slug ?? null,
                title: job.title ?? null,
            }),
            positioningCompleted: positioningCount,
            dailyCompleted: dailyCount,
            logFile,
        });
    } catch (error) {
        await logger.log("ERROR", "flow.failed", {
            error: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack ?? null : null,
            logFile,
        });
        process.exitCode = 1;
    } finally {
        if (realtime) {
            realtime.close();
            await sleep(150);
            await realtime.done;
        }
        await logger.close();
    }
};

void main();
