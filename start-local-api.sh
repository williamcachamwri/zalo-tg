#!/usr/bin/env bash
# Khởi động Telegram Local Bot API Server
# Yêu cầu: telegram-bot-api binary đã build tại /usr/local/bin/telegram-bot-api

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Load env
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  # Parse dotenv as data, without evaluating shell expressions.
  cd "$SCRIPT_DIR"
  read_env() {
    node --env-file=.env -e 'process.stdout.write(process.env[process.argv[1]] || "")' "$1"
  }
  TG_API_ID=$(read_env TG_API_ID)
  TG_API_HASH=$(read_env TG_API_HASH)
  TGBOTAPI_DATA_DIR=$(read_env TGBOTAPI_DATA_DIR)
  TG_LOCAL_PORT=$(read_env TG_LOCAL_PORT)
fi

: "${TG_API_ID:?Missing TG_API_ID in .env}"
: "${TG_API_HASH:?Missing TG_API_HASH in .env}"

DATA_DIR="${TGBOTAPI_DATA_DIR:-$SCRIPT_DIR/data/bot-api}"
mkdir -p "$DATA_DIR"

PORT="${TG_LOCAL_PORT:-8081}"
echo "Starting Telegram Local Bot API on port $PORT ..."
exec telegram-bot-api \
  --api-id="$TG_API_ID" \
  --api-hash="$TG_API_HASH" \
  --local \
  --dir="$DATA_DIR" \
  --temp-dir="/tmp" \
  --http-port="$PORT" \
  --log="$DATA_DIR/bot-api.log" \
  --verbosity=1
