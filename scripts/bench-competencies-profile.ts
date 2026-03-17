import {prisma} from "../src/config/db";
import {getUserJobCompetencyProfile} from "../src/services/user_jobs.services";

const summarize = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const pick = (q: number) =>
        sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];

    return {
        count: values.length,
        minMs: Number(sorted[0].toFixed(2)),
        p50Ms: Number(pick(0.5).toFixed(2)),
        p95Ms: Number(pick(0.95).toFixed(2)),
        maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
        avgMs: Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2)),
    };
};

async function main() {
    const [, , userId, userJobId, lang = 'en', iterationsArg = '6'] = process.argv;
    if (!userId || !userJobId) {
        throw new Error('Usage: ts-node scripts/bench-competencies-profile.ts <userId> <userJobId> [lang] [iterations]');
    }

    const iterations = Number(iterationsArg);
    if (!Number.isFinite(iterations) || iterations <= 0) {
        throw new Error(`Invalid iterations value: ${iterationsArg}`);
    }

    const target = await prisma.userJob.findFirst({
        where: {
            id: userJobId,
            userId,
        },
        select: {
            id: true,
            userId: true,
            jobId: true,
            jobFamilyId: true,
            scope: true,
            _count: {
                select: {
                    competencies: true,
                    quizzes: true,
                    kiviats: true,
                },
            },
        },
    });

    if (!target) {
        throw new Error(`UserJob not found for userId=${userId} userJobId=${userJobId}`);
    }

    const runs: number[] = [];
    for (let index = 0; index < iterations; index += 1) {
        const startedAt = performance.now();
        await getUserJobCompetencyProfile(userId, userJobId, lang);
        runs.push(performance.now() - startedAt);
    }

    console.log(JSON.stringify({
        target,
        lang,
        competenciesProfile: summarize(runs),
    }, null, 2));
}

main()
    .catch((error) => {
        console.error(error);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
