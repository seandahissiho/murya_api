import { prisma } from '../config/db';
import { CompetencyType, Level, UserQuizStatus } from '@prisma/client';
import { publishRedisRealtimeEvent } from '../config/redis';
import { litellmClient } from '../mci/llm/litellm-adapter';
import {
  articleOutputSchema,
  type ArticleOutput,
} from '../mci/schemas/article.schema';
import { realtimeBus } from '../realtime/realtimeBus';
import { getOwnedUserJobOrThrow } from './user_jobs.services';

export interface QuizContext {
  jobTitle: string;
  globalSummary: GlobalQuizSummary;
  competencies: CompetencySummary[];
  weakPoints: QuestionSummary[];
  strongPoints: QuestionSummary[];
}

export interface GlobalQuizSummary {
  quizTitle: string;
  jobTitle: string;
  totalScore: number;
  maxScore: number;
  percentage: number;
  completedAt: Date;
}

export interface CompetencySummary {
  competencyName: string;
  type: CompetencyType;
  level: Level;
  quizPercentage: number | null;
}

interface QuestionSummary {
  competencyName: string;
  questionText: string;
  userAnswer?: string[];
  freeTextAnswer?: string;
  correctAnswer?: string[];
}

const MAX_CONTEXT_QUESTION_LENGTH = 160;
const MAX_CONTEXT_ANSWERS_LENGTH = 160;
const TARGET_ARTICLE_WORDS = 650;
const MIN_ARTICLE_WORDS = 600;
const MAX_ARTICLE_WORDS = 700;
const MAX_ARTICLE_OUTPUT_TOKENS = 1200;
const MAX_ARTICLE_METADATA_OUTPUT_TOKENS = 220;
const MAX_ARTICLE_TITLE_LENGTH = 45;
const MAX_ARTICLE_DESCRIPTION_LENGTH = 160;
const ARTICLE_READING_WORDS_PER_MINUTE = 180;
const MIN_ARTICLE_DURATION_SECONDS = 180;

function normalizeLangCode(value?: string | null): string | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.toLowerCase();
}

function getBaseLang(value?: string | null): string | null {
  const normalized = normalizeLangCode(value);
  if (!normalized) {
    return null;
  }
  return normalized.split('-')[0];
}

async function resolveArticleLanguage(
  userId: string,
  requestLang?: string | null,
): Promise<string> {
  const normalizedRequest = normalizeLangCode(requestLang);
  if (normalizedRequest) {
    return normalizedRequest;
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { preferredLangCode: true },
  });
  const normalizedUser = normalizeLangCode(user?.preferredLangCode);
  return normalizedUser || 'fr';
}

