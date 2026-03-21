// src/kb/chunkText.ts

/**
 * Découpe un texte en chunks de taille max `maxChars`,
 * avec un petit recouvrement (`overlap`) pour garder du contexte.
 */
export function chunkText(
    text: string,
    maxChars = 1000,
    overlap = 200
): string[] {
    // Nettoyer un minimum : enlever espaces multiples, trimming
    const cleaned = text.trim().replace(/\s+/g, " ");
    const chunks: string[] = [];

    let start = 0;
    const length = cleaned.length;

    if (length === 0) {
        return [];
    }

    while (start < length) {
        const end = Math.min(start + maxChars, length);
        let chunk = cleaned.slice(start, end);

        // Essayer de couper à la fin d'une phrase si possible
        if (end < length) {
            const lastDot = chunk.lastIndexOf(".");
            if (lastDot > maxChars * 0.6) {
                chunk = chunk.slice(0, lastDot + 1);
            }
        }

        chunks.push(chunk);

        if (end === length) break;

        // Avancer en gardant un overlap pour du contexte
        start = start + maxChars - overlap;
    }

    return chunks;
}
