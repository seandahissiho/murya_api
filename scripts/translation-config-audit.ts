import {
    buildTranslationConfigAuditReport,
    hasBlockingTranslationConfigAuditIssues,
    printTranslationConfigAuditSummary,
} from "./translation-config-audit-lib";

const report = buildTranslationConfigAuditReport();
printTranslationConfigAuditSummary(report);

if (hasBlockingTranslationConfigAuditIssues(report)) {
    process.exit(1);
}
