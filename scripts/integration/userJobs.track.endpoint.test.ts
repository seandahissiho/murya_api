import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {after, before, test} from "node:test";
import {JobProgressionLevel} from "@prisma/client";
import {upsertTranslationsBulk} from "../../src/i18n/upsert";
import {MURYA_ERROR} from "../../src/constants/errorCodes";
import {
    createRealIntegrationContext,
    jsonHeaders,
    registerAndSignin,
    type AuthSession,
    type RealIntegrationContext,
} from "../test_helpers/realIntegrationContext";
import {ScenarioTimingTracker} from "../test_helpers/scenarioTimings";

process.env.NODE_ENV ??= "test";
process.env.RUN_HTTP = "false";
process.env.RUN_WORKERS = "false";
process.env.REDIS_URL = "";

const SUITE = "userJobs.track.endpoint";
const LEVELS = [
    JobProgressionLevel.BEGINNER,
    JobProgressionLevel.JUNIOR,
    JobProgressionLevel.MIDLEVEL,
    JobProgressionLevel.SENIOR,
] as const;

let context: RealIntegrationContext;
let tracker: ScenarioTimingTracker;
let emptySession: AuthSession;
let jobSession: AuthSession;
let familySession: AuthSession;
let otherSession: AuthSession;

before(async () => {
    context = await createRealIntegrationContext({
        createCatalog: true,
        createPositioningQuests: true,
    });
    tracker = new ScenarioTimingTracker("userJobs.track.endpoint.timings.json");

    emptySession = await registerAndSignin(context, "track-empty");
    jobSession = await registerAndSignin(context, "track-job");
    familySession = await registerAndSignin(context, "track-family");
    otherSession = await registerAndSignin(context, "track-other");
});

after(async () => {
    await tracker.flush();
    await context.close();
});

const runScenario = async (t: {test: (name: string, fn: () => Promise<void>) => Promise<void>}, scenario: string, fn: () => Promise<void>) => {
    await t.test(scenario, async () => {
        await tracker.measure(SUITE, scenario, fn);
    });
};

const toJobDefaultsTechnical = (payload: any) =>
    payload.kiviats.jobDefaults.map((row: any) => ({
        competenciesFamilyId: row.competenciesFamilyId,
        level: row.level,
        radarScore0to5: row.radarScore0to5,
    }));

const toUserJobTechnical = (payload: any) =>
    payload.kiviats.userJob
        .map((row: any) => ({
            competenciesFamilyId: row.competenciesFamilyId,
            level: row.level,
            radarScore0to5: row.radarScore0to5,
        }))
        .sort((left: any, right: any) =>
            `${left.competenciesFamilyId}:${left.level}`.localeCompare(`${right.competenciesFamilyId}:${right.level}`)
        );

const toKiviatTechnical = (rows: any[]) =>
    rows
        .map((row: any) => ({
            id: row.id,
            competenciesFamilyId: row.competenciesFamilyId,
            level: row.level,
            radarScore0to5: row.radarScore0to5,
        }))
        .sort((left: any, right: any) =>
            `${left.competenciesFamilyId}:${left.level}:${left.id}`.localeCompare(
                `${right.competenciesFamilyId}:${right.level}:${right.id}`,
            )
        );

