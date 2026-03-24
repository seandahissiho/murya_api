import assert from "node:assert/strict";
import test from "node:test";

type RestoreFn = () => void;

const competenciesService = require("../src/services/competencies.services") as typeof import("../src/services/competencies.services");
const db = require("../src/config/db") as typeof import("../src/config/db");
const translate = require("../src/i18n/translate") as typeof import("../src/i18n/translate");

const patch = (target: object, key: PropertyKey, value: unknown): RestoreFn => {
    const store = target as Record<PropertyKey, unknown>;
    const original = store[key];
    store[key] = value;
    return () => {
        store[key] = original;
    };
};

const restoreAll = (restores: RestoreFn[]) => {
    for (const restore of restores.reverse()) {
        restore();
    }
};

test("getCompetenciesFamiliesAndSubFamilies applies translations to families, sub-families, and competencies", async () => {
    const restores: RestoreFn[] = [];

    try {
        restores.push(
            patch(db.prisma.competenciesFamily, "findMany", async () => [
                {
                    id: "family-1",
                    name: "Famille FR",
                    slug: "family-fr",
                    description: "Description famille FR",
                    subFamilies: [
                        {
                            id: "sub-1",
                            name: "Sous-famille FR",
                            slug: "sub-fr",
                            description: "Description sous-famille FR",
                            competencies: [
                                {
                                    id: "comp-1",
                                    name: "Competence FR",
                                    slug: "competence-fr",
                                    description: "Description competence FR",
                                },
                            ],
                        },
                    ],
                },
            ]),
        );

        restores.push(
            patch(translate, "getTranslationsMap", async ({ entity }: { entity: string }) => {
                if (entity === "CompetenciesFamily") {
                    return new Map([
                        ["family-1::name", "Family EN"],
                        ["family-1::description", "Family description EN"],
                    ]);
                }

                if (entity === "CompetenciesSubFamily") {
                    return new Map([
                        ["sub-1::name", "Sub-family EN"],
                        ["sub-1::description", "Sub-family description EN"],
                    ]);
                }

                if (entity === "Competency") {
                    return new Map([
                        ["comp-1::name", "Competency EN"],
                        ["comp-1::description", "Competency description EN"],
                    ]);
                }

                return new Map();
            }),
        );

        const result = await competenciesService.getCompetenciesFamiliesAndSubFamilies("en");

        assert.deepEqual(result, [
            {
                id: "family-1",
                name: "Family EN",
                slug: "family-fr",
                description: "Family description EN",
                subFamilies: [
                    {
                        id: "sub-1",
                        name: "Sub-family EN",
                        slug: "sub-fr",
                        description: "Sub-family description EN",
                        competencies: [
                            {
                                id: "comp-1",
                                name: "Competency EN",
                                slug: "competence-fr",
                                description: "Competency description EN",
                            },
                        ],
                    },
                ],
            },
        ]);
    } finally {
        restoreAll(restores);
    }
});
