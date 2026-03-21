const DEFAULT_ELEVENLABS_EU_BASE_URL = "https://api.eu.elevenlabs.io";
const DEFAULT_ELEVENLABS_EU_MODEL_ID = "eleven_multilingual_v2";

const normalizeLangCode = (value?: string | null) => {
    const trimmed = (value ?? "").trim().toLowerCase();
    return trimmed || "fr";
};

const resolveDefaultVoiceId = (languageCode: string) => {
    const normalized = normalizeLangCode(languageCode);
    const baseLang = normalized.split("-")[0];

    const byExactLang = process.env[`ELEVENLABS_EU_DEFAULT_VOICE_ID_${normalized.replace(/[^a-z0-9]/gi, "_").toUpperCase()}`];
    if (byExactLang?.trim()) {
        return byExactLang.trim();
    }

    const byBaseLang = process.env[`ELEVENLABS_EU_DEFAULT_VOICE_ID_${baseLang.toUpperCase()}`];
    if (byBaseLang?.trim()) {
        return byBaseLang.trim();
    }

    const fallback = process.env.ELEVENLABS_EU_DEFAULT_VOICE_ID?.trim();
    if (!fallback) {
        throw new Error(`Aucune voix ElevenLabs EU configurée pour ${languageCode}.`);
    }

    return fallback;
};

export const synthesizeSpeechWithElevenLabsEu = async ({
    text,
    languageCode,
    voiceHint,
}: {
    text: string;
    languageCode: string;
    voiceHint?: string | null;
}) => {
    const apiKey = process.env.ELEVENLABS_EU_API_KEY?.trim();
    if (!apiKey) {
        throw new Error("ELEVENLABS_EU_API_KEY est manquant.");
    }

    const voiceId = voiceHint?.trim() || resolveDefaultVoiceId(languageCode);
    const baseUrl = (process.env.ELEVENLABS_EU_BASE_URL?.trim() || DEFAULT_ELEVENLABS_EU_BASE_URL).replace(/\/+$/, "");
    const modelId = process.env.ELEVENLABS_EU_MODEL_ID?.trim() || DEFAULT_ELEVENLABS_EU_MODEL_ID;

    const response = await fetch(`${baseUrl}/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
        method: "POST",
        headers: {
            Accept: "audio/mpeg",
            "Content-Type": "application/json",
            "xi-api-key": apiKey,
        },
        body: JSON.stringify({
            text,
            model_id: modelId,
        }),
    });

    if (!response.ok) {
        const textBody = await response.text().catch(() => "");
        throw new Error(`Echec ElevenLabs EU (${response.status}): ${textBody || response.statusText}`);
    }

    const audioBuffer = Buffer.from(await response.arrayBuffer());
    return {
        audioBuffer,
        voiceId,
        provider: "ElevenLabs EU",
        contentType: response.headers.get("content-type") || "audio/mpeg",
    };
};