function truncateText(
  value: string | null | undefined,
  maxLength: number,
): string {
  const text = (value ?? '').trim();
  if (!text || text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength - 1)}…`;
}

function formatAnswerList(values?: string[], fallback = 'non renseignée') {
  const text = (values ?? [])
    .map((v) => v.trim())
    .filter(Boolean)
    .join(', ');
  return text || fallback;
}

function stripMarkdownCodeFences(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('```')) {
    return trimmed;
  }

  return trimmed
    .replace(/^```(?:markdown|md)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function estimateReadingDurationSeconds(markdown: string): number {
  const wordCount = markdown
    .split(/\s+/u)
    .map((word) => word.trim())
    .filter(Boolean).length;

  if (wordCount === 0) {
    return 240;
  }

  return Math.max(
    MIN_ARTICLE_DURATION_SECONDS,
    Math.round((wordCount / ARTICLE_READING_WORDS_PER_MINUTE) * 60),
  );
}

const getArticlePromptUserSide = (quizContext: QuizContext, lang: string) => {
  const resolvedLang = normalizeLangCode(lang) || 'fr';
  const baseLang = getBaseLang(resolvedLang) || 'fr';

  const frenchPrompt = () => {
    const systemPrompt = `
Tu es un expert pédagogique.
Tu écris des articles d'apprentissage clairs, précis et progressifs pour aider un utilisateur à progresser sur un métier.
Tu t'appuies sur le contexte fourni pour expliquer les points faibles avec des exemples concrets.
Tu dois produire un article COMPLET en Markdown, sans intro de type "En tant que modèle de langage", etc.
`;
    const userPrompt = `
Génère un article pédagogique court en **Markdown** pour aider l'utilisateur à progresser sur le métier : "${quizContext?.globalSummary?.jobTitle}".

Contexte du quiz:
- Titre du quiz : ${quizContext.globalSummary.quizTitle}
- Score : ${quizContext.globalSummary.totalScore} / ${quizContext.globalSummary.maxScore} (${quizContext.globalSummary.percentage}%)

Compétences faibles (top 3):
${quizContext.competencies
  .slice(0, 3)
  .map(
    (c) =>
      `- ${c.competencyName} (${c.type}, niveau ${c.level}) : ${c.quizPercentage}%`,
  )
  .join('\n')}

Questions difficiles (max 3):
${quizContext.weakPoints
  .slice(0, 3)
  .map(
    (q) =>
      `- [${q.competencyName}] ${truncateText(q.questionText, MAX_CONTEXT_QUESTION_LENGTH)} (réponse: ${truncateText(q.freeTextAnswer || formatAnswerList(q.userAnswer), MAX_CONTEXT_ANSWERS_LENGTH)}${(q.correctAnswer ?? []).length > 0 ? ` | attendu: ${truncateText(formatAnswerList(q.correctAnswer), MAX_CONTEXT_ANSWERS_LENGTH)}` : ''})`,
  )
  .join('\n')}

Questions bien réussies (max 2):
${quizContext.strongPoints
  .slice(0, 2)
  .map(
    (q) =>
      `- [${q.competencyName}] ${truncateText(q.questionText, MAX_CONTEXT_QUESTION_LENGTH)}`,
  )
  .join('\n')}

Contraintes pour l'article :
- Format : Markdown uniquement.
- Ne répète pas le titre de l'article dans le Markdown.
- Longueur : environ ${TARGET_ARTICLE_WORDS} mots (entre ${MIN_ARTICLE_WORDS} et ${MAX_ARTICLE_WORDS} mots).
- Ton clair, concret, motivant.
- Analyse 2 erreurs probables à partir des questions difficiles (sans parler de quiz).
- Explique la bonne logique ou méthode attendue pour chaque erreur.
- Propose un mini-plan d'entraînement en 3 actions très concrètes.
- Évite les généralités vagues, privilégie des conseils actionnables.
- Ne mentionne pas le quiz ni la base de données.
`;

    return { systemPrompt, userPrompt };
  };

  const englishPrompt = (targetLang?: string) => {
    const languageLine =
      targetLang && getBaseLang(targetLang) !== 'en'
        ? `\nWrite the full article in the following language: ${targetLang}.`
        : '';
    const systemPrompt = `
You are an expert educator.
You write clear, precise, progressive learning articles to help a user improve at a job.
You use the provided context to explain weak points with concrete examples.
You must produce a COMPLETE Markdown article, without intros like "As a language model", etc.${languageLine}
`;
    const userPrompt = `
Generate a short pedagogical article in **Markdown** to help the user improve at the job: "${quizContext?.globalSummary?.jobTitle}".

Quiz context:
- Quiz title: ${quizContext.globalSummary.quizTitle}
- Score: ${quizContext.globalSummary.totalScore} / ${quizContext.globalSummary.maxScore} (${quizContext.globalSummary.percentage}%)

Weak competencies (top 3):
${quizContext.competencies
  .slice(0, 3)
  .map(
    (c) =>
      `- ${c.competencyName} (${c.type}, level ${c.level}): ${c.quizPercentage}%`,
  )
  .join('\n')}

Difficult questions (max 3):
${quizContext.weakPoints
  .slice(0, 3)
  .map(
    (q) =>
      `- [${q.competencyName}] ${truncateText(q.questionText, MAX_CONTEXT_QUESTION_LENGTH)} (answer: ${truncateText(q.freeTextAnswer || formatAnswerList(q.userAnswer, 'not provided'), MAX_CONTEXT_ANSWERS_LENGTH)}${(q.correctAnswer ?? []).length > 0 ? ` | expected: ${truncateText(formatAnswerList(q.correctAnswer, 'not provided'), MAX_CONTEXT_ANSWERS_LENGTH)}` : ''})`,
  )
  .join('\n')}

Well-answered questions (max 2):
${quizContext.strongPoints
  .slice(0, 2)
  .map(
    (q) =>
      `- [${q.competencyName}] ${truncateText(q.questionText, MAX_CONTEXT_QUESTION_LENGTH)}`,
  )
  .join('\n')}

Article constraints:
- Format: Markdown only.
- Do not repeat the article title in the Markdown body.
- Length: about ${TARGET_ARTICLE_WORDS} words (between ${MIN_ARTICLE_WORDS} and ${MAX_ARTICLE_WORDS} words).
- Tone: clear, concrete, encouraging.${targetLang && getBaseLang(targetLang) !== 'en' ? `\n- Write the article in the following language: ${targetLang}.` : ''}
- Analyze 2 likely errors based on the difficult questions (do not mention a quiz).
- Explain the correct logic or expected method for each error.
- Propose a mini training plan in 3 very concrete actions.
- Avoid vague generalities, prioritize actionable advice.
- Do not mention the quiz nor the database.
`;

    return { systemPrompt, userPrompt };
  };

  if (baseLang === 'fr') {
    return frenchPrompt();
  }
  if (baseLang === 'en') {
    return englishPrompt();
  }
  return englishPrompt(resolvedLang);
};

const buildFallbackArticle = (
  quizContext: QuizContext,
  lang: string,
): GeneratedArticle => {
  const resolvedLang = normalizeLangCode(lang) || 'fr';
  const isFrench = (getBaseLang(resolvedLang) || 'fr') === 'fr';
  const weakCompetencies = quizContext.competencies.slice(0, 3);
  const weakQuestions = quizContext.weakPoints.slice(0, 2);

  const title = isFrench
    ? `Plan de progression - ${quizContext.globalSummary.jobTitle}`
    : `Progress plan - ${quizContext.globalSummary.jobTitle}`;
  const description = isFrench
    ? `Synthèse pédagogique pour progresser sur ${quizContext.globalSummary.jobTitle}.`
    : `Learning summary to improve on ${quizContext.globalSummary.jobTitle}.`;

  const markdown = isFrench
    ? [
        `## Ce qu'il faut renforcer`,
        weakCompetencies.length > 0
          ? weakCompetencies
              .map(
                (competency) =>
                  `- **${competency.competencyName}** : consolider les fondamentaux et revoir les cas pratiques liés à ce point.`,
              )
              .join('\n')
          : "- Revoir les fondamentaux techniques du parcours et s'exercer sur des cas simples.",
        '',
        '## Erreurs probables a corriger',
        weakQuestions.length > 0
          ? weakQuestions
              .map(
                (question, index) =>
                  `${index + 1}. **${question.competencyName}** : ${truncateText(question.questionText, 140)}. Reprendre la methode attendue, identifier l'indice utile dans l'enonce et verifier la logique de la reponse avant validation.`,
              )
              .join('\n')
          : "1. Reprendre une methode simple d'analyse du probleme avant de choisir une action.\n2. Verifier les hypotheses techniques et les contraintes avant de valider une reponse.",
        '',
        "## Plan d'entrainement",
        '1. Revoir un concept cle du parcours puis reformuler la bonne methode en une phrase.',
        "2. S'entrainer sur un mini cas pratique en expliquant chaque etape a voix haute.",
        '3. Noter les erreurs a eviter et les verifier avant la prochaine evaluation.',
      ].join('\n')
    : [
        '## Key areas to strengthen',
        weakCompetencies.length > 0
          ? weakCompetencies
              .map(
                (competency) =>
                  `- **${competency.competencyName}**: revisit the fundamentals and practice realistic scenarios around this skill.`,
              )
              .join('\n')
          : '- Review the track fundamentals and practice on simple real-world scenarios.',
        '',
        '## Likely mistakes to correct',
        weakQuestions.length > 0
          ? weakQuestions
              .map(
                (question, index) =>
                  `${index + 1}. **${question.competencyName}**: ${truncateText(question.questionText, 140)}. Rebuild the expected method, identify the useful signal in the prompt, and verify the reasoning before validating the answer.`,
              )
              .join('\n')
          : '1. Rebuild a simple analysis method before choosing an action.\n2. Check the technical assumptions and constraints before confirming the answer.',
        '',
        '## Practice plan',
        '1. Review one key concept and restate the correct method in one sentence.',
        '2. Practice on a short scenario while explaining each step out loud.',
        '3. Write down the mistakes to avoid and check them before the next assessment.',
      ].join('\n');

  return {
    title,
    description,
    markdown,
    estimatedDurationSeconds: 240,
  };
};

