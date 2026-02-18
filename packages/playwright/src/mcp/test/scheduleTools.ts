/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import fs from 'fs';
import path from 'path';

import { z } from 'playwright-core/lib/mcpBundle';
import { defineTestTool } from './testTool';

export const testCreateSchedule = defineTestTool({
  schema: {
    name: 'test_create_schedule',
    title: 'Create test schedule',
    description: 'Generate a script or CI configuration for scheduled test execution. Supports cron, GitHub Actions, and shell script output.',
    inputSchema: z.object({
      schedule: z.string().describe('Cron expression, e.g. "0 */6 * * *" for every 6 hours, or preset: "hourly", "daily", "weekly"'),
      locations: z.array(z.string()).optional().describe('Test files or directories to run'),
      projects: z.array(z.string()).optional().describe('Playwright projects to run'),
      format: z.enum(['github_actions', 'shell_script', 'both']).default('both').describe('Output format for the schedule configuration'),
      notifyEmail: z.string().optional().describe('Email address for failure notifications (GitHub Actions only)'),
      reporter: z.enum(['html', 'json', 'both']).default('html').describe('Reporter to use for scheduled runs'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const cronExpression = resolveCronPreset(params.schedule);
    const testLocations = params.locations?.join(' ') || '';
    const projectArgs = params.projects?.map(p => `--project="${p}"`).join(' ') || '';
    const reporterArgs = buildReporterArgs(params.reporter);

    const outputs: string[] = [];
    outputs.push('# Scheduled Test Configuration');
    outputs.push(`**Schedule:** ${cronExpression} (${describeCron(cronExpression)})`);
    outputs.push('');

    if (params.format === 'github_actions' || params.format === 'both') {
      const workflow = generateGitHubActionsWorkflow({
        cron: cronExpression,
        testLocations,
        projectArgs,
        reporterArgs,
        notifyEmail: params.notifyEmail,
        reporter: params.reporter,
      });

      const workflowDir = path.resolve(context.rootPath, '.github', 'workflows');
      const workflowFile = path.join(workflowDir, 'playwright-scheduled.yml');
      await fs.promises.mkdir(workflowDir, { recursive: true });
      await fs.promises.writeFile(workflowFile, workflow);

      outputs.push('## GitHub Actions Workflow');
      outputs.push(`Written to: \`${path.relative(context.rootPath, workflowFile)}\``);
      outputs.push('');
      outputs.push('```yaml');
      outputs.push(workflow);
      outputs.push('```');
      outputs.push('');
    }

    if (params.format === 'shell_script' || params.format === 'both') {
      const script = generateShellScript({
        cron: cronExpression,
        testLocations,
        projectArgs,
        reporterArgs,
        rootPath: context.rootPath,
      });

      const scriptFile = path.resolve(context.rootPath, 'run-scheduled-tests.sh');
      await fs.promises.writeFile(scriptFile, script, { mode: 0o755 });

      outputs.push('## Shell Script');
      outputs.push(`Written to: \`${path.relative(context.rootPath, scriptFile)}\``);
      outputs.push('');
      outputs.push('To set up cron, run:');
      outputs.push('```bash');
      outputs.push(`(crontab -l 2>/dev/null; echo "${cronExpression} ${scriptFile}") | crontab -`);
      outputs.push('```');
      outputs.push('');
      outputs.push('```bash');
      outputs.push(script);
      outputs.push('```');
    }

    return { content: [{ type: 'text', text: outputs.join('\n') }] };
  },
});

function resolveCronPreset(schedule: string): string {
  const presets: Record<string, string> = {
    hourly: '0 * * * *',
    daily: '0 8 * * *',
    weekly: '0 8 * * 1',
    nightly: '0 2 * * *',
  };
  return presets[schedule.toLowerCase()] || schedule;
}

function describeCron(cron: string): string {
  const parts = cron.split(/\s+/);
  if (parts.length !== 5)
    return cron;

  const [min, hour, dom, month, dow] = parts;

  if (min === '0' && hour === '*')
    return 'every hour';
  if (min === '0' && hour === '8' && dom === '*' && month === '*' && dow === '*')
    return 'daily at 8:00 AM';
  if (min === '0' && hour === '8' && dow === '1')
    return 'weekly on Monday at 8:00 AM';
  if (min === '0' && hour === '2' && dom === '*' && month === '*' && dow === '*')
    return 'nightly at 2:00 AM';
  if (hour.includes('/'))
    return `every ${hour.split('/')[1]} hours`;

  return cron;
}

function buildReporterArgs(reporter: string): string {
  switch (reporter) {
    case 'html': return '--reporter=html';
    case 'json': return '--reporter=json';
    case 'both': return '--reporter=html,json';
    default: return '--reporter=html';
  }
}

function generateGitHubActionsWorkflow(opts: {
  cron: string;
  testLocations: string;
  projectArgs: string;
  reporterArgs: string;
  notifyEmail?: string;
  reporter: string;
}): string {
  const notifyStep = opts.notifyEmail ? `
      - name: Notify on failure
        if: failure()
        uses: dawidd6/action-send-mail@v3
        with:
          server_address: smtp.gmail.com
          server_port: 465
          username: \${{ secrets.EMAIL_USERNAME }}
          password: \${{ secrets.EMAIL_PASSWORD }}
          subject: "Playwright Scheduled Tests Failed"
          to: ${opts.notifyEmail}
          from: "CI Bot <ci@example.com>"
          body: |
            Scheduled Playwright tests failed.
            See: \${{ github.server_url }}/\${{ github.repository }}/actions/runs/\${{ github.run_id }}` : '';

  return `name: Playwright Scheduled Tests

on:
  schedule:
    - cron: '${opts.cron}'
  workflow_dispatch:

jobs:
  test:
    timeout-minutes: 60
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: lts/*

      - name: Install dependencies
        run: npm ci

      - name: Install Playwright Browsers
        run: npx playwright install --with-deps

      - name: Run Playwright tests
        run: npx playwright test ${opts.testLocations} ${opts.projectArgs} ${opts.reporterArgs}

      - name: Upload test report
        uses: actions/upload-artifact@v4
        if: always()
        with:
          name: playwright-report-\${{ github.run_id }}
          path: playwright-report/
          retention-days: 30
${notifyStep}
`;
}

function generateShellScript(opts: {
  cron: string;
  testLocations: string;
  projectArgs: string;
  reporterArgs: string;
  rootPath: string;
}): string {
  return `#!/usr/bin/env bash
set -euo pipefail

TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
LOG_DIR="${opts.rootPath}/test-logs"
REPORT_DIR="${opts.rootPath}/playwright-report"

mkdir -p "$LOG_DIR"

echo "=== Playwright Scheduled Test Run: $TIMESTAMP ==="

cd "${opts.rootPath}"

npx playwright test ${opts.testLocations} ${opts.projectArgs} ${opts.reporterArgs} 2>&1 | tee "$LOG_DIR/run_$TIMESTAMP.log"

EXIT_CODE=\${PIPESTATUS[0]}

if [ $EXIT_CODE -ne 0 ]; then
  echo ""
  echo "TESTS FAILED (exit code: $EXIT_CODE)"
  echo "Report: $REPORT_DIR/index.html"
  echo "Log: $LOG_DIR/run_$TIMESTAMP.log"
else
  echo ""
  echo "ALL TESTS PASSED"
fi

exit $EXIT_CODE
`;
}
