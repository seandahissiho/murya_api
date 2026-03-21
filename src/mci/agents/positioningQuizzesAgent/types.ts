// src/agents/positioning/types.ts
import { Difficulty } from "./difficulty";

export interface BackendCompetency {
    slug: string;           // snake_case
    name: string;
    description: string;
    acquisitionLevel?: string | null;
}

export interface JobWithCompetencies {
    jobTitle: string;
    slug: string;
    jobDescription: string;
    competencies: BackendCompetency[];
}

// Étape 1 : question sans réponses (générée par LLM)
export interface QuestionCore {
    id: string;             // q_0001, q_0002, ...
    text: string;           // la question
    competencySlug: string; // snake_case
    difficulty: Difficulty; // EASY|MEDIUM|DIFFICULT|EXPERT
    timeLimitInSeconds: number;
}

// Étape 2 : réponses
export interface ResponseCore {
    text: string;
    isCorrect: boolean;
    metadata: any | null;
}

// Étape 3 : question complète pour la QuestionBank
export interface QuestionWithResponses {
    id: string;
    text: string;
    timeLimitInSeconds: number;
    points: number;
    mediaUrl: string | null;
    metadata: any | null;
    competencySlug: string;
    competencyLevel?: string | null;
    difficulty: Difficulty;
    responses: ResponseCore[];
}

// Étape 3 : QuestionBank finale
export interface QuestionBankJson {
    jobTitle: string;
    slug: string;
    questions: QuestionWithResponses[];
}

// Étape 4 : quiz de positionnement final
export interface BuiltQuizWithQuestions {
    index: number;              // 1..5
    title: string;
    description: string;
    questions: QuestionWithResponses[];
}

export interface PositioningQuizzesResult {
    jobTitle: string;
    slug: string;
    quizzes: BuiltQuizWithQuestions[];
}
