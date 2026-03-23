export type Difficulty = "EASY" | "MEDIUM" | "DIFFICULT" | "EXPERT";

export const DIFFICULTY_ORDER: Difficulty[] = [
    "EASY",
    "MEDIUM",
    "DIFFICULT",
    "EXPERT",
];

export const DIFFICULTY_POINTS: Record<Difficulty, number> = {
    EASY: 100,
    MEDIUM: 110,
    DIFFICULT: 120,
    EXPERT: 130,
};

const ACQUISITION_LEVEL_TO_DIFFICULTY: Record<string, Difficulty> = {
    EASY: "EASY",
    FACILE: "EASY",
    MEDIUM: "MEDIUM",
    MOYEN: "MEDIUM",
    INTERMEDIAIRE: "MEDIUM",
    INTERMEDIATE: "MEDIUM",
    DIFFICULT: "DIFFICULT",
    DIFFICILE: "DIFFICULT",
    HARD: "DIFFICULT",
    EXPERT: "EXPERT",
};

const DIFFICULTY_WEIGHTS: Record<Difficulty, number> = {
    EASY: 1,
    MEDIUM: 2,
    DIFFICULT: 3,
    EXPERT: 4,
};

export function normalizeAcquisitionLevel(level?: string | null): string | null {
    if (!level) {
        return null;
    }

    return level
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-zA-Z]/g, "")
        .toUpperCase();
}

export function mapAcquisitionLevelToDifficulty(
    level?: string | null,
): Difficulty | null {
    const normalized = normalizeAcquisitionLevel(level);
    if (!normalized) {
        return null;
    }

    return ACQUISITION_LEVEL_TO_DIFFICULTY[normalized] ?? null;
}

export function getAcquisitionLevelWeight(level?: string | null): number {
    const difficulty = mapAcquisitionLevelToDifficulty(level);
    if (!difficulty) {
        return 0;
    }

    return DIFFICULTY_WEIGHTS[difficulty];
}

export function compareDifficulty(left: Difficulty, right: Difficulty): number {
    return DIFFICULTY_ORDER.indexOf(left) - DIFFICULTY_ORDER.indexOf(right);
}

export function difficultyDistance(left: Difficulty, right: Difficulty): number {
    return Math.abs(compareDifficulty(left, right));
}

export function resolveTargetDifficulty(level?: string | null): Difficulty {
    return mapAcquisitionLevelToDifficulty(level) ?? "MEDIUM";
}

export function compareByClosestDifficulty(
    left: Difficulty,
    right: Difficulty,
    target: Difficulty,
): number {
    const leftDistance = difficultyDistance(left, target);
    const rightDistance = difficultyDistance(right, target);
    if (leftDistance !== rightDistance) {
        return leftDistance - rightDistance;
    }

    return compareDifficulty(left, right);
}
