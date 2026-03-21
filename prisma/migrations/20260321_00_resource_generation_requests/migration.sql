CREATE TYPE "ResourceGenerationStatus" AS ENUM ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED');

CREATE TABLE "ResourceGenerationRequest" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "userJobId" UUID NOT NULL,
    "resourceId" UUID,
    "type" "LearningResourceType" NOT NULL,
    "topic" VARCHAR(255) NOT NULL,
    "level" VARCHAR(80) NOT NULL,
    "lang" VARCHAR(16) NOT NULL,
    "status" "ResourceGenerationStatus" NOT NULL DEFAULT 'QUEUED',
    "costDiamonds" INTEGER NOT NULL,
    "idempotencyKey" VARCHAR(80) NOT NULL,
    "refunded" BOOLEAN NOT NULL DEFAULT false,
    "errorCode" VARCHAR(120),
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "queuedAt" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(0),
    "completedAt" TIMESTAMP(0),
    "failedAt" TIMESTAMP(0),

    CONSTRAINT "ResourceGenerationRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ResourceGenerationRequest_resourceId_key"
    ON "ResourceGenerationRequest"("resourceId");

CREATE UNIQUE INDEX "ResourceGenerationRequest_userId_idempotencyKey_key"
    ON "ResourceGenerationRequest"("userId", "idempotencyKey");

CREATE INDEX "idx_resource_generation_request_user"
    ON "ResourceGenerationRequest"("userId", "createdAt");

CREATE INDEX "idx_resource_generation_request_user_job"
    ON "ResourceGenerationRequest"("userJobId", "createdAt");

CREATE INDEX "idx_resource_generation_request_status"
    ON "ResourceGenerationRequest"("status", "createdAt");

ALTER TABLE "ResourceGenerationRequest"
    ADD CONSTRAINT "ResourceGenerationRequest_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ResourceGenerationRequest"
    ADD CONSTRAINT "ResourceGenerationRequest_userJobId_fkey"
    FOREIGN KEY ("userJobId") REFERENCES "UserJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
