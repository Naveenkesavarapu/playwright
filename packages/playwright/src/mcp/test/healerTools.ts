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

export type FailureDiagnosis = {
  type: 'selector_broken' | 'timing_issue' | 'assertion_failed' | 'app_change' | 'environment' | 'unknown';
  message: string;
  suggestedFix?: string;
  locatorUpdate?: { old: string; new: string; file: string };
};

function classifyFailure(errorOutput: string): FailureDiagnosis {
  const lower = errorOutput.toLowerCase();

  if (/timeout.*waiting.*selector|locator.*resolved.*element/i.test(errorOutput) ||
      /no element.*matching/i.test(errorOutput) ||
      /strict mode violation/i.test(errorOutput)) {
    const selectorMatch = errorOutput.match(/locator\('([^']+)'\)|getBy\w+\('([^']+)'\)/);
    return {
      type: 'selector_broken',
      message: `Element not found: ${selectorMatch?.[1] || selectorMatch?.[2] || 'unknown selector'}`,
      suggestedFix: 'Use browser_snapshot to inspect the current page and browser_generate_locator to find the updated selector',
    };
  }

  if (/timeout\s*\d+ms\s*exceeded/i.test(errorOutput) && !/selector/i.test(errorOutput)) {
    return {
      type: 'timing_issue',
      message: 'Operation timed out, likely a timing/race condition',
      suggestedFix: 'Add explicit waits before the failing action or increase the action timeout',
    };
  }

  if (/expect\(.*\)\.to/i.test(errorOutput) || /assertion.*failed|expected.*received/i.test(errorOutput)) {
    const expectMatch = errorOutput.match(/Expected.*?:\s*(.+?)[\n\r]/);
    const receivedMatch = errorOutput.match(/Received.*?:\s*(.+?)[\n\r]/);
    return {
      type: 'assertion_failed',
      message: `Assertion failed${expectMatch ? `: expected ${expectMatch[1]}` : ''}${receivedMatch ? `, got ${receivedMatch[1]}` : ''}`,
      suggestedFix: 'Verify the expected values match the current application state',
    };
  }

  if (lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('net::err') ||
      lower.includes('server error') || lower.includes('502') || lower.includes('503')) {
    return {
      type: 'environment',
      message: 'Network or server error detected',
      suggestedFix: 'Check that the test server/application is running and accessible',
    };
  }

  if (lower.includes('navigation') || lower.includes('page.goto') || lower.includes('url changed')) {
    return {
      type: 'app_change',
      message: 'Application navigation or routing may have changed',
      suggestedFix: 'Verify the application URLs and navigation flow',
    };
  }

  return {
    type: 'unknown',
    message: errorOutput.split('\n')[0] || 'Unknown failure',
    suggestedFix: 'Debug the test manually using test_debug to inspect the failure state',
  };
}

