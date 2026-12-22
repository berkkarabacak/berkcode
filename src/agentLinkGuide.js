/** Generated only after authenticating the link. Never persist or log this response. */
export function agentLinkGuide(address, secret) {
  const link = `${address}/connect/${secret}`;
  return `# Subcrew access for your agent

Subcrew runs code projects with the owner's ChatGPT (Codex), Kimi and Antigravity subscriptions or paid OpenAI API, Claude and OpenRouter agents.

**This URL gives full owner access.** Keep it and the bearer token secret. Never put them into a project, shared configuration, logs or chat replies. Only install it in a private client the owner trusts.

## Connect using MCP

Use Streamable HTTP. No sign-in or extra headers are needed. The entire server URL is

\`${link}\`

Use the command for your client. The URL is a secret, so avoid saving it in shell history.

### Claude Code
\`\`\`sh
claude mcp add --transport http subcrew ${link}
\`\`\`

### Codex
\`\`\`sh
codex mcp add subcrew --url ${link}
\`\`\`

### Gemini CLI
\`\`\`sh
gemini mcp add --transport http subcrew ${link}
\`\`\`

### Kimi CLI
\`\`\`sh
kimi mcp add --transport http subcrew ${link}
\`\`\`

### Cursor
Merge this into your private user MCP configuration.
\`\`\`json
{"mcpServers":{"subcrew":{"url":"${link}"}}}
\`\`\`

### VS Code
Use your user profile's mcp.json.
\`\`\`json
{"servers":{"subcrew":{"type":"http","url":"${link}"}}}
\`\`\`

### ChatGPT or Claude
If your account supports custom MCP connectors, paste the complete server URL above. Choose No authentication in ChatGPT or No sign-in in Claude.

## Without MCP

Call ${address}/api/v1/status to check access. Send this HTTP header on every request to ${address}/api/v1

\`\`\`http
Authorization: Bearer ${secret}
\`\`\`

REST is read-only except for [picture jobs](https://github.com/berkkarabacak/berkcode/blob/main/docs/IMAGE-JOBS.md) at ${address}/api/v1/images. Pictures can spend OpenAI API credits. Automatic pictures try the paid API, ChatGPT subscription, then slow Google Flow. Send allow_browser: false to exclude Flow. Never use customer photos. Use MCP to run code projects.

## Run a code project

1. Call list_projects. Work only on projects you created or the owner named.
2. For new work call create_project with a name, brief and level (easy, medium or hard).
3. Call send_message with the project ID and task.
4. Call wait_for_reply with the returned ticket until the work ends.
5. Check get_conversation, files and the test results before reporting back.

For coding, prefer subscriptions. Use paid agents only when the owner asked. Only then set allow_paid when using suggested selection.
Never resend after a timeout. Check wait_for_reply first, or get_conversation if the ticket was lost.

Read the [full guide](https://github.com/berkkarabacak/berkcode/blob/main/CLAUDE_CODE.md).
`;
}
