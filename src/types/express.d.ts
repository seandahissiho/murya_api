import {permissions_action, permissions_entity} from "@prisma/client";
import type {AnalyticsAuthMode} from "../analytics/auth";

declare global {
    namespace Express {
        interface AuthenticatedActor {
            authMode?: AnalyticsAuthMode;
            deviceId?: string | null;
            email?: string | null;
            isTempAccount?: boolean;
            userId: string;
            userRole: string;
            isAdmin: boolean;
            phone?: string | null;
            preferredLangCode?: string | null;
            companyIds: string[];
            permissions: Array<{
                entity: permissions_entity;
                action: permissions_action;
            }>;
        }

        interface Request {
            requestId?: string;
            user?: AuthenticatedActor;
        }
    }
}

export {};
