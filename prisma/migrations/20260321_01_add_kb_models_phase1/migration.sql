CREATE TYPE "KBSourceType" AS ENUM (
    'ARTICLE',
    'VIDEO',
    'PODCAST',
    'PDF',
    'COURSE',
    'MURYA_GENERATED',
    'OTHER'
);

CREATE TYPE "KBTagType" AS ENUM (
    'JOB',
    'COMPETENCY',
    'COMPETENCY_FAMILY',
    'COMPETENCY_SUBFAMILY',
    'TOPIC',
    'LEVEL',
    'FORMAT'
);

CREATE TYPE "PositioningDifficulty" AS ENUM (
    'EASY',
    'MEDIUM',
    'DIFFICULT',
    'EXPERT'
);

CREATE TABLE "KBDocument" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "createdAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "title" TEXT NOT NULL,
    "sourceType" "KBSourceType" NOT NULL,
    "sourceUrl" TEXT,
    "language" TEXT DEFAULT 'fr',
    "rawText" TEXT NOT NULL,
    "formattedText" TEXT,
    CONSTRAINT "KBDocument_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "KBChunk" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "createdAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "documentId" UUID NOT NULL,
    "indexInDoc" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "embedding" JSONB,
    CONSTRAINT "KBChunk_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "KBDocumentTag" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "createdAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "documentId" UUID NOT NULL,
    "tagType" "KBTagType" NOT NULL,
    "tagValue" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION,
    CONSTRAINT "KBDocumentTag_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "KBChunkTag" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "createdAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "chunkId" UUID NOT NULL,
    "tagType" "KBTagType" NOT NULL,
    "tagValue" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION,
    CONSTRAINT "KBChunkTag_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PositioningQuestion" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "jobSlug" TEXT NOT NULL,
    "jobTitle" TEXT NOT NULL,
    "competencySlug" TEXT NOT NULL,
    "difficulty" "PositioningDifficulty" NOT NULL,
    "text" TEXT NOT NULL,
    "timeLimitInSeconds" INTEGER NOT NULL,
    "points" INTEGER NOT NULL,
    "mediaUrl" TEXT,
    "metadata" JSONB,
    CONSTRAINT "PositioningQuestion_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PositioningResponse" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "questionId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "isCorrect" BOOLEAN NOT NULL,
    "metadata" JSONB,
    CONSTRAINT "PositioningResponse_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "KBChunk_documentId_indexInDoc_key" ON "KBChunk"("documentId", "indexInDoc");
CREATE INDEX "KBChunk_documentId_idx" ON "KBChunk"("documentId");
CREATE INDEX "KBDocumentTag_tagType_tagValue_idx" ON "KBDocumentTag"("tagType", "tagValue");
CREATE INDEX "KBDocumentTag_documentId_tagType_idx" ON "KBDocumentTag"("documentId", "tagType");
CREATE UNIQUE INDEX "KBDocumentTag_documentId_tagType_tagValue_key" ON "KBDocumentTag"("documentId", "tagType", "tagValue");
CREATE INDEX "KBChunkTag_tagType_tagValue_idx" ON "KBChunkTag"("tagType", "tagValue");
CREATE INDEX "KBChunkTag_chunkId_tagType_idx" ON "KBChunkTag"("chunkId", "tagType");
CREATE UNIQUE INDEX "KBChunkTag_chunkId_tagType_tagValue_key" ON "KBChunkTag"("chunkId", "tagType", "tagValue");
CREATE INDEX "PositioningQuestion_jobSlug_idx" ON "PositioningQuestion"("jobSlug");
CREATE INDEX "PositioningQuestion_competencySlug_idx" ON "PositioningQuestion"("competencySlug");
CREATE INDEX "PositioningResponse_questionId_idx" ON "PositioningResponse"("questionId");

ALTER TABLE "KBChunk"
    ADD CONSTRAINT "KBChunk_documentId_fkey"
    FOREIGN KEY ("documentId") REFERENCES "KBDocument"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "KBDocumentTag"
    ADD CONSTRAINT "KBDocumentTag_documentId_fkey"
    FOREIGN KEY ("documentId") REFERENCES "KBDocument"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "KBChunkTag"
    ADD CONSTRAINT "KBChunkTag_chunkId_fkey"
    FOREIGN KEY ("chunkId") REFERENCES "KBChunk"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PositioningResponse"
    ADD CONSTRAINT "PositioningResponse_questionId_fkey"
    FOREIGN KEY ("questionId") REFERENCES "PositioningQuestion"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
