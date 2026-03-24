import type { EntityConfig } from "./i18n-translation-config";
import { resolveTranslationOverride } from "./i18n-translation-overrides";

export type ExistingTranslationRecord = {
    entityId: string;
    field: string;
    langCode: string;
    value: string | null;
};

export type TranslationSelectionMode = "missing" | "repair" | "force";

export type TranslationTaskReason =
    | "missing"
    | "blank-existing"
    | "repair-language-mismatch"
    | "repair-override"
    | "force";

export type TranslationTask = {
    key: string;
    entity: string;
    entityId: string;
    field: string;
    langCode: string;
    text: string;
    persistMode: "create" | "upsert";
    reason: TranslationTaskReason;
    closesCoverageGap: boolean;
    detectedLangCode?: string;
    overrideValue?: string;
};

export type RepairAssessment =
    | { action: "skip"; reason: "too-short" | "undetermined" | "target-language" | "unsupported-target-language"; detectedLangCode?: string }
    | { action: "retranslate"; reason: "wrong-language"; detectedLangCode: string };

export type PlanTranslationTasksOptions = {
    config: EntityConfig;
    rows: any[];
    targetLangs: string[];
    existingRows: ExistingTranslationRecord[];
    mode: TranslationSelectionMode;
    detectLanguage?: (text: string) => string | null;
};

export type PlanTranslationTasksResult = {
    tasks: TranslationTask[];
    stats: {
        missingTasks: number;
        blankExistingTasks: number;
        repairTasks: number;
        overrideTasks: number;
        forceTasks: number;
        repairSkippedTooShort: number;
        repairSkippedUndetermined: number;
        repairSkippedUnsupportedTargetLanguage: number;
        repairSkippedAlreadyTargetLanguage: number;
    };
};

const DETECTION_LANGUAGE_ALIASES: Record<string, string[]> = {
    ar: ["ara"],
    de: ["deu", "ger"],
    en: ["eng"],
    es: ["spa"],
    fa: ["fas", "per"],
    fr: ["fra", "fre"],
    hi: ["hin"],
    id: ["ind"],
    it: ["ita"],
    ja: ["jpn"],
    ko: ["kor"],
    nl: ["nld", "dut"],
    pl: ["pol"],
    pt: ["por"],
    ro: ["ron", "rum"],
    ru: ["rus"],
    sv: ["swe"],
    th: ["tha"],
    tr: ["tur"],
    uk: ["ukr"],
    vi: ["vie"],
    zh: ["cmn", "zho", "chi"],
};

export const cleanText = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    return String(value).trim();
};

export const composeTranslationKey = (entityId: string, field: string, langCode: string) =>
    `${entityId}::${field}::${langCode}`;

export const isUsableTranslationValue = (value: unknown) => cleanText(value).length > 0;

export const normalizeLangCodeForDetection = (langCode: string) =>
    cleanText(langCode).toLowerCase().split("-")[0];

export const resolveDetectionLanguageAliases = (langCode: string): string[] => {
    const normalized = normalizeLangCodeForDetection(langCode);
    if (!normalized) {
        return [];
    }

    if (normalized.length === 3) {
        return [normalized];
    }

    return DETECTION_LANGUAGE_ALIASES[normalized] ?? [];
};

