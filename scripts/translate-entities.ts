import "dotenv/config";

import { Command } from "commander";
import { z } from "zod";
import { prisma } from "../src/config/db";
import { upsertTranslationsBulk } from "../src/i18n/upsert";
import { litellmClient } from "../src/mci/llm/litellm-adapter";
import { ENTITY_CONFIGS, EntityConfig } from "./i18n-translation-config";
import {
    buildTranslationConfigAuditReport,
    hasBlockingTranslationConfigAuditIssues,
    printTranslationConfigAuditSummary,
} from "./translation-config-audit-lib";
import {
    collectTranslationCoverage,
    printTranslationCoverageReport,
} from "./translation-coverage-lib";
import {
    planTranslationTasks,
    resolveDetectionLanguageAliases,
    type TranslationSelectionMode,
    type TranslationTask,
    validateBatchTranslations,
} from "./translate-entities-lib";

type TranslationBatchStats = {
    processed: number;
    prepared: number;
    persisted: number;
    coverageGapKeys: Set<string>;
};

type FrancModule = {
    franc: (value: string) => string;
};

const dynamicImport = new Function(
    "specifier",
    "return import(specifier)",
) as (specifier: string) => Promise<FrancModule>;

const loadFrancDetector = async () => {
    const { franc } = await dynamicImport("franc");
    return (value: string) => franc(value);
};

const program = new Command();
program
    .option("--langs <codes>", "Target languages, comma-separated", "en,fr")
    .option("--only <entities>", "Only these entities (comma-separated)")
    .option("--batch-size <n>", "DB batch size", "200")
    .option("--translate-batch <n>", "Translation batch size", "5")
    .option("--dry-run", "Show what would be translated without writing")
    .option("--force", "Translate and upsert the full selected scope")
    .option(
        "--repair-existing",
        "Re-translate existing rows when stored text is clearly not in the target language",
    )
    .option("--model <name>", "Translation model override")
    .parse(process.argv);

const options = program.opts();

const targetLangs = String(options.langs)
    .split(",")
    .map((value: string) => value.trim())
    .filter(Boolean);

if (targetLangs.length === 0) {
    console.error("No target languages provided.");
    process.exit(1);
}

const onlyEntities = options.only
    ? String(options.only)
          .split(",")
          .map((value: string) => value.trim())
          .filter(Boolean)
    : null;

const dbBatchSize = Math.max(1, Number.parseInt(options.batchSize, 10) || 200);
const translateBatchSize = Math.max(1, Number.parseInt(options.translateBatch, 10) || 20);
const dryRun = Boolean(options.dryRun);
const selectionMode: TranslationSelectionMode = options.force
    ? "force"
    : options.repairExisting
        ? "repair"
        : "missing";

const auditReport = buildTranslationConfigAuditReport();
printTranslationConfigAuditSummary(auditReport);
console.log("");

if (hasBlockingTranslationConfigAuditIssues(auditReport)) {
    console.error("Translation config audit failed. Refusing to translate until the coverage config is clean.");
    process.exit(1);
}

const modelName =
    (options.model as string | undefined) ||
    process.env.TRANSLATION_MODEL ||
    process.env.OPENAI_TRANSLATION_MODEL ||
    process.env.LITELLM_CHAT_MODEL ||
    process.env.OPENAI_MODEL ||
    "murya-chat";
const translationBatchAttempts = Math.max(
    1,
    Number.parseInt(process.env.TRANSLATION_BATCH_ATTEMPTS ?? "3", 10) || 3,
);

const chunk = <T,>(items: T[], size: number): T[][] => {
    const result: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
        result.push(items.slice(index, index + size));
    }
    return result;
};

const cacheKeyForTask = (task: TranslationTask) =>
    `${task.langCode}::${task.entity}::${task.field}::${task.text}`;

const translateCache = new Map<string, string>();
const translationResponseSchema = z.object({
    translations: z
        .array(
            z.object({
                id: z.string(),
                text: z.string(),
            }),
        )
        .default([]),
});

async function requestTranslationBatch(tasks: TranslationTask[], targetLang: string): Promise<Map<string, string>> {
    const inputPayload = tasks.map((task) => ({
        id: task.key,
        text: task.text,
        field: task.field,
        entity: task.entity,
    }));

    const systemPrompt =
        "You are a professional translator. Translate the text to the target language while preserving meaning, tone, punctuation, and formatting. " +
        "Keep proper nouns, acronyms, product names, slugs, and code identifiers unchanged. " +
        "If the text is already in the target language, return it unchanged.";

    const userPrompt = `Target language: ${targetLang}.

Return ONLY valid JSON with the shape {"translations": [{"id": string, "text": string}]}.
Include exactly one translation object for every input id.
Do not omit ids. Do not add ids.

Input items:
${JSON.stringify(inputPayload)}`;

    const response = await litellmClient.chatStructured(
        [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
        ],
        translationResponseSchema,
        {
            model: modelName,
            temperature: 0.2,
        },
    );

    return validateBatchTranslations(tasks, response.translations ?? []);
}