test("User job track endpoints enforce ownership and track transitions", async (t) => {
    assert.ok(context.catalog, "Catalog fixtures are required for userJobs track tests");
    const catalog = context.catalog;

    let jobUserJobId = "";
    let familyUserJobId = "";

    await runScenario(t, "GET /api/userJobs/current requires authentication", async () => {
        const response = await context.harness.requestJson("/api/userJobs/current");

        assert.equal(response.status, 401);
        assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_REQUIRED});
    });

    await runScenario(t, "GET /api/userJobs/current returns null when no current track exists", async () => {
        const response = await context.harness.requestJson("/api/userJobs/current", {
            headers: {
                Authorization: `Bearer ${emptySession.accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {data: null});
    });

    await runScenario(t, "POST /api/userJobs/current/:jobId returns 404 for unknown jobs", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/current/${randomUUID()}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${jobSession.accessToken}`,
            },
        });

        assert.equal(response.status, 404);
        assert.deepEqual(response.body, {code: MURYA_ERROR.NOT_FOUND});
    });

    await runScenario(t, "POST /api/userJobs/current/:jobId creates a current JOB track", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/current/${catalog.primaryJob.id}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${jobSession.accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        assert.equal(response.body?.data?.scope, "JOB");
        assert.equal(response.body?.data?.job?.id, catalog.primaryJob.id);
        assert.equal(response.body?.data?.status, "CURRENT");

        const persisted = await context.prisma.userJob.findUnique({
            where: {
                userId_jobId: {
                    userId: jobSession.userId,
                    jobId: catalog.primaryJob.id,
                },
            },
            select: {status: true},
        });
        assert.equal(persisted?.status, "CURRENT");
    });

    await runScenario(t, "GET /api/userJobs/current returns the current JOB track", async () => {
        const response = await context.harness.requestJson("/api/userJobs/current", {
            headers: {
                Authorization: `Bearer ${jobSession.accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        jobUserJobId = response.body?.data?.id;
        assert.ok(jobUserJobId);
        assert.equal(response.body?.data?.job?.id, catalog.primaryJob.id);
        assert.equal(response.body?.data?.scope, "JOB");
    });

    await runScenario(t, "GET /api/userJobs/:userJobId/previewCompetencyProfile keeps technical fields stable across EN and FR", async () => {
        assert.equal(process.env.REDIS_URL, "");
        assert.ok(jobUserJobId);

        const namespace = context.fixtures.namespace;
        const extraFamilies = await Promise.all([
            context.prisma.competenciesFamily.create({
                data: {
                    name: `${namespace} Preview competency family 2`,
                    slug: `${namespace}-preview-competency-family-2`,
                    description: `${namespace} Preview competency family 2`,
                },
                select: {id: true, name: true, slug: true},
            }),
            context.prisma.competenciesFamily.create({
                data: {
                    name: `${namespace} Preview competency family 3`,
                    slug: `${namespace}-preview-competency-family-3`,
                    description: `${namespace} Preview competency family 3`,
                },
                select: {id: true, name: true, slug: true},
            }),
        ]);

        await context.prisma.job.update({
            where: {id: catalog.primaryJob.id},
            data: {
                competenciesFamilies: {
                    connect: extraFamilies.map((family) => ({id: family.id})),
                },
            },
        });

        const allFamilies = [catalog.competencyFamily, ...extraFamilies];

        await context.prisma.jobKiviat.createMany({
            data: extraFamilies.flatMap((family, familyIndex) =>
                LEVELS.map((level, levelIndex) => ({
                    jobId: catalog.primaryJob.id,
                    competenciesFamilyId: family.id,
                    level,
                    rawScore0to10: 4 + familyIndex + levelIndex,
                    radarScore0to5: 1.5 + familyIndex + levelIndex,
                    continuous0to10: 4 + familyIndex + levelIndex,
                    masteryAvg0to1: 0.3 + familyIndex * 0.1 + levelIndex * 0.05,
                })),
            ),
            skipDuplicates: true,
        });

        await context.prisma.userJobKiviat.createMany({
            data: [
                {
                    userJobId: jobUserJobId,
                    competenciesFamilyId: allFamilies[0].id,
                    level: JobProgressionLevel.MIDLEVEL,
                    rawScore0to10: 5,
                    radarScore0to5: 3.4,
                    continuous0to10: 5,
                    masteryAvg0to1: 0.45,
                },
                {
                    userJobId: jobUserJobId,
                    competenciesFamilyId: allFamilies[1].id,
                    level: JobProgressionLevel.JUNIOR,
                    rawScore0to10: 6,
                    radarScore0to5: 2.2,
                    continuous0to10: 6,
                    masteryAvg0to1: 0.55,
                },
                {
                    userJobId: jobUserJobId,
                    competenciesFamilyId: allFamilies[2].id,
                    level: JobProgressionLevel.SENIOR,
                    rawScore0to10: 7,
                    radarScore0to5: 4.8,
                    continuous0to10: 7,
                    masteryAvg0to1: 0.65,
                },
            ],
            skipDuplicates: true,
        });

        const jobKiviats = await context.prisma.jobKiviat.findMany({
            where: {jobId: catalog.primaryJob.id},
            select: {id: true},
        });

        await upsertTranslationsBulk([
            {
                entity: "Job",
                entityId: catalog.primaryJob.id,
                field: "title",
                langCode: "fr",
                value: `${namespace} Poste principal`,
            },
            {
                entity: "Job",
                entityId: catalog.primaryJob.id,
                field: "description",
                langCode: "fr",
                value: `${namespace} Description FR`,
            },
            ...allFamilies.flatMap((family, index) => [
                {
                    entity: "CompetenciesFamily",
                    entityId: family.id,
                    field: "name",
                    langCode: "fr",
                    value: `${namespace} Famille ${index + 1}`,
                },
            ]),
            // Seed translated level labels to prove previewCompetencyProfile ignores them.
            ...jobKiviats.map((row, index) => ({
                entity: "JobKiviat",
                entityId: row.id,
                field: "level",
                langCode: "fr",
                value: `FR_LEVEL_${index + 1}`,
            })),
        ]);

        const path = `/api/userJobs/${jobUserJobId}/previewCompetencyProfile?timezone=UTC&from=2026-03-17T00:00:00.000Z&to=2026-03-18T00:00:00.000Z`;
        const requestHeaders = {
            Authorization: `Bearer ${jobSession.accessToken}`,
            "Cache-Control": "no-cache",
            Pragma: "no-cache",
        };

        const englishResponse = await context.harness.requestJson(path, {
            headers: {
                ...requestHeaders,
                "Accept-Language": "en",
            },
        });
        const frenchResponse = await context.harness.requestJson(path, {
            headers: {
                ...requestHeaders,
                "Accept-Language": "fr",
            },
        });

        assert.equal(englishResponse.status, 200);
        assert.equal(frenchResponse.status, 200);

        const english = englishResponse.body?.data;
        const french = frenchResponse.body?.data;

        assert.notEqual(english?.job?.title, french?.job?.title);
        assert.notEqual(english?.job?.description, french?.job?.description);
        assert.ok(
            english?.kiviats?.families?.some(
                (family: any, index: number) => family.name !== french?.kiviats?.families?.[index]?.name,
            ),
        );

        assert.deepEqual(
            english.kiviats.families.map((family: any) => family.id),
            french.kiviats.families.map((family: any) => family.id),
        );
        assert.deepEqual(toJobDefaultsTechnical(english), toJobDefaultsTechnical(french));
        assert.deepEqual(toUserJobTechnical(english), toUserJobTechnical(french));

        const currentEnglishResponse = await context.harness.requestJson("/api/userJobs/current", {
            headers: {
                Authorization: `Bearer ${jobSession.accessToken}`,
                "Accept-Language": "en",
            },
        });
        const currentFrenchResponse = await context.harness.requestJson("/api/userJobs/current", {
            headers: {
                Authorization: `Bearer ${jobSession.accessToken}`,
                "Accept-Language": "fr",
            },
        });

        assert.equal(currentEnglishResponse.status, 200);
        assert.equal(currentFrenchResponse.status, 200);
        assert.deepEqual(
            toKiviatTechnical(currentEnglishResponse.body?.data?.job?.kiviats ?? []),
            toKiviatTechnical(currentFrenchResponse.body?.data?.job?.kiviats ?? []),
        );
        assert.ok((currentFrenchResponse.body?.data?.job?.kiviats ?? []).every((row: any) => LEVELS.includes(row.level)));

        const jobDetailsEnglishResponse = await context.harness.requestJson(`/api/jobs/${catalog.primaryJob.id}`, {
            headers: {
                "Accept-Language": "en",
            },
        });
        const jobDetailsFrenchResponse = await context.harness.requestJson(`/api/jobs/${catalog.primaryJob.id}`, {
            headers: {
                "Accept-Language": "fr",
            },
        });

        assert.equal(jobDetailsEnglishResponse.status, 200);
        assert.equal(jobDetailsFrenchResponse.status, 200);
        assert.deepEqual(
            toKiviatTechnical(jobDetailsEnglishResponse.body?.data?.kiviats ?? []),
            toKiviatTechnical(jobDetailsFrenchResponse.body?.data?.kiviats ?? []),
        );
        assert.ok((jobDetailsFrenchResponse.body?.data?.kiviats ?? []).every((row: any) => LEVELS.includes(row.level)));

        for (const payload of [english, french]) {
            const familyIds = payload.kiviats.families.map((family: any) => family.id);

            assert.equal(payload.kiviats.jobDefaults.length, familyIds.length * LEVELS.length);
            assert.ok(payload.kiviats.jobDefaults.every((row: any) =>
                typeof row.competenciesFamilyId === "string" && row.competenciesFamilyId.trim().length > 0,
            ));
            assert.ok(payload.kiviats.userJob.every((row: any) =>
                typeof row.competenciesFamilyId === "string" && row.competenciesFamilyId.trim().length > 0,
            ));
            assert.ok(payload.kiviats.jobDefaults.every((row: any) => LEVELS.includes(row.level)));
            assert.ok(payload.kiviats.userJob.every((row: any) => LEVELS.includes(row.level)));

            for (const level of LEVELS) {
                const rows = payload.kiviats.jobDefaults.filter((row: any) => row.level === level);
                assert.equal(rows.length, familyIds.length);
                assert.deepEqual(
                    rows.map((row: any) => row.competenciesFamilyId),
                    familyIds,
                );
            }
        }
    });

    await runScenario(t, "POST /api/userJobs/current/family/:jobFamilyId returns 404 for unknown families", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/current/family/${randomUUID()}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${familySession.accessToken}`,
            },
        });

        assert.equal(response.status, 404);
        assert.deepEqual(response.body, {code: MURYA_ERROR.NOT_FOUND});
    });

    await runScenario(t, "POST /api/userJobs/current/family/:jobFamilyId creates a current JOB_FAMILY track", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/current/family/${catalog.jobFamily.id}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${familySession.accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        assert.equal(response.body?.data?.scope, "JOB_FAMILY");
        assert.equal(response.body?.data?.jobFamily?.id, catalog.jobFamily.id);
        familyUserJobId = response.body?.data?.id;

        const selectedJobs = response.body?.data?.selectedJobs ?? [];
        assert.equal(selectedJobs.length, 2);
        assert.ok(selectedJobs.every((selection: any) => selection.isSelected === true));
    });

    await runScenario(t, "Switching from JOB to JOB_FAMILY keeps a single CURRENT track", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/current/family/${catalog.jobFamily.id}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${jobSession.accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        assert.equal(response.body?.data?.scope, "JOB_FAMILY");

        const statuses = await context.prisma.userJob.findMany({
            where: {userId: jobSession.userId},
            select: {scope: true, status: true, jobId: true, jobFamilyId: true},
        });

        assert.equal(statuses.filter((item) => item.status === "CURRENT").length, 1);
        const previousJobTrack = statuses.find((item) => item.jobId === catalog.primaryJob.id);
        assert.equal(previousJobTrack?.status, "PAST");
    });

    await runScenario(t, "PUT /api/userJobs/:userJobId/selected-jobs rejects empty selections", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/${familyUserJobId}/selected-jobs`, {
            method: "PUT",
            headers: jsonHeaders(familySession.accessToken),
            body: JSON.stringify({
                selectedJobIds: [],
            }),
        });

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
    });

    await runScenario(t, "PUT /api/userJobs/:userJobId/selected-jobs rejects jobs outside the family", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/${familyUserJobId}/selected-jobs`, {
            method: "PUT",
            headers: jsonHeaders(familySession.accessToken),
            body: JSON.stringify({
                selectedJobIds: [randomUUID()],
            }),
        });

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
    });

    await runScenario(t, "PUT /api/userJobs/:userJobId/selected-jobs rejects cross-user updates", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/${familyUserJobId}/selected-jobs`, {
            method: "PUT",
            headers: jsonHeaders(otherSession.accessToken),
            body: JSON.stringify({
                selectedJobIds: [catalog.primaryJob.id],
            }),
        });

        assert.equal(response.status, 404);
        assert.deepEqual(response.body, {code: MURYA_ERROR.NOT_FOUND});
    });

    await runScenario(t, "PUT /api/userJobs/:userJobId/selected-jobs persists a valid family selection", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/${familyUserJobId}/selected-jobs`, {
            method: "PUT",
            headers: jsonHeaders(familySession.accessToken),
            body: JSON.stringify({
                selectedJobIds: [catalog.secondaryJob.id],
            }),
        });

        assert.equal(response.status, 200);
        const selectedJobs = response.body?.data ?? [];
        assert.equal(selectedJobs.filter((selection: any) => selection.isSelected).length, 1);
        assert.equal(
            selectedJobs.find((selection: any) => selection.isSelected)?.jobId,
            catalog.secondaryJob.id,
        );

        const current = await context.harness.requestJson("/api/userJobs/current", {
            headers: {
                Authorization: `Bearer ${familySession.accessToken}`,
            },
        });
        assert.equal(current.status, 200);
        assert.equal(
            current.body?.data?.selectedJobs?.filter((selection: any) => selection.isSelected).length,
            1,
        );
        assert.equal(
            current.body?.data?.selectedJobs?.find((selection: any) => selection.isSelected)?.job?.id,
            catalog.secondaryJob.id,
        );
    });
});
