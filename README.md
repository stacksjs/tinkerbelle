# TinkerBelle

**TinkerBelle** is a desktop TypeScript REPL and live-operations console for [Stacks](https://stacksjs.com) applications (macOS, Windows, and Linux). Run TypeScript directly against your booted models, actions, jobs, queues, cache, and database — locally or over SSH, Docker, and Kubernetes without writing anything to the target host.

## Highlights

- **Local & Remote Sessions**: Run against the built-in sandbox, local Stacks projects, `buddy deploy` boxes, SSH hosts (with jump hosts & ControlMaster multiplexing), Docker containers, and Kubernetes pods.
- **Production Safety**: Project trust gate for local hooks, two-step confirmation on production environments, Dry Run (always-rollback DB transaction), and multi-dialect Read-Only SQL guard.
- **Typed Result & Live-Ops Views**: Expandable object inspector, filterable DataGrid, relation graph, HTML/mail preview, Diff baseline mode, SQL + `EXPLAIN` panel, live log tailing, Queue/Cache/Features/Routes/Schema/Config inspectors, and inline `//?` probes.
- **Home Lang LSP**: Out-of-process TypeScript completions, hover, signature help, and diagnostics powered by Home (`home lsp --stdio`).
- **AI & MCP**: Bring-your-own-key Anthropic/OpenAI or local Ollama inline suggestions and assistant, plus a bearer-authenticated MCP server for AI coding tools.

## Development

```bash
bun install
./buddy dev           # Web site + dev server
./buddy dev:desktop   # Desktop app in development
```

## Testing & Quality

```bash
bun test tests/unit         # Unit test suite
bun run typecheck:app       # TypeScript typecheck
./buddy lint                # Pickier lint
```

## Desktop Builds

Slim cross-platform desktop installers powered by Home and Craft:

```bash
bun bin/build-desktop-home.ts --target darwin-arm64 --package --smoke
bun bin/build-desktop-home.ts --target linux-x64 --package
bun bin/build-desktop-home.ts --target win32-x64 --package
```
