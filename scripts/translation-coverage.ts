import "dotenv/config";

import { Command } from "commander";
import { prisma } from "../src/config/db";
import { ENTITY_CONFIGS } from "./i18n-translation-config";
import {
    buildTranslationConfigAuditReport,
    printTranslationConfigAuditSummary,
} from "./translation-config-audit-lib";
import {
    collectTranslationCoverage,
    printTranslationCoverageReport,
} from "./translation-coverage-lib";

const program = new Command();
program
    .option("--langs <codes>", "Target languages, comma-separated", "en,fr")
    .option("--only <entities>", "Only these entities (comma-separated)")
    .option("--batch-size <n>", "DB batch size", "200")
    .option("--limit-missing <n>", "Limit number of missing rows printed", "200")
    .option("--no-source-text", "Do not include source text in missing rows output")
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
const limitMissing = Math.max(0, Number.parseInt(options.limitMissing, 10) || 0);
const includeSourceText = Boolean(options.sourceText);

const auditReport = buildTranslationConfigAuditReport();
printTranslationConfigAuditSummary(auditReport);
console.log("");

async function main() {
    const selectedConfigs = ENTITY_CONFIGS.filter((config) =>
        onlyEntities ? onlyEntities.includes(config.entity) : true,
    );

    if (selectedConfigs.length === 0) {
        console.error("No matching entities to process.");
        process.exit(1);
    }

    console.log(`Target languages: ${targetLangs.join(", ")}`);
    console.log(`DB batch size: ${dbBatchSize}`);
    console.log(`Missing rows limit: ${limitMissing === 0 ? "unlimited" : limitMissing}`);
    console.log(`Include source text: ${includeSourceText ? "yes" : "no"}`);

    const report = await collectTranslationCoverage(selectedConfigs, {
        targetLangs,
        dbBatchSize,
        limitMissing,
        includeSourceText,
    });

    printTranslationCoverageReport(report, {
        includeSourceText,
        printMissingRows: true,
    });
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
