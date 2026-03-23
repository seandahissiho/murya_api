import OpenAI from "openai";
import type {ChatCompletionMessageParam} from "openai/resources/chat/completions";
import type {ZodSchema} from "zod";
import type {ChatMessage, LlmClient, LlmOptions} from "./llm-client";

const resolveBaseUrl = () =>
    process.env.LITELLM_URL
    ?? process.env.OPENAI_BASE_URL
    ?? undefined;

const resolveApiKey = () =>
    process.env.LITELLM_API_KEY
    ?? process.env.OPENAI_API_KEY
    ?? "sk-litellm";

export const openai = new OpenAI({
    baseURL: resolveBaseUrl(),
    apiKey: resolveApiKey(),
});

const DEFAULT_CHAT_MODEL = process.env.LITELLM_CHAT_MODEL
    ?? process.env.OPENAI_MODEL
    ?? "murya-chat";

const DEFAULT_EMBED_MODEL = process.env.LITELLM_EMBED_MODEL
    ?? process.env.OPENAI_EMBED_MODEL
    ?? "murya-embed";

const LLM_TIMEOUT_MS = Number.parseInt(process.env.LLM_TIMEOUT_MS ?? "30000", 10);
const LLM_MAX_RETRIES = Number.parseInt(process.env.LLM_MAX_RETRIES ?? "3", 10);
const LLM_RETRY_BASE_DELAY_MS = Number.parseInt(process.env.LLM_RETRY_BASE_DELAY_MS ?? "1000", 10);
const LLM_STRUCTURED_OUTPUT_ATTEMPTS = Number.parseInt(
    process.env.LLM_STRUCTURED_OUTPUT_ATTEMPTS ?? "3",
    10,
);

const toMessages = (messages: ChatMessage[]): ChatCompletionMessageParam[] =>
    messages.map((message) => ({
        role: message.role,
        content: message.content,
    }));

const extractText = (content: string | Array<{type?: string; text?: string}> | null | undefined) => {
    if (typeof content === "string") {
        return content.trim();
    }
    if (Array.isArray(content)) {
        return content
            .map((part) => part?.text ?? "")
            .join("\n")
            .trim();
    }
    return "";
};

const preferConfiguredLitellmAliases = Boolean(process.env.LITELLM_URL);

export const resolveChatModel = (requestedModel?: string) => {
    if (!requestedModel) {
        return DEFAULT_CHAT_MODEL;
    }

    if (!preferConfiguredLitellmAliases) {
        return requestedModel;
    }

    return requestedModel.startsWith("murya-")
        ? requestedModel
        : DEFAULT_CHAT_MODEL;
};

export const resolveEmbedModel = (requestedModel?: string) => {
    if (!requestedModel) {
        return DEFAULT_EMBED_MODEL;
    }

    if (!preferConfiguredLitellmAliases) {
        return requestedModel;
    }

    return requestedModel.startsWith("murya-")
        ? requestedModel
        : DEFAULT_EMBED_MODEL;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const withTimeout = async <T>(operationName: string, task: Promise<T>): Promise<T> => {
    let timeoutId: NodeJS.Timeout | undefined;

    try {
        return await Promise.race([
            task,
            new Promise<T>((_, reject) => {
                timeoutId = setTimeout(() => {
                    const error = new Error(`${operationName} timed out after ${LLM_TIMEOUT_MS}ms`);
                    error.name = "LlmTimeoutError";
                    reject(error);
                }, LLM_TIMEOUT_MS);
            }),
        ]);
    } finally {
        if (timeoutId) {
            clearTimeout(timeoutId);
        }
    }
};

const isRetryableError = (error: unknown) => {
    if (!(error instanceof Error)) {
        return true;
    }

    if (error.name === "LlmTimeoutError") {
        return true;
    }

    const message = error.message.toLowerCase();
    return [
        "timeout",
        "timed out",
        "rate limit",
        "temporarily unavailable",
        "network",
        "fetch failed",
        "socket",
        "econnreset",
        "enotfound",
        "503",
        "502",
        "500",
        "429",
    ].some((token) => message.includes(token));
};

const isStructuredOutputError = (error: unknown) => {
    if (!(error instanceof Error)) {
        return false;
    }

    if (error instanceof SyntaxError || error.name === "ZodError") {
        return true;
    }

    const message = error.message.toLowerCase();
    return [
        "invalid json",
        "unexpected end of json input",
        "unterminated string",
        "empty structured response",
        "invalid input: expected",
    ].some((token) => message.includes(token));
};

const withRetry = async <T>(operationName: string, task: () => Promise<T>): Promise<T> => {
    let lastError: unknown;

    for (let attempt = 1; attempt <= LLM_MAX_RETRIES; attempt += 1) {
        try {
            return await withTimeout(operationName, task());
        } catch (error) {
            lastError = error;
            const shouldRetry = attempt < LLM_MAX_RETRIES && isRetryableError(error);
            if (!shouldRetry) {
                throw error;
            }

            const delayMs = LLM_RETRY_BASE_DELAY_MS * (2 ** (attempt - 1));
            console.warn(`[litellm] ${operationName} failed on attempt ${attempt}/${LLM_MAX_RETRIES}, retry in ${delayMs}ms`, error);
            await sleep(delayMs);
        }
    }

    throw lastError instanceof Error ? lastError : new Error(`${operationName} failed`);
};

const shouldUseRawEmbeddingsFallback = (error: unknown) =>
    error instanceof Error
    && error.message.toLowerCase().includes("encoding_format")
    && error.message.toLowerCase().includes("unsupported")
    && Boolean(resolveBaseUrl());

type EmbeddingsResponseBody = {
    data?: Array<{
        embedding?: number[];
    }>;
    error?: unknown;
};

const requestEmbeddingsWithoutSdkDefaults = async (
    input: string | string[],
    model: string,
): Promise<number[][]> => {
    const baseUrl = resolveBaseUrl();
    if (!baseUrl) {
        throw new Error("Cannot use raw embeddings fallback without a configured base URL.");
    }

    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/embeddings`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${resolveApiKey()}`,
        },
        body: JSON.stringify({
            model,
            input,
        }),
    });

    const rawBody = await response.text();
    if (!response.ok) {
        throw new Error(
            `Raw embeddings fallback failed with ${response.status}: ${rawBody || response.statusText}`,
        );
    }

    const parsed = JSON.parse(rawBody) as EmbeddingsResponseBody;
    return parsed.data?.map((item) => item.embedding ?? []) ?? [];
};

