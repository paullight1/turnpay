#!/usr/bin/env bash
# Runs the actual exchange services against a disposable local database and Kora Test Mode.
set -euo pipefail
set +x
cd "$(dirname "$0")/.."
if [[ "${NODE_ENV:-}" == production ]]; then
  echo "Run this from the local test checkout." >&2
  exit 1
fi
case "${KORA_EXCHANGE_PAYOUT_MODE:-REGULAR}" in
  REGULAR|REMITTANCE) ;;
  *) echo "Choose REGULAR or REMITTANCE, matching the deployed backend." >&2; exit 1 ;;
esac
# Keep the credential out of dependency installation and PostgreSQL subprocesses.
sandbox_secret=${KORA_SANDBOX_KEY:-}
unset KORA_SANDBOX_KEY
if [[ -z "$sandbox_secret" ]]; then
  read -rs -p "Kora test secret (hidden): " sandbox_secret
  echo
fi
if [[ ! "$sandbox_secret" =~ ^sk_test_[A-Za-z0-9_-]+$ ]]; then
  echo "A Kora Test Mode secret is required." >&2
  exit 1
fi
for binary in initdb pg_ctl createdb; do
  command -v "$binary" >/dev/null || { echo "Install local PostgreSQL tools first." >&2; exit 1; }
done
[[ -x node_modules/.bin/prisma ]] || npm ci
test_dir=$(mktemp -d /tmp/trustpay-kora-sandbox.XXXXXXXX)
cleanup() {
  pg_ctl -D "$test_dir/db" -m fast -w stop >/dev/null 2>&1 || true
  rm -rf -- "$test_dir"
}
trap cleanup EXIT
initdb -D "$test_dir/db" -A trust -U sandbox --locale=C -E UTF8 >/dev/null
pg_ctl -D "$test_dir/db" -l "$test_dir/postgres.log" -o "-k $test_dir -c listen_addresses=''" -w start >/dev/null
createdb -h "$test_dir" -U sandbox trustpay_financial_test_kora
export NODE_ENV=test
export FINANCIAL_TEST_DATABASE_URL="postgresql://sandbox@localhost/trustpay_financial_test_kora?host=$test_dir"
export DATABASE_URL="$FINANCIAL_TEST_DATABASE_URL"
./node_modules/.bin/prisma generate >/dev/null
./node_modules/.bin/prisma migrate deploy >/dev/null
KORA_SANDBOX_KEY="$sandbox_secret" TRUSTPAY_RUN_KORA_SANDBOX=yes npm run test:financial:e2e -- --runTestsByPath test/kora-exchange.financial.e2e-spec.ts -t 'Kora merchant sandbox'
