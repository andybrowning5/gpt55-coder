#!/usr/bin/env bash
# Sync the ChatGPT/Codex subscription token from Codex CLI's auth file into
# the Primordial key vault, so gpt55-coder runs bill your ChatGPT plan
# instead of a pay-per-use API key.
#
# Codex CLI rotates the token (~every 8 days when used). Re-run this script
# if the agent starts failing with 401s. Running any codex command first
# (e.g. `codex login status`) refreshes a stale token.
set -euo pipefail

AUTH_FILE="${CODEX_HOME:-$HOME/.codex}/auth.json"
if [[ ! -f "$AUTH_FILE" ]]; then
  echo "No $AUTH_FILE found. Sign in first: codex login" >&2
  exit 1
fi

TOKEN=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['tokens']['access_token'])" "$AUTH_FILE")
primordial keys add chatgpt-codex "$TOKEN" --key-id chatgpt-codex
echo "Synced Codex subscription token into Primordial (provider: chatgpt-codex)."