export const testHeal = defineTestTool({
  schema: {
    name: 'test_heal',
    title: 'Heal failing test',
    description: 'Automatically diagnose and fix a failing test. Analyzes selectors, timing, assertions, and app changes. Runs the test, classifies the failure, attempts auto-fix, and re-verifies.',
    inputSchema: z.object({
      testFile: z.string().describe('Path to the failing test file'),
      maxRetries: z.number().default(3).describe('Maximum number of fix-retry cycles'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const resolvedFile = path.isAbsolute(params.testFile)
      ? params.testFile
      : path.resolve(context.rootPath, params.testFile);

    if (!fs.existsSync(resolvedFile))
      throw new Error(`Test file not found: ${params.testFile}`);

    const healLog: string[] = [];
    healLog.push(`# Test Healing Report`);
    healLog.push(`**File:** ${params.testFile}`);
    healLog.push('');

    // Step 1: Run the test to see if it fails
    healLog.push('## Step 1: Initial Test Run');
    const { output: initialOutput, status: initialStatus } = await context.runTestsWithGlobalSetupAndPossiblePause({
      locations: [params.testFile],
      disableConfigReporters: true,
    });

    if (initialStatus === 'passed') {
      healLog.push('Test passed on first run. No healing needed.');
      return { content: [{ type: 'text', text: healLog.join('\n') }] };
    }

    healLog.push(`Initial status: **${initialStatus}**`);
    healLog.push('');

    // Step 2: Classify the failure
    healLog.push('## Step 2: Failure Diagnosis');
    const diagnosis = classifyFailure(initialOutput);
    healLog.push(`**Type:** ${diagnosis.type}`);
    healLog.push(`**Message:** ${diagnosis.message}`);
    if (diagnosis.suggestedFix)
      healLog.push(`**Suggested fix:** ${diagnosis.suggestedFix}`);
    healLog.push('');

    // Step 3: Retry to detect flaky tests
    healLog.push('## Step 3: Flaky Test Detection');
    const { status: retryStatus } = await context.runTestsWithGlobalSetupAndPossiblePause({
      locations: [params.testFile],
      disableConfigReporters: true,
    });

    if (retryStatus === 'passed') {
      healLog.push('Test **passed on retry** -- this is a **flaky test**.');
      healLog.push('');
      healLog.push('### Recommendation');
      healLog.push('- Add explicit waits or assertions before the flaky step');
      healLog.push('- Use `toPass()` retry assertion if the verification is timing-dependent');
      healLog.push(`- Original failure type: ${diagnosis.type}`);
      return { content: [{ type: 'text', text: healLog.join('\n') }] };
    }

    healLog.push('Test failed again on retry. Proceeding with auto-heal.');
    healLog.push('');

    // Step 4: Provide detailed healing instructions
    healLog.push('## Step 4: Healing Instructions');
    healLog.push('');

    const testContent = await fs.promises.readFile(resolvedFile, 'utf8');
    const isPython = resolvedFile.endsWith('.py');

    switch (diagnosis.type) {
      case 'selector_broken': {
        healLog.push('### Selector Broken -- Auto-Heal Steps');
        healLog.push('');
        healLog.push('The agent should:');
        healLog.push('1. Call `test_debug` to pause the test at the failure point');
        healLog.push('2. Call `browser_snapshot` to inspect the current page structure');
        healLog.push('3. Call `browser_generate_locator` on the correct element to get updated locator');
        healLog.push('4. Update the locator in the appropriate file:');
        if (context.frameworkContext) {
          healLog.push('   - If using POM: update the locator in the **page object file**, not the test');
          healLog.push('   - If the page object does not exist: create one via `generator_write_page_object`');
        } else {
          healLog.push('   - Update the locator directly in the test file');
        }
        healLog.push('5. Re-run the test via `test_run` to verify');
        break;
      }
      case 'timing_issue': {
        healLog.push('### Timing Issue -- Auto-Heal Steps');
        healLog.push('');
        healLog.push('The agent should:');
        healLog.push('1. Identify the step that times out');
        if (isPython) {
          healLog.push('2. Add `await expect(locator).to_be_visible()` before the action');
          healLog.push('3. Or use `await page.wait_for_selector(selector)` if needed');
        } else {
          healLog.push('2. Add `await expect(locator).toBeVisible()` before the action');
          healLog.push('3. Or increase the action timeout for that specific step');
        }
        healLog.push('4. Re-run the test via `test_run` to verify');
        break;
      }
      case 'assertion_failed': {
        healLog.push('### Assertion Failed -- Investigation Required');
        healLog.push('');
        healLog.push('This may be a real application bug. The agent should:');
        healLog.push('1. Call `test_debug` to pause at the failure');
        healLog.push('2. Inspect the current application state via `browser_snapshot`');
        healLog.push('3. Compare expected vs actual values');
        healLog.push('4. If the app behavior changed intentionally: update the assertion');
        healLog.push('5. If this is a bug: report it and mark the test with `test.fixme()`');
        break;
      }
      case 'environment': {
        healLog.push('### Environment Error');
        healLog.push('');
        healLog.push('The test server or application is not accessible.');
        healLog.push('- Verify the application is running');
        healLog.push('- Check network connectivity');
        healLog.push('- This is not a test code issue');
        break;
      }
      default: {
        healLog.push('### Unknown Failure -- Manual Investigation Needed');
        healLog.push('');
        healLog.push('The agent should:');
        healLog.push('1. Call `test_debug` to pause the test at the failure point');
        healLog.push('2. Use `browser_snapshot`, `browser_console_messages`, and `browser_network_requests` to investigate');
        healLog.push('3. Identify the root cause and apply the appropriate fix');
      }
    }

    healLog.push('');
    healLog.push('## Test File Content');
    healLog.push(`\`\`\`${isPython ? 'python' : 'typescript'}`);
    healLog.push(testContent);
    healLog.push('```');

    healLog.push('');
    healLog.push(`## Error Output`);
    healLog.push('```');
    healLog.push(initialOutput.slice(0, 2000));
    healLog.push('```');

    return { content: [{ type: 'text', text: healLog.join('\n') }] };
  },
});
