# Agent links

An Agent link gives its holder the same full access as an owner script token. One URL serves both an agent setup guide and the control MCP server. The URL is a credential, including when you only want to read the guide.

## Make a link

From an existing owner connection to the control MCP, call `agent_links` with `{"action":"create","name":"Travel laptop"}`. Use a script token or an OAuth grant with **Make changes**. An agent can do this for the owner without any browser steps. Use a short name of up to 47 characters.

Alternatively, open **Settings → Claude Code → Agent link**, enter a name, choose **Make link** and copy it. Use a separate link for each client so you can identify its sessions and revoke it independently.

The address comes from **Settings → Web address**, falling back to the configured public URL. Desktop installations without a web address use the local loopback port. A remote agent needs a reachable web address.

## Use the link

A link has the form `https://subcrew.example.com/connect/<secret>`. Never paste a real one into a public URL checker or a shared terminal. The agent can GET the URL to read a Markdown guide with the actual commands filled in. Use the private configuration of a trusted client.

| Client | Setup |
|---|---|
| [Claude Code](https://code.claude.com/docs/en/mcp) | `claude mcp add --transport http subcrew <link>` |
| Codex CLI 0.179 | `codex mcp add subcrew --url <link>` |
| [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | `gemini mcp add --transport http subcrew <link>` |
| [Kimi CLI](https://moonshotai.github.io/kimi-cli/en/customization/mcp) | `kimi mcp add --transport http subcrew <link>` |
| [Cursor](https://cursor.com/guides/coding-agent-mcp) | `{"mcpServers":{"subcrew":{"url":"<link>"}}}` |
| [VS Code](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) | `{"servers":{"subcrew":{"type":"http","url":"<link>"}}}` |
| [ChatGPT](https://developers.openai.com/plugins/quickstart) or [Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) | Where custom MCP servers are available, paste the complete link and choose **No authentication** in ChatGPT or **No sign-in** in Claude. Cloud clients need a reachable HTTPS URL. |

Replace `<link>` with the full URL. Subcrew requires no separate sign-in or authorization header for this endpoint. Clients may ask for permission to install or call tools.

- **MCP** uses Streamable HTTP at the exact link. POST sends JSON-RPC requests. GET with `Accept: text/event-stream` opens a stream. DELETE ends the transport. It leaves the credential active.
- **REST** uses `Authorization: Bearer <secret>` at `/api/v1`. Copy only the final path segment for the token. Check `GET /api/v1/status`. REST is read-only except for [Picture jobs](IMAGE-JOBS.md). Automatic pictures try paid OpenAI credits first, then the ChatGPT subscription and finally optional Google Flow. Use `allow_browser: false` to exclude Flow. Never submit customer photos.
- **Project work** uses the [control MCP tools](../CLAUDE_CODE.md). Ordinary script tokens still use bearer headers. Project memory URLs under `/mcp/` remain separate.

## Review and revoke

Call `agent_links` with `{"action":"list"}`. Find the ID by name, maker, last use and sessions. Call it with `{"action":"delete","id":42}` using that ID, or remove **Agent link · Travel laptop** from **Settings → Claude Code → Access tokens for scripts**. Both the URL and REST secret stop working. Unknown and revoked links return an empty 404. Too many wrong attempts trigger the usual token rate limit.

Subcrew stores only the token hash and metadata. Links count toward the shared 20-token limit. The link follows the issuing owner's permissions. Losing the owner role disables it and removing the owner revokes it.

**Treat a leaked link as a leaked owner key.** Remove it immediately, check for other links made with it, and review activity. Reverse proxies, request tracing, browser history, shell history, chat transcripts and link previews may retain URLs. Exclude `/connect/` from access logs and disable link previews when sharing credentials.
