#!/bin/bash
# Open an issue for a failed nightly agent check, or add to the open one with the same title.
# Usage: report-agent-check.sh TITLE OUTPUT_FILE   (in GitHub Actions, with GH_TOKEN set)
set -uo pipefail
TITLE="$1"
OUT="${2:-}"
RUN_URL="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}"
{
  echo "The nightly agent check failed on $(date -u +%Y-%m-%d)."
  echo
  echo "Run: $RUN_URL"
  echo
  if [[ -n "$OUT" && -f "$OUT" ]]; then
    echo '```'
    tail -n 60 "$OUT"
    echo '```'
  fi
} > "$RUNNER_TEMP/issue.md"
EXISTING=$(gh issue list --state open --search "\"$TITLE\" in:title" --json number --jq '.[0].number' 2>/dev/null || true)
if [[ -n "$EXISTING" ]]; then
  gh issue comment "$EXISTING" --body-file "$RUNNER_TEMP/issue.md"
else
  gh issue create --title "$TITLE" --body-file "$RUNNER_TEMP/issue.md"
fi