export const litellmClient: LlmClient = {
    async chat(messages: ChatMessage[], options: LlmOptions = {}) {
        const completion = await withRetry("chat.completions.create", () =>
            openai.chat.completions.create({
                model: resolveChatModel(options.model),
                messages: toMessages(messages),
                temperature: options.temperature,
                max_tokens: options.maxTokens,
            }),
        );

        return extractText(completion.choices[0]?.message?.content);
    },

    async chatStructured<T>(
        messages: ChatMessage[],
        schema: ZodSchema<T>,
        options: LlmOptions = {},
    ): Promise<T> {
        let lastError: unknown;

        for (let attempt = 1; attempt <= LLM_STRUCTURED_OUTPUT_ATTEMPTS; attempt += 1) {
            try {
                const completion = await withRetry("chat.completions.create(structured)", () =>
                    openai.chat.completions.create({
                        model: resolveChatModel(options.model),
                        messages: toMessages(messages),
                        temperature: options.temperature,
                        max_tokens: options.maxTokens,
                        response_format: {type: "json_object"},
                    }),
                );

                const raw = extractText(completion.choices[0]?.message?.content)
                    .replace(/^```(?:json)?/i, "")
                    .replace(/```$/i, "")
                    .trim();

                if (!raw) {
                    throw new Error("LLM returned an empty structured response");
                }

                return schema.parse(JSON.parse(raw));
            } catch (error) {
                lastError = error;
                const shouldRetry = attempt < LLM_STRUCTURED_OUTPUT_ATTEMPTS && isStructuredOutputError(error);
                if (!shouldRetry) {
                    throw error;
                }

                console.warn(
                    `[litellm] chatStructured invalid output on attempt ${attempt}/${LLM_STRUCTURED_OUTPUT_ATTEMPTS}, retrying`,
                    error,
                );
            }
        }

        throw lastError instanceof Error
            ? lastError
            : new Error("chatStructured failed");
    },

    async embed(text: string, options: {model?: string} = {}) {
        const model = resolveEmbedModel(options.model);

        try {
            const response = await withRetry("embeddings.create(single)", () =>
                openai.embeddings.create({
                    model,
                    input: text,
                }),
            );

            return response.data[0]?.embedding ?? [];
        } catch (error) {
            if (!shouldUseRawEmbeddingsFallback(error)) {
                throw error;
            }

            console.warn("[litellm] embeddings.create(single) retrying without SDK-only params", error);
            const embeddings = await withRetry("embeddings.create(single, raw)", () =>
                requestEmbeddingsWithoutSdkDefaults(text, model),
            );
            return embeddings[0] ?? [];
        }
    },

    async embedBatch(texts: string[], options: {model?: string} = {}) {
        if (texts.length === 0) {
            return [];
        }

        const model = resolveEmbedModel(options.model);

        try {
            const response = await withRetry("embeddings.create(batch)", () =>
                openai.embeddings.create({
                    model,
                    input: texts,
                }),
            );

            return response.data.map((item) => item.embedding);
        } catch (error) {
            if (!shouldUseRawEmbeddingsFallback(error)) {
                throw error;
            }

            console.warn("[litellm] embeddings.create(batch) retrying without SDK-only params", error);
            return withRetry("embeddings.create(batch, raw)", () =>
                requestEmbeddingsWithoutSdkDefaults(texts, model),
            );
        }
    },
};
