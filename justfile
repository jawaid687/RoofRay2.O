set shell := ["bash", "-euo", "pipefail", "-c"]
set dotenv-load := true

export PATH := env_var('HOME') + "/.local/bin:" + env_var('PATH')

areas := "dhanmondi mirpur gulshan uttara"

default:
    @just --list

# uv sync (pipeline) + pnpm install (web)
setup:
    pnpm install
    cd pipeline && uv sync --extra ee
    if [ -f web/package.json ]; then cd web && pnpm install; fi

# full pipeline for one area
pipeline area:
    cd pipeline && uv run roofray run {{area}}

pipeline-all:
    for a in {{areas}}; do just pipeline $a; done

# run one stage: ingest|fuse|height|solar|shade|irradiance|export
stage stage area:
    cd pipeline && uv run roofray run {{area}} --stage {{stage}}

# web dev server against local data
dev:
    cd web && pnpm dev

# pytest + vitest
test:
    cd pipeline && uv run pytest
    if [ -f web/package.json ]; then cd web && pnpm test; fi

bench:
    cd pipeline && uv run python -m roofray.bench

build:
    cd web && pnpm build

deploy:
    @echo "deploy: not implemented yet (Cloudflare Pages + R2, day 7)"; exit 1
