import type {ZodSchema} from "zod";

export interface ChatMessage {
    role: "system" | "user" | "assistant";
    content: string;
}

export interface LlmOptions {
    model?: string;
    temperature?: number;
    maxTokens?: number;
}

export interface LlmClient {
    chat(messages: ChatMessage[], options?: LlmOptions): Promise<string>;
    chatStructured<T>(messages: ChatMessage[], schema: ZodSchema<T>, options?: LlmOptions): Promise<T>;
    embed(text: string, options?: {model?: string}): Promise<number[]>;
    embedBatch(texts: string[], options?: {model?: string}): Promise<number[][]>;
}
