# n8n-workflow-linter

[![CI](https://github.com/123idog/n8n-workflow-linter/actions/workflows/ci.yml/badge.svg)](https://github.com/123idog/n8n-workflow-linter/actions/workflows/ci.yml)
![MCP server](https://img.shields.io/badge/MCP-server-blue)
![license: MIT](https://img.shields.io/badge/license-MIT-blue)

**A linter for n8n workflows. It catches the bugs that don't throw errors.**

n8n workflows fail quietly: an expression sent as plain text, a lookup capped at 50 rows, a request that drops an item on the first timeout, an expression pointing to a node that was renamed. The executions are green and the data is wrong.

`n8n-lint` reads an exported workflow JSON and reports these problems **before** you deploy. It runs offline and needs no n8n instance. It is also an [MCP server](#use-it-from-claude-code), so an AI assistant can check a workflow before it deploys one.

```text
$ n8n-lint examples/bad-workflow.json

examples/bad-workflow.json  (Demo | Form >> CRM | broken on purpose)
  ✖ N001 [Create Lead] queryParameters.parameters.0.value = "=$json.source" is sent as plain text: the {{ }} is missing.
  ✖ N005 [Create Lead] references node "Get Rows", which is not in this workflow.
  ✖ N006 [Create Lead] connects to "Write Back", which is not a node.
  ✖ N008 [Create Lead] headerParameters.parameters.0.value contains what looks like a literal secret.
  ⚠ N002 [Create Lead] calls an external service but "Retry On Fail" is off.
  ⚠ N002 [Old Slack Ping] calls an external service but "Retry On Fail" is off.
  ⚠ N003 settings.errorWorkflow is not set; production failures will be silent.
  ⚠ N004 [Get Pending Rows] Data Table "get" without returnAll or an explicit limit: capped at the default page size.
  ⚠ N007 [Old Slack Ping] has no incoming connection and is not a trigger.
  ⚠ N009 [Every Morning] workflow settings.timezone is not set.
  ℹ N010 [Debug Step] is disabled.
  4 error(s), 6 warning(s), 1 info
```

---

## Rules

| ID | Severity | Catches |
|---|---|---|
| N001 | error | An n8n variable without `{{ }}`, like `=$json.name`: n8n sends it as that literal text |
| N002 | warning | HTTP Request or credentialed API node without **Retry On Fail** |
| N003 | warning | No error workflow, so production failures are silent |
| N004 | warning | Data Table `get` without **Return All** or a limit, silently capped at the default page |
| N005 | error | `$('Node')` / `$node["Node"]` pointing to a node that doesn't exist (after a rename or copy) |
| N006 | error | Connection to a node that doesn't exist |
| N007 | warning | A node that can never run (no incoming connection, not a trigger, not an AI sub-node) |
| N008 | error | Hard-coded API keys, tokens or bearer headers in parameters (keys that are public by design are skipped) |
| N009 | warning | Schedule trigger without an explicit workflow timezone |
| N010 | info | Disabled nodes left in the workflow |

`n8n-lint --rules` prints each rule with the reason it exists. Every rule comes from a failure I saw in production.

---

## Use it from Claude Code

![Claude Code checks a workflow with n8n-lint and advises against deploying it](docs/mcp-demo.gif)

*A real run on an invented workflow, shortened.*

```bash
claude mcp add n8n-lint -- npx -y -p github:123idog/n8n-workflow-linter n8n-lint-mcp
```

On Windows, put `cmd /c` before `npx`. Any other MCP client works with the same command.

| Tool | Does |
|---|---|
| `lint_workflow` | Checks one workflow, from a file or by its id on your n8n instance |
| `lint_active_workflows` | Checks every active workflow and ranks them, or lists every finding of one rule |
| `list_rules` | The rules and why each one exists |

Reading from an instance is optional. It needs `N8N_API_URL` and `N8N_API_KEY` in the environment; without them only the file tools are offered.

- **Read-only.** It reads files and sends `GET` requests. It cannot change a workflow.
- **The workflow JSON stays out of the conversation.** The model gets the findings, not hundreds of KB of nodes.
- **Secrets are located, not printed.** A finding names the node and the field.
- **A cut list says so**: "showing 20 of 64".

---

## Install and run

```bash
npm install -g github:123idog/n8n-workflow-linter

n8n-lint my-workflow.json                # human-readable
n8n-lint workflows/*.json --explain      # include why each rule matters
n8n-lint my-workflow.json --json         # machine-readable
n8n-lint my-workflow.json --ignore N002,N010
```

The exit code is `1` if there's any error-level finding, so the linter can gate a CI pipeline or a deploy script:

```bash
n8n-lint workflow.json && ./deploy.sh workflow.json
```

It accepts both a workflow export and an n8n API response (`{ "data": { ... } }`).

### As a library

```js
const { lint, summarize } = require('n8n-workflow-linter');

const findings = lint(workflowJson, { ignore: ['N010'] });
// [{ rule: 'N004', severity: 'error', node: 'Get Pending Rows', message: '...', why: '...' }]
```

---

## Use it in CI

Keep exported workflows in Git and lint them on every push:

```yaml
- run: npx github:123idog/n8n-workflow-linter workflows/*.json
```

---

## Tests

```bash
npm test
```

The tests cover every rule, including its false-positive cases, and drive the MCP server through the official client. The example workflows are invented.

### What version 0.1 got wrong

Before adding the MCP server I ran the linter on 142 active production workflows. Three rules were mostly noise:

| Rule | Findings | What was wrong |
|---|---|---|
| N001 | 53 | It claimed a literal like `"=ready"` breaks a filter. n8n's own evaluator returns `"ready"`. The rule now looks for the real bug, a missing `{{ }}` |
| N004 | 64, of which 48 wrong | It assumed the default Data Table operation is `get`. It is `insert`, and exports leave defaults out |
| N005 | 45, all wrong | It read `$('saveBtn')` in a web page built by a Code node as a reference to an n8n node |

N008 also reported 15 Supabase publishable keys, which are public by design. A linter that cries wolf gets ignored, so each of these is now a test.

---

## Roadmap

- Rule: AI Agent / LLM chain without a fallback model
- Rule: Code node that returns a different item count than it received without saying so
- Rule: webhook that responds before validating input
- Config file (`.n8nlintrc`) for per-project rule settings

---

## Author

**Ido Guy**, AI & Automation Engineer, running 100+ production n8n workflows. [LinkedIn](https://www.linkedin.com/in/ido-guy)

MIT License. Not affiliated with n8n GmbH.
