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

import { z } from 'playwright-core/lib/mcpBundle';
import { defineTestTool } from './testTool';

import type { TestContext } from './testContext';

export type AppPageInfo = {
  url: string;
  title: string;
  elements: Array<{ role: string; name: string; ref?: string }>;
  forms: Array<{ fields: string[]; submitButton: string }>;
  links: Array<{ text: string; href: string }>;
};

export type AppFlow = {
  name: string;
  steps: string[];
};

export type AppMap = {
  baseUrl: string;
  pages: AppPageInfo[];
  flows: AppFlow[];
};

function parseSnapshotForElements(snapshotText: string): {
  elements: AppPageInfo['elements'];
  forms: AppPageInfo['forms'];
  links: AppPageInfo['links'];
} {
  const elements: AppPageInfo['elements'] = [];
  const links: AppPageInfo['links'] = [];
  const formFields: string[] = [];
  let submitButton = '';

  const lines = snapshotText.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();

    const roleMatch = trimmed.match(/^- (\w+)\s+"([^"]*)"(?:\s*\[ref=([^\]]+)\])?/);
    if (roleMatch) {
      const [, role, name, ref] = roleMatch;
      elements.push({ role, name, ref });

      if (role === 'link' && name) {
        const hrefMatch = trimmed.match(/url="([^"]+)"/);
        links.push({ text: name, href: hrefMatch?.[1] || '' });
      }

      if (role === 'textbox' || role === 'combobox' || role === 'searchbox')
        formFields.push(name || role);

      if (role === 'button' && /submit|sign|log\s*in|register|create|save|send/i.test(name))
        submitButton = name;
    }
  }

  const forms: AppPageInfo['forms'] = [];
  if (formFields.length > 0)
    forms.push({ fields: formFields, submitButton: submitButton || 'Submit' });

  return { elements, forms, links };
}

function detectFlows(pages: AppPageInfo[]): AppFlow[] {
  const flows: AppFlow[] = [];

  const loginPage = pages.find(p =>
    p.forms.some(f => f.fields.some(field => /user|email|login/i.test(field))) &&
    p.forms.some(f => f.fields.some(field => /pass/i.test(field)))
  );
  if (loginPage) {
    flows.push({
      name: 'Login Flow',
      steps: [
        `Navigate to ${loginPage.url}`,
        ...loginPage.forms[0]?.fields.map(f => `Fill in "${f}"`) || [],
        `Click "${loginPage.forms[0]?.submitButton || 'Submit'}"`,
      ],
    });
  }

  const searchPage = pages.find(p =>
    p.elements.some(e => /search/i.test(e.name) && (e.role === 'textbox' || e.role === 'searchbox'))
  );
  if (searchPage) {
    flows.push({
      name: 'Search Flow',
      steps: [
        `Navigate to ${searchPage.url}`,
        'Enter search query in the search field',
        'Submit the search',
      ],
    });
  }

  for (const page of pages) {
    if (page.forms.length > 0 && !loginPage?.url.includes(page.url)) {
      const formName = page.title || page.url;
      flows.push({
        name: `Form Submission: ${formName}`,
        steps: [
          `Navigate to ${page.url}`,
          ...page.forms[0].fields.map(f => `Fill in "${f}"`),
          `Click "${page.forms[0].submitButton}"`,
        ],
      });
    }
  }

  return flows;
}

async function callBrowserTool(context: TestContext, toolName: string, args: Record<string, any>): Promise<any> {
  const response = await context.sendMessageToPausedTest({ callTool: { name: toolName, arguments: args } });
  return response.callTool;
}

