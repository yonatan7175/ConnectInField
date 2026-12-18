#!/usr/bin/env bash
# Runs a test page in headless Chrome against the local server (start it with ./serve.sh).
# Usage: tests/run.sh [page-with-query]   default: tests/index.html
PORT="${PORT:-8642}"
PAGE="${1:-tests/index.html}"
PROFILE="$(mktemp -d)"
trap 'rm -rf "$PROFILE"' EXIT
google-chrome --headless=new --disable-gpu --no-sandbox --user-data-dir="$PROFILE" --virtual-time-budget=600000 \
  --dump-dom "http://localhost:${PORT}/${PAGE}" 2>/dev/null \
  | sed -n '/<pre id="out">/,/<\/pre>/p' | sed -e 's/<[^>]*>//g' -e 's/&amp;/\&/g' -e 's/&lt;/</g' -e 's/&gt;/>/g'
