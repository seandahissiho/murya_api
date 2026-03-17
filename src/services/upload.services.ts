import {prisma} from "../config/db";
import path from "node:path";
import fs from "node:fs/promises";

const baseDir = path.join(process.cwd(), "uploads");

const buildStoredFilename = (originalName: string) => {
    const ts = Date.now();
    const safe = originalName.replace(/[^\w.\-]/g, "_");
    return `${ts}-${safe}`;
};

export function resolveUploadDiskPath(fileUrl: string): string {
    // Accept absolute URL or relative path, normalize to a pathname
    const pathname = (() => {
        try { return new URL(fileUrl).pathname; } catch { return fileUrl; }
    })();

    // Only allow our local served prefix
    if (!pathname.startsWith("/uploads/")) {
        throw new Error("Not a local disk-backed file_url");
    }

    // Map /uploads/... to <baseDir>/...
    const rel = pathname.replace(/^\/uploads\//, "");
    const abs = path.resolve(baseDir, rel);
    const relative = path.relative(baseDir, abs);

    // Block path traversal (..)
    if (relative.startsWith("..") || path.isAbsolute(relative) || relative.length === 0) {
        throw new Error("Path traversal blocked");
    }
    return abs;
}

async function unlinkIfExists(p: string) {
    try { await fs.unlink(p); }
    catch (e: any) { if (e?.code !== "ENOENT") throw e; }
}

async function removeEmptyParents(startPath: string) {
    // Clean empty directories up to baseDir
    let dir = path.dirname(startPath);
    while (dir.startsWith(baseDir)) {
        try {
            const entries = await fs.readdir(dir);
            if (entries.length > 0) break;
            await fs.rmdir(dir);
            dir = path.dirname(dir);
        } catch { break; }
    }
}

const deleteLocalDiskFile = async (fileUrl?: string | null) => {
    if (!fileUrl) {
        return;
    }

    try {
        const absolutePath = resolveUploadDiskPath(fileUrl);
        await unlinkIfExists(absolutePath);
        await removeEmptyParents(absolutePath);
    } catch (err) {
        if (
            err instanceof Error
            && (err.message === "Not a local disk-backed file_url" || err.message === "Path traversal blocked")
        ) {
            console.warn("Skipping upload file cleanup", {
                fileUrl,
                reason: err.message,
            });
            return;
        }
        throw err;
    }
};

const ensureUploadStored = async (file: any) => {
    if (!file) {
        throw new Error("Missing upload file");
    }

    if (typeof file.filename === "string" && file.filename.trim().length > 0) {
        return {
            filename: file.filename,
            mimeType: file.mimetype || "application/octet-stream",
            size: typeof file.size === "number" ? file.size : 0,
        };
    }

    if (!file.buffer || typeof file.originalname !== "string") {
        throw new Error("Invalid upload payload");
    }

    await fs.mkdir(baseDir, {recursive: true});
    const filename = buildStoredFilename(file.originalname);
    await fs.writeFile(path.join(baseDir, filename), file.buffer);
    return {
        filename,
        mimeType: file.mimetype || "application/octet-stream",
        size: typeof file.size === "number" ? file.size : file.buffer.length,
    };
};

const UPLOADS_INCLUDES = {
};

export const getAllUploads = async () => {
    return prisma.uploadedFile.findMany({
        orderBy: {createdAt: 'desc'},
        include: UPLOADS_INCLUDES,
    });
}

export const getUploadById = async (id: string) => {
    return prisma.uploadedFile.findFirst({
        where: {id},
        include: UPLOADS_INCLUDES,
    });
}

export const createUpload = async (data: any) => {
    const userId = data.userId;
    const file = data.file;
    const stored = await ensureUploadStored(file);
    const relPath = `/uploads/${stored.filename}`; // URL you can serve
    return await prisma.uploadedFile.create({
        data: {
            createdById: userId || null,
            file_name: file.originalname,
            file_url: relPath, // store a URL you can return/use in UI
            mimeType: stored.mimeType,
            size: stored.size,
        },
        include: UPLOADS_INCLUDES,
    });
}

export const updateUpload = async (id: string, data: any) => {
    const userId = data.userId;
    const file = data.file;
    const previous = await prisma.uploadedFile.findUnique({
        where: {id},
        select: {file_url: true},
    });
    const stored = await ensureUploadStored(file);
    const relPath = `/uploads/${stored.filename}`; // URL you can serve

    const updated = await prisma.uploadedFile.update({
        where: {id},
        data: {
            updatedById: userId,
            file_name: file.originalname,
            file_url: relPath, // store a URL you can return/use in UI
            mimeType: stored.mimeType,
            size: stored.size,
        },
        include: UPLOADS_INCLUDES,
    });

    if (previous?.file_url && previous.file_url !== relPath) {
        await deleteLocalDiskFile(previous.file_url);
    }

    return updated;
}

export const deleteUpload = async (id: string) => {
    const deleted = await prisma.uploadedFile.delete({
        where: {id}
    });

    await deleteLocalDiskFile(deleted.file_url);
    return deleted;
}
