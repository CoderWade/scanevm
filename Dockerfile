# scanevm Web 自托管镜像：Rust API + 前端静态产物。
#
# 构建：docker build -t scanevm-web:local .
# 运行：docker run -p 127.0.0.1:8100:8100 --env-file .env scanevm-web:local

# ---------- 1) Web 前端 + 服务端反编译 runner ----------
FROM node:24-bookworm-slim AS web-build
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
# 产物：web/dist（SPA + worker 资产）与 web/server-dist（Node 反编译 runner）
RUN npm run build

# ---------- 2) Rust API ----------
FROM rust:1.100-slim-bookworm AS api-build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
# 依赖按 Cargo.lock 构建（evmole 0.10.2 使用了 unstable btree_extract_if，需 Rust 1.100+；锁定 bookworm 与 runtime 同 glibc）
RUN cargo build --release --locked --bin scanevm-api

# ---------- 3) Runtime（Node 24 提供内部反编译 runner 运行时；Rust API 主进程） ----------
FROM node:24-bookworm-slim AS runtime
RUN useradd -r -u 10001 -m -d /home/scanevm scanevm
WORKDIR /app
COPY --from=api-build /src/target/release/scanevm-api /usr/local/bin/scanevm-api
COPY --from=web-build /web/dist /app/web/dist
COPY --from=web-build /web/server-dist /app/server-dist
COPY --from=web-build /web/server /app/server
RUN mkdir -p /data/cache && chown -R scanevm:scanevm /data
ENV SCANEVM_HOST=0.0.0.0 \
    SCANEVM_PORT=8100 \
    SCANEVM_STATIC_DIR=/app/web/dist \
    SCANEVM_CACHE_DIR=/data/cache \
    SCANEVM_DECOMPILE_RUNNER=/app/server-dist/decompile-runner.mjs \
    SCANEVM_DECOMPILE_BOOTSTRAP=/app/server/decompile-worker-bootstrap.cjs \
    SCANEVM_NODE_BIN=node \
    COOKIE_SECURE=true
USER scanevm
EXPOSE 8100
ENTRYPOINT ["/usr/local/bin/scanevm-api"]
