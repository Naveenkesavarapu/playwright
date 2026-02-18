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

type JsonSchemaProperty = {
  type?: string;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  items?: JsonSchemaProperty;
  enum?: any[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

function validateValue(value: any, schema: JsonSchemaProperty, path: string): string[] {
  const errors: string[] = [];

  if (schema.type) {
    const actualType = Array.isArray(value) ? 'array' : typeof value;
    if (schema.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value))
        errors.push(`${path}: expected integer, got ${actualType} (${value})`);
    } else if (schema.type === 'number') {
      if (typeof value !== 'number')
        errors.push(`${path}: expected number, got ${actualType}`);
    } else if (schema.type !== actualType) {
      errors.push(`${path}: expected ${schema.type}, got ${actualType}`);
    }
  }

  if (schema.enum && !schema.enum.includes(value))
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum)
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength)
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    if (schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(value))
          errors.push(`${path}: value does not match pattern "${schema.pattern}"`);
      } catch {
        // Invalid regex in schema
      }
    }
  }

  if (schema.type === 'object' && schema.properties && typeof value === 'object' && value !== null) {
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value))
          errors.push(`${path}: missing required property "${reqKey}"`);
      }
    }
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      if (key in value)
        errors.push(...validateValue(value[key], propSchema, `${path}.${key}`));
    }
  }

  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++)
      errors.push(...validateValue(value[i], schema.items, `${path}[${i}]`));
  }

  return errors;
}

export const apiCall = defineTestTool({
  schema: {
    name: 'api_call',
    title: 'API call',
    description: 'Make an HTTP API call. Can be used alongside browser tests for setup, verification, or mixed API+UI testing.',
    inputSchema: z.object({
      method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).describe('HTTP method'),
      url: z.string().describe('Full URL for the API request'),
      headers: z.record(z.string(), z.string()).optional().describe('HTTP headers as key-value pairs'),
      body: z.string().optional().describe('Request body (JSON string for JSON APIs)'),
      expectedStatus: z.number().optional().describe('Expected HTTP status code for validation'),
    }),
    type: 'readOnly',
  },

  handle: async (_context, params) => {
    const headers: Record<string, string> = params.headers ? Object.fromEntries(
      Object.entries(params.headers).map(([k, v]) => [k, String(v)])
    ) : {};

    const fetchOptions: RequestInit = {
      method: params.method,
      headers,
    };

    if (params.body && params.method !== 'GET')
      fetchOptions.body = params.body;

    const startTime = Date.now();
    let response: Response;
    try {
      response = await globalThis.fetch(params.url, fetchOptions);
    } catch (e) {
      return {
        content: [{ type: 'text', text: `# API Call Failed\n\n**Error:** ${String(e)}\n**URL:** ${params.method} ${params.url}` }],
        isError: true,
      };
    }
    const elapsed = Date.now() - startTime;

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => { responseHeaders[key] = value; });

    let bodyText: string;
    try {
      bodyText = await response.text();
    } catch {
      bodyText = '<unable to read body>';
    }

    let bodyFormatted = bodyText;
    try {
      const parsed = JSON.parse(bodyText);
      bodyFormatted = JSON.stringify(parsed, null, 2);
    } catch {
      // Not JSON, keep as-is
    }

    const statusMatch = params.expectedStatus === undefined || response.status === params.expectedStatus;
    const result: string[] = [];
    result.push('# API Response');
    result.push('');
    result.push(`**Status:** ${response.status} ${response.statusText}`);
    result.push(`**Time:** ${elapsed}ms`);
    result.push(`**URL:** ${params.method} ${params.url}`);
    result.push('');

    if (params.expectedStatus !== undefined) {
      result.push(`**Status validation:** ${statusMatch ? 'PASS' : `FAIL (expected ${params.expectedStatus}, got ${response.status})`}`);
      result.push('');
    }

    result.push('## Headers');
    for (const [key, value] of Object.entries(responseHeaders))
      result.push(`- ${key}: ${value}`);
    result.push('');

    result.push('## Body');
    result.push('```json');
    result.push(bodyFormatted.slice(0, 5000));
    if (bodyFormatted.length > 5000)
      result.push('\n... (truncated)');
    result.push('```');

    return { content: [{ type: 'text', text: result.join('\n') }], isError: !statusMatch };
  },
});

export const apiValidateSchema = defineTestTool({
  schema: {
    name: 'api_validate_schema',
    title: 'Validate API schema',
    description: 'Validate an API response body against a JSON schema. Makes the request and checks the response structure.',
    inputSchema: z.object({
      url: z.string().describe('Full URL for the API request'),
      method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).default('GET').describe('HTTP method'),
      headers: z.record(z.string(), z.string()).optional().describe('HTTP headers'),
      body: z.string().optional().describe('Request body for POST/PUT/PATCH'),
      schema: z.record(z.string(), z.any()).describe('JSON Schema to validate the response against'),
    }),
    type: 'readOnly',
  },

  handle: async (_context, params) => {
    const headers: Record<string, string> = params.headers ? Object.fromEntries(
      Object.entries(params.headers).map(([k, v]) => [k, String(v)])
    ) : {};

    const fetchOptions: RequestInit = {
      method: params.method,
      headers,
    };

    if (params.body && params.method !== 'GET')
      fetchOptions.body = params.body;

    let response: Response;
    try {
      response = await globalThis.fetch(params.url, fetchOptions);
    } catch (e) {
      return {
        content: [{ type: 'text', text: `# Schema Validation Failed\n\n**Error:** ${String(e)}` }],
        isError: true,
      };
    }

    let bodyText: string;
    try {
      bodyText = await response.text();
    } catch {
      return {
        content: [{ type: 'text', text: '# Schema Validation Failed\n\n**Error:** Unable to read response body' }],
        isError: true,
      };
    }

    let parsed: any;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return {
        content: [{ type: 'text', text: '# Schema Validation Failed\n\n**Error:** Response is not valid JSON' }],
        isError: true,
      };
    }

    const errors = validateValue(parsed, params.schema as JsonSchemaProperty, '$');

    const result: string[] = [];
    result.push('# Schema Validation Results');
    result.push('');
    result.push(`**URL:** ${params.method} ${params.url}`);
    result.push(`**Status:** ${response.status}`);
    result.push(`**Validation:** ${errors.length === 0 ? 'PASS' : 'FAIL'}`);
    result.push('');

    if (errors.length > 0) {
      result.push('## Errors');
      for (const error of errors)
        result.push(`- ${error}`);
      result.push('');
    }

    result.push('## Response (excerpt)');
    result.push('```json');
    const formatted = JSON.stringify(parsed, null, 2);
    result.push(formatted.slice(0, 3000));
    if (formatted.length > 3000)
      result.push('\n... (truncated)');
    result.push('```');

    result.push('');
    result.push('## Schema');
    result.push('```json');
    result.push(JSON.stringify(params.schema, null, 2).slice(0, 1000));
    result.push('```');

    return { content: [{ type: 'text', text: result.join('\n') }], isError: errors.length > 0 };
  },
});
