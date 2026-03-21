// src/lib/toSnakeCase.ts
import slugify from "slugify";

/**
 * Transforme une chaîne en snake_case:
 * - minuscules
 * - accents supprimés
 * - espaces et ponctuation -> _
 * - uniquement [a-z0-9_]
 */
export function toSnakeCase(input: string): string {
    if (!input) return "";

    let s = input
        .normalize("NFD")                     // enlever accents
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .trim();

    // 1) Apostrophes -> underscore (pour gérer d', l', etc.)
    s = s.replace(/[’']/g, "_");

    // 2) Tout ce qui n'est pas lettre/chiffre -> underscore
    s = s.replace(/[^a-z0-9]+/g, "_");

    // 3) Collapse des underscores multiples
    s = s.replace(/_+/g, "_");

    // 4) Trim underscores en début/fin
    s = s.replace(/^_+|_+$/g, "");

    return s;
}

