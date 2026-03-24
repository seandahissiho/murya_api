export type TranslationOverride = {
    entity: string;
    field: string;
    langCode: string;
    sourceText: string;
    value: string;
    reason: string;
};

export const TRANSLATION_OVERRIDES: TranslationOverride[] = [
    {
        entity: "CompetenciesFamily",
        field: "name",
        langCode: "en",
        sourceText: "Conception",
        value: "Design",
        reason: "Short user-facing competency-family labels are too ambiguous for fully automatic translation.",
    },
    {
        entity: "CompetenciesFamily",
        field: "name",
        langCode: "en",
        sourceText: "Exploitation",
        value: "Operations",
        reason: "Short user-facing competency-family labels are too ambiguous for fully automatic translation.",
    },
    {
        entity: "CompetenciesFamily",
        field: "name",
        langCode: "en",
        sourceText: "Gestion",
        value: "Management",
        reason: "Short user-facing competency-family labels are too ambiguous for fully automatic translation.",
    },
];

const overrideKey = (input: {
    entity: string;
    field: string;
    langCode: string;
    sourceText: string;
}) =>
    `${input.entity}::${input.field}::${input.langCode}::${input.sourceText.trim()}`;

const OVERRIDES_BY_KEY = new Map(
    TRANSLATION_OVERRIDES.map((override) => [overrideKey(override), override]),
);

export const resolveTranslationOverride = (input: {
    entity: string;
    field: string;
    langCode: string;
    sourceText: string;
}) => OVERRIDES_BY_KEY.get(overrideKey(input)) ?? null;