export const appExplore = defineTestTool({
  schema: {
    name: 'app_explore',
    title: 'Explore application',
    description: 'Autonomously explore a web application to discover pages, navigation flows, forms, and interactive elements. Returns a structured app map.',
    inputSchema: z.object({
      url: z.string().describe('Starting URL of the application'),
      maxPages: z.number().default(20).describe('Maximum number of pages to explore'),
      credentials: z.object({
        username: z.string(),
        password: z.string(),
      }).optional().describe('Login credentials if the app requires authentication'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    const baseUrl = new URL(params.url).origin;
    const visited = new Set<string>();
    const pages: AppPageInfo[] = [];
    const toVisit: string[] = [params.url];

    // Navigate to the starting URL
    await callBrowserTool(context, 'browser_navigate', { url: params.url, intent: 'Start exploring the application' });

    while (toVisit.length > 0 && pages.length < params.maxPages) {
      const currentUrl = toVisit.shift()!;
      const normalizedUrl = currentUrl.split('?')[0].split('#')[0];

      if (visited.has(normalizedUrl))
        continue;
      visited.add(normalizedUrl);

      if (pages.length > 0)
        await callBrowserTool(context, 'browser_navigate', { url: currentUrl, intent: `Exploring page: ${currentUrl}` });

      // Take a snapshot
      const snapshotResult = await callBrowserTool(context, 'browser_snapshot', {});
      const snapshotText = snapshotResult?.content?.map((c: any) => c.text).join('\n') || '';

      // Get page title from snapshot
      const titleMatch = snapshotText.match(/^- document "([^"]*)"$/m);
      const title = titleMatch?.[1] || currentUrl;

      const { elements, forms, links } = parseSnapshotForElements(snapshotText);

      // If we see a login form and have credentials, attempt to login
      if (params.credentials && forms.some(f =>
        f.fields.some(field => /user|email|login/i.test(field)) &&
        f.fields.some(field => /pass/i.test(field))
      )) {
        const usernameField = elements.find(e =>
          (e.role === 'textbox' || e.role === 'combobox') && /user|email|login/i.test(e.name)
        );
        const passwordField = elements.find(e =>
          e.role === 'textbox' && /pass/i.test(e.name)
        );
        const submitBtn = elements.find(e =>
          e.role === 'button' && /submit|sign|log\s*in/i.test(e.name)
        );

        if (usernameField?.ref && passwordField?.ref && submitBtn?.ref) {
          await callBrowserTool(context, 'browser_type', { ref: usernameField.ref, text: params.credentials.username, intent: 'Entering username for auto-login' });
          await callBrowserTool(context, 'browser_type', { ref: passwordField.ref, text: params.credentials.password, intent: 'Entering password for auto-login' });
          await callBrowserTool(context, 'browser_click', { ref: submitBtn.ref, intent: 'Clicking login button' });
          await callBrowserTool(context, 'browser_wait_for', { time: 2, intent: 'Waiting for login to complete' });

          const postLoginSnapshot = await callBrowserTool(context, 'browser_snapshot', {});
          const postLoginText = postLoginSnapshot?.content?.map((c: any) => c.text).join('\n') || '';
          const postLoginParsed = parseSnapshotForElements(postLoginText);
          const postTitleMatch = postLoginText.match(/^- document "([^"]*)"$/m);

          pages.push({
            url: currentUrl,
            title: title + ' (Login Page)',
            elements,
            forms,
            links,
          });

          pages.push({
            url: currentUrl + ' (after login)',
            title: postTitleMatch?.[1] || 'Post-Login Page',
            elements: postLoginParsed.elements,
            forms: postLoginParsed.forms,
            links: postLoginParsed.links,
          });

          for (const link of postLoginParsed.links) {
            if (link.href && link.href.startsWith(baseUrl) && !visited.has(link.href.split('?')[0].split('#')[0]))
              toVisit.push(link.href);
          }
          continue;
        }
      }

      pages.push({ url: currentUrl, title, elements, forms, links });

      for (const link of links) {
        const href = link.href;
        if (!href)
          continue;
        let absoluteUrl: string;
        try {
          absoluteUrl = new URL(href, currentUrl).href;
        } catch {
          continue;
        }
        if (!absoluteUrl.startsWith(baseUrl))
          continue;
        const normalizedLink = absoluteUrl.split('?')[0].split('#')[0];
        if (!visited.has(normalizedLink))
          toVisit.push(absoluteUrl);
      }
    }

    const flows = detectFlows(pages);
    const appMap: AppMap = { baseUrl, pages, flows };
    context.appMap = appMap;

    return { content: [{ type: 'text', text: formatAppMapSummary(appMap) }] };
  },
});

export const appGetMap = defineTestTool({
  schema: {
    name: 'app_get_map',
    title: 'Get app map',
    description: 'Get the discovered application map from a previous app_explore call',
    inputSchema: z.object({}),
    type: 'readOnly',
  },

  handle: async context => {
    if (!context.appMap)
      throw new Error('No app map found. Please run app_explore first.');
    return { content: [{ type: 'text', text: formatAppMapSummary(context.appMap) }] };
  },
});

export const testFromDescription = defineTestTool({
  schema: {
    name: 'test_from_description',
    title: 'Test from description',
    description: 'Convert a natural language test description into structured executable steps using the explored app map. Returns steps the agent should execute with browser tools.',
    inputSchema: z.object({
      description: z.string().describe('Plain English test description, e.g. "Login as admin, search for shoes, add first result to cart, verify cart has 1 item"'),
      appUrl: z.string().describe('The application URL'),
      frameworkDir: z.string().optional().describe('Path to existing POM framework directory'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params) => {
    if (params.frameworkDir) {
      const { scanFramework } = await import('./frameworkScanner');
      const pathModule = await import('path');
      const resolvedDir = pathModule.isAbsolute(params.frameworkDir)
        ? params.frameworkDir
        : pathModule.resolve(context.rootPath, params.frameworkDir);
      context.frameworkContext = await scanFramework(resolvedDir);
    }

    const steps = parseNaturalLanguageSteps(params.description, context.appMap);

    const result: string[] = [];
    result.push('# Test Steps');
    result.push(`**Description:** ${params.description}`);
    result.push(`**App URL:** ${params.appUrl}`);
    result.push('');
    result.push('Execute these steps in order using browser tools:');
    result.push('');
    for (let i = 0; i < steps.length; i++)
      result.push(`${i + 1}. **${steps[i].action}**: ${steps[i].description}${steps[i].target ? ` (target: ${steps[i].target})` : ''}${steps[i].value ? ` (value: ${steps[i].value})` : ''}`);

    if (context.appMap) {
      result.push('');
      result.push('# App Context');
      result.push(`Explored ${context.appMap.pages.length} pages. Available pages:`);
      for (const page of context.appMap.pages)
        result.push(`- ${page.title}: ${page.url}`);
    }

    if (context.frameworkContext) {
      result.push('');
      result.push('# Framework Context');
      result.push(`Found ${context.frameworkContext.pageObjects.length} existing page objects.`);
      result.push(`Import style: ${context.frameworkContext.conventions.importStyle}`);
    }

    result.push('');
    result.push('# Instructions');
    result.push('1. Call `generator_setup_page` with these steps as the plan');
    result.push('2. Execute each step using browser tools (navigate, click, type, verify)');
    result.push('3. Call `generator_read_log` to get the action journal');
    result.push('4. Generate POM-based test code following the framework conventions');
    result.push('5. Write files via `generator_write_page_object` and `generator_write_test`');
    result.push('6. Run via `test_run_with_report`');

    return { content: [{ type: 'text', text: result.join('\n') }] };
  },
});

type ParsedStep = {
  action: string;
  description: string;
  target?: string;
  value?: string;
};

function parseNaturalLanguageSteps(description: string, appMap?: AppMap): ParsedStep[] {
  const steps: ParsedStep[] = [];
  const rawSteps = description
      .split(/,\s*(?=\w)|;\s*|\.\s+|then\s+/i)
      .map(s => s.trim())
      .filter(Boolean);

  for (const raw of rawSteps) {
    const lower = raw.toLowerCase();

    if (/^(?:go to|navigate to|open|visit|browse to)\b/i.test(raw)) {
      const urlMatch = raw.match(/(?:go to|navigate to|open|visit|browse to)\s+(.+)/i);
      steps.push({ action: 'navigate', description: raw, target: urlMatch?.[1] });
    } else if (/^(?:login|log in|sign in)\b/i.test(raw)) {
      const credMatch = raw.match(/(?:as|with)\s+(\S+?)(?:\s*\/\s*|\s+and\s+password\s+)(\S+)/i);
      const userMatch = raw.match(/(?:as|with user(?:name)?)\s+(\S+)/i);
      steps.push({
        action: 'login',
        description: raw,
        target: appMap?.flows.find(f => f.name === 'Login Flow')?.steps[0] || 'Login page',
        value: credMatch ? `${credMatch[1]}:${credMatch[2]}` : userMatch?.[1],
      });
    } else if (/^(?:type|enter|input|fill|write)\b/i.test(raw)) {
      const valueMatch = raw.match(/(?:type|enter|input|fill|write)\s+"?([^"]+)"?\s+(?:in|into|on)\s+(.+)/i)
          || raw.match(/(?:type|enter|input|fill|write)\s+(.+)/i);
      steps.push({
        action: 'fill',
        description: raw,
        value: valueMatch?.[1],
        target: valueMatch?.[2],
      });
    } else if (/^(?:click|press|tap|hit|select)\b/i.test(raw)) {
      const targetMatch = raw.match(/(?:click|press|tap|hit|select)\s+(?:on\s+)?(?:the\s+)?(.+)/i);
      steps.push({ action: 'click', description: raw, target: targetMatch?.[1] });
    } else if (/^(?:search|find|look for)\b/i.test(raw)) {
      const queryMatch = raw.match(/(?:search|find|look)\s+(?:for\s+)?(.+)/i);
      steps.push({ action: 'search', description: raw, value: queryMatch?.[1] });
    } else if (/^(?:verify|check|assert|expect|confirm|ensure|should|see)\b/i.test(raw) || /\bshould\b/.test(lower)) {
      steps.push({ action: 'verify', description: raw });
    } else if (/^(?:add|remove|delete|update|create|save|submit|upload|download)\b/i.test(raw)) {
      const targetMatch = raw.match(/^\w+\s+(.+)/i);
      steps.push({ action: 'interact', description: raw, target: targetMatch?.[1] });
    } else if (/^(?:wait|pause)\b/i.test(raw)) {
      steps.push({ action: 'wait', description: raw });
    } else if (/^(?:scroll|drag|hover)\b/i.test(raw)) {
      steps.push({ action: 'gesture', description: raw });
    } else {
      steps.push({ action: 'interact', description: raw });
    }
  }

  return steps;
}

function formatAppMapSummary(appMap: AppMap): string {
  const lines: string[] = [];
  lines.push(`# Application Map`);
  lines.push(`**Base URL:** ${appMap.baseUrl}`);
  lines.push(`**Pages discovered:** ${appMap.pages.length}`);
  lines.push('');

  lines.push('## Pages');
  for (const page of appMap.pages) {
    lines.push(`### ${page.title}`);
    lines.push(`**URL:** ${page.url}`);
    if (page.forms.length > 0) {
      for (const form of page.forms)
        lines.push(`**Form:** Fields: ${form.fields.join(', ')} | Submit: "${form.submitButton}"`);
    }
    const interactiveElements = page.elements.filter(e =>
      ['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'searchbox'].includes(e.role)
    );
    if (interactiveElements.length > 0)
      lines.push(`**Interactive elements:** ${interactiveElements.map(e => `${e.role}("${e.name}")`).join(', ')}`);
    lines.push('');
  }

  if (appMap.flows.length > 0) {
    lines.push('## Detected Flows');
    for (const flow of appMap.flows) {
      lines.push(`### ${flow.name}`);
      for (let i = 0; i < flow.steps.length; i++)
        lines.push(`${i + 1}. ${flow.steps[i]}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}
