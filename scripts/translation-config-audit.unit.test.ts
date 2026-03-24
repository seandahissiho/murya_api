import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveModelsDir } from "./translation-config-audit-lib";

const makeTempProject = () => fs.mkdtempSync(path.join(os.tmpdir(), "murya-translation-audit-"));

test("resolveModelsDir finds prisma/models in the source layout", () => {
    const projectRoot = makeTempProject();
    const scriptsDir = path.join(projectRoot, "scripts");
    const modelsDir = path.join(projectRoot, "prisma", "models");

    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(modelsDir, { recursive: true });

    assert.equal(resolveModelsDir(scriptsDir, projectRoot), modelsDir);
});

test("resolveModelsDir finds prisma/models from compiled dist/scripts output", () => {
    const projectRoot = makeTempProject();
    const compiledScriptsDir = path.join(projectRoot, "dist", "scripts");
    const distRoot = path.join(projectRoot, "dist");
    const modelsDir = path.join(projectRoot, "prisma", "models");

    fs.mkdirSync(compiledScriptsDir, { recursive: true });
    fs.mkdirSync(modelsDir, { recursive: true });

    assert.equal(resolveModelsDir(compiledScriptsDir, distRoot), modelsDir);
});

test("resolveModelsDir throws a descriptive error when prisma/models is missing", () => {
    const projectRoot = makeTempProject();
    const compiledScriptsDir = path.join(projectRoot, "dist", "scripts");
    const distRoot = path.join(projectRoot, "dist");

    fs.mkdirSync(compiledScriptsDir, { recursive: true });

    assert.throws(
        () => resolveModelsDir(compiledScriptsDir, distRoot),
        /Unable to locate prisma\/models/,
    );
});
