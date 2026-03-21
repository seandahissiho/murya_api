// src/agents/jobCorpusAgent/types.ts

export type CompetencyKind = "SavoirFaire" | "SavoirEtre";
export type AcquisitionLevel = "Facile" | "Moyen" | "Difficile" | "Expert";

export interface CompetencyJson {
    kind: CompetencyKind;
    name: string;
    slug: string;          // snake_case: ex "definir_la_vision_produit"
    acquisitionLevel: AcquisitionLevel;
    family: string;        // OneWord, ex "Vision"
    subFamily: string;     // OneWord, ex "Strategie"
    description: string;   // <= 45 caractères
}

export interface CompetenciesSubFamilyJson {
    name: string;                  // OneWord, ex "Strategie"
    competencies: CompetencyJson[]; // 1..N compétences
}

export interface CompetenciesFamilyJson {
    name: string;                      // OneWord, ex "Vision"
    subFamilies: CompetenciesSubFamilyJson[]; // 1..2 sous-familles
}

export interface JobJson {
    jobTitle: string;
    jobDescription: string;
    slug: string;        // snake_case: "product_manager"
    families: CompetenciesFamilyJson[]; // exactement 5
}

export type QaCheckResult = {
    ok: boolean;
    feedbackForModel?: string;
};

export type GenerateJobCorpusInput = {
    jobTitle: string;
    jobDescription?: string;
    language?: "fr" | "en"; // pour ajuster les consignes, mais output FR
};

export type DatabaseCompetency = {
    kind: "HARD_SKILL" | "SOFT_SKILL";
    name: string;
    slug: string;
    acquisitionLevel: "EASY" | "MEDIUM" | "HARD" | "EXPERT";
}

export type DatabaseSubFamilyCompetency = {
    subFamilyName: string;
    subFamilySlug: string;
    subFamilyDescription: string;
    competencies: DatabaseCompetency[]
}

export type DatabaseFamilySubFamilyCompetency = {
    familyName: string;
    familySlug: string;
    familyDescription: string;
    subFamilies: DatabaseSubFamilyCompetency[]
}

export type DuplicateDecision = "IGNORE" | "REJECT" | "REPLACE";

export type DuplicateCheckResult = {
    shouldRetry: boolean;
    replacements: { from: string; to: string }[];
};

export const QA_SUCCESS_TOKEN = "OK_ALL_RULES_RESPECTED";