const getLastQuizForUserJob = async (userJobId: string) => {
  const lastUserQuiz = await prisma.userQuiz.findFirst({
    where: { userJobId, status: UserQuizStatus.COMPLETED },
    orderBy: { completedAt: 'desc' },
    include: {
      quiz: { include: { job: true } },
      answers: {
        include: {
          question: { include: { competency: true, responses: true } },
          options: { include: { response: true } },
        },
      },
      competencyHistories: {
        include: {
          userJobCompetency: { include: { competency: true } },
        },
      },
    },
  });

  return lastUserQuiz;
};

export const generateMarkdownArticleForLastQuiz = async (
  userJobId: string,
  userId: string,
  lang?: string,
  options: { notify?: boolean; requestId?: string | null } = {},
): Promise<any> => {
  const userJob = await getOwnedUserJobOrThrow(userId, userJobId, {
    select: { id: true, jobFamily: true },
  });

  const lastUserQuiz = await getLastQuizForUserJob(userJob.id);

  if (!lastUserQuiz) {
    return 'Aucun quiz complété trouvé pour ce poste.';
  }

  const globalSummary: GlobalQuizSummary = {
    quizTitle: lastUserQuiz.quiz.title ?? 'Évaluation',
    jobTitle:
      lastUserQuiz.quiz.job?.title ??
      userJob?.jobFamily?.name ??
      'Famille de métiers',
    totalScore: lastUserQuiz.totalScore,
    maxScore: lastUserQuiz.maxScore,
    percentage: lastUserQuiz.percentage,
    completedAt: lastUserQuiz.completedAt,
  } as GlobalQuizSummary;

  const competenciesSummary: CompetencySummary[] =
    lastUserQuiz.competencyHistories
      .map((h) => ({
        competencyName: h.userJobCompetency.competency.name,
        type: h.userJobCompetency.competency.type,
        level: h.userJobCompetency.competency.level,
        quizPercentage: h.percentage,
      }))
      .sort((a, b) => (a.quizPercentage ?? 0) - (b.quizPercentage ?? 0));

  const weakQuestions: QuestionSummary[] = lastUserQuiz.answers
    .filter((a) => !a.isCorrect)
    // .slice(0, 5)
    .map((a) => ({
      competencyName: a.question.competency.name,
      questionText: a.question.text,
      userAnswer: a.options.map((o) => o.response.text).filter(Boolean),
      freeTextAnswer: a.freeTextAnswer ?? undefined,
      correctAnswer: a.question.responses
        .filter((r) => r.isCorrect)
        .map((r) => r.text)
        .filter(Boolean),
    }));

  const strongQuestions: QuestionSummary[] = lastUserQuiz.answers
    .filter((a) => a.isCorrect)
    // .slice(0, 5)
    .map((a) => ({
      competencyName: a.question.competency.name,
      questionText: a.question.text,
    }));

  const quizContext: QuizContext = {
    jobTitle: globalSummary.jobTitle,
    globalSummary: globalSummary,
    competencies: competenciesSummary,
    weakPoints: weakQuestions,
    strongPoints: strongQuestions,
  };

  const resolvedLang = await resolveArticleLanguage(userId, lang);
  const { systemPrompt, userPrompt } = getArticlePromptUserSide(
    quizContext,
    resolvedLang,
  );

  let article = await callAIForArticle(
    systemPrompt,
    userPrompt,
    quizContext,
    resolvedLang,
  );
  if (!article) {
    console.warn('[post-quiz-article] falling back to template article', {
      userJobId,
      userId,
      lang: resolvedLang,
    });
    article = buildFallbackArticle(quizContext, resolvedLang);
  }

  const createdResource = await saveLearningResourceFromArticle(
    userJob.id,
    userId,
    article,
    quizContext,
    resolvedLang,
    options,
  );

  return await prisma.learningResource.findUnique({
    where: {
      id: createdResource.id,
    },
    include: {
      createdBy: true,
    },
  });
};

