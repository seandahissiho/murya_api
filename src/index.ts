import "./config/env";
import express from 'express';
import bodyParser from "body-parser";
import morgan from "morgan";
import cors from "cors";
import {randomUUID} from "node:crypto";
import router from "./routes/index.routes";
import path from "path";
// import {parseDateStrings} from "./utils/parseDateStrings";
import {initRedis} from "./config/redis";
import {initKbCollections} from "./mci/kb/initCollections";
import {startMciWorker} from "./mci/workers/mci.worker";
import {realtimeBus} from "./realtime/realtimeBus";
import {startAuditLogWorker} from "./services/audit_log.worker";
import {auditLogMiddleware} from "./middlewares/auditLog";
import {getAnalyticsService} from "./analytics/service";

const app = express();
const port = Number.parseInt(process.env.PORT ?? "8080", 10);
const parseBoolean = (value: string | undefined, defaultValue: boolean) => {
    if (value === undefined) return defaultValue;
    return ["1", "true", "yes", "y", "on"].includes(value.toLowerCase());
};
const runHttp = parseBoolean(process.env.RUN_HTTP, true);
const runWorkers = parseBoolean(process.env.RUN_WORKERS, true);

app.use(express.json());

app.use((req, res, next) => {
    const incomingRequestId = req.header("x-request-id")?.trim();
    req.requestId = incomingRequestId || randomUUID();
    res.setHeader("x-request-id", req.requestId);
    next();
});

app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`);
    next();
});


app.use(bodyParser.json({limit: "5mb"}));
app.use(bodyParser.urlencoded({extended: true, limit: "5mb"}));

// app.use(parseDateStrings);

app.use("/uploads", express.static(path.join(__dirname, "..", "uploads")));
// const baseDir = path.join(process.cwd(), "private_uploads"); // not publicly served

app.use(morgan("dev"));

app.use(cors());

app.use(auditLogMiddleware);

app.use("/api", router);


app.get("/", (_, res) => res.json({ ok: true }));


const bootstrapRuntime = async () => {
    await initKbCollections();

    const redisClient = await initRedis();
    if (runHttp && redisClient) {
        await realtimeBus.startRedisRealtimeRelay();
    }

    if (runWorkers && redisClient) {
        startAuditLogWorker();
        startMciWorker();
    }
};

const start = async () => {
    try {
        if (runHttp || runWorkers) {
            await bootstrapRuntime();
        }

        if (runHttp) {
            app.listen(port, "0.0.0.0", () => {
                console.log(`Server listening on http://0.0.0.0:${port}`);
            });
        } else {
            console.log('HTTP server disabled (RUN_HTTP=false).');
        }

        if (!runWorkers) {
            console.log('Workers disabled (RUN_WORKERS=false).');
        }
    } catch (err) {
        console.error('Failed to bootstrap runtime services', err);
        process.exit(1);
    }
};

const handleShutdown = async () => {
    try {
        await getAnalyticsService().shutdown();
    } finally {
        process.exit(0);
    }
};

process.once("SIGINT", () => {
    void handleShutdown();
});
process.once("SIGTERM", () => {
    void handleShutdown();
});

void start();

export default app;
