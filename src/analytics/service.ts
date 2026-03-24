import {readFileSync} from "node:fs";
import path from "node:path";
import {PostHog} from "posthog-node";
import type {AnalyticsActorContext} from "./context";
import type {AnalyticsEventProps, JobEventName, ServerEventName} from "./events";

type AnalyticsRuntimeEnv = "local" | "test" | "staging" | "production";
type FeatureFlagValue = boolean | number | string | null;

const TRUE_VALUES = new Set(["1", "true", "yes", "y", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "n", "off"]);

const parseBoolean = (value: string | undefined): boolean | undefined => {
    if (value == null) {
        return undefined;
    }
    const normalized = value.trim().toLowerCase();
    if (!normalized) {
        return undefined;
    }
    if (TRUE_VALUES.has(normalized)) {
        return true;
    }
    if (FALSE_VALUES.has(normalized)) {
        return false;
    }
    return undefined;
};

const inferRuntimeEnv = (): AnalyticsRuntimeEnv => {
    const nodeEnv = (process.env.NODE_ENV ?? "").trim().toLowerCase();
    const baseUrl = [
        process.env.API_BASE_URL,
        process.env.PUBLIC_BASE_URL,
    ]
        .find((value) => typeof value === "string" && value.trim().length > 0)
        ?.toLowerCase() ?? "";

    if (nodeEnv === "test") {
        return "test";
    }

    if (
        nodeEnv === "development"
        || baseUrl.includes("localhost")
        || baseUrl.includes("127.0.0.1")
        || baseUrl.includes("0.0.0.0")
    ) {
        return "local";
    }

    if (baseUrl.includes("staging")) {
        return "staging";
    }

    if (nodeEnv === "production") {
        return "production";
    }

    return "local";
};

const readPackageVersion = (): string | null => {
    try {
        const workspaceRoot = path.resolve(__dirname, "..", "..");
        const packageJson = JSON.parse(
            readFileSync(path.join(workspaceRoot, "package.json"), "utf8"),
        ) as {version?: string};
        return packageJson.version ?? null;
    } catch {
        return null;
    }
};

class AnalyticsService {
    private readonly runtimeEnv = inferRuntimeEnv();
    private readonly appVersion = readPackageVersion();
    private readonly enabled: boolean;
    private readonly captureFeatureFlags: boolean;
    private readonly hasServerFlagEvaluation: boolean;
    private readonly client: PostHog | null;
    private readonly identifiedCompanies = new Set<string>();

    constructor() {
        const apiKey = process.env.POSTHOG_PROJECT_API_KEY?.trim();
        const host = process.env.POSTHOG_HOST?.trim() || "https://us.i.posthog.com";
        const personalApiKey = process.env.POSTHOG_PERSONAL_API_KEY?.trim();
        const explicitEnabled = parseBoolean(process.env.POSTHOG_ENABLED);

        this.enabled = explicitEnabled ?? (
            !!apiKey
            && (this.runtimeEnv === "staging" || this.runtimeEnv === "production")
        );
        this.captureFeatureFlags = parseBoolean(process.env.POSTHOG_CAPTURE_FEATURE_FLAGS) ?? false;
        this.hasServerFlagEvaluation = !!personalApiKey;

        if (!this.enabled || !apiKey) {
            this.client = null;
            return;
        }

        this.client = new PostHog(apiKey, {
            host,
            personalApiKey,
            flushAt: 20,
            flushInterval: 10_000,
            requestTimeout: 10_000,
            disableGeoip: true,
        });
    }

    private enrich(props: AnalyticsEventProps = {}): AnalyticsEventProps {
        return {
            app_version: this.appVersion,
            env: this.runtimeEnv,
            platform: "node",
            ...props,
        };
    }

