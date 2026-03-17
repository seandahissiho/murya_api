import http from "node:http";
import type {AddressInfo} from "node:net";
import type {Express} from "express";

export type JsonRequestResult = {
    status: number;
    body: any;
    text: string;
    headers: Headers;
};

export type HttpHarness = {
    baseUrl: string;
    close: () => Promise<void>;
    requestJson: (path: string, init?: RequestInit) => Promise<JsonRequestResult>;
};

export const startHttpHarness = async (app: Express): Promise<HttpHarness> => {
    const server = http.createServer(app);

    const listen = async (host: string) => {
        await new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => {
                server.off("listening", onListening);
                reject(err);
            };
            const onListening = () => {
                server.off("error", onError);
                resolve();
            };

            server.once("error", onError);
            server.once("listening", onListening);
            server.listen(0, host);
        });
    };

    try {
        await listen("127.0.0.1");
    } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EPERM" && code !== "EACCES") {
            throw err;
        }
        await listen("0.0.0.0");
    }

    const address = server.address();
    if (!address || typeof address === "string") {
        throw new Error("Unable to determine test server address");
    }

    const baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;

    return {
        baseUrl,
        async close() {
            await new Promise<void>((resolve, reject) => {
                server.close((err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        },
        async requestJson(path: string, init?: RequestInit) {
            const response = await fetch(`${baseUrl}${path}`, init);
            const text = await response.text();
            return {
                status: response.status,
                body: text ? JSON.parse(text) : null,
                text,
                headers: response.headers,
            };
        },
    };
};
