import {permissions_action, permissions_entity} from "@prisma/client";

declare global {
    namespace Express {
        interface AuthenticatedActor {
            userId: string;
            userRole: string;
            isAdmin: boolean;
            preferredLangCode?: string | null;
            companyIds: string[];
            permissions: Array<{
                entity: permissions_entity;
                action: permissions_action;
            }>;
        }

        interface Request {
            user?: AuthenticatedActor;
        }
    }
}

export {};
