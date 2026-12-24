# The server only uses Bun built-ins ("bun", "node:path"), so the image needs
# no packages from npm and has no install step: the base image's Bun is the
# runtime. (The `bun` npm package, a devDependency, isn't needed at runtime;
# installing it would add a second ~100 MB Bun binary to the image.)
# If a runtime dependency is ever added, restore an install stage that copies
# a committed lockfile.
FROM oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a AS runner

WORKDIR /app

ENV NODE_ENV=production
# Published ports reach the container through its external interface, so the
# server's loopback-only default wouldn't be reachable from the host.
ENV BIND_ADDRESS=0.0.0.0

# Pick up Alpine security fixes that landed after the pinned base image was
# built (e.g. zlib CVE-2026-4738, fixed in 1.4-r0).
RUN apk upgrade --no-cache

# Create non-root user
RUN addgroup -S app && adduser -S app -G app

# Copy the application source
# (.dockerignore keeps .env, .git, host node_modules etc. out of the context)
COPY . ./

# Expose app port
EXPOSE 3000

# Health check via Bun itself, so the image doesn't need curl
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD bun -e "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

USER app

CMD ["bun", "run", "src/index.js"]
