// src/agents/jobCorpusAgent/ingestJobCorpusToKB.ts
import { KBSourceType } from "@prisma/client";
import { ingestTextToKB } from "../../kb/ingestTextToKB";
import { tagDocument } from "../../kb/tagging";
import { JobJsonValidated } from "./schema";

function formatJobCorpus(job: JobJsonValidated): string {
    const lines: string[] = [];

    lines.push(`Titre du métier : ${job.jobTitle}`);
    lines.push(`Slug : ${job.slug}`);
    lines.push("");
    lines.push("Description du métier :");
    lines.push(job.jobDescription.trim());
    lines.push("");
    lines.push("Compétences par famille et sous-famille :");

    for (const family of job.families) {
        lines.push(`\nFamille : ${family.name}`);
        for (const sub of family.subFamilies) {
            lines.push(`  Sous-famille : ${sub.name}`);
            for (const comp of sub.competencies) {
                lines.push(
                    `    - [${comp.kind}] ${comp.name} (${comp.slug}) — Niveau: ${comp.acquisitionLevel}. Description: ${comp.description}`,
                );
            }
        }
    }

    return lines.join("\n");
}

type IngestJobCorpusToKBOptions = {
    sourceType?: KBSourceType;
    sourceUrl?: string;
    language?: string;
};

/**
 * Ingestion d'un JSON JobCorpus déjà validé vers la KB pour le rendre interrogeable.
 * - formate le JSON en texte structuré
 * - crée un document KB + chunks avec embeddings
 * - applique des tags Job/Compétence/Famille/Sous-famille pour filtrer la recherche
 */
export async function ingestJobCorpusToKB(
    job: JobJsonValidated,
    options: IngestJobCorpusToKBOptions = {},
) {
    const rawText = JSON.stringify(job, null, 2);
    const formattedText = formatJobCorpus(job);

    const { documentId, chunksCount } = await ingestTextToKB({
        title: `JobCorpus : ${job.jobTitle}`,
        rawText,
        formattedText,
        sourceType: options.sourceType ?? KBSourceType.MURYA_GENERATED,
        sourceUrl: options.sourceUrl,
        language: options.language ?? "fr",
    });

    const competencySlugs = new Set<string>();
    const competencyFamilySlugs = new Set<string>();
    const competencySubfamilySlugs = new Set<string>();

    for (const family of job.families) {
        competencyFamilySlugs.add(family.name);
        for (const sub of family.subFamilies) {
            competencySubfamilySlugs.add(sub.name);
            for (const comp of sub.competencies) {
                competencySlugs.add(comp.slug);
            }
        }
    }

    const tags = await tagDocument({
        documentId,
        slugs: [job.slug],
        competencyFamilySlugs: Array.from(competencyFamilySlugs),
        competencySubfamilySlugs: Array.from(competencySubfamilySlugs),
        competencySlugs: Array.from(competencySlugs),
        confidence: 1.0,
    });

    return {
        documentId,
        chunksCount,
        createdTags: tags.createdTags,
    };
}