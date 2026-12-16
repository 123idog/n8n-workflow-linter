'use strict';

/**
 * The linter as MCP tools. Read-only: it reads files and sends GET requests, nothing else.
 *
 * The point is what does NOT reach the model. A workflow export can be hundreds of KB; the
 * server fetches and checks it here, and the model sees only the findings.
 */

const fs = require('node:fs/promises');
const { McpServer } = require('@modelcontextprotocol/server');
const { z } = require('zod');
const { lint, summarize, rules } = require('./index.js');
const { version } = require('../package.json');

const ICON = { error: '✖', warning: '⚠', info: 'ℹ' };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

const ignore = z.array(z.string()).optional().describe('Rule ids to skip, e.g. ["N002"]');

/** Errors written for the model: what went wrong and what to do, never file or key contents. */
class ToolError extends Error {}

async function answer(fn) {
  try {
    return { content: [{ type: 'text', text: await fn() }] };
  } catch (e) {
    const text = e instanceof ToolError || e instanceof TypeError ? e.message : `Unexpected error: ${e.name}`;
    return { isError: true, content: [{ type: 'text', text }] };
  }
}

function count({ error, warning, info }) {
  return `${error} error(s), ${warning} warning(s), ${info} info`;
}

function report(name, findings, explain) {
  const lines = [`${name}: ${count(summarize(findings))}`];
  const explained = new Set();
  for (const f of findings) {
    lines.push(`${ICON[f.severity]} ${f.rule} ${f.node ? `[${f.node}] ` : ''}${f.message}`);
    if (explain && !explained.has(f.rule)) {
      explained.add(f.rule);
      lines.push(`   why: ${f.why}`);
    }
  }
  return lines.join('\n');
}

async function readWorkflow(path) {
  let raw;
  try {
    raw = await fs.readFile(path, 'utf8');
  } catch (e) {
    throw new ToolError(`Cannot read ${path} (${e.code || e.name}).`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    // The parser's own message quotes the file, which may be something private.
    throw new ToolError(`${path} is not valid JSON.`);
  }
}

/** Minimal read-only client for the n8n public API. */
function n8nClient({ url, key, fetch: doFetch = fetch }) {
  const base = url.replace(/\/+$/, '').replace(/\/api\/v1$/, '');

  async function get(path) {
    let res;
    try {
      res = await doFetch(`${base}/api/v1${path}`, {
        headers: { 'X-N8N-API-KEY': key, accept: 'application/json' },
        redirect: 'error', // a redirect would carry the key to another host
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new ToolError(`Cannot reach n8n (${e.name}). Check N8N_API_URL.`);
    }
    if (res.status === 401 || res.status === 403) throw new ToolError('n8n refused the API key. Check N8N_API_KEY.');
    if (res.status === 404) throw new ToolError('n8n has no workflow with that id.');
    if (!res.ok) throw new ToolError(`n8n answered HTTP ${res.status}.`);
    return res.json();
  }

  return {
    workflow: (id) => get(`/workflows/${encodeURIComponent(id)}`),
    async activeWorkflows() {
      const all = [];
      let cursor = '';
      do {
        const page = await get(`/workflows?active=true&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        all.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      return all;
    },
  };
}

function createServer({ env = process.env, fetch } = {}) {
  const server = new McpServer({ name: 'n8n-workflow-linter', version });
  const live = env.N8N_API_URL && env.N8N_API_KEY ? n8nClient({ url: env.N8N_API_URL, key: env.N8N_API_KEY, fetch }) : null;

  server.registerTool(
    'lint_workflow',
    {
      title: 'Lint one n8n workflow',
      description:
        'Check one n8n workflow for bugs that do not throw errors: capped Data Table reads, expressions missing {{ }}, ' +
        'references to renamed nodes, hard-coded secrets, calls without retry. Use it before deploying a workflow or after ' +
        'editing one. ' +
        (live
          ? 'Give a file path, or the id of a workflow on the connected n8n instance. Prefer these over fetching the JSON yourself.'
          : 'Give the path of an exported JSON file.'),
      inputSchema: z.object({
        path: z.string().optional().describe('Path of an exported workflow JSON file'),
        ...(live && { id: z.string().optional().describe('Workflow id on the connected n8n instance') }),
        explain: z.boolean().optional().describe('Add why each rule matters'),
        ignore,
      }),
      annotations: { ...READ_ONLY, openWorldHint: Boolean(live) },
    },
    ({ path, id, explain, ignore }) =>
      answer(async () => {
        if (Boolean(path) === Boolean(id)) throw new ToolError(live ? 'Give either path or id, not both.' : 'Give a path.');
        const workflow = path ? await readWorkflow(path) : await live.workflow(id);
        const name = workflow.name || (workflow.data && workflow.data.name) || path || id;
        return report(name, lint(workflow, { ignore }), explain);
      })
  );

  if (live) {
    server.registerTool(
      'lint_active_workflows',
      {
        title: 'Lint every active workflow',
        description:
          'Check all active workflows on the connected n8n instance and rank them by errors. Use it for an overview; then ' +
          'call lint_workflow with an id for the details.',
        inputSchema: z.object({
          rule: z.string().optional().describe('Only this rule id, and list every finding, e.g. "N008"'),
          limit: z.number().int().min(1).max(200).optional().describe('How many rows to show (default 20)'),
          ignore,
        }),
        annotations: { ...READ_ONLY, openWorldHint: true },
      },
      ({ rule, limit = 20, ignore }) =>
        answer(async () => {
          const only = rule && rule.toUpperCase();
          if (only && !rules.some((r) => r.id === only)) throw new ToolError(`No rule ${rule}. Call list_rules.`);
          const workflows = await live.activeWorkflows();
          const results = workflows
            .map((wf) => ({ wf, findings: lint(wf, { ignore }).filter((f) => !only || f.rule === only) }))
            .filter((r) => r.findings.length)
            .map((r) => ({ ...r, total: summarize(r.findings) }))
            .sort((a, b) => b.total.error - a.total.error || b.total.warning - a.total.warning);

          const perRule = {};
          for (const { findings } of results) for (const f of findings) perRule[f.rule] = (perRule[f.rule] || 0) + 1;
          const totals = Object.entries(perRule).sort().map(([id, n]) => `${id}: ${n}`);

          const rows = only
            ? results.flatMap(({ wf, findings }) => findings.map((f) => `${wf.id} ${wf.name} ${f.node ? `[${f.node}] ` : ''}${f.message}`))
            : results.map(({ wf, total }) => `${wf.id} ${wf.name}: ${count(total)}`);
          return [
            `Checked ${workflows.length} active workflows; ${results.length} have findings.`,
            totals.length ? `By rule: ${totals.join(', ')}` : 'Nothing to report.',
            ...rows.slice(0, limit),
            // Never let a cut-off list look like the whole list.
            ...(rows.length > limit ? [`(showing ${limit} of ${rows.length}; raise limit to see more)`] : []),
          ].join('\n');
        })
    );
  }

  server.registerTool(
    'list_rules',
    {
      title: 'List the lint rules',
      description: 'Every rule with its severity and the production failure behind it.',
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    () => answer(async () => rules.map((r) => `${r.id} ${r.severity}: ${r.title}\n   ${r.why}`).join('\n'))
  );

  return server;
}

module.exports = { createServer };
