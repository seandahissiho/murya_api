type QdrantFilter = Record<string, unknown>;
type QdrantSearchResult = {
    id: string | number;
    score?: number;
    payload?: Record<string, unknown> | null;
};

type QdrantClientLike = {
    getCollections: () => Promise<unknown>;
    createCollection: (name: string, config: Record<string, unknown>) => Promise<unknown>;
    upsert: (
        name: string,
        data: {wait?: boolean; points: Array<Record<string, unknown>>},
    ) => Promise<unknown>;
    search: (
        name: string,
        data: {vector: number[]; limit: number; with_payload?: boolean; filter?: QdrantFilter},
    ) => Promise<QdrantSearchResult[]>;
};

export const QDRANT_KB_COLLECTION = process.env.QDRANT_KB_COLLECTION ?? "murya_kb";
const DEFAULT_QDRANT_URL = process.env.QDRANT_URL || "http://localhost:6333";
const DEFAULT_QDRANT_VECTOR_SIZE = Number.parseInt(
    process.env.MURYA_EMBEDDING_DIMENSIONS ?? "1536",
    10,
);

let qdrantClient: QdrantClientLike | null | undefined;
let initWarningPrinted = false;

const loadQdrantClient = (): QdrantClientLike | null => {
    if (qdrantClient !== undefined) {
        return qdrantClient;
    }

    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const {QdrantClient} = require("@qdrant/js-client-rest") as {
            QdrantClient: new (config: {url: string; apiKey?: string}) => QdrantClientLike;
        };
        qdrantClient = new QdrantClient({
            url: DEFAULT_QDRANT_URL,
            apiKey: process.env.QDRANT_API_KEY,
        });
    } catch (error) {
        qdrantClient = null;
        if (!initWarningPrinted) {
            initWarningPrinted = true;
            console.warn(
                "[qdrant] @qdrant/js-client-rest not installed; KB features cannot start without Qdrant.",
            );
        }
    }

    return qdrantClient;
};

export const getQdrantClient = () => loadQdrantClient();

export const ensureQdrantCollection = async () => {
    const client = getQdrantClient();
    if (!client) {
        return false;
    }

    try {
        const collections = await client.getCollections() as {
            collections?: Array<{name?: string}>;
        };
        const exists = collections.collections?.some((collection) => collection.name === QDRANT_KB_COLLECTION);
        if (!exists) {
            await client.createCollection(QDRANT_KB_COLLECTION, {
                vectors: {
                    size: DEFAULT_QDRANT_VECTOR_SIZE,
                    distance: "Cosine",
                },
            });
        }
        return true;
    } catch (error) {
        console.warn("[qdrant] failed to initialize collection", error);
        return false;
    }
};

export type QdrantKbPoint = {
    id: string;
    vector: number[];
    payload: {
        chunkId: string;
        documentId: string;
        documentTitle: string;
        text: string;
    };
};

export const upsertKbPoints = async (points: QdrantKbPoint[]) => {
    const client = getQdrantClient();
    if (!client || points.length === 0) {
        return false;
    }

    try {
        await client.upsert(QDRANT_KB_COLLECTION, {
            wait: true,
            points: points.map((point) => ({
                id: point.id,
                vector: point.vector,
                payload: point.payload,
            })),
        });
        return true;
    } catch (error) {
        console.warn("[qdrant] failed to upsert KB points", error);
        return false;
    }
};

export const searchKbPoints = async (input: {
    vector: number[];
    limit: number;
    allowedChunkIds?: string[];
}) => {
    const client = getQdrantClient();
    if (!client) {
        return null;
    }

    try {
        const filter = input.allowedChunkIds?.length
            ? {
                must: [
                    {
                        key: "chunkId",
                        match: {any: input.allowedChunkIds},
                    },
                ],
            }
            : undefined;

        const results = await client.search(QDRANT_KB_COLLECTION, {
            vector: input.vector,
            limit: input.limit,
            with_payload: true,
            filter,
        });

        return results;
    } catch (error) {
        console.warn("[qdrant] failed to search KB points", error);
        return null;
    }
};