export const normalizeTextForLanguageDetection = (value: unknown): string =>
    cleanText(value)
        .replace(/https?:\/\/\S+/gi, " ")
        .replace(/[0-9_]+/g, " ")
        .replace(/[^\p{L}\s'’-]+/gu, " ")
        .replace(/\s+/g, " ")
        .trim();

export const isInformativeEnoughForLanguageDetection = (value: unknown): boolean => {
    const normalized = normalizeTextForLanguageDetection(value);
    if (!normalized) {
        return false;
    }

    const words = normalized.split(/\s+/).filter(Boolean);
    const alphabeticChars = (normalized.match(/\p{L}/gu) ?? []).length;
    return words.length >= 3 && alphabeticChars >= 20;
};

export const assessExistingTranslationForRepair = (
    value: unknown,
    targetLangCode: string,
    detectLanguage?: (text: string) => string | null,
): RepairAssessment => {
    if (!isInformativeEnoughForLanguageDetection(value)) {
        return { action: "skip", reason: "too-short" };
    }

    const expectedCodes = resolveDetectionLanguageAliases(targetLangCode);
    if (expectedCodes.length === 0) {
        return { action: "skip", reason: "unsupported-target-language" };
    }

    if (!detectLanguage) {
        return { action: "skip", reason: "undetermined" };
    }

    const normalized = normalizeTextForLanguageDetection(value);
    const detectedLangCode = cleanText(detectLanguage(normalized)).toLowerCase();
    if (!detectedLangCode || detectedLangCode === "und") {
        return { action: "skip", reason: "undetermined" };
    }

    if (expectedCodes.includes(detectedLangCode)) {
        return { action: "skip", reason: "target-language", detectedLangCode };
    }

    return { action: "retranslate", reason: "wrong-language", detectedLangCode };
};

export const validateBatchTranslations = (
    tasks: TranslationTask[],
    translations: Array<{ id: string; text: string }>,
): Map<string, string> => {
    const expectedKeys = new Set<string>();
    for (const task of tasks) {
        if (expectedKeys.has(task.key)) {
            throw new Error(`Translation batch contains duplicate request id "${task.key}".`);
        }
        expectedKeys.add(task.key);
    }

    const result = new Map<string, string>();
    for (const item of translations) {
        const id = cleanText(item?.id);
        const text = cleanText(item?.text);
        if (!id) {
            throw new Error("Translation batch returned an empty id.");
        }
        if (!expectedKeys.has(id)) {
            throw new Error(`Translation batch returned unknown id "${id}".`);
        }
        if (result.has(id)) {
            throw new Error(`Translation batch returned duplicate id "${id}".`);
        }
        if (!text) {
            throw new Error(`Translation batch returned empty text for id "${id}".`);
        }
        result.set(id, text);
    }

    const missingIds = [...expectedKeys].filter((key) => !result.has(key));
    if (missingIds.length > 0) {
        throw new Error(
            `Translation batch omitted ${missingIds.length} id(s): ${missingIds.slice(0, 10).join(", ")}.`,
        );
    }

    return result;
};

export const planTranslationTasks = ({
    config,
    rows,
    targetLangs,
    existingRows,
    mode,
    detectLanguage,
}: PlanTranslationTasksOptions): PlanTranslationTasksResult => {
    const existingByKey = new Map(
        existingRows.map((row) => [composeTranslationKey(row.entityId, row.field, row.langCode), row]),
    );

    const tasks: TranslationTask[] = [];
    const stats: PlanTranslationTasksResult["stats"] = {
        missingTasks: 0,
        blankExistingTasks: 0,
        repairTasks: 0,
        overrideTasks: 0,
        forceTasks: 0,
        repairSkippedTooShort: 0,
        repairSkippedUndetermined: 0,
        repairSkippedUnsupportedTargetLanguage: 0,
        repairSkippedAlreadyTargetLanguage: 0,
    };

    for (const row of rows) {
        const entityId = String(row[config.idField]);
        for (const field of config.fields) {
            const sourceText = cleanText(row[field]);
            if (!sourceText) {
                continue;
            }

            for (const langCode of targetLangs) {
                const key = composeTranslationKey(entityId, field, langCode);
                const existing = existingByKey.get(key);
                const hasUsableExistingValue = existing ? isUsableTranslationValue(existing.value) : false;
                const override = resolveTranslationOverride({
                    entity: config.entity,
                    field,
                    langCode,
                    sourceText,
                });

                if (mode === "force") {
                    tasks.push({
                        key,
                        entity: config.entity,
                        entityId,
                        field,
                        langCode,
                        text: sourceText,
                        persistMode: "upsert",
                        reason: "force",
                        closesCoverageGap: !hasUsableExistingValue,
                        ...(override ? { overrideValue: override.value } : {}),
                    });
                    stats.forceTasks += 1;
                    continue;
                }

                if (!existing) {
                    tasks.push({
                        key,
                        entity: config.entity,
                        entityId,
                        field,
                        langCode,
                        text: sourceText,
                        persistMode: "create",
                        reason: "missing",
                        closesCoverageGap: true,
                        ...(override ? { overrideValue: override.value } : {}),
                    });
                    stats.missingTasks += 1;
                    continue;
                }

                if (!hasUsableExistingValue) {
                    tasks.push({
                        key,
                        entity: config.entity,
                        entityId,
                        field,
                        langCode,
                        text: sourceText,
                        persistMode: "upsert",
                        reason: "blank-existing",
                        closesCoverageGap: true,
                        ...(override ? { overrideValue: override.value } : {}),
                    });
                    stats.blankExistingTasks += 1;
                    continue;
                }

                if (mode !== "repair") {
                    continue;
                }

                if (override && cleanText(existing.value) !== override.value) {
                    tasks.push({
                        key,
                        entity: config.entity,
                        entityId,
                        field,
                        langCode,
                        text: sourceText,
                        persistMode: "upsert",
                        reason: "repair-override",
                        closesCoverageGap: false,
                        overrideValue: override.value,
                    });
                    stats.overrideTasks += 1;
                    continue;
                }

                const assessment = assessExistingTranslationForRepair(existing.value, langCode, detectLanguage);
                if (assessment.action === "retranslate") {
                    tasks.push({
                        key,
                        entity: config.entity,
                        entityId,
                        field,
                        langCode,
                        text: sourceText,
                        persistMode: "upsert",
                        reason: "repair-language-mismatch",
                        closesCoverageGap: false,
                        detectedLangCode: assessment.detectedLangCode,
                    });
                    stats.repairTasks += 1;
                    continue;
                }

                if (assessment.reason === "too-short") {
                    stats.repairSkippedTooShort += 1;
                } else if (assessment.reason === "undetermined") {
                    stats.repairSkippedUndetermined += 1;
                } else if (assessment.reason === "unsupported-target-language") {
                    stats.repairSkippedUnsupportedTargetLanguage += 1;
                } else if (assessment.reason === "target-language") {
                    stats.repairSkippedAlreadyTargetLanguage += 1;
                }
            }
        }
    }

    return { tasks, stats };
};
