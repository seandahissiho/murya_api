import fs from "node:fs";
import path from "node:path";

import {
    ENTITY_CONFIGS,
    TRANSLATABLE_FIELD_CANDIDATES,
    TRANSLATION_GAPS,
    type TranslationGap,
} from "./i18n-translation-config";

type ParsedModel = {
    entity: string;
    filePath: string;
    idField: string | null;
    idIsUuid: boolean;
    fields: Set<string>;
    candidateFields: string[];
};

export type TranslationAuditItem = {
    entity: string;
    filePath: string;
    idField: string | null;
    fields: string[];
    reason: string;
};

export type TranslationConfigError = {
    entity: string;
    reason: string;
};

export type TranslationConfigAuditReport = {
    configuredEntities: string[];
    explicitGaps: Array<TranslationGap & { filePath: string | null; idField: string | null; fields: string[] }>;
    missingUuidBackedCandidates: TranslationAuditItem[];
    blockedBySchemaCandidates: TranslationAuditItem[];
    configErrors: TranslationConfigError[];
};

const isDirectory = (directoryPath: string): boolean => {
    try {
        return fs.statSync(directoryPath).isDirectory();
    } catch {
        return false;
    }
};

export const resolveModelsDir = (
    baseDir: string = __dirname,
    cwd: string = process.cwd(),
): string => {
    const candidates = [
        path.resolve(baseDir, "..", "prisma", "models"),
        path.resolve(baseDir, "..", "..", "prisma", "models"),
        path.resolve(cwd, "prisma", "models"),
    ];
    const seen = new Set<string>();

    for (const candidate of candidates) {
        if (seen.has(candidate)) {
            continue;
        }
        seen.add(candidate);

        if (isDirectory(candidate)) {
            return candidate;
        }
    }

    throw new Error(
        `Unable to locate prisma/models. Checked: ${[...seen].join(", ")}`,
    );
};

const parseModelFile = (filePath: string): ParsedModel | null => {
    const content = fs.readFileSync(filePath, "utf8");
    const modelMatch = content.match(/model\s+(\w+)\s*\{/);
    if (!modelMatch) {
        return null;
    }

    const entity = modelMatch[1];
    const fields = new Set<string>();
    let idField: string | null = null;
    let idIsUuid = false;

    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("//") || line.startsWith("@@")) {
            continue;
        }

        const fieldMatch = rawLine.match(/^\s*(\w+)\s+([^\s]+)(.*)$/);
        if (!fieldMatch) {
            continue;
        }

        const [, fieldName, , attributes] = fieldMatch;
        if (fieldName === "model") {
            continue;
        }

        fields.add(fieldName);

        if (/@id\b/.test(attributes) && idField === null) {
            idField = fieldName;
            idIsUuid = /@db\.Uuid\b/.test(attributes);
        }
    }

    const candidateFields = [...TRANSLATABLE_FIELD_CANDIDATES].filter((field) => fields.has(field));

    return {
        entity,
        filePath,
        idField,
        idIsUuid,
        fields,
        candidateFields,
    };
};

const loadModels = (): Map<string, ParsedModel> => {
    const modelsDir = resolveModelsDir();
    const files = fs.readdirSync(modelsDir)
        .filter((file) => file.endsWith(".prisma"))
        .sort();

    const models = new Map<string, ParsedModel>();
    for (const file of files) {
        const parsed = parseModelFile(path.join(modelsDir, file));
        if (!parsed) {
            continue;
        }
        models.set(parsed.entity, parsed);
    }

    return models;
};

