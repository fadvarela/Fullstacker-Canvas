import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CanvasError, createCanvas, joinSession } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };

const extensionDirectory = dirname(fileURLToPath(import.meta.url));
const assetDirectory = join(extensionDirectory, "assets");
const staticAssets = new Map([
    ["/", ["index.html", "text/html; charset=utf-8"]],
    ["/index.html", ["index.html", "text/html; charset=utf-8"]],
    ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
    ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
    ["/fullstacker.css", ["fullstacker.css", "text/css; charset=utf-8"]],
    ["/fullstacker-canvas-icon.png", ["fullstacker-canvas-icon.png", "image/png"]],
    ["/fullstacker-canvas-wide.png", ["fullstacker-canvas-wide.png", "image/png"]],
    ["/FullstackerCanvas.ico", ["FullstackerCanvas.ico", "image/x-icon"]],
]);
const servers = new Map();
const instanceConfigurations = new Map();
const sessionConfigurations = new Map();
const maximumRequestBytes = 32 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const [declaration] = manifest.canvases;

class HttpError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

class CoreToolError extends Error {}

function readMcpServerConfig() {
    const homes = [process.env.COPILOT_HOME, join(homedir(), ".copilot"), process.env.USERPROFILE && join(process.env.USERPROFILE, ".copilot")];
    for (const home of homes.filter(Boolean)) {
        try {
            const server = JSON.parse(readFileSync(join(home, "mcp-config.json"), "utf8"))?.mcpServers?.fullstacker;
            if (server) {
                return server;
            }
        } catch {
            // try the next candidate
        }
    }

    return {};
}

function readHostDllFromMcpConfig() {
    const dll = readMcpServerConfig().args?.[0];
    return typeof dll === "string" && dll.toLowerCase().endsWith(".dll") ? dll : "";
}

function readWorkspaceRootFromMcpConfig() {
    const value = readMcpServerConfig().env?.FULLSTACKER_WORKSPACE_ROOT;
    return typeof value === "string" ? value.trim() : "";
}

function getWorkspaceRoot(input) {
    const workspaceRoot = (typeof input?.workspaceRoot === "string" ? input.workspaceRoot.trim() : "")
        || (process.env.FULLSTACKER_WORKSPACE_ROOT ?? "").trim()
        || readWorkspaceRootFromMcpConfig();
    if (!workspaceRoot) {
        throw new CanvasError(
            "workspace_root_required",
            "Set FULLSTACKER_WORKSPACE_ROOT, configure the fullstacker MCP server, or open the canvas with a workspaceRoot.",
        );
    }

    return resolve(workspaceRoot);
}

function getCoreServerName(session) {
    return `fullstacker-core-${session.sessionId.replaceAll("-", "").slice(0, 12)}-tasks-v1`;
}

function samePath(first, second) {
    const firstPath = resolve(first);
    const secondPath = resolve(second);
    return process.platform === "win32"
        ? firstPath.toLowerCase() === secondPath.toLowerCase()
        : firstPath === secondPath;
}

function getCoreConfiguration(workspaceRoot, workingDirectory) {
    if (typeof workingDirectory !== "string" || !workingDirectory) {
        throw new CanvasError("working_directory_unavailable", "The session working directory is unavailable.");
    }

    const configuredCore = process.env.FULLSTACKER_CORE_PATH;
    const mcpHostDll = readHostDllFromMcpConfig();
    const coreRoot = configuredCore
        ? resolve(configuredCore)
        : mcpHostDll
            ? resolve(dirname(mcpHostDll), "..")
            : join(resolve(workingDirectory, ".."), "Fullstacker-Agent-Core");
    const hostName = "Fullstacker.Agent.McpHost.dll";
    const publishedDll = join(coreRoot, "publish", hostName);
    const debugDll = join(coreRoot, "src", "Fullstacker.Agent.McpHost", "bin", "Debug", "net10.0", hostName);
    const hostDll = !configuredCore && mcpHostDll && existsSync(mcpHostDll)
        ? mcpHostDll
        : existsSync(publishedDll) ? publishedDll : debugDll;

    if (!existsSync(hostDll)) {
        throw new CanvasError(
            "core_not_built",
            `Fullstacker Core host not found. Run publish.ps1 in ${coreRoot} (or set FULLSTACKER_CORE_PATH).`,
        );
    }

    return {
        workspaceRoot,
        coreRoot,
        config: {
            type: "stdio",
            command: "dotnet",
            args: [hostDll],
            cwd: coreRoot,
            env: { FULLSTACKER_WORKSPACE_ROOT: workspaceRoot },
            displayName: "Fullstacker Core",
        },
    };
}

