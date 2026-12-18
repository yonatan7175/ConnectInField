#!/usr/bin/env bash
# Serves the lab at http://localhost:8642 (ES modules need http, not file://). No caching.
#   ./serve.sh        this computer only
#   ./serve.sh --lan  also reachable from other computers on the same network
#                     (open it on the receiver at localhost: browsers only allow the
#                      microphone on localhost or https, so the other laptop sends)
cd "$(dirname "$0")" && exec python3 tools/devserver.py "${PORT:-8642}" "$@"
