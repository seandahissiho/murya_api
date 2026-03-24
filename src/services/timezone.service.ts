import {prisma} from "../config/db";
import {DEFAULT_TIMEZONE, normalizeTimezone} from "../utils/timezone";

export const resolveUserTimezone = async (
    userId?: string | null,
    timezone?: string | null,
): Promise<string> => {
    if (timezone !== undefined) {
        return normalizeTimezone(timezone);
    }

    if (!userId) {
        return DEFAULT_TIMEZONE;
    }

    const user = await prisma.user.findUnique({
        where: {id: userId},
        select: {timezone: true},
    });

    return normalizeTimezone(user?.timezone);
};

export const resolveUserJobOwnerTimezone = async (
    userJobId?: string | null,
    timezone?: string | null,
): Promise<string> => {
    if (timezone !== undefined) {
        return normalizeTimezone(timezone);
    }

    if (!userJobId) {
        return DEFAULT_TIMEZONE;
    }

    const userJob = await prisma.userJob.findUnique({
        where: {id: userJobId},
        select: {userId: true},
    });

    return resolveUserTimezone(userJob?.userId);
};
