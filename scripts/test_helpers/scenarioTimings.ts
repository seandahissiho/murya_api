import {mkdir, writeFile} from "node:fs/promises";
import path from "node:path";

type ScenarioStatus = "passed" | "failed";

export type ScenarioTimingRecord = {
    suite: string;
    scenario: string;
    status: ScenarioStatus;
    durationMs: number;
    startedAt: string;
    finishedAt: string;
};

export class ScenarioTimingTracker {
    private readonly reportPath: string;
    private readonly records: ScenarioTimingRecord[] = [];

    constructor(reportFileName: string) {
        this.reportPath = path.resolve(
            process.cwd(),
            "artifacts",
            "test-timings",
            reportFileName,
        );
    }

    get outputPath() {
        return this.reportPath;
    }

    async measure<T>(suite: string, scenario: string, fn: () => Promise<T>): Promise<T> {
        const startedAt = new Date();
        const startedMs = Date.now();

        try {
            const result = await fn();
            this.records.push({
                suite,
                scenario,
                status: "passed",
                durationMs: Date.now() - startedMs,
                startedAt: startedAt.toISOString(),
                finishedAt: new Date().toISOString(),
            });
            return result;
        } catch (error) {
            this.records.push({
                suite,
                scenario,
                status: "failed",
                durationMs: Date.now() - startedMs,
                startedAt: startedAt.toISOString(),
                finishedAt: new Date().toISOString(),
            });
            throw error;
        }
    }

    async flush() {
        await mkdir(path.dirname(this.reportPath), {recursive: true});
        await writeFile(this.reportPath, JSON.stringify(this.records, null, 2), "utf8");
    }
}
