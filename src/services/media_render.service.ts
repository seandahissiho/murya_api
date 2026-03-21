import {spawn} from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export type VideoSlideScene = {
    index: number;
    slideTitle: string;
    bullets: string[];
    visualHint: string;
    durationSeconds: number;
};

const DEFAULT_VIDEO_WIDTH = 1280;
const DEFAULT_VIDEO_HEIGHT = 720;
const DEFAULT_VIDEO_BG_COLOR = "0xF4EFE6";
const DEFAULT_VIDEO_TEXT_COLOR = "0x1F2937";

const escapeConcatPath = (value: string) => value.replace(/'/g, "'\\''");

const escapeDrawtextValue = (value: string) =>
    value
        .replace(/\\/g, "\\\\")
        .replace(/:/g, "\\:")
        .replace(/'/g, "\\'")
        .replace(/,/g, "\\,");

const runCommand = async (command: string, args: string[]) => {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(command, args);
        const stderr: Buffer[] = [];

        child.stderr.on("data", (chunk) => stderr.push(chunk));
        child.on("error", (error) => reject(error));
        child.on("close", (code) => {
            if (code === 0) {
                resolve();
                return;
            }

            reject(new Error(`${command} failed (${code}): ${Buffer.concat(stderr).toString("utf8")}`));
        });
    });
};

export const assertFfmpegAvailable = async () => {
    await runCommand("ffmpeg", ["-version"]);
    await runCommand("ffprobe", ["-version"]);
};

export const probeMediaDurationSeconds = async (inputPath: string) => {
    return await new Promise<number>((resolve, reject) => {
        const child = spawn("ffprobe", [
            "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            inputPath,
        ]);
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];

        child.stdout.on("data", (chunk) => stdout.push(chunk));
        child.stderr.on("data", (chunk) => stderr.push(chunk));
        child.on("error", (error) => reject(error));
        child.on("close", (code) => {
            if (code !== 0) {
                reject(new Error(`ffprobe failed (${code}): ${Buffer.concat(stderr).toString("utf8")}`));
                return;
            }

            const duration = Number(Buffer.concat(stdout).toString("utf8").trim());
            if (!Number.isFinite(duration) || duration <= 0) {
                reject(new Error("ffprobe returned an invalid duration"));
                return;
            }

            resolve(duration);
        });
    });
};

export const createSilenceMp3 = async (outputPath: string, durationSeconds: number) => {
    await runCommand("ffmpeg", [
        "-y",
        "-f", "lavfi",
        "-t", durationSeconds.toFixed(3),
        "-i", "anullsrc=channel_layout=mono:sample_rate=44100",
        "-q:a", "3",
        "-acodec", "libmp3lame",
        outputPath,
    ]);
};

export const concatAudioFiles = async (inputPaths: string[], outputPath: string) => {
    const listFilePath = path.join(path.dirname(outputPath), "audio-concat.txt");
    await fs.writeFile(
        listFilePath,
        inputPaths.map((inputPath) => `file '${escapeConcatPath(inputPath)}'`).join("\n"),
        "utf8",
    );

    await runCommand("ffmpeg", [
        "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", listFilePath,
        "-c:a", "libmp3lame",
        "-q:a", "2",
        outputPath,
    ]);
};

const buildSlideFilter = ({
    titlePath,
    bulletsPath,
    hintPath,
    width,
    height,
}: {
    titlePath: string;
    bulletsPath: string;
    hintPath: string;
    width: number;
    height: number;
}) => {
    const fontFile = process.env.VIDEO_SLIDES_FONT_FILE?.trim();
    const fontSegment = fontFile
        ? `:fontfile='${escapeDrawtextValue(fontFile)}'`
        : "";

    return [
        `drawbox=x=52:y=52:w=${width - 104}:h=132:color=white@0.28:t=fill`,
        `drawbox=x=52:y=208:w=${width - 104}:h=${height - 320}:color=white@0.16:t=fill`,
        `drawtext=textfile='${escapeDrawtextValue(titlePath)}'${fontSegment}:fontcolor=${DEFAULT_VIDEO_TEXT_COLOR}:fontsize=50:line_spacing=10:x=84:y=82`,
        `drawtext=textfile='${escapeDrawtextValue(bulletsPath)}'${fontSegment}:fontcolor=${DEFAULT_VIDEO_TEXT_COLOR}:fontsize=30:line_spacing=18:x=96:y=236`,
        `drawtext=textfile='${escapeDrawtextValue(hintPath)}'${fontSegment}:fontcolor=${DEFAULT_VIDEO_TEXT_COLOR}:fontsize=22:line_spacing=10:x=84:y=${height - 92}`,
    ].join(",");
};

