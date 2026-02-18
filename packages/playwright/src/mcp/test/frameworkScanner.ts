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

export type PageObjectInfo = {
  className: string;
  filePath: string;
  baseClass: string | undefined;
  locators: Array<{ name: string; selector: string }>;
  methods: Array<{ name: string; params: string[]; isAction: boolean }>;
};

export type HelperInfo = {
  modulePath: string;
  functions: Array<{ name: string; signature: string }>;
};

export type BaseClassInfo = {
  className: string;
  filePath: string;
  methods: string[];
};

export type FrameworkConventions = {
  locatorStyle: 'class_attribute' | 'property' | 'dictionary';
  namingPattern: string;
  importStyle: string;
  directoryLayout: Record<string, string>;
};

export type FrameworkContext = {
  rootDir: string;
  language: 'python';
  pageObjects: PageObjectInfo[];
  helpers: HelperInfo[];
  baseClasses: BaseClassInfo[];
  conventions: FrameworkConventions;
};

const PAGE_OBJECT_DIRS = ['pages', 'page_objects', 'pageobjects', 'pom'];
const HELPER_DIRS = ['helpers', 'utils', 'utilities', 'common', 'lib'];
const COMPONENT_DIRS = ['components', 'widgets', 'elements'];
const IGNORED_DIRS = ['__pycache__', '.git', 'node_modules', '.venv', 'venv', 'env', '.tox', '.pytest_cache'];

async function collectPythonFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.includes(entry.name))
      continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory())
      results.push(...await collectPythonFiles(fullPath));
    else if (entry.name.endsWith('.py') && !entry.name.startsWith('__'))
      results.push(fullPath);
  }
  return results;
}

function parseClassDefinitions(content: string): Array<{ className: string; baseClass: string | undefined; body: string }> {
  const classRegex = /^class\s+(\w+)\s*(?:\(([^)]*)\))?\s*:/gm;
  const classes: Array<{ className: string; baseClass: string | undefined; body: string }> = [];
  let match;
  while ((match = classRegex.exec(content)) !== null) {
    const className = match[1];
    const baseClassRaw = match[2]?.trim();
    const baseClass = baseClassRaw && baseClassRaw !== 'object' ? baseClassRaw.split(',')[0].trim() : undefined;
    const startIndex = match.index + match[0].length;
    const body = extractIndentedBlock(content, startIndex);
    classes.push({ className, baseClass, body });
  }
  return classes;
}

