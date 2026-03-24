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

export const DEFAULT_SHARED_TIMEZONE = normalizeTimezone(
    process.env.APP_SHARED_TIMEZONE ?? process.env.SHARED_TIMEZONE ?? "Europe/Paris",
);

export const SHARED_PERIODS = ["today", "week", "month"] as const;

export type SharedPeriod = typeof SHARED_PERIODS[number];

export const isSharedPeriod = (value?: string | null): value is SharedPeriod => {
    if (!value) {
        return false;
    }

    return SHARED_PERIODS.includes(value as SharedPeriod);
};

const resolveReferenceDateTime = (timezone: string, referenceDate?: Date | string): DateTime => {
    if (!referenceDate) {
        return DateTime.now().setZone(timezone);
    }

    const base = referenceDate instanceof Date
        ? DateTime.fromJSDate(referenceDate, {zone: timezone})
        : DateTime.fromISO(referenceDate, {zone: timezone});

    return base.isValid ? base : DateTime.now().setZone(timezone);
};

const toUtcIsoString = (value: DateTime): string => {
    return value.toUTC().toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'");
};

export const buildUtcWindowForSharedPeriod = (
    period: SharedPeriod,
    timezone: string = DEFAULT_SHARED_TIMEZONE,
    referenceDate?: Date | string,
) => {
    const zone = normalizeTimezone(timezone);
    const base = resolveReferenceDateTime(zone, referenceDate);

    let start: DateTime;
    let end: DateTime;

    switch (period) {
        case "today":
            start = base.startOf("day");
            end = start.plus({days: 1});
            break;
        case "week":
            start = base.setLocale("en-GB").startOf("week").startOf("day");
            end = start.plus({days: 7});
            break;
        case "month":
            start = base.startOf("month");
            end = start.plus({months: 1});
            break;
    }

    return {
        period,
        timezone: zone,
        from: toUtcIsoString(start),
        to: toUtcIsoString(end),
    };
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
