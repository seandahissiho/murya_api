import {execFileSync} from "node:child_process";
import path from "node:path";

process.env.NODE_ENV ??= "test";
require("../src/config/env");

const workspaceRoot = path.resolve(__dirname, "..");
const testDatabaseUrl = process.env.DATABASE_URL;
const testDirectUrl = process.env.DIRECT_URL || undefined;

if (!testDatabaseUrl) {
    throw new Error("Missing DATABASE_URL for test database preparation.");
}

const asExecutable = (name: string) => (process.platform === "win32" ? `${name}.cmd` : name);

const run = (
    command: string,
    args: string[],
    options: {captureOutput?: boolean; env?: NodeJS.ProcessEnv} = {},
) => {
    try {
        return execFileSync(asExecutable(command), args, {
            cwd: workspaceRoot,
            encoding: options.captureOutput ? "utf8" : undefined,
            stdio: options.captureOutput ? ["ignore", "pipe", "pipe"] : "inherit",
            env: options.env ?? process.env,
        });
    } catch (error: any) {
        if (error?.code === "ENOENT") {
            throw new Error(`Required executable not found: ${command}`);
        }
        throw error;
    }
};

const quoteSqlLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;
const quoteSqlIdentifier = (value: string) => `"${value.replace(/"/g, "\"\"")}"`;

const baseUrl = new URL(testDirectUrl ?? testDatabaseUrl);
const databaseName = decodeURIComponent(baseUrl.pathname.replace(/^\//, ""));

if (!databaseName) {
    throw new Error("Unable to determine the test database name from DATABASE_URL.");
}

const adminUrl = new URL(baseUrl.toString());
adminUrl.pathname = "/postgres";
adminUrl.searchParams.delete("schema");

const databaseExistsQuery =
    `SELECT 1 FROM pg_database WHERE datname = ${quoteSqlLiteral(databaseName)};`;

const databaseExists = String(
    run("psql", [adminUrl.toString(), "-Atqc", databaseExistsQuery], {captureOutput: true}),
).trim() === "1";

if (!databaseExists) {
    console.log(`[test-db] creating database ${databaseName}`);
    run("psql", [
        adminUrl.toString(),
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        `CREATE DATABASE ${quoteSqlIdentifier(databaseName)}`,
    ]);
} else {
    console.log(`[test-db] database ${databaseName} already exists`);
}

console.log("[test-db] applying Prisma migrations");
run("npx", ["prisma", "migrate", "deploy"], {
    env: {
        ...process.env,
        DATABASE_URL: testDatabaseUrl,
        ...(testDirectUrl ? {DIRECT_URL: testDirectUrl} : {}),
    },
});
