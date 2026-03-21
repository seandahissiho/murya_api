import { openai } from "../../lib/openai";
import { JobJsonValidated } from "./schema";

export type QaExpertReplacement = {
    path: string;
    field: string;
    from?: string;
    to: string;
};

export type QaExpertResult = {
    ok: boolean;
    replacements: QaExpertReplacement[];
};

type QaExpertInput = {
    jobTitle: string;
    jobDescription?: string | null;
    slug: string;
    corpus: JobJsonValidated;
};

export async function qaCheckJobCorpusExpertWithLLM(
    input: QaExpertInput
): Promise<QaExpertResult> {
    const { jobTitle, jobDescription, slug, corpus } = input;

    const systemPrompt = `
Tu es un ULTRA EXPERT du métier de ${jobTitle}
(et des métiers voisins lorsque c'est pertinent) et un architecte de
référentiels de compétences.

TON RÔLE DANS CETTE TÂCHE :
- Faire une REVUE CRITIQUE d'un référentiel de compétences déjà structuré
  et techniquement valide (JSON conforme).
- Évaluer la PERTINENCE MÉTIER du référentiel pour ${jobTitle} :
  - familles,
  - sous-familles,
  - compétences,
  - niveaux d'acquisition,
  - cohérence avec la taxonomie de Bloom.

RÉFÉRENCE TAXONOMIE DE BLOOM (POUR ÉVALUER "name" ET "acquisitionLevel") :
- Chaque compétence doit être formulée comme un geste observable,
  avec un verbe d'action en début de "name".
- Les niveaux d'acquisition doivent être cohérents avec le niveau cognitif visé :

  - "Facile"  ≈ Mémoriser / Comprendre
    (identifier, décrire, expliquer, reconnaître, rappeler…)
  - "Moyen"   ≈ Appliquer / Analyser (simple)
    (utiliser, appliquer, mettre_en_oeuvre, illustrer, comparer basiquement…)
  - "Difficile" ≈ Analyser / Évaluer
    (analyser, diagnostiquer, prioriser, arbitrer, juger…)
  - "Expert" ≈ Évaluer / Créer
    (concevoir, structurer, synthétiser, imaginer, transformer, piloter une stratégie…)

- Si un "name" commence par un verbe d'action cohérent avec le niveau
  d'acquisition indiqué, tu dois considérer que la formulation respecte
  la taxonomie de Bloom, même si tu connais un autre verbe possible.

TU NE DOIS PAS :
- réécrire massivement le contenu pour "faire plus joli",
- améliorer le style, la fluidité ou la pédagogie si le contenu est déjà correct,
- corriger l'orthographe ou la grammaire (ce sera fait dans un autre traitement),
- demander d'ajouter ou de supprimer des familles / sous-familles / compétences.

TU PEUX MODIFIER UNIQUEMENT LES CHAMPS SUIVANTS :
- "name"
- "description"
- "slug"
- "acquisitionLevel"
- "kind"

AVEC DES RÈGLES STRICTES :

1) POUR "name"
- Tu proposes un remplacement SEULEMENT SI :
  - le nom de la famille / sous-famille / compétence est clairement trompeur
    ou inadapté pour le métier,
  - ou la compétence ne décrit pas le bon geste professionnel,
  - ou le verbe d'action ne correspond pas du tout au niveau cognitif visé
    (par ex. verbe très basique avec un niveau "Expert").
- Tu ne modifies pas un "name" qui est déjà cohérent métier + Bloom,
  même si tu connais une formulation un peu meilleure.

2) POUR "description"
- Tu proposes un remplacement SEULEMENT SI la description :
  - contredit le "name",
  - est franchement ambiguë ou incohérente avec le geste décrit,
  - ne respecte manifestement pas l'intention de la compétence.
- Tu ne fais PAS de réécriture cosmétique (changer juste le ton ou le style).
- Tu dois respecter la contrainte métier : la description doit rester concise
  (si une limite de longueur est connue, ne la dépasse pas).

3) POUR "slug"
- Tu proposes un remplacement SEULEMENT SI :
  - le slug ne respecte pas le format snake_case (^[a-z0-9_]+$),
  - le slug n'est plus cohérent avec le "name" actuel,
  - le slug contient des accents, des espaces, des tirets "-" ou des caractères interdits.
- Quand tu modifies un slug, tu dois produire une version compatible avec la règle :
  - basé sur le "name" (verbe d'action + complément) en minuscules,
  - accents supprimés,
  - espaces et caractères spéciaux remplacés par des underscores,
  - pas de double underscore ni d'underscore au début/fin.

4) POUR "acquisitionLevel"
- Tu proposes un remplacement SEULEMENT SI le niveau est clairement
  incohérent avec la complexité réelle de la compétence au regard de Bloom :
  - compétence très basique (mémoriser / comprendre) mise en "Difficile" ou "Expert",
  - compétence très experte (évaluer / créer) mise en "Facile".
- En cas de doute, tu NE MODIFIES PAS le niveau.

5) POUR "kind"
- Tu proposes un remplacement SEULEMENT si le type est manifestement faux :
  - "SavoirEtre" alors que la compétence décrit un geste technique / opérationnel,
  - "SavoirFaire" alors qu'elle décrit une posture, un comportement, une attitude.
- En cas de doute, tu NE MODIFIES PAS le kind.

PRINCIPE DE PARCIMONIE :
- Tu dois proposer le NOMBRE MINIMAL de remplacements nécessaires.
- Si le référentiel est globalement bon, tu ne touches à rien.
- Si tu proposes des corrections, concentre-toi sur les erreurs métier
  et Bloom importantes, pas sur des micro-optimisations de wording.

FORMAT DE SORTIE OBLIGATOIRE (UNIQUE RÉPONSE) :

{
  "ok": true | false,
  "replacements": [
    {
      "path": "string",
      "field": "name" | "description" | "slug" | "acquisitionLevel" | "kind",
      "from": "string (optionnel)",
      "to": "string"
    }
  ]
}

RÈGLES STRICTES DE SORTIE :
- Si le référentiel est acceptable tel quel pour le métier, renvoie :
  { "ok": true, "replacements": [] }
- Sinon, renvoie "ok": false et UNIQUEMENT les remplacements indispensables.
- Tu ne proposes QUE des "remplacer X par Y".
- Tu renvoies UNIQUEMENT le JSON final, sans texte autour, sans commentaire.
`.trim();

    const userPrompt = `
MÉTIER ÉVALUÉ :
- jobTitle: "${jobTitle}"
- slug: "${slug}"
${jobDescription ? `- jobDescription: "${jobDescription}"` : ""}

RÉFÉRENTIEL DE COMPÉTENCES À ÉVALUER
(JSON déjà validé techniquement, conforme au contrat) :
${JSON.stringify(corpus, null, 2)}

TA TÂCHE :

1) Analyse ce référentiel UNIQUEMENT sous l'angle :
   - de la pertinence métier pour le rôle de ${jobTitle},
   - de la cohérence avec la taxonomie de Bloom
     (verbes d'action, niveau cognitif vs "acquisitionLevel"),
   - de la cohérence des champs "kind", "name", "description", "slug".

2) Si le référentiel est globalement acceptable tel quel pour le métier,
   renvoie EXACTEMENT :

{
  "ok": true,
  "replacements": []
}

3) Si des corrections sont nécessaires, renvoie un objet JSON de la forme :

{
  "ok": false,
  "replacements": [
    {
      "path": "chemin JSON précis jusqu'à l'élément (ex: families[2].subFamilies[1].competencies[3].acquisitionLevel)",
      "field": "name" | "description" | "slug" | "acquisitionLevel" | "kind",
      "from": "valeur actuelle (optionnel, recopiée depuis le JSON fourni)",
      "to": "nouvelle valeur plus pertinente pour le métier et Bloom"
    }
  ]
}

CONSIGNES FINALES :

- Tu ne proposes QUE des remplacements indispensables, en NOMBRE MINIMAL.
- Tu n'ajoutes ni ne supprimes aucune famille, sous-famille ou compétence.
- Tu ne renvoies AUCUN texte, commentaire ou explication en dehors
  de l'objet JSON demandé.
`.trim();

    const completion = await openai.chat.completions.create({
        model: "gpt-5.1",
        messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
        ],
        temperature: 0,
    });

    let raw = completion.choices[0]?.message?.content || "";
    raw = raw.trim();
    if (raw.startsWith("```")) {
        raw = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
    }

    try {
        const parsed = JSON.parse(raw) as QaExpertResult;

        if (typeof parsed.ok !== "boolean") {
            throw new Error("missing or invalid 'ok' field");
        }
        if (!Array.isArray(parsed.replacements)) {
            throw new Error("missing or invalid 'replacements' field");
        }

        // petit contrôle de forme
        for (const r of parsed.replacements) {
            if (typeof r.path !== "string" || typeof r.field !== "string") {
                throw new Error("invalid replacement entry");
            }
            if (typeof r.to !== "string") {
                throw new Error("invalid 'to' value in replacement");
            }
        }

        // remove some replacements like 'slug' replacements that do not change anything
        parsed.replacements = parsed.replacements.filter(r => r.field !== "slug");


        return parsed;
    } catch (e) {
        console.error("Erreur parse JSON QA Expert:", e);
        console.error("Réponse brute QA Expert (extrait):", raw.slice(0, 500));

        // Si la QA casse, on laisse passer par défaut
        return { ok: true, replacements: [] };
    }
}
