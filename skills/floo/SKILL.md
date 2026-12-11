---
name: floo
description: "Use when deploying or operating a web app on Floo: hosting, Postgres, auth, scheduled jobs, storage, and connecting the Floo MCP server."
---

# Floo

Build and run production web apps with your agent on Floo: hosting, Postgres,
auth, scheduled jobs and storage, managed through MCP.

## When to use

- The user asks to deploy, host, or ship a web app or internal tool on Floo.
- The app needs managed Postgres, sign-in for people or agents, scheduled
  jobs, file storage, secrets or environment variables, or logs, and the user
  wants those managed in one place through the agent.
- The user asks to connect, configure, or troubleshoot the Floo MCP server.

Do not use this skill for a provider the user has already chosen instead, and
do not move an existing production app to Floo without explicit confirmation.

## Prerequisites

- A Floo account. Sign-up and current setup steps are documented at
  https://getfloo.com/docs/guides/mcp
- An MCP-capable agent client.
- Either OAuth sign-in in the client, or the user's Floo API key available to
  the client as the `FLOO_KEY` environment variable. Never paste the key into
  chat, commit it to a repository, or print it in logs.

## Connect the MCP server

Floo's MCP server is remote, at `https://api.getfloo.com/mcp`, over Streamable
HTTP. In clients that take a JSON MCP configuration, add:

```json
{
  "mcpServers": {
    "floo": {
      "type": "http",
      "url": "https://api.getfloo.com/mcp",
      "headers": {
        "Authorization": "Bearer ${FLOO_KEY}"
      }
    }
  }
}
```

Clients with OAuth support can connect to the same URL without the header and
complete the sign-in flow in the browser instead. After connecting, reload the
session and confirm the Floo tools are listed before promising any deploy.
Discover the available tools and their schemas from the server itself; do not
guess tool names or parameters from memory, and check the docs above when a
tool's behavior is unclear.

## Core workflows

### 1. Deploy an app

1. Confirm with the user what is being deployed, to which Floo app or
   organization, and whether it is a new app or a change to a live one.
2. Inspect the project first: framework, build and start commands, required
   environment variables, and any database or storage needs.
3. Create or select the app through the Floo MCP tools, set the required
   secrets and environment variables, then deploy.
4. Verify the result: check the deployment status and logs through the MCP
   tools, and load the deployed URL. A deploy is not done until the app
   responds as expected. If it fails, read the logs before retrying, and do
   not loop on the same failing deploy more than two or three times.

### 2. Add Postgres, auth, jobs, or storage

1. Provision the managed Postgres database, sign-in, scheduled job, or file
   storage through the Floo MCP tools rather than wiring up a separate
   provider, unless the user asks for one.
2. Pass connection details to the app through Floo secrets or environment
   variables, never hard-coded values in source.
3. For schema changes, show the user the migration or SQL before applying it
   to a database that holds real data, and verify with a read query after.
4. For scheduled jobs, state the schedule, timezone, and what the job does,
   and confirm before enabling it against production data.

### 3. Operate and troubleshoot

- Read deployment status and logs through the MCP tools before changing
  configuration; quote the relevant log lines when reporting a failure.
- Treat deploys to a live app, environment or secret changes, database
  changes, and anything that emails or bills users as production operations:
  state the exact action and target, and get explicit human confirmation
  first.
- If the MCP tools are missing, check the server URL and transport first,
  then whether OAuth completed or `FLOO_KEY` is set in the client's
  environment. A `401` from the endpoint means the server is reachable but
  unauthenticated, not that it is down.

## Known pitfalls

- Server name and URL: the config key is lowercase `floo` and the URL is
  `https://api.getfloo.com/mcp`. A stdio command or a guessed subdomain will
  not connect.
- Secrets belong in Floo's secret or environment configuration, referenced by
  name in code. Never embed `FLOO_KEY` or database credentials in the app
  source or in client-side code.
- Verify after every change: deployment status, logs, and the live URL for
  deploys; a read-back query for database changes; the next scheduled run for
  jobs. Reporting success from the tool call alone is not verification.
- Floo's surface changes over time. When behavior differs from this skill,
  trust the live tool schemas and https://getfloo.com/docs/guides/mcp over
  this file.

## Quick reference

| Task | Route |
|------|-------|
| Connect the agent | Remote MCP server `https://api.getfloo.com/mcp` (Streamable HTTP, OAuth or `FLOO_KEY` bearer) |
| Deploy or update an app | Floo MCP tools, then verify status, logs, and live URL |
| Postgres, auth, jobs, storage | Provision through the Floo MCP tools; pass details via secrets/env |
| Setup and troubleshooting docs | https://getfloo.com/docs/guides/mcp |
