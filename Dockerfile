FROM node:20-bookworm AS build
WORKDIR /app

# Installe dépendances
COPY package*.json ./
RUN npm ci

# Copie le code et build
COPY . .
RUN npm run build

FROM node:20-bookworm
WORKDIR /app
ENV NODE_ENV=production

# ✅ pour que Prisma détecte OpenSSL 3 correctement
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

RUN apt-get update -y && apt-get install -y openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*


# Copie runtime (prod)
COPY --from=build /app/package*.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/edlab ./edlab
COPY --from=build /app/uploads ./uploads

# Cloud Run écoute PORT (souvent 8080)
EXPOSE 8080

CMD ["node", "dist/src/index.js"]
