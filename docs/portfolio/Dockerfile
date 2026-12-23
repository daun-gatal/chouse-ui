# Multi-stage build for Portfolio Site
FROM oven/bun:1-alpine AS builder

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
FROM oven/bun:1-alpine

# Patch base-image Alpine packages with explicit security floors matching the
# main production Dockerfile (OpenSSL, musl, zlib, and BusyBox fixes).
RUN apk upgrade --no-cache && \
    apk add --no-cache ca-certificates 'libcrypto3>=3.5.9-r2' 'libssl3>=3.5.9-r2' 'musl>=1.2.5-r13' 'musl-utils>=1.2.5-r13' 'zlib>=1.4-r0' 'busybox>=1.37.0-r24' 'busybox-binsh>=1.37.0-r24' 'ssl_client>=1.37.0-r24' && \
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
