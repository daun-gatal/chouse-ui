# Multi-stage build for Portfolio Site
FROM oven/bun:1-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f AS builder

WORKDIR /app

# Copy package files
COPY package.json bun.lock ./

# Install dependencies
RUN bun install --frozen-lockfile

# Copy source files
COPY . .

# Build the application (outputs to /app/dist)
RUN bun run build

# Production stage - simple static file server with Bun
FROM oven/bun:1-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f

# Patch base-image Alpine packages with explicit security floors matching the
# main production Dockerfile (OpenSSL, musl, zlib, and BusyBox fixes). The base is
# pinned to the same Alpine 3.22 digest: the floating tag has moved to 3.23, which
# does not have the BusyBox fix for CVE-2026-124747 yet.
RUN apk upgrade --no-cache && \
    apk add --no-cache ca-certificates 'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'musl>=1.2.5-r13' 'musl-utils>=1.2.5-r13' 'zlib>=1.4-r0' 'busybox>=1.37.0-r24' 'busybox-binsh>=1.37.0-r24' 'ssl_client>=1.37.0-r24' && \
    update-ca-certificates

WORKDIR /app

# Copy built files from builder
COPY --from=builder /app/dist ./public

# Copy server script
COPY server.js ./server.js

# Expose port
EXPOSE 3000

# Start the server
CMD ["bun", "run", "server.js"]