async function ensureCoreServer(session, configuration) {
    const serverName = getCoreServerName(session);
    const existing = sessionConfigurations.get(session.sessionId);
    const { running: isRunning } = await session.rpc.mcp.isServerRunning({ serverName });

    if (isRunning) {
        if (!existing) {
            const activeWorkspace = await callCoreTool(session, "get_workspace", {});
            if (typeof activeWorkspace?.rootPath !== "string"
                || !samePath(activeWorkspace.rootPath, configuration.workspaceRoot)) {
                throw new CanvasError(
                    "core_server_conflict",
                    "A Fullstacker Core server is already active for a different Workspace.",
                );
            }

            sessionConfigurations.set(session.sessionId, configuration);
            return;
        }

        if (existing.workspaceRoot !== configuration.workspaceRoot) {
            await session.rpc.mcp.restartServer({ serverName, config: configuration.config });
            sessionConfigurations.set(session.sessionId, configuration);
        }

        return;
    }

    const { servers } = await session.rpc.mcp.list();
    const configuredServer = servers.find((server) => server.name === serverName);
    if (configuredServer?.status === "disabled") {
        throw new CanvasError("core_server_disabled", "The Fullstacker Core MCP server is disabled for this session.");
    }

    if (configuredServer && configuredServer.status !== "not_configured") {
        await session.rpc.mcp.restartServer({ serverName, config: configuration.config });
    } else {
        await session.rpc.mcp.startServer({ serverName, config: configuration.config });
    }
    sessionConfigurations.set(session.sessionId, configuration);
}

function toolText(result) {
    const content = Array.isArray(result?.content) ? result.content : [];
    return content
        .filter((item) => item && typeof item.text === "string")
        .map((item) => item.text)
        .join("\n");
}

async function callCoreTool(session, toolName, args) {
    const result = await session.rpc.mcp.callTool({
        serverName: getCoreServerName(session),
        toolName,
        arguments: args,
    });

    if (!result) {
        throw new CoreToolError("The Fullstacker Core MCP server is not connected.");
    }

    if (result.isError === true) {
        throw new CoreToolError(toolText(result) || "Fullstacker Core rejected the operation.");
    }

    if (result.structuredContent !== undefined) {
        return result.structuredContent;
    }

    const text = toolText(result);
    if (!text) {
        return result;
    }

    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

function sendJson(response, statusCode, value) {
    response.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    });
    response.end(JSON.stringify(value));
}

async function readJsonBody(request) {
    const chunks = [];
    let size = 0;

    for await (const chunk of request) {
        size += chunk.length;
        if (size > maximumRequestBytes) {
            throw new HttpError(413, "Request body is too large.");
        }
        chunks.push(chunk);
    }

    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        throw new HttpError(400, "Request body must be valid JSON.");
    }
}

async function handleRequest(request, response, entry) {
    try {
        const requestUrl = new URL(request.url ?? "/", entry.origin);
        const asset = request.method === "GET" ? staticAssets.get(requestUrl.pathname) : undefined;
        if (asset) {
            const body = await readFile(join(assetDirectory, asset[0]));
            response.writeHead(200, {
                "Content-Type": asset[1],
                "Cache-Control": "no-store",
                "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
            });
            response.end(body);
            return;
        }

        if (requestUrl.pathname.startsWith("/api/")) {
            const supplied = Buffer.from(String(request.headers.authorization ?? "").replace(/^Bearer /, ""));
            const expected = Buffer.from(entry.token);
            if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
                throw new HttpError(401, "Invalid canvas token.");
            }
        }

        if (request.method === "GET" && requestUrl.pathname === "/api/workspace") {
            sendJson(response, 200, await callCoreTool(entry.session, "get_workspace", {}));
            return;
        }

        const sessionsMatch = /^\/api\/tasks\/([^/]+)\/sessions$/.exec(requestUrl.pathname);
        if (request.method === "GET" && sessionsMatch) {
            const profileId = requestUrl.searchParams.get("profileId");
            if (!profileId || !uuidPattern.test(profileId) || !uuidPattern.test(sessionsMatch[1])) {
                throw new HttpError(400, "A valid profileId and taskId are required.");
            }

            sendJson(response, 200, await callCoreTool(entry.session, "list_task_sessions", {
                profileId,
                taskId: sessionsMatch[1],
            }));
            return;
        }

        if (request.method === "GET" && requestUrl.pathname === "/api/profiles") {
            const profiles = await callCoreTool(entry.session, "list_profiles", {});
            sendJson(response, 200, profiles);
            return;
        }

        if (request.method === "GET" && requestUrl.pathname === "/api/tasks") {
            const profileId = requestUrl.searchParams.get("profileId");
            if (!profileId || !uuidPattern.test(profileId)) {
                throw new HttpError(400, "A valid profileId is required.");
            }

            const tasks = await callCoreTool(entry.session, "list_tasks", { profileId });
            sendJson(response, 200, tasks);
            return;
        }

        const taskRouteMatch = /^\/api\/tasks\/([^/]+)$/.exec(requestUrl.pathname);
        if (request.method === "GET" && taskRouteMatch) {
            const profileId = requestUrl.searchParams.get("profileId");
            const taskId = taskRouteMatch[1];
            if (!profileId || !uuidPattern.test(profileId) || !uuidPattern.test(taskId)) {
                throw new HttpError(400, "A valid profileId and taskId are required.");
            }

            const task = await callCoreTool(entry.session, "get_task", { profileId, taskId });
            if (!task) {
                throw new HttpError(404, "Task not found in this profile.");
            }
            sendJson(response, 200, task);
            return;
        }

        if (request.method !== "POST") {
            throw new HttpError(404, "Route not found.");
        }

        if (request.headers.origin !== entry.origin) {
            throw new HttpError(403, "Cross-origin requests are not allowed.");
        }

        if (!String(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
            throw new HttpError(415, "Content-Type must be application/json.");
        }

        const body = await readJsonBody(request);
        if (requestUrl.pathname === "/api/profiles") {
            const profile = await callCoreTool(entry.session, "create_profile", {
                displayName: body?.displayName,
            });
            sendJson(response, 201, profile);
            return;
        }

        if (requestUrl.pathname === "/api/tasks") {
            const result = await callCoreTool(entry.session, "create_task", {
                requestId: body?.requestId,
                profileId: body?.profileId,
                title: body?.title,
                description: body?.description ?? "",
            });
            sendJson(response, result?.alreadyExists ? 200 : 201, result);
            return;
        }

        throw new HttpError(404, "Route not found.");
    } catch (error) {
        if (error instanceof HttpError) {
            sendJson(response, error.statusCode, { error: error.message });
            return;
        }

        if (error instanceof CoreToolError) {
            sendJson(response, 422, { error: error.message });
            return;
        }

        console.error("Fullstacker Canvas request failed:", error);
        await entry.session.log(`Fullstacker Canvas request failed: ${error.message}`, { level: "error" });
        sendJson(response, 502, { error: "Fullstacker Core could not complete the request. See the session log." });
    }
}