function extractIndentedBlock(content: string, startIndex: number): string {
  const lines = content.substring(startIndex).split('\n');
  const bodyLines: string[] = [];
  let baseIndent: number | undefined;
  for (const line of lines) {
    if (line.trim() === '') {
      bodyLines.push(line);
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (baseIndent === undefined) {
      if (indent === 0)
        break;
      baseIndent = indent;
    }
    if (indent < baseIndent)
      break;
    bodyLines.push(line);
  }
  return bodyLines.join('\n');
}

function parseLocators(classBody: string): Array<{ name: string; selector: string }> {
  const locators: Array<{ name: string; selector: string }> = [];
  // self.name = page.locator("selector") or self.name = page.locator('selector')
  const locatorRegex = /self\.(\w+)\s*=\s*(?:self\.)?page\.locator\(\s*(['"])(.*?)\2\s*\)/g;
  let match;
  while ((match = locatorRegex.exec(classBody)) !== null)
    locators.push({ name: match[1], selector: match[3] });

  // self.name = page.get_by_role/get_by_text/get_by_test_id(...)
  const getByRegex = /self\.(\w+)\s*=\s*(?:self\.)?page\.(get_by_\w+)\(([^)]+)\)/g;
  while ((match = getByRegex.exec(classBody)) !== null)
    locators.push({ name: match[1], selector: `${match[2]}(${match[3]})` });

  // UPPER_CASE = "selector" (class-level constant locators)
  const constLocatorRegex = /^\s+([A-Z_]+)\s*=\s*(['"])(.*?)\2/gm;
  while ((match = constLocatorRegex.exec(classBody)) !== null)
    locators.push({ name: match[1], selector: match[3] });

  return locators;
}

function parseMethods(classBody: string): Array<{ name: string; params: string[]; isAction: boolean }> {
  const methods: Array<{ name: string; params: string[]; isAction: boolean }> = [];
  const methodRegex = /(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)/g;
  const actionKeywords = ['click', 'fill', 'type', 'select', 'check', 'uncheck', 'hover', 'press', 'navigate', 'goto', 'open', 'close', 'submit', 'login', 'logout', 'search', 'add', 'remove', 'delete', 'create', 'update', 'save', 'upload', 'download', 'drag', 'drop', 'scroll', 'wait', 'set', 'enter'];
  let match;
  while ((match = methodRegex.exec(classBody)) !== null) {
    const name = match[1];
    if (name.startsWith('_'))
      continue;
    const rawParams = match[2].split(',')
        .map(p => p.trim())
        .filter(p => p && p !== 'self');
    const params = rawParams.map(p => p.split(':')[0].split('=')[0].trim());
    const isAction = actionKeywords.some(kw => name.toLowerCase().includes(kw));
    methods.push({ name, params, isAction });
  }
  return methods;
}

function parseFunctions(content: string): Array<{ name: string; signature: string }> {
  const functions: Array<{ name: string; signature: string }> = [];
  const funcRegex = /^(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)/gm;
  let match;
  while ((match = funcRegex.exec(content)) !== null) {
    const name = match[1];
    if (name.startsWith('_'))
      continue;
    functions.push({ name, signature: `${name}(${match[2].trim()})` });
  }
  return functions;
}

function isPageObjectClass(className: string, baseClass: string | undefined, locators: Array<{ name: string; selector: string }>, methods: Array<{ name: string; params: string[]; isAction: boolean }>): boolean {
  if (/Page$|Component$|Widget$|Element$|Section$|Modal$|Dialog$|Form$/i.test(className))
    return true;
  if (baseClass && /Page|Base|Component/i.test(baseClass))
    return true;
  if (locators.length > 0 && methods.length > 0)
    return true;
  return false;
}

function detectLocatorStyle(pageObjects: PageObjectInfo[]): FrameworkConventions['locatorStyle'] {
  let classAttrCount = 0;
  let propertyCount = 0;
  let dictCount = 0;
  for (const po of pageObjects) {
    for (const loc of po.locators) {
      if (loc.name === loc.name.toUpperCase())
        classAttrCount++;
      else if (loc.selector.startsWith('get_by_'))
        propertyCount++;
      else
        propertyCount++;
    }
  }
  if (dictCount > classAttrCount && dictCount > propertyCount)
    return 'dictionary';
  if (classAttrCount > propertyCount)
    return 'class_attribute';
  return 'property';
}

function detectDirectoryLayout(rootDir: string, files: string[]): Record<string, string> {
  const layout: Record<string, string> = {};
  const relativePaths = files.map(f => path.relative(rootDir, f));
  for (const relPath of relativePaths) {
    const topDir = relPath.split(path.sep)[0];
    if (PAGE_OBJECT_DIRS.includes(topDir.toLowerCase()))
      layout['pages'] = topDir;
    if (HELPER_DIRS.includes(topDir.toLowerCase()))
      layout['helpers'] = topDir;
    if (COMPONENT_DIRS.includes(topDir.toLowerCase()))
      layout['components'] = topDir;
    if (topDir.toLowerCase().startsWith('test'))
      layout['tests'] = topDir;
  }
  return layout;
}

function detectNamingPattern(pageObjects: PageObjectInfo[]): string {
  if (pageObjects.length === 0)
    return 'PascalCase class with _page suffix on file';
  const patterns: string[] = [];
  const classNames = pageObjects.map(po => po.className);
  if (classNames.every(n => n.endsWith('Page')))
    patterns.push('Classes end with "Page"');
  else if (classNames.every(n => /Page|Component|Element/.test(n)))
    patterns.push('Classes end with Page/Component/Element');
  const fileNames = pageObjects.map(po => path.basename(po.filePath, '.py'));
  if (fileNames.every(n => n.includes('_')))
    patterns.push('snake_case file names');
  return patterns.join('; ') || 'Mixed naming';
}

function detectImportStyle(rootDir: string, pageObjects: PageObjectInfo[]): string {
  if (pageObjects.length === 0)
    return 'from pages.<module> import <Class>';
  const relPaths = pageObjects.map(po => path.relative(rootDir, po.filePath));
  const topDirs = [...new Set(relPaths.map(p => p.split(path.sep)[0]))];
  if (topDirs.length === 1)
    return `from ${topDirs[0]}.<module> import <Class>`;
  return `from <package>.<module> import <Class>`;
}

export async function scanFramework(frameworkDir: string): Promise<FrameworkContext> {
  const resolvedDir = path.resolve(frameworkDir);
  const files = await collectPythonFiles(resolvedDir);

  const pageObjects: PageObjectInfo[] = [];
  const helpers: HelperInfo[] = [];
  const allClasses: Array<{ className: string; baseClass: string | undefined; filePath: string }> = [];

  for (const filePath of files) {
    const content = await fs.promises.readFile(filePath, 'utf8');
    const relPath = path.relative(resolvedDir, filePath);
    const topDir = relPath.split(path.sep)[0]?.toLowerCase() || '';
    const isHelperDir = HELPER_DIRS.includes(topDir);

    const classes = parseClassDefinitions(content);
    for (const cls of classes) {
      allClasses.push({ className: cls.className, baseClass: cls.baseClass, filePath });
      const locators = parseLocators(cls.body);
      const methods = parseMethods(cls.body);

      if (isPageObjectClass(cls.className, cls.baseClass, locators, methods)) {
        pageObjects.push({
          className: cls.className,
          filePath,
          baseClass: cls.baseClass,
          locators,
          methods,
        });
      }
    }

    if (isHelperDir || (!classes.length && parseFunctions(content).length > 0)) {
      const functions = parseFunctions(content);
      if (functions.length > 0) {
        helpers.push({
          modulePath: filePath,
          functions,
        });
      }
    }
  }

  // Identify base classes: classes that are inherited by multiple page objects
  const baseClassNames = new Set<string>();
  for (const po of pageObjects) {
    if (po.baseClass)
      baseClassNames.add(po.baseClass);
  }

  const baseClasses: BaseClassInfo[] = [];
  for (const cls of allClasses) {
    if (baseClassNames.has(cls.className)) {
      const content = await fs.promises.readFile(cls.filePath, 'utf8');
      const parsed = parseClassDefinitions(content).find(c => c.className === cls.className);
      const methods = parsed ? parseMethods(parsed.body).map(m => m.name) : [];
      baseClasses.push({
        className: cls.className,
        filePath: cls.filePath,
        methods,
      });
    }
  }

  const conventions: FrameworkConventions = {
    locatorStyle: detectLocatorStyle(pageObjects),
    namingPattern: detectNamingPattern(pageObjects),
    importStyle: detectImportStyle(resolvedDir, pageObjects),
    directoryLayout: detectDirectoryLayout(resolvedDir, files),
  };

  return {
    rootDir: resolvedDir,
    language: 'python',
    pageObjects,
    helpers,
    baseClasses,
    conventions,
  };
}

export function formatFrameworkSummary(ctx: FrameworkContext): string {
  const lines: string[] = [];
  lines.push(`# Framework Analysis`);
  lines.push(`**Root:** ${ctx.rootDir}`);
  lines.push(`**Language:** ${ctx.language}`);
  lines.push('');

  if (ctx.baseClasses.length > 0) {
    lines.push(`## Base Classes (${ctx.baseClasses.length})`);
    for (const bc of ctx.baseClasses) {
      lines.push(`- **${bc.className}** (${path.relative(ctx.rootDir, bc.filePath)})`);
      if (bc.methods.length > 0)
        lines.push(`  Methods: ${bc.methods.join(', ')}`);
    }
    lines.push('');
  }

  if (ctx.pageObjects.length > 0) {
    lines.push(`## Page Objects (${ctx.pageObjects.length})`);
    for (const po of ctx.pageObjects) {
      lines.push(`- **${po.className}** (${path.relative(ctx.rootDir, po.filePath)})${po.baseClass ? ` extends ${po.baseClass}` : ''}`);
      if (po.locators.length > 0)
        lines.push(`  Locators: ${po.locators.map(l => l.name).join(', ')}`);
      if (po.methods.length > 0)
        lines.push(`  Methods: ${po.methods.map(m => `${m.name}(${m.params.join(', ')})`).join(', ')}`);
    }
    lines.push('');
  }

  if (ctx.helpers.length > 0) {
    lines.push(`## Helpers (${ctx.helpers.length})`);
    for (const h of ctx.helpers) {
      lines.push(`- **${path.relative(ctx.rootDir, h.modulePath)}**`);
      lines.push(`  Functions: ${h.functions.map(f => f.signature).join(', ')}`);
    }
    lines.push('');
  }

  lines.push(`## Detected Conventions`);
  lines.push(`- Locator style: ${ctx.conventions.locatorStyle}`);
  lines.push(`- Naming pattern: ${ctx.conventions.namingPattern}`);
  lines.push(`- Import style: ${ctx.conventions.importStyle}`);
  if (Object.keys(ctx.conventions.directoryLayout).length > 0)
    lines.push(`- Directory layout: ${Object.entries(ctx.conventions.directoryLayout).map(([k, v]) => `${k}=${v}`).join(', ')}`);

  return lines.join('\n');
}
