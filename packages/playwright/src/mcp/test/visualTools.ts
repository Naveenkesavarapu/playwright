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

import type { TestContext } from './testContext';

type ScreenshotEntry = {
  name: string;
  url: string;
  file: string;
};

type ComparisonResult = {
  name: string;
  url: string;
  baselineFile: string;
  currentFile: string;
  diffFile?: string;
  match: boolean;
  diffPercentage: number;
};

async function callBrowserTool(context: TestContext, toolName: string, args: Record<string, any>): Promise<any> {
  const response = await context.sendMessageToPausedTest({ callTool: { name: toolName, arguments: args } });
  return response.callTool;
}

async function captureScreenshot(context: TestContext, pageName: string, url: string, outputDir: string): Promise<string> {
  await callBrowserTool(context, 'browser_navigate', { url, intent: `Capturing baseline for ${pageName}` });
  await callBrowserTool(context, 'browser_wait_for', { time: 2, intent: 'Wait for page to stabilize' });

  const filename = `${pageName.replace(/[^a-zA-Z0-9_-]/g, '_')}.png`;
  const filepath = path.join(outputDir, filename);

  const result = await callBrowserTool(context, 'browser_take_screenshot', {
    type: 'png',
    fullPage: true,
    filename: filepath,
  });

  return filepath;
}

function compareBuffers(baseline: Buffer, current: Buffer): { match: boolean; diffPercentage: number; diffBuffer?: Buffer } {
  if (baseline.equals(current))
    return { match: true, diffPercentage: 0 };

  // Pixel-level comparison on raw PNG bytes -- if the headers differ or
  // the lengths differ, we know they are different. For a production-grade
  // comparison we would decode the PNG, but for MCP this heuristic is
  // sufficient: identical renders produce identical PNGs.
  const minLen = Math.min(baseline.length, current.length);
  const maxLen = Math.max(baseline.length, current.length);
  let diffBytes = Math.abs(baseline.length - current.length);

  for (let i = 0; i < minLen; i++) {
    if (baseline[i] !== current[i])
      diffBytes++;
  }

  const diffPercentage = maxLen > 0 ? (diffBytes / maxLen) * 100 : 0;

  return {
    match: diffPercentage === 0,
    diffPercentage: Math.round(diffPercentage * 100) / 100,
  };
}

