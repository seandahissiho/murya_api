import { prisma } from "../src/config/db";
import type { EntityConfig } from "./i18n-translation-config";
import {
    cleanText,
    composeTranslationKey,
    isUsableTranslationValue,
} from "./translate-entities-lib";

export type MissingTranslationRow = {
    key: string;
    entity: string;
    entityId: string;
    field: string;
    langCode: string;
    sourceText?: string;
};

export type TranslationCoverageEntityReport = {
    entity: string;
    total: number;
    translated: number;
    missingCount: number;
    missing: MissingTranslationRow[];
};

export type TranslationCoverageReport = {
    entities: TranslationCoverageEntityReport[];
    overallTotal: number;
    overallTranslated: number;
    overallMissingCount: number;
};

export type CollectTranslationCoverageOptions = {
    targetLangs: string[];
    dbBatchSize: number;
    limitMissing?: number;
    includeSourceText?: boolean;
};

const collectEntityTranslationCoverage = async (
    config: EntityConfig,
    options: CollectTranslationCoverageOptions,
): Promise<TranslationCoverageEntityReport> => {
    const model = (prisma as any)[config.model];
    if (!model || typeof model.findMany !== "function") {
        throw new Error(`Unknown Prisma model: ${config.model}`);
    }

    const limitMissing = options.limitMissing ?? 200;
    const includeSourceText = Boolean(options.includeSourceText);

    let cursor: string | undefined;
    let total = 0;
    let translated = 0;
    let missingCount = 0;
    const missing: MissingTranslationRow[] = [];

    while (true) {
        const rows: any[] = await model.findMany({
            take: options.dbBatchSize,
            ...(cursor ? { cursor: { [config.idField]: cursor }, skip: 1 } : {}),
            orderBy: { [config.idField]: "asc" },
            ...(config.where ? { where: config.where } : {}),
            select: config.fields.reduce(
                (acc, field) => {
                    acc[field] = true;
                    return acc;
                },
                { [config.idField]: true } as Record<string, boolean>,
            ),
        });

        if (rows.length === 0) {
            break;
        }

        cursor = rows[rows.length - 1][config.idField];

        const ids = rows.map((row) => row[config.idField]);
        const existingRows = await prisma.translation.findMany({
            where: {
                entity: config.entity,
                entityId: { in: ids },
                field: { in: config.fields },
                langCode: { in: options.targetLangs },
            },
            select: { entityId: true, field: true, langCode: true, value: true },
        });

        const translatedKeys = new Set(
            existingRows
                .filter((row) => isUsableTranslationValue(row.value))
                .map((row) => composeTranslationKey(row.entityId, row.field, row.langCode)),
        );

        for (const row of rows) {
            const entityId = String(row[config.idField]);
            for (const field of config.fields) {
                const sourceText = cleanText(row[field]);
                if (!sourceText) {
                    continue;
                }

                for (const langCode of options.targetLangs) {
                    total += 1;
                    const key = composeTranslationKey(entityId, field, langCode);
                    if (translatedKeys.has(key)) {
                        translated += 1;
                        continue;
                    }

                    missingCount += 1;
                    if (limitMissing === 0 || missing.length < limitMissing) {
                        missing.push({
                            key,
                            entity: config.entity,
                            entityId,
                            field,
                            langCode,
                            ...(includeSourceText ? { sourceText } : {}),
                        });
                    }
                }
            }
        }
    }

    return {
        entity: config.entity,
        total,
        translated,
        missingCount,
        missing,
    };
};

export const collectTranslationCoverage = async (
    configs: EntityConfig[],
    options: CollectTranslationCoverageOptions,
): Promise<TranslationCoverageReport> => {
    const entities: TranslationCoverageEntityReport[] = [];

    for (const config of configs) {
        entities.push(await collectEntityTranslationCoverage(config, options));
    }

    const overallTotal = entities.reduce((sum, item) => sum + item.total, 0);
    const overallTranslated = entities.reduce((sum, item) => sum + item.translated, 0);
    const overallMissingCount = entities.reduce((sum, item) => sum + item.missingCount, 0);

    return {
        entities,
        overallTotal,
        overallTranslated,
        overallMissingCount,
    };
};

export const printTranslationCoverageReport = (
    report: TranslationCoverageReport,
    options: {
        includeSourceText?: boolean;
        writeLine?: (line: string) => void;
        printMissingRows?: boolean;
    } = {},
) => {
    const writeLine = options.writeLine ?? console.log;
    const includeSourceText = Boolean(options.includeSourceText);
    const printMissingRows = options.printMissingRows ?? true;

    for (const entity of report.entities) {
        const pct = entity.total === 0 ? 100 : Math.round((entity.translated / entity.total) * 10000) / 100;
        writeLine(`- ${entity.entity}: ${entity.translated}/${entity.total} (${pct}%)`);
    }

    const overallPct =
        report.overallTotal === 0 ? 100 : Math.round((report.overallTranslated / report.overallTotal) * 10000) / 100;
    writeLine(`\nOverall: ${report.overallTranslated}/${report.overallTotal} (${overallPct}%)`);

    if (!printMissingRows) {
        return;
    }

    const missingRows = report.entities.flatMap((entity) => entity.missing);
    if (report.overallMissingCount === 0) {
        writeLine("\nNo missing translations.");
        return;
    }

    writeLine(`\nMissing translations (${report.overallMissingCount}; showing ${missingRows.length}):`);
    for (const row of missingRows) {
        if (includeSourceText) {
            writeLine(
                `${row.entity}\t${row.entityId}\t${row.field}\t${row.langCode}\t${row.sourceText ?? ""}`,
            );
        } else {
            writeLine(`${row.entity}\t${row.entityId}\t${row.field}\t${row.langCode}`);
        }
    }
};