    private identifyCompanies(actor: AnalyticsActorContext) {
        if (!this.client) {
            return;
        }

        for (const companyId of actor.companyIds) {
            if (!companyId) {
                continue;
            }

            const cacheKey = `${actor.distinctId}:${companyId}`;
            if (this.identifiedCompanies.has(cacheKey)) {
                continue;
            }

            this.identifiedCompanies.add(cacheKey);
            this.client.groupIdentify({
                groupType: "company",
                groupKey: companyId,
                distinctId: actor.distinctId,
                properties: {
                    company_id: companyId,
                    company_ids: actor.companyIds,
                    env: this.runtimeEnv,
                },
            });
        }
    }

    captureServerEvent(name: ServerEventName, actor: AnalyticsActorContext, props: AnalyticsEventProps = {}) {
        if (!this.client) {
            return;
        }

        this.identifyCompanies(actor);

        this.client.capture({
            distinctId: actor.distinctId,
            event: name,
            groups: actor.groups,
            sendFeatureFlags: this.captureFeatureFlags
                ? {
                    personProperties: actor.personProperties,
                    groupProperties: actor.groupProperties,
                }
                : false,
            properties: this.enrich({
                auth_mode: actor.authMode,
                company_ids: actor.companyIds,
                is_temp_account: actor.isTempAccount,
                is_admin: actor.isAdmin,
                lang: actor.lang,
                ...props,
            }),
        });
    }

    captureJobEvent(name: JobEventName, props: AnalyticsEventProps = {}) {
        if (!this.client) {
            return;
        }

        const distinctId = props.user_id || props.request_id || `${this.runtimeEnv}:job`;
        this.client.capture({
            distinctId,
            event: name,
            properties: this.enrich(props),
        });
    }

    async isFeatureEnabled(
        key: string,
        actor: AnalyticsActorContext | null,
        fallback = false,
    ): Promise<boolean> {
        if (!this.client || !actor || !this.hasServerFlagEvaluation) {
            return fallback;
        }

        const enabled = await this.client.isFeatureEnabled(key, actor.distinctId, {
            groups: actor.groups,
            personProperties: actor.personProperties as Record<string, string>,
            groupProperties: actor.groupProperties as Record<string, Record<string, string>> | undefined,
        });

        return enabled ?? fallback;
    }

    async getFeatureFlag(
        key: string,
        actor: AnalyticsActorContext | null,
        fallback?: FeatureFlagValue,
    ): Promise<FeatureFlagValue | undefined> {
        if (!this.client || !actor || !this.hasServerFlagEvaluation) {
            return fallback;
        }

        const value = await this.client.getFeatureFlag(key, actor.distinctId, {
            groups: actor.groups,
            personProperties: actor.personProperties as Record<string, string>,
            groupProperties: actor.groupProperties as Record<string, Record<string, string>> | undefined,
        });

        return value ?? fallback;
    }

    async reloadFlags() {
        if (!this.client || !this.hasServerFlagEvaluation) {
            return;
        }
        await this.client.reloadFeatureFlags();
    }

    async shutdown() {
        if (!this.client) {
            return;
        }
        await this.client._shutdown(5_000);
    }
}

const analyticsService = new AnalyticsService();

export const getAnalyticsService = () => analyticsService;
export const captureServerEvent = (
    name: ServerEventName,
    actor: AnalyticsActorContext | null,
    props?: AnalyticsEventProps,
) => {
    if (!actor) {
        return;
    }
    analyticsService.captureServerEvent(name, actor, props);
};
export const captureJobEvent = (name: JobEventName, props?: AnalyticsEventProps) =>
    analyticsService.captureJobEvent(name, props);
export const isFeatureEnabled = (
    key: string,
    actor: AnalyticsActorContext | null,
    fallback = false,
) => analyticsService.isFeatureEnabled(key, actor, fallback);
export const getFeatureFlag = (
    key: string,
    actor: AnalyticsActorContext | null,
    fallback?: FeatureFlagValue,
) => analyticsService.getFeatureFlag(key, actor, fallback);
export const reloadAnalyticsFlags = () => analyticsService.reloadFlags();