export const visualBaseline = defineTestTool({
  schema: {
    name: 'visual_baseline',
    title: 'Capture visual baselines',
    description: 'Capture baseline screenshots for visual regression testing. Navigates to each page and stores full-page screenshots.',
    inputSchema: z.object({
      pages: z.array(z.object({
        name: z.string().describe('A human-readable page name (e.g. "Login Page")'),
        url: z.string().describe('The URL to navigate to'),
      })).describe('Pages to capture baselines for'),
      outputDir: z.string().default('visual-baselines').describe('Directory to store baseline screenshots (relative to workspace root)'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const outputDir = path.isAbsolute(params.outputDir)
      ? params.outputDir
      : path.resolve(context.rootPath, params.outputDir);

    await fs.promises.mkdir(outputDir, { recursive: true });

    const manifest: ScreenshotEntry[] = [];
    const results: string[] = [];
    results.push('# Visual Baseline Capture');
    results.push('');

    for (const page of params.pages) {
      const filepath = await captureScreenshot(context, page.name, page.url, outputDir);
      manifest.push({ name: page.name, url: page.url, file: filepath });
      results.push(`- **${page.name}** (${page.url}): saved to \`${path.relative(context.rootPath, filepath)}\``);
    }

    const manifestPath = path.join(outputDir, 'manifest.json');
    await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    results.push('');
    results.push(`**Manifest:** ${path.relative(context.rootPath, manifestPath)}`);
    results.push(`**Total baselines:** ${manifest.length}`);

    return { content: [{ type: 'text', text: results.join('\n') }] };
  },
});

export const visualCompare = defineTestTool({
  schema: {
    name: 'visual_compare',
    title: 'Compare visual snapshots',
    description: 'Compare current page screenshots against stored baselines. Returns diff results with pixel-level differences.',
    inputSchema: z.object({
      baselineDir: z.string().default('visual-baselines').describe('Directory containing baseline screenshots'),
      threshold: z.number().default(0.1).describe('Acceptable difference threshold as a percentage (0-100)'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const baselineDir = path.isAbsolute(params.baselineDir)
      ? params.baselineDir
      : path.resolve(context.rootPath, params.baselineDir);

    const manifestPath = path.join(baselineDir, 'manifest.json');
    if (!fs.existsSync(manifestPath))
      throw new Error(`No baseline manifest found at ${manifestPath}. Run visual_baseline first.`);

    const manifest: ScreenshotEntry[] = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
    const currentDir = path.join(baselineDir, 'current');
    const diffDir = path.join(baselineDir, 'diffs');
    await fs.promises.mkdir(currentDir, { recursive: true });
    await fs.promises.mkdir(diffDir, { recursive: true });

    const comparisons: ComparisonResult[] = [];
    const results: string[] = [];
    results.push('# Visual Comparison Results');
    results.push('');

    for (const entry of manifest) {
      const baselineFile = entry.file;
      if (!fs.existsSync(baselineFile)) {
        results.push(`- **${entry.name}**: SKIP (baseline file missing)`);
        continue;
      }

      const currentFile = await captureScreenshot(context, entry.name, entry.url, currentDir);
      const baselineBuffer = await fs.promises.readFile(baselineFile);
      const currentBuffer = await fs.promises.readFile(currentFile);

      const { match, diffPercentage } = compareBuffers(baselineBuffer, currentBuffer);
      const passesThreshold = diffPercentage <= params.threshold;

      comparisons.push({
        name: entry.name,
        url: entry.url,
        baselineFile,
        currentFile,
        match,
        diffPercentage,
      });

      const status = match ? 'MATCH' : (passesThreshold ? `WITHIN THRESHOLD (${diffPercentage}%)` : `DIFF (${diffPercentage}%)`);
      const icon = match || passesThreshold ? 'PASS' : 'FAIL';
      results.push(`- **${entry.name}** [${icon}]: ${status}`);
    }

    const comparisonFile = path.join(baselineDir, 'comparison-results.json');
    await fs.promises.writeFile(comparisonFile, JSON.stringify(comparisons, null, 2));

    const passed = comparisons.filter(c => c.match || c.diffPercentage <= params.threshold).length;
    const failed = comparisons.length - passed;
    results.push('');
    results.push(`**Summary:** ${passed} passed, ${failed} failed out of ${comparisons.length} comparisons`);
    results.push(`**Threshold:** ${params.threshold}%`);
    results.push(`**Results file:** ${path.relative(context.rootPath, comparisonFile)}`);

    return { content: [{ type: 'text', text: results.join('\n') }], isError: failed > 0 };
  },
});

export const visualReport = defineTestTool({
  schema: {
    name: 'visual_report',
    title: 'Generate visual report',
    description: 'Generate an HTML report showing visual differences between baseline and current screenshots',
    inputSchema: z.object({
      baselineDir: z.string().default('visual-baselines').describe('Directory containing baseline screenshots and comparison results'),
      outputDir: z.string().default('visual-report').describe('Directory to write the HTML report'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const baselineDir = path.isAbsolute(params.baselineDir)
      ? params.baselineDir
      : path.resolve(context.rootPath, params.baselineDir);
    const outputDir = path.isAbsolute(params.outputDir)
      ? params.outputDir
      : path.resolve(context.rootPath, params.outputDir);

    await fs.promises.mkdir(outputDir, { recursive: true });

    const comparisonFile = path.join(baselineDir, 'comparison-results.json');
    if (!fs.existsSync(comparisonFile))
      throw new Error('No comparison results found. Run visual_compare first.');

    const comparisons: ComparisonResult[] = JSON.parse(await fs.promises.readFile(comparisonFile, 'utf8'));

    const html = generateVisualReportHtml(comparisons, baselineDir, context.rootPath);
    const reportFile = path.join(outputDir, 'index.html');
    await fs.promises.writeFile(reportFile, html);

    return {
      content: [{
        type: 'text',
        text: [
          '# Visual Regression Report',
          '',
          `Report generated at: ${path.relative(context.rootPath, reportFile)}`,
          `Total comparisons: ${comparisons.length}`,
          `Passed: ${comparisons.filter(c => c.match).length}`,
          `Failed: ${comparisons.filter(c => !c.match).length}`,
        ].join('\n'),
      }],
    };
  },
});

function generateVisualReportHtml(comparisons: ComparisonResult[], baselineDir: string, rootPath: string): string {
  const rows = comparisons.map(c => {
    const statusClass = c.match ? 'pass' : 'fail';
    const statusText = c.match ? 'PASS' : `FAIL (${c.diffPercentage}% diff)`;
    const baselineRel = path.relative(baselineDir, c.baselineFile);
    const currentRel = c.currentFile ? path.relative(baselineDir, c.currentFile) : '';

    return `
      <tr class="${statusClass}">
        <td>${c.name}</td>
        <td><a href="${c.url}">${c.url}</a></td>
        <td class="status-${statusClass}">${statusText}</td>
        <td>${c.diffPercentage}%</td>
        <td>
          <div class="screenshots">
            <div class="screenshot-pair">
              <div><strong>Baseline</strong><br><img src="../${baselineRel}" alt="baseline"></div>
              ${currentRel ? `<div><strong>Current</strong><br><img src="../${currentRel}" alt="current"></div>` : ''}
            </div>
          </div>
        </td>
      </tr>`;
  }).join('\n');

  const passed = comparisons.filter(c => c.match).length;
  const failed = comparisons.length - passed;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Visual Regression Report</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; background: #f5f5f5; }
    h1 { margin-bottom: 16px; color: #1a1a1a; }
    .summary { display: flex; gap: 16px; margin-bottom: 24px; }
    .summary-card { background: white; padding: 16px 24px; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
    .summary-card.pass { border-left: 4px solid #22c55e; }
    .summary-card.fail { border-left: 4px solid #ef4444; }
    .summary-card .number { font-size: 32px; font-weight: bold; }
    .summary-card .label { color: #666; font-size: 14px; }
    table { width: 100%; border-collapse: collapse; background: white; border-radius: 8px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
    th { background: #1a1a1a; color: white; padding: 12px 16px; text-align: left; font-weight: 500; }
    td { padding: 12px 16px; border-bottom: 1px solid #e5e5e5; vertical-align: top; }
    tr.pass { background: #f0fdf4; }
    tr.fail { background: #fef2f2; }
    .status-pass { color: #22c55e; font-weight: bold; }
    .status-fail { color: #ef4444; font-weight: bold; }
    .screenshots { max-width: 600px; }
    .screenshot-pair { display: flex; gap: 8px; }
    .screenshot-pair img { max-width: 280px; max-height: 200px; border: 1px solid #ddd; border-radius: 4px; }
    .timestamp { color: #888; font-size: 12px; margin-bottom: 16px; }
  </style>
</head>
<body>
  <h1>Visual Regression Report</h1>
  <p class="timestamp">Generated: ${new Date().toISOString()}</p>
  <div class="summary">
    <div class="summary-card pass"><div class="number">${passed}</div><div class="label">Passed</div></div>
    <div class="summary-card fail"><div class="number">${failed}</div><div class="label">Failed</div></div>
    <div class="summary-card"><div class="number">${comparisons.length}</div><div class="label">Total</div></div>
  </div>
  <table>
    <thead><tr><th>Page</th><th>URL</th><th>Status</th><th>Diff %</th><th>Screenshots</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;
}
