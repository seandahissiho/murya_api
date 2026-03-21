// src/agents/positioning/difficulty.ts
export type Difficulty = "EASY" | "MEDIUM" | "DIFFICULT" | "EXPERT";

// mapping points (Facile 100, Moyen 110, Difficile 120, Expert 130)
export const DIFFICULTY_POINTS: Record<Difficulty, number> = {
    EASY: 100,
    MEDIUM: 110,
    DIFFICULT: 120,
    EXPERT: 130,
};

// temps suggéré par niveau (tu peux ajuster)
export const DIFFICULTY_TIME_LIMIT: Record<Difficulty, number> = {
    EASY: 45,
    MEDIUM: 60,
    DIFFICULT: 75,
    EXPERT: 90,
};
