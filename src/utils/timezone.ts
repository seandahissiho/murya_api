import {DateTime} from "luxon";

export const DEFAULT_TIMEZONE = "UTC";

export const normalizeTimezone = (timezone?: string | null): string => {
    if (!timezone || typeof timezone !== "string") {
        return DEFAULT_TIMEZONE;
    }

    const trimmed = timezone.trim();
    if (!trimmed) {
        return DEFAULT_TIMEZONE;
    }

    const probe = DateTime.now().setZone(trimmed);
    return probe.isValid ? trimmed : DEFAULT_TIMEZONE;
};

export const isSameDayInTimezone = (a: Date, b: Date, timezone?: string | null): boolean => {
    const zone = normalizeTimezone(timezone);
    return DateTime.fromJSDate(a, {zone}).toISODate() === DateTime.fromJSDate(b, {zone}).toISODate();
};

export const parseBirthDateInput = (value: string | Date): Date => {
    if (value instanceof Date) {
        return value;
    }

    const birthDate = DateTime.fromISO(value, {zone: "utc"});
    if (!birthDate.isValid) {
        throw new Error("Invalid birthDate");
    }

    return birthDate.toJSDate();
};