const formatBatchPreview = (tasks: TranslationTask[]) =>
    tasks.slice(0, 3).map((task) => task.key).join(", ");

async function translatePendingBatchWithFallback(
    tasks: TranslationTask[],
    targetLang: string,
): Promise<Map<string, string>> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= translationBatchAttempts; attempt += 1) {
        try {
            return await requestTranslationBatch(tasks, targetLang);
        } catch (error) {
            lastError = error;
            const message = error instanceof Error ? error.message : String(error);
            if (attempt < translationBatchAttempts) {
                console.warn(
                    `[translate-entities] invalid ${tasks.length}-item batch for ${targetLang} on attempt ${attempt}/${translationBatchAttempts}; retrying. Preview: ${formatBatchPreview(tasks)}. Error: ${message}`,
                );
            }
        }
    }

    if (tasks.length > 1) {
        const splitIndex = Math.ceil(tasks.length / 2);
        console.warn(
            `[translate-entities] splitting ${tasks.length}-item batch for ${targetLang} after ${translationBatchAttempts} failed attempt(s). Preview: ${formatBatchPreview(tasks)}`,
        );
        const left = await translatePendingBatchWithFallback(tasks.slice(0, splitIndex), targetLang);
        const right = await translatePendingBatchWithFallback(tasks.slice(splitIndex), targetLang);
        return new Map([...left, ...right]);
    }

    throw lastError instanceof Error
        ? lastError
        : new Error(`Translation batch failed for ${targetLang}.`);
}

async function translateBatch(tasks: TranslationTask[], targetLang: string): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const pending: TranslationTask[] = [];

    for (const task of tasks) {
        if (task.overrideValue !== undefined) {
            result.set(task.key, task.overrideValue);
            translateCache.set(cacheKeyForTask(task), task.overrideValue);
            continue;
        }

        const cached = translateCache.get(cacheKeyForTask(task));
        if (cached !== undefined) {
            result.set(task.key, cached);
        } else {
            pending.push(task);
        }
    }

    if (pending.length === 0) {
        return result;
    }

    const validatedTranslations = await translatePendingBatchWithFallback(pending, targetLang);
    for (const task of pending) {
        const translatedText = validatedTranslations.get(task.key);
        if (!translatedText) {
            throw new Error(`Missing validated translation for id "${task.key}".`);
        }
        result.set(task.key, translatedText);
        translateCache.set(cacheKeyForTask(task), translatedText);
    }

    return result;
}

