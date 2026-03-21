import {createClient} from 'redis';

type RedisClient = ReturnType<typeof createClient>;

export type QuizGenerationJob = {
    userId: string;
    jobId?: string | null;
    userJobId: string;
};

export type ArticleGenerationJob = {
    userId: string;
    userJobId: string;
};

export type AuditLogJob = {
    data: Record<string, unknown>;
};

type BaseMciJob = {
    type: "quiz" | "article" | "podcast" | "video" | "riasec_feedback";
    userId: string;
    userJobId?: string;
    jobId?: string;
    payload?: Record<string, unknown>;
};

export type LegacyMciJob = BaseMciJob & {
    mode: "legacy";
};

export type OnDemandMciJob = BaseMciJob & {
    mode: "on_demand";
    requestId: string;
    userJobId: string;
    topic: string;
    level: string;
    lang: string;
};

export type MciJob = LegacyMciJob | OnDemandMciJob;

export type RedisRealtimeEvent = {
    userId: string;
    eventType: string;
    payload: Record<string, unknown>;
};

const QUIZ_GENERATION_QUEUE = 'queue:quiz_generation';
const ARTICLE_GENERATION_QUEUE = 'queue:article_generation';
const AUDIT_LOG_QUEUE = 'queue:audit_log';
const MCI_GENERATION_QUEUE = 'queue:mci_generation';
const MCI_COMPLETED_CHANNEL = 'mci:completed';

let client: RedisClient | null = null;
let subscriber: RedisClient | null = null;
const blockingClients = new Map<string, RedisClient>();

const ensureRedisUrl = () => {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) {
        console.log('Redis non configuré (REDIS_URL manquant), désactivation des tâches en arrière-plan.');
        return null;
    }
    return redisUrl;
};

const connectClient = async (redisUrl: string): Promise<RedisClient> => {
    const nextClient = createClient({url: redisUrl});
    nextClient.on('error', (err) => console.error('Redis error', err));
    await nextClient.connect();
    return nextClient;
};

export const initRedis = async () => {
    const redisUrl = ensureRedisUrl();
    if (!redisUrl) {
        return null;
    }

    if (client) {
        return client;
    }

    client = await connectClient(redisUrl);
    console.log('Redis connecté');
    return client;
};

export const getRedisClient = () => client;

const getBlockingClient = async (queueName: string) => {
    const redisUrl = ensureRedisUrl();
    if (!redisUrl) {
        return null;
    }

    const existing = blockingClients.get(queueName);
    if (existing) {
        return existing;
    }

    const nextClient = await connectClient(redisUrl);
    blockingClients.set(queueName, nextClient);
    return nextClient;
};

const popJsonFromQueue = async <T>(queueName: string, timeoutSeconds = 5): Promise<T | null> => {
    const blockingClient = await getBlockingClient(queueName);
    if (!blockingClient) {
        return null;
    }

    const result = await blockingClient.brPop(queueName, timeoutSeconds);
    if (!result) {
        return null;
    }

    try {
        return JSON.parse(result.element) as T;
    } catch (err) {
        console.error(`Invalid Redis payload for queue "${queueName}"`, err);
        return null;
    }
};

export const enqueueQuizGenerationJob = async (job: QuizGenerationJob): Promise<boolean> => {
    if (!client) return false;
    await client.lPush(QUIZ_GENERATION_QUEUE, JSON.stringify(job));
    return true;
};

export const popQuizGenerationJob = async (timeoutSeconds = 5): Promise<QuizGenerationJob | null> => {
    return popJsonFromQueue<QuizGenerationJob>(QUIZ_GENERATION_QUEUE, timeoutSeconds);
};

export const enqueueArticleGenerationJob = async (job: ArticleGenerationJob): Promise<boolean> => {
    if (!client) return false;
    await client.lPush(ARTICLE_GENERATION_QUEUE, JSON.stringify(job));
    return true;
};

export const popArticleGenerationJob = async (timeoutSeconds = 5): Promise<ArticleGenerationJob | null> => {
    return popJsonFromQueue<ArticleGenerationJob>(ARTICLE_GENERATION_QUEUE, timeoutSeconds);
};

export const enqueueAuditLogJob = async (job: AuditLogJob): Promise<boolean> => {
    if (!client) return false;
    await client.lPush(AUDIT_LOG_QUEUE, JSON.stringify(job));
    return true;
};

export const popAuditLogJob = async (timeoutSeconds = 5): Promise<AuditLogJob | null> => {
    return popJsonFromQueue<AuditLogJob>(AUDIT_LOG_QUEUE, timeoutSeconds);
};

export const enqueueMciJob = async (job: MciJob): Promise<boolean> => {
    if (!client) return false;
    await client.lPush(MCI_GENERATION_QUEUE, JSON.stringify(job));
    return true;
};

export const popMciJob = async (timeoutSeconds = 5): Promise<MciJob | null> => {
    return popJsonFromQueue<MciJob>(MCI_GENERATION_QUEUE, timeoutSeconds);
};

export const publishRedisRealtimeEvent = async (event: RedisRealtimeEvent): Promise<boolean> => {
    if (!client) {
        return false;
    }

    await client.publish(MCI_COMPLETED_CHANNEL, JSON.stringify(event));
    return true;
};

export const subscribeToRedisRealtimeEvents = async (
    onEvent: (event: RedisRealtimeEvent) => void | Promise<void>,
) => {
    const redisUrl = ensureRedisUrl();
    if (!redisUrl) {
        return null;
    }

    if (!subscriber) {
        subscriber = await connectClient(redisUrl);
    }

    const activeSubscriber = subscriber;
    if (!activeSubscriber) {
        return null;
    }

    await activeSubscriber.subscribe(MCI_COMPLETED_CHANNEL, async (message) => {
        try {
            const event = JSON.parse(message) as RedisRealtimeEvent;
            await onEvent(event);
        } catch (error) {
            console.error('Invalid Redis realtime event payload', error);
        }
    });

    return activeSubscriber;
};
