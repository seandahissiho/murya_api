import assert from "node:assert/strict";
import test from "node:test";
import type { EntityConfig } from "./i18n-translation-config";
import {
    assessExistingTranslationForRepair,
    planTranslationTasks,
    validateBatchTranslations,
    type TranslationTask,
} from "./translate-entities-lib";

const moduleConfig: EntityConfig = {
    entity: "Module",
    model: "module",
    idField: "id",
    fields: ["name"],
};

const familyConfig: EntityConfig = {
    entity: "CompetenciesFamily",
    model: "competenciesFamily",
    idField: "id",
    fields: ["name"],
};

const createTask = (key: string): TranslationTask => ({
    key,
    entity: "Module",
    entityId: "module-1",
    field: "name",
    langCode: "en",
    text: "Texte source",
    persistMode: "create",
    reason: "missing",
    closesCoverageGap: true,
});

test("validateBatchTranslations accepts an exact one-to-one response", () => {
    const result = validateBatchTranslations(
        [createTask("module-1::name::en"), createTask("module-1::name::fr")],
        [
            { id: "module-1::name::en", text: "English text" },
            { id: "module-1::name::fr", text: "Texte francais" },
        ],
    );

    assert.equal(result.get("module-1::name::en"), "English text");
    assert.equal(result.get("module-1::name::fr"), "Texte francais");
});

test("validateBatchTranslations rejects missing ids", () => {
    assert.throws(
        () =>
            validateBatchTranslations([createTask("module-1::name::en"), createTask("module-1::name::fr")], [
                { id: "module-1::name::en", text: "English text" },
            ]),
        /omitted 1 id/,
    );
});

test("validateBatchTranslations rejects unknown ids", () => {
    assert.throws(
        () =>
            validateBatchTranslations([createTask("module-1::name::en")], [
                { id: "module-1::name::other", text: "Wrong id" },
            ]),
        /unknown id/,
    );
});

test("validateBatchTranslations rejects duplicate ids", () => {
    assert.throws(
        () =>
            validateBatchTranslations([createTask("module-1::name::en")], [
                { id: "module-1::name::en", text: "English text" },
                { id: "module-1::name::en", text: "English text again" },
            ]),
        /duplicate id/,
    );
});

test("validateBatchTranslations rejects empty translated text", () => {
    assert.throws(
        () =>
            validateBatchTranslations([createTask("module-1::name::en")], [
                { id: "module-1::name::en", text: "   " },
            ]),
        /empty text/,
    );
});

test("planTranslationTasks default mode only translates missing or blank rows", () => {
    const result = planTranslationTasks({
        config: moduleConfig,
        rows: [{ id: "module-1", name: "Tests" }],
        targetLangs: ["en", "fr"],
        existingRows: [
            { entityId: "module-1", field: "name", langCode: "en", value: "" },
            { entityId: "module-1", field: "name", langCode: "fr", value: "Tests" },
        ],
        mode: "missing",
    });

    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].reason, "blank-existing");
    assert.equal(result.tasks[0].persistMode, "upsert");
    assert.equal(result.stats.blankExistingTasks, 1);
    assert.equal(result.stats.missingTasks, 0);
});

test("planTranslationTasks attaches explicit override values to missing short labels", () => {
    const result = planTranslationTasks({
        config: familyConfig,
        rows: [{ id: "family-1", name: "Gestion" }],
        targetLangs: ["en"],
        existingRows: [],
        mode: "missing",
    });

    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].reason, "missing");
    assert.equal(result.tasks[0].overrideValue, "Management");
    assert.equal(result.tasks[0].persistMode, "create");
});

test("planTranslationTasks repair mode re-translates obvious wrong-language rows", () => {
    const result = planTranslationTasks({
        config: moduleConfig,
        rows: [{ id: "module-1", name: "Texte source" }],
        targetLangs: ["en"],
        existingRows: [
            {
                entityId: "module-1",
                field: "name",
                langCode: "en",
                value: "Bonjour ceci est clairement un texte francais assez long",
            },
        ],
        mode: "repair",
        detectLanguage: () => "fra",
    });

    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].reason, "repair-language-mismatch");
    assert.equal(result.tasks[0].persistMode, "upsert");
    assert.equal(result.tasks[0].detectedLangCode, "fra");
    assert.equal(result.tasks[0].closesCoverageGap, false);
    assert.equal(result.stats.repairTasks, 1);
});

test("planTranslationTasks repair mode prefers explicit overrides for short labels", () => {
    const result = planTranslationTasks({
        config: familyConfig,
        rows: [{ id: "family-1", name: "Conception" }],
        targetLangs: ["en"],
        existingRows: [
            {
                entityId: "family-1",
                field: "name",
                langCode: "en",
                value: "Conception",
            },
        ],
        mode: "repair",
    });

    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].reason, "repair-override");
    assert.equal(result.tasks[0].overrideValue, "Design");
    assert.equal(result.tasks[0].persistMode, "upsert");
    assert.equal(result.stats.overrideTasks, 1);
});

test("assessExistingTranslationForRepair skips short texts without calling detection", () => {
    let called = 0;

    const result = assessExistingTranslationForRepair("API SQL UX", "en", () => {
        called += 1;
        return "eng";
    });

    assert.deepEqual(result, { action: "skip", reason: "too-short" });
    assert.equal(called, 0);
});

test("planTranslationTasks force mode selects the full scope", () => {
    const result = planTranslationTasks({
        config: moduleConfig,
        rows: [{ id: "module-1", name: "Tests" }],
        targetLangs: ["en", "fr"],
        existingRows: [
            { entityId: "module-1", field: "name", langCode: "en", value: "Tests" },
            { entityId: "module-1", field: "name", langCode: "fr", value: "Tests" },
        ],
        mode: "force",
    });

    assert.equal(result.tasks.length, 2);
    assert.equal(result.tasks.every((task) => task.reason === "force"), true);
    assert.equal(result.tasks.every((task) => task.persistMode === "upsert"), true);
    assert.equal(result.stats.forceTasks, 2);
});