type GeneratedArticle = ArticleOutput;
type ArticleMetadata = Pick<
  ArticleOutput,
  'title' | 'description' | 'estimatedDurationSeconds'
>;

const articleMetadataSchema = articleOutputSchema.pick({
  title: true,
  description: true,
  estimatedDurationSeconds: true,
});

function buildArticleMetadataFallback(
  quizContext: QuizContext,
  lang: string,
  markdown: string,
): ArticleMetadata {
  const resolvedLang = normalizeLangCode(lang) || 'fr';
  const isFrench = (getBaseLang(resolvedLang) || 'fr') === 'fr';
  const weakCompetencies = quizContext.competencies
    .slice(0, 2)
    .map((competency) => competency.competencyName)
    .filter(Boolean);
  const titlePrefix = isFrench ? 'Plan de progression' : 'Progress plan';
  const fallbackDescription = isFrench
    ? `Synthese pedagogique pour progresser sur ${quizContext.globalSummary.jobTitle}.`
    : `Learning summary to improve on ${quizContext.globalSummary.jobTitle}.`;
  const description =
    weakCompetencies.length > 0
      ? isFrench
        ? `Priorites: ${weakCompetencies.join(', ')} pour progresser sur ${quizContext.globalSummary.jobTitle}.`
        : `Focus areas: ${weakCompetencies.join(', ')} to improve on ${quizContext.globalSummary.jobTitle}.`
      : fallbackDescription;

  return {
    title: truncateText(
      `${titlePrefix} - ${quizContext.globalSummary.jobTitle}`,
      MAX_ARTICLE_TITLE_LENGTH,
    ),
    description: truncateText(description, MAX_ARTICLE_DESCRIPTION_LENGTH),
    estimatedDurationSeconds: estimateReadingDurationSeconds(markdown),
  };
}

