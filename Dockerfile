# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS builder
# Easypanel passes GIT_SHA as a build argument for Git-backed services.
ARG GIT_SHA
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY . .
RUN node scripts/generate-shopvax-tour.mjs
RUN npm run build
# Persist the actual source revision in the image; never trust a hand-entered runtime value.
RUN if [ -n "$GIT_SHA" ]; then printf '%s' "$GIT_SHA" > /app/dist/shopvax-release-sha.txt; fi

FROM node:22-bookworm-slim AS runner
# PDF text/images and OCR fallback for scanned wholesale catalogs.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      poppler-utils tesseract-ocr tesseract-ocr-por tesseract-ocr-eng util-linux \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
ENV PORT=80
ENV PDF_OCR_ENGINE=tesseract
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY server ./server
# Read-only diagnostic for imports; never starts automatically.
COPY scripts/diagnose-facilzap-import.mjs ./scripts/diagnose-facilzap-import.mjs
# Opt-in WebP media backfill. Does not run automatically on deployment.
COPY scripts/backfill-media-variants.mjs ./scripts/backfill-media-variants.mjs
# One-time Mama import: copy only the approved entrypoint and its public link manifest.
# This does not execute during build or application startup.
COPY scripts/import-mama-once.mjs ./scripts/import-mama-once.mjs
COPY scripts/import-pijamma-once.mjs ./scripts/import-pijamma-once.mjs
COPY scripts/import-pijamma-feed.mjs ./scripts/import-pijamma-feed.mjs
COPY scripts/repair-pijamma-media.mjs ./scripts/repair-pijamma-media.mjs
COPY scripts/mama-public-album-links.mjs ./scripts/mama-public-album-links.mjs
COPY scripts/mama-import-remaining-plan.mjs ./scripts/mama-import-remaining-plan.mjs
# Tesseract OCR + Poppler stay in the main Node container; no Python ML runtime.
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1/health').then(async r=>{const h=await r.json();if(!r.ok||h.ok!==true||h.database!==true)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "--import", "./server/brand-compat-hooks.mjs", "--import", "./server/security-hooks.mjs", "--import", "./server/performance-hooks.mjs", "--import", "./server/seo-routes-hooks.mjs", "--import", "./server/metrics-hooks.mjs", "--import", "./server/stripe-billing-hooks.mjs", "--import", "./server/startup-write-serialization-hooks.mjs", "--import", "./server/api-json-hooks.mjs", "--import", "./server/phase4-schema-gate-hooks.mjs", "--import", "./server/phase4-integrations-hooks.mjs", "--import", "./server/phase4-public-config-hooks.mjs", "--import", "./server/phase4-order-events-hooks.mjs", "--import", "./server/phase5-launch-hooks.mjs", "--import", "./server/phase3-route-bridge-hooks.mjs", "--import", "./server/onboarding-growth-hooks.mjs", "--import", "./server/referral-partner-hooks.mjs", "--import", "./server/phase3-growth-hooks.mjs", "--import", "./server/phase3-checkout-hooks.mjs", "--import", "./server/analytics-features-hooks.mjs", "--import", "./server/team-features-hooks.mjs", "--import", "./server/commercial-config-hooks.mjs", "--import", "./server/catalog-order-lock-fix.mjs", "--import", "./server/phase2-compat-hooks.mjs", "--import", "./server/phase2-operation-hooks.mjs", "--import", "./server/phase2-public-config-hooks.mjs", "--import", "./server/catalog-features-hooks.mjs", "--import", "./server/business-features-hooks.mjs", "--import", "./server/platform-hooks.mjs", "--import", "./server/plan-limits-hooks.mjs", "--import", "./server/signup-plan-hooks.mjs", "--import", "./server/google-auth-hooks.mjs", "--import", "./server/buyer-whatsapp-auth-hooks.mjs", "--import", "./server/phase1-product-media-hooks.mjs", "--import", "./server/scanner-hooks.mjs", "--import", "./server/scanner-publish-hooks.mjs", "--import", "./server/social-network-hooks.mjs", "--import", "./server/social-feed-ranking-hooks.mjs", "--import", "./server/social-commerce-hooks.mjs", "--import", "./server/buyer-discovery-hooks.mjs", "--import", "./server/social-analytics-hooks.mjs", "--import", "./server/public-protection-hooks.mjs", "--import", "./server/page-metadata-hooks.mjs", "server/app.mjs"]
