# Fullstacker Canvas

The project-scoped extension at `.github\extensions\fullstacker-task-canvas` provides profile and task creation, task listing by profile, and task detail lookup. It calls the Fullstacker Core MCP server through the Copilot session runtime; the renderer does not access Workspace files.

## Local development

The current pilot expects `Fullstacker-Canvas` and `Fullstacker-Agent-Core` to be sibling directories under the same Fullstacker root. Build the Core host first:

```powershell
dotnet build ..\Fullstacker-Agent-Core\src\Fullstacker.Agent.McpHost\Fullstacker.Agent.McpHost.csproj
```

Open the `fullstacker-task-canvas` canvas with a `workspaceRoot` input. The extension starts a session-scoped stdio MCP server and binds its renderer API to loopback. The Workspace path is supplied at open time and is not saved in the repository.
