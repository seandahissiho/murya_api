export type AnalyticsAuthMode = "device_only" | "email" | "phone";

type AnalyticsAuthInput = {
    deviceId?: string | null;
    email?: string | null;
    phone?: string | null;
};

const hasValue = (value: string | null | undefined): boolean =>
    typeof value === "string" && value.trim().length > 0;

export const buildAnalyticsAuthContract = (
    input: AnalyticsAuthInput,
): {authMode: AnalyticsAuthMode; isTempAccount: boolean} => {
    const hasEmail = hasValue(input.email);
    const hasPhone = hasValue(input.phone);
    const hasDeviceId = hasValue(input.deviceId);

    const authMode: AnalyticsAuthMode = hasEmail
        ? "email"
        : hasPhone
            ? "phone"
            : "device_only";

    return {
        authMode,
        isTempAccount: !hasEmail && !hasPhone && hasDeviceId,
    };
};
