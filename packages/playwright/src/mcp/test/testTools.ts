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

import path from 'path';

import { z } from 'playwright-core/lib/mcpBundle';
import ListModeReporter from '../../reporters/listModeReporter';
import { defineTestTool } from './testTool';

export const listTests = defineTestTool({
  schema: {
    name: 'test_list',
    title: 'List tests',
    description: 'List tests',
    inputSchema: z.object({}),
    type: 'readOnly',
  },

  handle: async context => {
    const { testRunner, screen, output } = await context.createTestRunner();
    const reporter = new ListModeReporter({ screen, includeTestId: true });
    await testRunner.listTests(reporter, {});
    return { content: output.map(text => ({ type: 'text', text })) };
  },
});

export const runTests = defineTestTool({
  schema: {
    name: 'test_run',
    title: 'Run tests',
    description: 'Run tests',
    inputSchema: z.object({
      locations: z.array(z.string()).optional().describe('Folder, file or location to run: "test/e2e" or "test/e2e/file.spec.ts" or "test/e2e/file.spec.ts:20"'),
      projects: z.array(z.string()).optional().describe('Projects to run, projects from playwright.config.ts, by default runs all projects. Running with "chromium" is a good start'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const { output } = await context.runTestsWithGlobalSetupAndPossiblePause({
      locations: params.locations ?? [],
      projects: params.projects,
      disableConfigReporters: true,
    });
    return { content: [{ type: 'text', text: output }] };
  },
});

export const debugTest = defineTestTool({
  schema: {
    name: 'test_debug',
    title: 'Debug single test',
    description: 'Debug single test',
    inputSchema: z.object({
      test: z.object({
        id: z.string().describe('Test ID to debug.'),
        title: z.string().describe('Human readable test title for granting permission to debug the test.'),
      }),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const { output, status } = await context.runTestsWithGlobalSetupAndPossiblePause({
      headed: context.computedHeaded,
      locations: [], // we can make this faster by passing the test's location, so we don't need to scan all tests to find the ID
      testIds: [params.test.id],
      // For automatic recovery
      timeout: 0,
      workers: 1,
      pauseOnError: true,
      disableConfigReporters: true,
      actionTimeout: 5000,
    });
    return { content: [{ type: 'text', text: output }], isError: status !== 'paused' && status !== 'passed' };
  },
});

export const runTestsWithReport = defineTestTool({
  schema: {
    name: 'test_run_with_report',
    title: 'Run tests with report',
    description: 'Run tests and generate HTML and/or JSON reports. Returns test results summary and report file paths.',
    inputSchema: z.object({
      locations: z.array(z.string()).optional().describe('Folder, file or location to run: "test/e2e" or "test/e2e/file.spec.ts" or "test/e2e/file.spec.ts:20"'),
      projects: z.array(z.string()).optional().describe('Projects to run, projects from playwright.config.ts, by default runs all projects.'),
      reporter: z.enum(['html', 'json', 'both']).default('both').describe('Report format to generate: html, json, or both'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const reporters: string[] = [];
    if (params.reporter === 'html' || params.reporter === 'both')
      reporters.push('html');
    if (params.reporter === 'json' || params.reporter === 'both')
      reporters.push('json');

    const { output, status } = await context.runTestsWithGlobalSetupAndPossiblePause({
      locations: params.locations ?? [],
      projects: params.projects,
      reporters,
    });

    const reportPaths: string[] = [];
    const reportDir = path.resolve(context.rootPath, 'playwright-report');
    if (reporters.includes('html'))
      reportPaths.push(`HTML report: ${path.join(reportDir, 'index.html')}`);
    if (reporters.includes('json'))
      reportPaths.push(`JSON report: ${path.join(context.rootPath, 'test-results.json')}`);

    // Failure classification: parse output to classify each failing test
    const failureAnalysis = classifyTestFailures(output);
    let retryAnalysis = '';

    if (status !== 'passed' && failureAnalysis.length > 0) {
      const retryResult = await context.runTestsWithGlobalSetupAndPossiblePause({
        locations: params.locations ?? [],
        projects: params.projects,
        disableConfigReporters: true,
      });

      const retryFailures = classifyTestFailures(retryResult.output);
      const flakyTests: string[] = [];

      for (const failure of failureAnalysis) {
        const stillFails = retryFailures.find(f => f.testName === failure.testName);
        if (!stillFails) {
          flakyTests.push(failure.testName);
          failure.classification = 'FLAKY';
        }
      }

      if (flakyTests.length > 0 || failureAnalysis.length > 0) {
        const analysisLines: string[] = [];
        analysisLines.push('### Failure Analysis');
        for (const failure of failureAnalysis)
          analysisLines.push(`- **${failure.testName}**: ${failure.classification}${failure.detail ? ` (${failure.detail})` : ''}`);
        retryAnalysis = analysisLines.join('\n');
      }
    }

    const resultText = [
      output,
      '',
      '### Reports',
      ...reportPaths,
      '',
      `Status: ${status}`,
      ...(retryAnalysis ? ['', retryAnalysis] : []),
    ].join('\n');

    return { content: [{ type: 'text', text: resultText }], isError: status !== 'passed' };
  },
});

type TestFailureInfo = {
  testName: string;
  classification: string;
  detail: string;
};

function classifyTestFailures(output: string): TestFailureInfo[] {
  const failures: TestFailureInfo[] = [];
  const failureBlocks = output.split(/\d+\)\s+/).filter(block => block.includes('Error') || block.includes('fail'));

  for (const block of failureBlocks) {
    const testNameMatch = block.match(/^(.+?)(?:\s*[-─]+|$)/m);
    const testName = testNameMatch?.[1]?.trim() || 'Unknown test';

    if (!testName || testName === 'Unknown test')
      continue;

    const lower = block.toLowerCase();

    if (/timeout.*waiting.*selector|locator.*resolved.*element|no element.*matching|strict mode/i.test(block)) {
      const selectorMatch = block.match(/locator\('([^']+)'\)|getBy\w+\('([^']+)'\)/);
      failures.push({
        testName,
        classification: 'SELECTOR_BROKEN',
        detail: selectorMatch ? `"${selectorMatch[1] || selectorMatch[2]}" not found` : 'element not found',
      });
    } else if (/expect\(.*\)\.to|assertion.*fail|expected.*received/i.test(block)) {
      const expectedMatch = block.match(/Expected:?\s*(.{1,60})/i);
      const receivedMatch = block.match(/Received:?\s*(.{1,60})/i);
      failures.push({
        testName,
        classification: 'BUG',
        detail: expectedMatch && receivedMatch
          ? `expected ${expectedMatch[1].trim()}, got ${receivedMatch[1].trim()}`
          : 'assertion mismatch',
      });
    } else if (lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('net::err') || lower.includes('server error')) {
      failures.push({
        testName,
        classification: 'ENVIRONMENT',
        detail: 'network or server error',
      });
    } else if (/timeout\s*\d+ms\s*exceeded/i.test(block)) {
      failures.push({
        testName,
        classification: 'TIMEOUT',
        detail: 'action timed out',
      });
    } else {
      failures.push({
        testName,
        classification: 'UNKNOWN',
        detail: block.split('\n')[0]?.slice(0, 80) || '',
      });
    }
  }

  return failures;
}
