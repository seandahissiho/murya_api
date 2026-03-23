import { Difficulty } from "./difficulty";

export type PositioningGenerationScope =
    | { kind: "JOB"; slug: string }
    | { kind: "JOB_FAMILY"; slug: string };

export interface PositioningScopeFamilyRef {
    id: string;
    slug: string;
    name: string;
}

export interface PositioningScopeJobRef {
    id: string;
    slug: string;
    title: string;
    description: string;
}

export interface PositioningScopeCompetency {
    slug: string;
    name: string;
    description: string;
    acquisitionLevel?: string | null;
    sourceJobSlugs: string[];
    sourceFamilySlugs: string[];
    importanceScore: {
        jobCount: number;
        familyCount: number;
        acquisitionWeight: number;
    };
}

export interface JobPositioningFamily {
    id: string;
    slug: string;
    name: string;
    competencies: PositioningScopeCompetency[];
}

interface LoadedPositioningScopeBase {
    kind: PositioningGenerationScope["kind"];
    slug: string;
    title: string;
    description: string;
}

export interface LoadedJobPositioningScope extends LoadedPositioningScopeBase {
    kind: "JOB";
    jobId: string;
    families: JobPositioningFamily[];
    competencies: PositioningScopeCompetency[];
}

export interface LoadedJobFamilyPositioningScope extends LoadedPositioningScopeBase {
    kind: "JOB_FAMILY";
    jobFamilyId: string;
    jobs: PositioningScopeJobRef[];
    competencies: PositioningScopeCompetency[];
}

export type LoadedPositioningScope =
    | LoadedJobPositioningScope
    | LoadedJobFamilyPositioningScope;

export interface QuestionCore {
    id: string;
    text: string;
    competencySlug: string;
    difficulty: Difficulty;
    timeLimitInSeconds: number;
}

export interface ResponseCore {
    text: string;
    isCorrect: boolean;
    metadata: unknown | null;
}

export interface QuestionWithResponses extends QuestionCore {
    points: number;
    mediaUrl: string | null;
    metadata: unknown | null;
    responses: ResponseCore[];
}

export interface CompetencyQuestionSet {
    competency: PositioningScopeCompetency;
    questions: QuestionWithResponses[];
}

export interface PositioningQuestionBank {
    scope: PositioningGenerationScope;
    title: string;
    slug: string;
    competencies: CompetencyQuestionSet[];
}

export interface BuiltQuizWithQuestions {
    index: number;
    title: string;
    description: string;
    questions: QuestionWithResponses[];
}

export interface PositioningQuizzesResult {
    scope: PositioningGenerationScope;
    title: string;
    slug: string;
    quizzes: BuiltQuizWithQuestions[];
}

export interface PositioningQuizImportResponseDto extends ResponseCore {
    index: number;
}

export interface PositioningQuizImportQuestionDto {
    index: number;
    id?: string;
    text: string;
    competencySlug: string;
    difficulty: Difficulty;
    timeLimitInSeconds: number;
    points: number;
    mediaUrl: string | null;
    metadata: unknown | null;
    responses: PositioningQuizImportResponseDto[];
}

export interface PositioningQuizImportDto {
    index: number;
    title: string;
    description: string;
    questions: PositioningQuizImportQuestionDto[];
}

export interface PositioningQuizImportPayloadDto {
    title: string;
    slug: string;
    quizzes: PositioningQuizImportDto[];
}