const renderSingleSlideSegment = async (
    scene: VideoSlideScene,
    outputDir: string,
    width: number,
    height: number,
) => {
    const sceneDir = path.join(outputDir, `scene-${String(scene.index).padStart(2, "0")}`);
    await fs.mkdir(sceneDir, {recursive: true});

    const titlePath = path.join(sceneDir, "title.txt");
    const bulletsPath = path.join(sceneDir, "bullets.txt");
    const hintPath = path.join(sceneDir, "hint.txt");
    const segmentPath = path.join(sceneDir, "segment.mp4");

    await fs.writeFile(titlePath, scene.slideTitle.trim(), "utf8");
    await fs.writeFile(
        bulletsPath,
        scene.bullets.map((bullet) => `• ${bullet.trim()}`).join("\n"),
        "utf8",
    );
    await fs.writeFile(hintPath, `Visual hint: ${scene.visualHint.trim()}`, "utf8");

    await runCommand("ffmpeg", [
        "-y",
        "-f", "lavfi",
        "-i", `color=c=${DEFAULT_VIDEO_BG_COLOR}:s=${width}x${height}:d=${scene.durationSeconds.toFixed(3)}:r=30`,
        "-vf", buildSlideFilter({titlePath, bulletsPath, hintPath, width, height}),
        "-t", scene.durationSeconds.toFixed(3),
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        segmentPath,
    ]);

    return segmentPath;
};

export const renderSlidesVideo = async (
    scenes: VideoSlideScene[],
    outputPath: string,
    options: {width?: number; height?: number} = {},
) => {
    const width = options.width ?? DEFAULT_VIDEO_WIDTH;
    const height = options.height ?? DEFAULT_VIDEO_HEIGHT;
    const sortedScenes = [...scenes].sort((left, right) => left.index - right.index);
    const outputDir = path.join(path.dirname(outputPath), "slides");
    await fs.mkdir(outputDir, {recursive: true});

    const segmentPaths: string[] = [];
    for (const scene of sortedScenes) {
        segmentPaths.push(await renderSingleSlideSegment(scene, outputDir, width, height));
    }

    const listFilePath = path.join(outputDir, "video-concat.txt");
    await fs.writeFile(
        listFilePath,
        segmentPaths.map((segmentPath) => `file '${escapeConcatPath(segmentPath)}'`).join("\n"),
        "utf8",
    );

    await runCommand("ffmpeg", [
        "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", listFilePath,
        "-c", "copy",
        outputPath,
    ]);
};

export const muxVideoWithAudio = async ({
    videoPath,
    audioPath,
    outputPath,
}: {
    videoPath: string;
    audioPath: string;
    outputPath: string;
}) => {
    await runCommand("ffmpeg", [
        "-y",
        "-i", videoPath,
        "-i", audioPath,
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "192k",
        "-shortest",
        "-movflags", "+faststart",
        outputPath,
    ]);
};

export const extractVideoThumbnail = async ({
    videoPath,
    outputPath,
}: {
    videoPath: string;
    outputPath: string;
}) => {
    await runCommand("ffmpeg", [
        "-y",
        "-i", videoPath,
        "-vf", "thumbnail,scale=1280:-1",
        "-frames:v", "1",
        outputPath,
    ]);
};
