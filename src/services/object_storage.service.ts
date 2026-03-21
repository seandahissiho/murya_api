import crypto from "node:crypto";
import fs from "node:fs/promises";

type ObjectStorageConfig = {
    endpoint: URL;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    publicBaseUrl?: string;
    keyPrefix?: string;
    acl?: string;
};

const resolveObjectStorageConfig = (): ObjectStorageConfig => {
    const endpoint = process.env.OVH_OBJECT_STORAGE_ENDPOINT;
    const region = process.env.OVH_OBJECT_STORAGE_REGION;
    const bucket = process.env.OVH_OBJECT_STORAGE_BUCKET;
    const accessKeyId = process.env.OVH_OBJECT_STORAGE_ACCESS_KEY_ID;
    const secretAccessKey = process.env.OVH_OBJECT_STORAGE_SECRET_ACCESS_KEY;

    if (!endpoint || !region || !bucket || !accessKeyId || !secretAccessKey) {
        throw new Error("OVH Object Storage n'est pas configuré.");
    }

    return {
        endpoint: new URL(endpoint),
        region,
        bucket,
        accessKeyId,
        secretAccessKey,
        publicBaseUrl: process.env.OVH_OBJECT_STORAGE_PUBLIC_BASE_URL?.trim() || undefined,
        keyPrefix: process.env.OVH_OBJECT_STORAGE_KEY_PREFIX?.trim() || undefined,
        acl: process.env.OVH_OBJECT_STORAGE_ACL?.trim() || undefined,
    };
};

const toAmzDate = (date: Date) => date.toISOString().replace(/[:-]|\.\d{3}/g, "");

const toDateStamp = (date: Date) => toAmzDate(date).slice(0, 8);

const sha256Hex = (value: Buffer | string) =>
    crypto.createHash("sha256").update(value).digest("hex");

const hmac = (key: Buffer | string, value: string) =>
    crypto.createHmac("sha256", key).update(value).digest();

const encodeRfc3986 = (value: string) =>
    encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

const buildCanonicalUri = (endpoint: URL, bucket: string, objectKey: string) => {
    const baseSegments = endpoint.pathname.split("/").filter(Boolean);
    const keySegments = objectKey.split("/").filter(Boolean);
    return `/${[...baseSegments, bucket, ...keySegments].map(encodeRfc3986).join("/")}`;
};

const signRequest = (
    config: ObjectStorageConfig,
    canonicalUri: string,
    contentType: string,
    body: Buffer,
    now: Date,
) => {
    const amzDate = toAmzDate(now);
    const dateStamp = toDateStamp(now);
    const host = config.endpoint.host;
    const payloadHash = sha256Hex(body);
    const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

    const headers: Record<string, string> = {
        "content-length": String(body.length),
        "content-type": contentType,
        host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
    };

    if (config.acl) {
        headers["x-amz-acl"] = config.acl;
    }

    const signedHeaderKeys = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderKeys
        .map((header) => `${header}:${headers[header]}\n`)
        .join("");
    const signedHeaders = signedHeaderKeys.join(";");

    const canonicalRequest = [
        "PUT",
        canonicalUri,
        "",
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join("\n");

    const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmac(`AWS4${config.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, config.region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

    return {
        headers,
        authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
};

const withKeyPrefix = (config: ObjectStorageConfig, key: string) => {
    const trimmed = key.replace(/^\/+/, "");
    return config.keyPrefix
        ? `${config.keyPrefix.replace(/\/+$/, "")}/${trimmed}`
        : trimmed;
};

const resolvePublicUrl = (config: ObjectStorageConfig, objectKey: string, fallbackUrl: URL) => {
    if (config.publicBaseUrl) {
        const base = config.publicBaseUrl.replace(/\/+$/, "");
        return `${base}/${objectKey}`;
    }

    return fallbackUrl.toString();
};

export const uploadBufferToObjectStorage = async ({
    key,
    body,
    contentType,
}: {
    key: string;
    body: Buffer;
    contentType: string;
}) => {
    const config = resolveObjectStorageConfig();
    const objectKey = withKeyPrefix(config, key);
    const canonicalUri = buildCanonicalUri(config.endpoint, config.bucket, objectKey);
    const targetUrl = new URL(canonicalUri, `${config.endpoint.protocol}//${config.endpoint.host}`);
    const now = new Date();
    const signed = signRequest(config, canonicalUri, contentType, body, now);

    const response = await fetch(targetUrl, {
        method: "PUT",
        headers: {
            ...signed.headers,
            Authorization: signed.authorization,
        },
        body: new Uint8Array(body),
    });

    if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Echec d'upload OVH Object Storage (${response.status}): ${text || response.statusText}`);
    }

    return {
        key: objectKey,
        url: resolvePublicUrl(config, objectKey, targetUrl),
    };
};

export const uploadFileToObjectStorage = async ({
    key,
    filePath,
    contentType,
}: {
    key: string;
    filePath: string;
    contentType: string;
}) => {
    const body = await fs.readFile(filePath);
    return uploadBufferToObjectStorage({key, body, contentType});
};