export const buildTranslationConfigAuditReport = (): TranslationConfigAuditReport => {
    const models = loadModels();
    const configErrors: TranslationConfigError[] = [];
    const configuredEntities = ENTITY_CONFIGS.map((config) => config.entity);
    const configuredSet = new Set(configuredEntities);
    const gapMap = new Map<string, TranslationGap>(TRANSLATION_GAPS.map((gap) => [gap.entity, gap]));

    for (const config of ENTITY_CONFIGS) {
        const model = models.get(config.entity);
        if (!model) {
            configErrors.push({
                entity: config.entity,
                reason: `Configured entity is missing from prisma/models.`,
            });
            continue;
        }

        if (model.idField !== config.idField) {
            configErrors.push({
                entity: config.entity,
                reason: `Configured idField "${config.idField}" does not match Prisma id field "${model.idField ?? "none"}".`,
            });
        }

        if (!model.idIsUuid) {
            configErrors.push({
                entity: config.entity,
                reason: `Configured entity uses non-UUID primary key "${model.idField ?? "unknown"}", but Translation.entityId expects UUID values.`,
            });
        }

        const missingFields = config.fields.filter((field) => !model.fields.has(field));
        if (missingFields.length > 0) {
            configErrors.push({
                entity: config.entity,
                reason: `Configured fields not found on Prisma model: ${missingFields.join(", ")}.`,
            });
        }

        if (gapMap.has(config.entity)) {
            configErrors.push({
                entity: config.entity,
                reason: `Entity is both configured and listed in TRANSLATION_GAPS.`,
            });
        }
    }

    const explicitGaps = TRANSLATION_GAPS.map((gap) => {
        const model = models.get(gap.entity);
        if (!model) {
            configErrors.push({
                entity: gap.entity,
                reason: `Gap entry points to an unknown Prisma model.`,
            });
        }

        return {
            ...gap,
            filePath: model?.filePath ?? null,
            idField: model?.idField ?? null,
            fields: model?.candidateFields ?? [],
        };
    });

    const missingUuidBackedCandidates: TranslationAuditItem[] = [];
    const blockedBySchemaCandidates: TranslationAuditItem[] = [];

    for (const model of models.values()) {
        if (model.candidateFields.length === 0) {
            continue;
        }
        if (configuredSet.has(model.entity) || gapMap.has(model.entity)) {
            continue;
        }

        if (model.idIsUuid) {
            missingUuidBackedCandidates.push({
                entity: model.entity,
                filePath: model.filePath,
                idField: model.idField,
                fields: model.candidateFields,
                reason: "UUID-backed model with translatable fields is not declared in ENTITY_CONFIGS or TRANSLATION_GAPS.",
            });
        } else {
            blockedBySchemaCandidates.push({
                entity: model.entity,
                filePath: model.filePath,
                idField: model.idField,
                fields: model.candidateFields,
                reason: "Model has translatable fields but its primary key is not UUID-backed, so the current Translation.entityId column cannot reference it.",
            });
        }
    }

    missingUuidBackedCandidates.sort((a, b) => a.entity.localeCompare(b.entity));
    blockedBySchemaCandidates.sort((a, b) => a.entity.localeCompare(b.entity));

    return {
        configuredEntities,
        explicitGaps,
        missingUuidBackedCandidates,
        blockedBySchemaCandidates,
        configErrors,
    };
};

export const printTranslationConfigAuditSummary = (
    report: TranslationConfigAuditReport,
    writeLine: (line: string) => void = console.log,
) => {
    writeLine(
        `Translation config audit: ${report.configuredEntities.length} configured, ${report.explicitGaps.length} explicit exclusions/blockers.`,
    );

    if (report.configErrors.length > 0) {
        writeLine("Config errors:");
        for (const error of report.configErrors) {
            writeLine(`- ${error.entity}: ${error.reason}`);
        }
    }

    const excluded = report.explicitGaps.filter((gap) => gap.category === "excluded");
    if (excluded.length > 0) {
        writeLine("Explicitly excluded models:");
        for (const gap of excluded) {
            writeLine(`- ${gap.entity}: ${gap.reason}`);
        }
    }

    const blockers = report.explicitGaps.filter((gap) => gap.category === "requires-schema-change");
    if (blockers.length > 0) {
        writeLine("Known schema blockers:");
        for (const gap of blockers) {
            writeLine(`- ${gap.entity}: ${gap.reason}`);
        }
    }

    if (report.missingUuidBackedCandidates.length > 0) {
        writeLine("Missing UUID-backed candidates:");
        for (const item of report.missingUuidBackedCandidates) {
            writeLine(
                `- ${item.entity} (${item.idField ?? "no-id"}; fields: ${item.fields.join(", ")}): ${item.reason}`,
            );
        }
    }

    if (report.blockedBySchemaCandidates.length > 0) {
        writeLine("Unclassified schema blockers:");
        for (const item of report.blockedBySchemaCandidates) {
            writeLine(
                `- ${item.entity} (${item.idField ?? "no-id"}; fields: ${item.fields.join(", ")}): ${item.reason}`,
            );
        }
    }
};

export const hasBlockingTranslationConfigAuditIssues = (
    report: TranslationConfigAuditReport,
) =>
    report.configErrors.length > 0
    || report.missingUuidBackedCandidates.length > 0
    || report.blockedBySchemaCandidates.length > 0;