async function processEntity(
    config: EntityConfig,
    detectLanguage?: (text: string) => string | null,
): Promise<TranslationBatchStats> {
    const model = (prisma as any)[config.model];
    if (!model || typeof model.findMany !== "function") {
        throw new Error(`Unknown Prisma model: ${config.model}`);
    }

    console.log(`\n==> ${config.entity}`);

    let cursor: string | undefined;
    const stats: TranslationBatchStats = {
        processed: 0,
        prepared: 0,
        persisted: 0,
        coverageGapKeys: new Set<string>(),
    };

    while (true) {
        const rows: any[] = await model.findMany({
            take: dbBatchSize,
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

        stats.processed += rows.length;
        cursor = rows[rows.length - 1][config.idField];

        const ids = rows.map((row) => row[config.idField]);
        const existingRows =
            selectionMode === "force"
                ? []
                : await prisma.translation.findMany({
                      where: {
                          entity: config.entity,
                          entityId: { in: ids },
                          field: { in: config.fields },
                          langCode: { in: targetLangs },
                      },
                      select: { entityId: true, field: true, langCode: true, value: true },
                  });

        const { tasks, stats: planningStats } = planTranslationTasks({
            config,
            rows,
            targetLangs,
            existingRows,
            mode: selectionMode,
            detectLanguage,
        });

        if (tasks.length === 0) {
            continue;
        }

        for (const task of tasks) {
            if (task.closesCoverageGap) {
                stats.coverageGapKeys.add(task.key);
            }
        }

        const tasksByLang = new Map<string, TranslationTask[]>();
        for (const task of tasks) {
            const bucket = tasksByLang.get(task.langCode) ?? [];
            bucket.push(task);
            tasksByLang.set(task.langCode, bucket);
        }

        const newRows: Array<{
            entity: string;
            entityId: string;
            field: string;
            langCode: string;
            value: string;
        }> = [];
        let requiresUpsert = selectionMode !== "missing";

        for (const [langCode, langTasks] of tasksByLang.entries()) {
            const batches = chunk(langTasks, translateBatchSize);
            for (const batch of batches) {
                const translations = await translateBatch(batch, langCode);
                for (const task of batch) {
                    const value = translations.get(task.key);
                    if (!value) {
                        throw new Error(`Missing translation payload for ${task.key}.`);
                    }

                    newRows.push({
                        entity: task.entity,
                        entityId: task.entityId,
                        field: task.field,
                        langCode: task.langCode,
                        value,
                    });

                    if (task.persistMode === "upsert") {
                        requiresUpsert = true;
                    }
                }
            }
        }

        stats.prepared += newRows.length;

        const coverageGapCount = planningStats.missingTasks + planningStats.blankExistingTasks;
        const repairCount = planningStats.repairTasks;
        const overrideCount = planningStats.overrideTasks;
        const batchSummary = [
            `${newRows.length} translations prepared`,
            `${coverageGapCount} coverage gap${coverageGapCount === 1 ? "" : "s"}`,
        ];
        if (overrideCount > 0) {
            batchSummary.push(`${overrideCount} override${overrideCount === 1 ? "" : "s"}`);
        }
        if (repairCount > 0) {
            batchSummary.push(`${repairCount} repair${repairCount === 1 ? "" : "s"}`);
        }
        if (dryRun) {
            console.log(`- batch: ${rows.length} rows, ${batchSummary.join(", ")} (dry-run)`);
            continue;
        }

        const writeGroups = chunk(newRows, 200);
        for (const group of writeGroups) {
            if (requiresUpsert) {
                await upsertTranslationsBulk(group);
                stats.persisted += group.length;
            } else {
                const result = await prisma.translation.createMany({
                    data: group,
                    skipDuplicates: true,
                });
                stats.persisted += result.count;
            }
        }

        console.log(
            `- batch: ${rows.length} rows, ${batchSummary.join(", ")}, ${stats.persisted} persisted so far`,
        );
    }

    if (dryRun) {
        console.log(
            `Completed ${config.entity}: ${stats.processed} rows scanned, ${stats.prepared} translations prepared (dry-run).`,
        );
    } else {
        console.log(
            `Completed ${config.entity}: ${stats.processed} rows scanned, ${stats.prepared} translations prepared, ${stats.persisted} persisted.`,
        );
    }

    return stats;
}

const printMissingSample = (missingCount: number, sample: string[]) => {
    console.error(
        `Missing translations remain (${missingCount}; showing ${sample.length}).`,
    );
    for (const item of sample) {
        console.error(item);
    }
};

async function main() {
    const selectedConfigs = ENTITY_CONFIGS.filter((config) =>
        onlyEntities ? onlyEntities.includes(config.entity) : true,
    );

    if (selectedConfigs.length === 0) {
        console.error("No matching entities to process.");
        process.exit(1);
    }

    let detectLanguage: ((text: string) => string | null) | undefined;
    if (selectionMode === "repair") {
        const unsupportedRepairLangs = targetLangs.filter(
            (langCode) => resolveDetectionLanguageAliases(langCode).length === 0,
        );
        if (unsupportedRepairLangs.length > 0) {
            console.warn(
                `Repair mode will skip language detection for unsupported target language codes: ${unsupportedRepairLangs.join(", ")}`,
            );
        }
        detectLanguage = await loadFrancDetector();
    }

    console.log(`Target languages: ${targetLangs.join(", ")}`);
    console.log(`Model: ${modelName}`);
    console.log(`DB batch size: ${dbBatchSize}`);
    console.log(`Translation batch size: ${translateBatchSize}`);
    console.log(`Dry run: ${dryRun ? "yes" : "no"}`);
    console.log(`Mode: ${selectionMode}`);

    const plannedCoverageGapKeys = new Set<string>();

    for (const config of selectedConfigs) {
        const result = await processEntity(config, detectLanguage);
        for (const key of result.coverageGapKeys) {
            plannedCoverageGapKeys.add(key);
        }
    }

    const coverageReport = await collectTranslationCoverage(selectedConfigs, {
        targetLangs,
        dbBatchSize,
        limitMissing: 100,
        includeSourceText: false,
    });

    if (dryRun) {
        console.log("\nCurrent coverage on selected scope:");
        printTranslationCoverageReport(coverageReport, {
            printMissingRows: false,
        });

        const remainingMissingSample = coverageReport.entities
            .flatMap((entity) => entity.missing)
            .filter((row) => !plannedCoverageGapKeys.has(row.key))
            .map((row) => `${row.entity}\t${row.entityId}\t${row.field}\t${row.langCode}`);
        const expectedRemainingMissingCount = Math.max(
            coverageReport.overallMissingCount - plannedCoverageGapKeys.size,
            0,
        );

        console.log(
            `\nDry-run expected remaining missing translations after planned writes: ${expectedRemainingMissingCount}`,
        );
        if (expectedRemainingMissingCount > 0) {
            printMissingSample(expectedRemainingMissingCount, remainingMissingSample);
            throw new Error("Dry-run verification failed: some translations would still be missing.");
        }

        console.log("Dry-run indicates complete coverage for missing translations on the selected scope.");
        return;
    }

    console.log("\nFinal coverage on selected scope:");
    printTranslationCoverageReport(coverageReport, {
        printMissingRows: coverageReport.overallMissingCount > 0,
    });

    if (coverageReport.overallMissingCount > 0) {
        throw new Error(
            `Translation verification failed: ${coverageReport.overallMissingCount} missing translation(s) remain on the selected scope.`,
        );
    }
}

main()
    .then(async () => {
        await prisma.$disconnect();
    })
    .catch(async (err) => {
        console.error(err);
        await prisma.$disconnect();
        process.exit(1);
    });
