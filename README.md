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
- en Docker Compose, `backend`, `mci-worker` et `litellm` lisent `murya_backend/.env`
- `backend` sert l'API (`RUN_HTTP=1`, `RUN_WORKERS=0`) et `mci-worker` exécute les workers (`RUN_HTTP=0`, `RUN_WORKERS=1`)
- `AI_PROVIDER` pilote maintenant le provider LiteLLM derrière les alias `murya-chat`, `murya-chat-fast` et `murya-embed`
- providers supportés via Compose : `mistral`, `gemini`, `openai`
- la clé correspondante au provider choisi doit être définie dans `murya_backend/.env` : `MISTRAL_API_KEY`, `GEMINI_API_KEY` ou `OPENAI_API_KEY`
- tu peux surcharger les modèles réellement utilisés avec `LITELLM_PROVIDER_CHAT_MODEL`, `LITELLM_PROVIDER_FAST_MODEL` et `LITELLM_PROVIDER_EMBED_MODEL`
- les jobs MCI publient leurs événements SSE via Redis depuis le worker
- la génération `PODCAST` / `VIDEO` requiert aussi `ELEVENLABS_EU_*` et `OVH_OBJECT_STORAGE_*`
- `pgcrypto` est créé par la migration Prisma initiale `prisma/migrations/20260208_00_init/migration.sql`