async function startHttpServer(instanceId, session) {
    const entry = { session, origin: "", token: randomBytes(24).toString("hex") };
    const server = createServer((request, response) => {
        void handleRequest(request, response, entry);
    });

    await new Promise((resolvePromise, rejectPromise) => {
        server.once("error", rejectPromise);
        server.listen(0, "127.0.0.1", resolvePromise);
    });

    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    entry.origin = `http://127.0.0.1:${port}`;
    return { server, url: `${entry.origin}/?token=${entry.token}`, instanceId };
}

function getInstanceConfiguration(ctx) {
    const configuration = instanceConfigurations.get(ctx.instanceId);
    if (!configuration) {
        throw new CanvasError("canvas_not_open", "Open this canvas before invoking its actions.");
    }
    return configuration;
}

async function invokeCoreAction(ctx, toolName, args) {
    const configuration = getInstanceConfiguration(ctx);
    await ensureCoreServer(ctx.session, configuration);
    return callCoreTool(ctx.session, toolName, args);
}

const actionHandlers = {
    list_profiles: async (ctx) => invokeCoreAction(ctx, "list_profiles", {}),
    create_profile: async (ctx) => invokeCoreAction(ctx, "create_profile", ctx.input),
    create_task: async (ctx) => invokeCoreAction(ctx, "create_task", ctx.input),
    list_tasks: async (ctx) => invokeCoreAction(ctx, "list_tasks", ctx.input),
    get_task: async (ctx) => invokeCoreAction(ctx, "get_task", ctx.input),
    launch_task_session: async (ctx) => invokeCoreAction(ctx, "launch_task_session", ctx.input),
    list_task_sessions: async (ctx) => invokeCoreAction(ctx, "list_task_sessions", ctx.input),
};

await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                ...declaration,
                actions: declaration.actions?.map((action) => {
                    const handler = Object.hasOwn(actionHandlers, action.name)
                        ? actionHandlers[action.name]
                        : undefined;
                    if (typeof handler !== "function") {
                        throw new Error(`No handler for action "${action.name}" declared in extension.json`);
                    }
                    return { ...action, handler };
                }),
                open: async (ctx) => {
                    const workspaceRoot = getWorkspaceRoot(ctx.input);
                    const configuration = getCoreConfiguration(workspaceRoot, ctx.workingDirectory);
                    await ensureCoreServer(ctx.session, configuration);
                    instanceConfigurations.set(ctx.instanceId, configuration);

                    let entry = servers.get(ctx.instanceId);
                    if (!entry) {
                        entry = await startHttpServer(ctx.instanceId, ctx.session);
                        servers.set(ctx.instanceId, entry);
                    }

                    return {
                        title: declaration.displayName,
                        status: workspaceRoot,
                        url: entry.url,
                    };
                },
                onClose: async (ctx) => {
                    instanceConfigurations.delete(ctx.instanceId);
                    const entry = servers.get(ctx.instanceId);
                    if (entry) {
                        servers.delete(ctx.instanceId);
                        await new Promise((resolvePromise, rejectPromise) => {
                            entry.server.close((error) => error ? rejectPromise(error) : resolvePromise());
                        });
                    }
                },
            }),
        ],
    },
});

