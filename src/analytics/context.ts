import {prisma} from "../config/db";
import {buildAnalyticsAuthContract, type AnalyticsAuthMode} from "./auth";

export type AnalyticsActorContext = {
    authMode: AnalyticsAuthMode;
    companyIds: string[];
    distinctId: string;
    groups?: Record<string, string>;
    groupProperties?: Record<string, Record<string, string | boolean | string[]>>;
    isTempAccount: boolean;
    isAdmin: boolean;
    lang: string | null;
    personProperties: Record<string, string | boolean | string[] | null>;
};

type ActorInput = {
    companyIds?: string[];
    deviceId?: string | null;
    email?: string | null;
    id: string;
    authMode?: AnalyticsAuthMode;
    isTempAccount?: boolean;
    isAdmin?: boolean;
    phone?: string | null;
    preferredLangCode?: string | null;
};

export const buildAnalyticsActorContext = (actor: ActorInput): AnalyticsActorContext => {
    const companyIds = [...new Set((actor.companyIds ?? []).filter(Boolean))];
    const lang = actor.preferredLangCode ?? null;
    const groups = companyIds.length === 1 ? {company: companyIds[0]} : undefined;
    const derivedAuth = actor.authMode && actor.isTempAccount !== undefined
        ? {authMode: actor.authMode, isTempAccount: actor.isTempAccount}
        : buildAnalyticsAuthContract({
            email: actor.email,
            phone: actor.phone,
            deviceId: actor.deviceId,
        });

    return {
        authMode: derivedAuth.authMode,
        distinctId: actor.id,
        companyIds,
        lang,
        isTempAccount: derivedAuth.isTempAccount,
        isAdmin: actor.isAdmin ?? false,
        groups,
        groupProperties: companyIds.length === 1
            ? {
                company: {
                    company_ids: companyIds,
                },
            }
            : undefined,
        personProperties: {
            auth_mode: derivedAuth.authMode,
            company_ids: companyIds,
            is_temp_account: derivedAuth.isTempAccount,
            is_admin: actor.isAdmin ?? false,
            lang,
        },
    };
};

export const buildAnalyticsActorContextFromRequest = (
    actor: Express.AuthenticatedActor | undefined,
): AnalyticsActorContext | null => {
    if (!actor?.userId) {
        return null;
    }

    return buildAnalyticsActorContext({
        id: actor.userId,
        authMode: actor.authMode,
        companyIds: actor.companyIds,
        deviceId: actor.deviceId,
        email: actor.email,
        isTempAccount: actor.isTempAccount,
        preferredLangCode: actor.preferredLangCode,
        isAdmin: actor.isAdmin,
        phone: actor.phone,
    });
};

export const loadAnalyticsActorContext = async (
    userId: string,
): Promise<AnalyticsActorContext | null> => {
    const user = await prisma.user.findUnique({
        where: {id: userId},
        select: {
            id: true,
            email: true,
            phone: true,
            deviceId: true,
            isAdmin: true,
            preferredLangCode: true,
            companies: {
                select: {companyId: true},
            },
        },
    });

    if (!user) {
        return null;
    }

    return buildAnalyticsActorContext({
        id: user.id,
        email: user.email,
        phone: user.phone,
        deviceId: user.deviceId,
        isAdmin: user.isAdmin,
        preferredLangCode: user.preferredLangCode,
        companyIds: user.companies.map((membership) => membership.companyId),
    });
};
