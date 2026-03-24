export type EntityConfig = {
    entity: string;
    model: string;
    idField: string;
    fields: string[];
    where?: Record<string, any>;
};

export type TranslationGapCategory = "excluded" | "requires-schema-change";

export type TranslationGap = {
    entity: string;
    category: TranslationGapCategory;
    reason: string;
};

export const TRANSLATABLE_FIELD_CANDIDATES = [
    "name",
    "title",
    "description",
    "text",
    "content",
    "redeemInstructions",
] as const;

export const ENTITY_CONFIGS: EntityConfig[] = [
    { entity: "Job", model: "job", idField: "id", fields: ["title", "description"] },
    { entity: "JobFamily", model: "jobFamily", idField: "id", fields: ["name", "description"] },
    { entity: "CompetenciesFamily", model: "competenciesFamily", idField: "id", fields: ["name", "description"] },
    { entity: "CompetenciesSubFamily", model: "competenciesSubFamily", idField: "id", fields: ["name", "description"] },
    { entity: "Competency", model: "competency", idField: "id", fields: ["name", "description"] },
    { entity: "JobKiviat", model: "jobKiviat", idField: "id", fields: ["level"] },
    { entity: "Module", model: "module", idField: "id", fields: ["name", "description"] },
    { entity: "QuestDefinition", model: "questDefinition", idField: "id", fields: ["title", "description"] },
    { entity: "QuestGroup", model: "questGroup", idField: "id", fields: ["title", "description"] },
    { entity: "Reward", model: "reward", idField: "id", fields: ["title", "description", "redeemInstructions"] },
    { entity: "Quiz", model: "quiz", idField: "id", fields: ["title", "description"] },
    { entity: "QuizQuestion", model: "quizQuestion", idField: "id", fields: ["text"] },
    { entity: "QuizResponse", model: "quizResponse", idField: "id", fields: ["text"] },
    {
        entity: "LearningResource",
        model: "learningResource",
        idField: "id",
        fields: ["title", "description", "content"],
        where: { source: { in: ["SYSTEM_DEFAULT", "AI_GENERATED"] } },
    },
];

export const TRANSLATION_GAPS: TranslationGap[] = [
    {
        entity: "Company",
        category: "excluded",
        reason: "Tenant-owned company profiles are not auto-translated by default. Add them explicitly if multilingual company content becomes a product requirement.",
    },
    {
        entity: "Address",
        category: "excluded",
        reason: "Postal address data is canonical reference data and should not be machine-translated.",
    },
    {
        entity: "Notification",
        category: "excluded",
        reason: "Notification copy should generally be written directly in the recipient language when the notification is created.",
    },
    {
        entity: "Role",
        category: "excluded",
        reason: "Current role labels act as system labels. Add them explicitly if they become localized UI copy.",
    },
    {
        entity: "KBDocument",
        category: "excluded",
        reason: "Knowledge-base document titles are internal grounding assets for LLM flows and are not currently localized user-facing copy.",
    },
    {
        entity: "KBChunk",
        category: "excluded",
        reason: "Knowledge-base chunks are internal grounding snippets used by AI pipelines and are not displayed directly as localized UI content.",
    },
    {
        entity: "PositioningQuestion",
        category: "excluded",
        reason: "The persisted positioning question bank is an internal generation cache; user-facing positioning quizzes are served from QuizQuestion records instead.",
    },
    {
        entity: "PositioningResponse",
        category: "excluded",
        reason: "The persisted positioning response bank is an internal generation cache; user-facing quiz answers are served from QuizResponse records instead.",
    },
    {
        entity: "Country",
        category: "excluded",
        reason: "Country labels are not currently served as localized end-user copy; the product relies on ISO country codes in existing flows.",
    },
    {
        entity: "Language",
        category: "excluded",
        reason: "Language labels are not currently surfaced as localized end-user copy; active product flows only validate and store language codes.",
    },
];
