import {
    buildTranslationConfigAuditReport,
    printTranslationConfigAuditSummary,
} from "./translation-config-audit-lib";

const report = buildTranslationConfigAuditReport();
printTranslationConfigAuditSummary(report);

const hasIssues =
    report.configErrors.length > 0 ||
    report.missingUuidBackedCandidates.length > 0 ||
    report.blockedBySchemaCandidates.length > 0;

if (hasIssues) {
    process.exit(1);
}