async function generateArticleMetadata(
  markdown: string,
  quizContext: QuizContext,
  lang: string,
): Promise<ArticleMetadata> {
  const fallback = buildArticleMetadataFallback(quizContext, lang, markdown);
  const resolvedLang = normalizeLangCode(lang) || 'fr';
  const baseLang = getBaseLang(resolvedLang) || 'fr';
  const systemPrompt =
    baseLang === 'fr'
      ? `
Tu génères des métadonnées courtes et utiles pour une ressource pédagogique.
Tu réponds UNIQUEMENT avec un objet JSON valide.
`
      : `
You generate short, useful metadata for a learning resource.
You must answer ONLY with a valid JSON object.
`;
  const userPrompt =
    baseLang === 'fr'
      ? `
À partir de l'article Markdown ci-dessous, génère :
- un titre de 45 caractères max,
- une description courte (1-2 phrases),
- une durée de lecture réaliste en secondes dans "estimatedDurationSeconds".

Contraintes :
- Le titre et la description doivent être en ${resolvedLang}.
- Réponds uniquement avec un objet JSON valide de la forme {"title": "...", "description": "...", "estimatedDurationSeconds": 0}.

Article Markdown :
${markdown}
`
      : `
From the Markdown article below, generate:
- a title with a maximum of 45 characters,
- a short description (1-2 sentences),
- a realistic reading duration in seconds in "estimatedDurationSeconds".

Constraints:
- The title and description must be in ${resolvedLang}.
- Reply only with a valid JSON object shaped like {"title": "...", "description": "...", "estimatedDurationSeconds": 0}.

Markdown article:
${markdown}
`;

  try {
    return await litellmClient.chatStructured(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      articleMetadataSchema,
      {
        model: process.env.LITELLM_CHAT_MODEL ?? process.env.OPENAI_MODEL,
        temperature: 0.2,
        maxTokens: MAX_ARTICLE_METADATA_OUTPUT_TOKENS,
      },
    );
  } catch (err) {
    const reason =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.warn(
      '[post-quiz-article] metadata generation failed, using local fallback',
      reason,
    );
    return fallback;
  }
}

