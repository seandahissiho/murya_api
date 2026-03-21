# murya_api

## Phase 1 runtime

La Phase 1 attend désormais :

- PostgreSQL
- Redis
- LiteLLM sur une API OpenAI-compatible
- Qdrant pour la recherche vectorielle KB
- un service de génération de quiz accessible via `QUIZ_GENERATION_URL`

Les variables d'environnement minimales sont documentées dans [`.env.example`](/Users/sean/WebstormProjects/murya/murya_backend/.env.example).

Points importants :

- la recherche KB ne fait plus de fallback cosine en mémoire : Qdrant doit être joignable
- les appels LLM passent par `src/mci/llm/litellm-adapter.ts` avec timeout + retry
- les jobs MCI publient leurs événements SSE via Redis depuis le worker
