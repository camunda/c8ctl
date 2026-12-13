---
name: Agentic Review Claude
run-name: c8ctl-${{ fromJSON(inputs.task).correlation }}
on:
  workflow_dispatch:
    inputs:
      task:
        type: string
        required: true
  roles: all
if: github.ref == 'refs/heads/main' && vars.C8CTL_AUTOMATION_ENABLED == 'true' && github.actor == vars.C8CTL_APP_BOT_LOGIN && github.run_attempt == 1
permissions:
  contents: read
  issues: read
  pull-requests: read
  copilot-requests: none
imports:
  - shared/agentic-common.md
  - shared/agentic-report-review.md
  - shared/agentic-review.md
env:
  EXPECTED_KIND: review-claude
  EXPECTED_ENGINE: claude
engine:
  id: claude
  model: opus
  # gh-aw v1.4.8 cannot check the release age of npm-installed engines: it
  # asks the registry for abbreviated metadata, which has no `time` field, so
  # the default 3-day cooldown only ever warns. The compiler pins the Claude
  # Code version (see `engine_versions` in the lock file): when a gh-aw update
  # changes it, check by hand that the release is at least 3 days old
  # (`npm view @anthropic-ai/claude-code time`). Remove this override once
  # gh-aw reads the full npm metadata.
  cooldown: 0
max-turns: 30
timeout-minutes: 30
max-ai-credits: 100
features:
  group-concurrency-queue: false
sandbox:
  agent:
    model-fallback: false
    token-steering: false
safe-outputs:
  github-token: ${{ secrets.GITHUB_TOKEN }}
  report-missing-tool: false
  report-missing-data: false
  report-failed-jobs: false
  report-failure-as-issue: false
  report-issues: false
  report-incomplete:
    create-issue: false
  threat-detection:
    max-ai-credits: 25
  jobs:
    report-review:
      description: "Submit exactly one encoded ReviewReport; no GitHub writes"
      runs-on: ubuntu-latest
      if: always()
      permissions: {}
      inputs:
        report:
          description: "c8ctl-report-v1:gzip-base64: transport of ReviewReport JSON; at most 500000 characters"
          type: string
          required: true
      steps:
        - run: ":"
concurrency:
  cancel-in-progress: false
---

# Independent Claude review

You are the Claude reviewer. Independently evaluate this exact PR head/base.
Your evidence must not come from the Copilot review.
