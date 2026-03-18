import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

const findWorkspaceRoot = () => {
    let current = __dirname;

    while (true) {
        if (fs.existsSync(path.join(current, "package.json"))) {
            return current;
        }

        const parent = path.dirname(current);
        if (parent === current) {
            return process.cwd();
        }
        current = parent;
    }
};

const loadEnvFile = (filePath: string) => {
    if (!fs.existsSync(filePath)) {
        return undefined;
    }

    const result = dotenv.config({path: filePath});
    if (result.error) {
        throw result.error;
    }

    return result.parsed ?? {};
};

const workspaceRoot = findWorkspaceRoot();
const defaultEnvPath = path.join(workspaceRoot, ".env");
const testEnvPath = path.join(workspaceRoot, ".env.test");
const isTestEnv = process.env.NODE_ENV === "test";
const initialDatabaseUrl = process.env.DATABASE_URL;
const initialDirectUrl = process.env.DIRECT_URL;

const testEnv = isTestEnv ? loadEnvFile(testEnvPath) : undefined;
loadEnvFile(defaultEnvPath);

if (isTestEnv) {
    const testDatabaseUrl =
        process.env.TEST_DATABASE_URL
        ?? testEnv?.DATABASE_URL
        ?? initialDatabaseUrl;

    if (!testDatabaseUrl) {
        throw new Error(
            "NODE_ENV=test requires a dedicated test database. Set TEST_DATABASE_URL or add DATABASE_URL to .env.test.",
        );
    }

    process.env.DATABASE_URL = testDatabaseUrl;

    const testDirectUrl =
        process.env.TEST_DIRECT_URL
        ?? testEnv?.DIRECT_URL
        ?? initialDirectUrl;

    if (testDirectUrl) {
        process.env.DIRECT_URL = testDirectUrl;
    }
}
