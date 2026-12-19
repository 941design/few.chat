#!/usr/bin/env bash
# Audit an already running site without rebuilding the app or starting a server.
set -euo pipefail
cd "$(dirname "$0")/.."

url=${1:-${LIGHTHOUSE_URL:-https://few.chat/}}
case "$url" in
  http://*|https://*) ;;
  *) echo "Expected an HTTP or HTTPS URL" >&2; exit 2 ;;
esac

# Prefer the project's Chromium when available. Otherwise let Lighthouse find Chrome.
export PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-"$HOME/.cache/playwright-few"}
if [[ -z ${CHROME_PATH:-} && -d app/node_modules/@playwright/test ]]; then
  chromium=$(node -p "require('./app/node_modules/@playwright/test').chromium.executablePath()")
  if [[ -x "$chromium" ]]; then export CHROME_PATH="$chromium"; fi
fi

mkdir -p test-results/lighthouse
dir=$(mktemp -d "test-results/lighthouse/$(date +%Y%m%d-%H%M%S)-XXXXXX")
echo "Running Lighthouse mobile performance audit on $url"
npx --yes lighthouse@12.8.2 "$url" --quiet --only-categories=performance \
  --chrome-flags="--headless --disable-gpu" --output=html --output=json \
  --output-path="$dir/mobile"

echo "HTML report: $dir/mobile.report.html"
echo "JSON report: $dir/mobile.report.json"
node - "$dir/mobile.report.json" <<'JS'
const report = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'))
const { score } = report.categories.performance
if (report.runtimeError || score == null) {
  throw new Error(report.runtimeError?.message || 'No performance score available')
}
console.log(`Performance: ${Math.round(score * 100)}/100`)
for (const id of ['first-contentful-paint', 'largest-contentful-paint', 'total-blocking-time', 'cumulative-layout-shift', 'speed-index']) {
  const audit = report.audits[id]
  console.log(`${audit.title}: ${audit.displayValue ?? 'unavailable'}`)
}
JS