async function callAIForArticle(
  systemPrompt: string,
  userPrompt: string,
  quizContext: QuizContext,
  lang: string,
): Promise<GeneratedArticle | null> {
  const baseInstructions = `
Consignes de sortie :
- Réponds UNIQUEMENT avec l'article complet en Markdown valide.
- Ne renvoie ni JSON, ni texte avant ou après l'article.
- N'utilise pas de bloc de code Markdown autour de l'article.`;

  const finalUserPrompt = `${userPrompt}
${baseInstructions}`;

  try {
    const rawMarkdown = await litellmClient.chat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: finalUserPrompt },
      ],
      {
        model: process.env.LITELLM_CHAT_MODEL ?? process.env.OPENAI_MODEL,
        temperature: 0.4,
        maxTokens: MAX_ARTICLE_OUTPUT_TOKENS,
      },
    );

    const markdown = stripMarkdownCodeFences(rawMarkdown);
    if (!markdown) {
      throw new Error('LLM returned an empty article response');
    }

    const metadata = await generateArticleMetadata(markdown, quizContext, lang);
    return {
      ...metadata,
      markdown,
    };
  } catch (err) {
    console.error('Article generation failed', err);
    return null;
  }
}

async function publishArticleReadyEvent(
  userId: string,
  payload: {
    resourceId: string;
    requestId?: string | null;
    userJobId: string;
    scope: string;
    type: string;
    title: string;
    description: string | null;
    auto_display: boolean;
  },
) {
  const published = await publishRedisRealtimeEvent({
    userId,
    eventType: 'content.available',
    payload,
  });

  if (!published) {
    realtimeBus.publishToUser(userId, 'content.available', payload);
  }
}

async function saveLearningResourceFromArticle(
  userJobId: string,
  userId: string,
  article: GeneratedArticle,
  quizContext: any,
  lang: string,
  options: { notify?: boolean; requestId?: string | null } = {},
) {
  // Titre simple basé sur le job + date ou score
  const fallbackTitle = `Plan d'apprentissage personnalisé - ${quizContext.globalSummary.jobTitle}`;
  const fallbackDescription = `Article généré à partir de la dernière évaluation (${quizContext.globalSummary.percentage}% de réussite).`;
  const title = article.title || fallbackTitle;
  const description = article.description || fallbackDescription;

  // On récupère le UserJob pour avoir le jobId
  const userJob = await prisma.userJob.findUnique({
    where: { id: userJobId },
    select: { jobId: true, jobFamilyId: true },
  });

  if (!userJob) {
    throw new Error(
      'UserJob introuvable lors de la sauvegarde de la ressource.',
    );
  }

  const resource = await prisma.learningResource.create({
    data: {
      scope: 'USER_JOB',
      type: 'ARTICLE',
      source: 'AI_GENERATED',
      title,
      description,
      content: article.markdown,
      languageCode: lang,
      estimatedDuration: article.estimatedDurationSeconds,
      metadata: options.requestId
        ? { requestId: options.requestId }
        : undefined,
      // userJobId,
      // jobId: userJob.jobId,
      userJob: {
        connect: { id: userJobId },
      },
      ...(userJob.jobId
        ? { job: { connect: { id: userJob.jobId } } }
        : userJob.jobFamilyId
          ? { jobFamily: { connect: { id: userJob.jobFamilyId } } }
          : {}),
      createdBy: {
        connect: { id: userId },
      },
    },
  });

  if (options.notify ?? true) {
    await publishArticleReadyEvent(userId, {
      resourceId: resource.id,
      requestId: options.requestId ?? null,
      userJobId,
      scope: resource.scope,
      type: resource.type,
      title: resource.title,
      description: resource.description,
      auto_display: true,
    });
  }

  return resource;
}

// generateMarkdownArticleForLastQuiz("623cfcd5-4a24-4cdf-b16f-52c8a46be6d6", "0783aad4-54b1-4dd6-945a-197033995605").then(article => {
//     console.log(article);
// });
