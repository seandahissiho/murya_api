import {z} from "zod";
import {litellmClient, resolveChatModel, resolveEmbedModel} from "../llm/litellm-adapter";

type LegacyMessage = {
    role: "system" | "user" | "assistant";
    content: string;
};

type LegacyChatCompletionRequest = {
    model?: string;
    messages: LegacyMessage[];
    temperature?: number;
    max_tokens?: number;
    response_format?: {type?: string};
    [key: string]: unknown;
};

type LegacyEmbeddingRequest = {
    model?: string;
    input: string | string[];
    [key: string]: unknown;
};

export const openai = {
    chat: {
        completions: {
            create: async (request: LegacyChatCompletionRequest) => {
                const messages = request.messages.map((message) => ({
                    role: message.role,
                    content: message.content,
                }));
                const model = resolveChatModel(request.model);
                const temperature = request.temperature;
                const maxTokens = request.max_tokens;

                const content = request.response_format?.type === "json_object"
                    ? JSON.stringify(
                        await litellmClient.chatStructured(
                            messages,
                            z.record(z.string(), z.unknown()),
                            {model, temperature, maxTokens},
                        ),
                    )
                    : await litellmClient.chat(messages, {model, temperature, maxTokens});

                return {
                    choices: [
                        {
                            message: {
                                content,
                            },
                        },
                    ],
                };
            },
        },
    },
    embeddings: {
        create: async (request: LegacyEmbeddingRequest) => {
            const inputs = Array.isArray(request.input) ? request.input : [request.input];
            const embeddings = await litellmClient.embedBatch(inputs, {
                model: resolveEmbedModel(request.model),
            });

            return {
                data: embeddings.map((embedding, index) => ({
                    index,
                    embedding,
                })),
            };
        },
    },
};
