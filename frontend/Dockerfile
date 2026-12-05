# Multi-stage build for the Next.js app. Built from the repository root (`docker build -f frontend/Dockerfile .`):
# Railway builds every service from the root so every push to main deploys all of them (docs/deployment/RAILWAY.md).

# Stage 1: Dependencies
FROM node:24-slim AS deps
WORKDIR /app

# Copy package files
COPY frontend/package.json frontend/package-lock.json ./

# Install dependencies (Standard version)
RUN npm ci

# Stage 2: Builder
FROM node:24-slim AS builder
WORKDIR /app

# Install OpenSSL for Prisma
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

# Copy dependencies from deps stage
COPY --from=deps /app/node_modules ./node_modules

# Copy source code
COPY frontend/ .

# Generate Prisma Client
RUN npx prisma generate

# Build Next.js application
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# Stage 3: Runner
FROM node:24-slim AS runner
WORKDIR /app

# Install OpenSSL for Prisma (Required for runtime)
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Prisma CLI for `prisma migrate deploy` (Railway runs it as the pre-deploy command). The
# standalone build has only the client, so install the CLI at the locked version on its own.
COPY frontend/package-lock.json /tmp/package-lock.json
RUN mkdir -p /opt/prisma && cd /opt/prisma \
    && npm install --no-save --no-audit --no-fund \
       "prisma@$(node -p "require('/tmp/package-lock.json').packages['node_modules/prisma'].version")" \
    && ./node_modules/.bin/prisma --version \
    && rm /tmp/package-lock.json && npm cache clean --force
ENV PATH=/opt/prisma/node_modules/.bin:$PATH

# Create non-root user for security
RUN groupadd --system --gid 1001 nodejs
RUN useradd --system --uid 1001 nextjs

# Copy necessary files from builder
# Note: Ensure "output: 'standalone'" is in your next.config.js
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# Static files (product screenshots for the sign in page)
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

# Copy Prisma schema/migrations
COPY --from=builder --chown=nextjs:nodejs /app/prisma ./prisma

# The sample course bundle (sample-course/README.md); the folder is always in the repository, so this never fails
COPY --from=builder --chown=nextjs:nodejs /app/sample-course ./sample-course

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

CMD ["node", "server.js"]