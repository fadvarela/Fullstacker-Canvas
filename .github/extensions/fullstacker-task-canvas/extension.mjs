import { spawn, execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CanvasError, createCanvas, joinSession } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import * as taskFiles from "./task-files.mjs";
import { FileError } from "./task-files.mjs";
import * as taskGit from "./task-git.mjs";
import { getCopilotQuota } from "./copilot-quota.mjs";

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
const maximumRequestBytes = 1280 * 1024;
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
            const servers = JSON.parse(readFileSync(join(home, "mcp-config.json"), "utf8"))?.mcpServers ?? {};
            const server = servers["fullstacker-core-mcp"] ?? servers["fullstacker-mcp"] ?? servers.fullstacker;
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

function parseProaReference(reference) {
    const text = String(reference ?? "").trim();
    const match = /([A-Za-z][A-Za-z0-9]+-\d+)/.exec(text);
    if (!match || text.length > 500) {
        throw new HttpError(400, "Ingresá un código (PROA-123456) o un link de Jira válido.");
    }

    let host = "signe.atlassian.net";
    try {
        const url = new URL(text);
        if (/\.atlassian\.net$/i.test(url.hostname)) {
            host = url.hostname.toLowerCase();
        }
    } catch {
        // plain issue key
    }

    return { key: match[1].toUpperCase(), host };
}

function extractJsonObjects(text) {
    const objects = [];
    for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let index = start; index < text.length; index++) {
            const char = text[index];
            if (inString) {
                if (escaped) escaped = false;
                else if (char === "\\") escaped = true;
                else if (char === '"') inString = false;
            } else if (char === '"') inString = true;
            else if (char === "{") depth++;
            else if (char === "}" && --depth === 0) {
                try {
                    objects.push(JSON.parse(text.slice(start, index + 1)));
                    start = index;
                } catch {
                    // not JSON, keep scanning
                }
                break;
            }
        }
    }
    return objects;
}

const textOf = (value) => (typeof value === "string" ? value : value?.displayName ?? value?.name ?? value?.value ?? undefined);

function normalizeJiraIssue(text, key, host) {
    const objects = extractJsonObjects(text);
    const rich = objects.map((o) => o?.issues?.nodes?.[0]).find(Boolean);
    const basic = objects.find((o) => o?.data?.fields)?.data ?? objects.find((o) => o?.fields);
    const fields = { ...(basic?.fields ?? {}), ...(rich?.fields ?? {}) };
    const title = textOf(fields.summary);
    if (!title) {
        throw new CoreToolError(`Jira no devolvió el requerimiento ${key}. Verificá el código y tu acceso.`);
    }

    const description = typeof fields.description === "string"
        ? fields.description
        : rich?.fields?.description ?? "";
    const names = (items) => (Array.isArray(items) ? items.map(textOf).filter(Boolean) : []);
    return {
        key,
        title,
        description: typeof description === "string" ? description : JSON.stringify(description),
        url: rich?.webUrl ?? `https://${host}/browse/${key}`,
        status: textOf(fields.status),
        issueType: textOf(fields.issuetype),
        priority: textOf(fields.priority),
        reporter: textOf(fields.reporter),
        assignee: textOf(fields.assignee),
        createdAt: textOf(fields.created),
        labels: names(fields.labels),
        components: names(fields.components),
    };
}

async function fetchJiraIssue(session, reference) {
    const { key, host } = parseProaReference(reference);
    let result;
    try {
        result = await session.rpc.mcp.callTool({
            serverName: "jira-mcp",
            toolName: "getJiraIssue",
            arguments: { cloudId: host, issueIdOrKey: key },
        });
    } catch (error) {
        throw new CoreToolError(`No se pudo consultar Jira (servidor "jira-mcp"): ${error.message}`);
    }

    if (!result || result.isError === true) {
        throw new CoreToolError(toolText(result) || "El servidor MCP de Jira (jira-mcp) no respondió.");
    }

    return normalizeJiraIssue(toolText(result), key, host);
}

async function listAssignedJiraIssues(session) {
    let result;
    try {
        result = await session.rpc.mcp.callTool({
            serverName: "jira-mcp",
            toolName: "searchJiraIssuesUsingJql",
            arguments: {
                cloudId: "signe.atlassian.net",
                jql: 'assignee = currentUser() AND (sprint in openSprints() OR project = T2) AND statusCategory != Done AND issuetype not in subTaskIssueTypes() ORDER BY updated DESC',
                fields: ["summary", "status", "issuetype", "priority", "customfield_10085"],
                maxResults: 50,
            },
        });
    } catch (error) {
        throw new CoreToolError(`No se pudo consultar Jira (servidor "jira-mcp"): ${error.message}`);
    }
    if (!result || result.isError === true) {
        throw new CoreToolError(toolText(result) || "El servidor MCP de Jira (jira-mcp) no respondió.");
    }

    const issues = extractJsonObjects(toolText(result)).find((o) => Array.isArray(o?.data?.issues))?.data.issues ?? [];
    const existing = new Set(((await callCoreTool(session, "list_proa_tasks", {})) ?? []).map((t) => String(t.code).toUpperCase()));
    const rank = { ticket: 0, tactica: 1, evolutiva: 2, otro: 3 };
    return issues
        .filter((issue) => issue?.key && !existing.has(String(issue.key).toUpperCase()))
        .map((issue) => {
            const key = String(issue.key);
            const issueType = textOf(issue.fields?.issuetype) ?? "";
            const raw = issue.fields?.customFields?.["Clasificación Historia"]?.value ?? issue.fields?.customfield_10085;
            const classification = (textOf(raw) ?? "").trim();
            let kind = "otro";
            if (!/^PROA-/i.test(key)) kind = "ticket";
            else if (/t[aá]ctic/i.test(classification)) kind = "tactica";
            else if (/evolut/i.test(classification)) kind = "evolutiva";
            else if (!classification && /^(error|incidente|bug)/i.test(issueType)) kind = "tactica";
            return {
                key,
                kind,
                classification,
                title: textOf(issue.fields?.summary) ?? "",
                issueType,
                priority: textOf(issue.fields?.priority) ?? "",
                status: textOf(issue.fields?.status) ?? "",
            };
        })
        .sort((a, b) => rank[a.kind] - rank[b.kind]);
}

async function createManualTask(session, body) {
    const text = (value, max) => String(value ?? "").trim().slice(0, max);
    const title = text(body?.title, 300);
    if (!title) {
        throw new CoreToolError("El título es obligatorio.");
    }

    let key = text(body?.code, 30).toUpperCase();
    if (!key) {
        const now = new Date();
        const day = `${String(now.getDate()).padStart(2, "0")}${String(now.getMonth() + 1).padStart(2, "0")}${now.getFullYear()}`;
        const prefix = `ISSUE-${day}-`;
        const tasks = (await callCoreTool(session, "list_proa_tasks", {})) ?? [];
        const used = tasks.filter((t) => t.code.startsWith(prefix)).map((t) => Number(t.code.slice(prefix.length)));
        key = `${prefix}${Math.max(0, ...used) + 1}`;
    }

    const labels = text(body?.labels, 500).split(",").map((l) => l.trim()).filter(Boolean);
    return callCoreTool(session, "create_proa_task", {
        key,
        title,
        description: text(body?.description, 60000),
        issueType: text(body?.issueType, 100) || undefined,
        priority: text(body?.priority, 100) || undefined,
        assignee: text(body?.assignee, 200) || undefined,
        labels,
        launchSession: true,
    });
}

async function createProaTask(session, reference, launchSession = true) {
    const issue = await fetchJiraIssue(session, reference);
    return callCoreTool(session, "create_proa_task", { ...issue, launchSession });
}

const devRepos = (() => {
    const extensionDirectory = realpathSync(dirname(fileURLToPath(import.meta.url)));
    const canvas = resolve(extensionDirectory, "..", "..", "..");
    return [
        { name: "Fullstacker-Canvas", path: canvas },
        { name: "Fullstacker-Agent-Core", path: join(dirname(canvas), "Fullstacker-Agent-Core") },
                { name: "Fullstacker-Agent-Gss", path: join(dirname(canvas), "Fullstacker-Agent-Gss") },
    ];
})();
const shipScript = join(devRepos[1].path, "fs-ship.ps1");
const maximumJobOutput = 200_000;
let shipJob = null;

function runGit(path, args) {
    return new Promise((resolvePromise) => {
        execFile("git", ["-C", path, ...args], { windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => {
            resolvePromise(error ? { ok: false, output: String(stderr || error.message).trim() } : { ok: true, output: String(stdout).trim() });
        });
    });
}

const loadedAtUtc = new Date().toISOString();

async function getAbout(session) {
    const git = async (args) => {
        const result = await runGit(devRepos[0].path, args);
        return result.ok ? result.output : "";
    };
    const count = await git(["rev-list", "--count", "HEAD"]);
    const dirty = Boolean(await git(["status", "--porcelain"]));
    const canvas = {
        version: count ? `0.${count}` : "desconocida",
        commit: await git(["rev-parse", "--short", "HEAD"]),
        commitDateUtc: await git(["log", "-1", "--format=%cI"]),
        uncommittedChanges: dirty,
        loadedAtUtc,
    };

    const hostDll = sessionConfigurations.get(session.sessionId)?.config?.args?.[0] ?? readHostDllFromMcpConfig();
    const core = { hostDll: hostDll ?? "", version: "sin información", builtAtUtc: "", baseCommit: "", uncommittedChanges: false, running: false };
    if (hostDll) {
        try {
            const info = JSON.parse(readFileSync(join(dirname(hostDll), "build-info.json"), "utf8").replace(/^\uFEFF/, ""));
            Object.assign(core, info);
        } catch {
            core.note = "El host no tiene build-info.json (¿compilación Debug?).";
        }
    }
    try {
        core.running = (await session.rpc.mcp.isServerRunning({ serverName: getCoreServerName(session) })).running;
    } catch {
    }
    return { canvas, core };
}

async function getDevStatus() {
    const repos = [];
    for (const repo of devRepos) {
        if (!existsSync(repo.path)) {
            repos.push({ name: repo.name, available: false, branch: "", changes: [] });
            continue;
        }
        const status = await runGit(repo.path, ["status", "--short", "--branch"]);
        const lines = status.ok ? status.output.split(/\r?\n/).filter(Boolean) : [];
        const header = lines.shift() ?? "";
        repos.push({ name: repo.name, available: status.ok, branch: header.replace(/^##\s*/, ""), changes: lines, error: status.ok ? undefined : status.output });
    }
    return { repos, scriptAvailable: existsSync(shipScript), job: describeShipJob(), folders: getDevFolders() };
}

async function requestDevSubsession(session, repoName, purpose = "") {
    const repo = devRepos.find((r) => r.name === repoName);
    if (!repo || !existsSync(repo.path)) {
        throw new HttpError(400, "Repositorio de desarrollo no válido.");
    }
    const label = String(purpose ?? "").replace(/[\r\n"]+/g, " ").trim().slice(0, 40);
    const shortName = repo.name.replace(/^Fullstacker-/, "");
    const sessionName = `Dev ${shortName}${label ? `: ${label}` : ""}`;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    const slug = label.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const folder = join(ensureDevFolder(), `${shortName}-${stamp}${slug ? `-${slug}` : ""}`);
    mkdirSync(folder, { recursive: true });
    const prompt = [
        `Creá una subsesión de desarrollo hija de ESTA sesión para el repositorio ${repo.name} (${repo.path}).`,
        "Usá list_repositories para encontrar el proyecto de esa ruta; si no está registrado, registralo con add_repository (path).",
        "Después usá create_session con ese project_id, workspace_type \"worktree\", name \"" + sessionName + "\", coordinate_with_creator true y un kickoff.prompt breve que diga que es una sesión de desarrollo de Fullstacker sobre ese repo, que su carpeta de trabajo para notas y archivos auxiliares es \"" + folder + "\" (ya existe) y que espere instrucciones.",
        "En create_session pasá además kickoff.agent \"art-fullstack-agent\", kickoff.model \"gpt-6-luna\", kickoff.reasoning_effort \"medium\" y kickoff.mode \"interactive\".",
        "Cuando se cree, escribí en la subcarpeta el archivo session.json con {\"sessionId\": \"<id devuelto>\", \"name\": \"" + sessionName + "\", \"repo\": \"" + repo.name + "\"} (UTF-8, sin BOM) para vincularla con la sesión, y abrila para el usuario con navigate_to usando ese id. Subcarpeta: " + folder,
        "No hagas commits, push ni otros cambios. Al terminar, informá en una línea el nombre de la sesión creada.",
    ].join("\n");
    await session.send({ prompt });
    return { requested: true, repo: repo.name, folder };
}

function devFolderPath() {
    return join(getWorkspaceRoot({}), "En curso", "DEV-Fullstacker");
}

function ensureDevFolder() {
    const folder = devFolderPath();
    mkdirSync(folder, { recursive: true });
    return folder;
}

function getDevFolders() {
    const root = ensureDevFolder();
    const subfolders = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => ({ name: d.name, path: join(root, d.name) }))
        .sort((a, b) => b.name.localeCompare(a.name));
    return { root, subfolders };
}

function findSessionFolder(sessionId) {
    if (!sessionId) return "";
    try {
        const { root, subfolders } = getDevFolders();
        for (const sub of subfolders) {
            const marker = join(sub.path, "session.json");
            if (!existsSync(marker)) continue;
            const data = JSON.parse(readFileSync(marker, "utf8").replace(/^\uFEFF/, ""));
            if (data?.sessionId === sessionId) return sub.path;
        }
    } catch {
    }
    return "";
}

function openFolder(path) {
    const target = resolve(String(path ?? ""));
    const workspace = getWorkspaceRoot({});
    const inside = target.toLowerCase() === workspace.toLowerCase()
        || target.toLowerCase().startsWith(workspace.toLowerCase() + "\\");
    if (!inside || !existsSync(target)) {
        throw new HttpError(400, "La carpeta no existe o está fuera del Workspace.");
    }
    const child = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Start-Process -FilePath explorer.exe -ArgumentList ('\"' + $env:FS_OPEN_PATH + '\"')"], {
        windowsHide: true, stdio: "ignore", detached: true, env: { ...process.env, FS_OPEN_PATH: target },
    });
    child.on("error", () => {});
    child.unref();
}
function describeShipJob() {
    return shipJob && { running: shipJob.running, exitCode: shipJob.exitCode, message: shipJob.message, startedAtUtc: shipJob.startedAtUtc, output: shipJob.output };
}

function startShip(message) {
    const text = String(message ?? "").replace(/[\r\n]+/g, " ").trim();
    if (!text || text.length > 200) {
        throw new HttpError(400, "El mensaje de commit es obligatorio (máximo 200 caracteres).");
    }
    if (!existsSync(shipScript)) {
        throw new HttpError(404, "No se encontró fs-ship.ps1 junto al repositorio del Core.");
    }
    if (shipJob?.running) {
        throw new HttpError(409, "Ya hay una publicación en curso.");
    }

    const job = { running: true, exitCode: null, message: text, startedAtUtc: new Date().toISOString(), output: "" };
    const append = (chunk) => {
        job.output = (job.output + String(chunk).replace(/\x1b\[[0-9;]*m/g, "")).slice(-maximumJobOutput);
    };
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", shipScript, text], { windowsHide: true, cwd: devRepos[1].path });
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (error) => { append(error.message); job.running = false; job.exitCode = -1; });
    child.on("close", (code) => {
        job.running = false;
        job.exitCode = code ?? -1;
        if (job.exitCode === 0) {
            append("\nRecargando extensiones de Copilot App…\n");
            setTimeout(() => {
                joinedSession.rpc.extensions.reload().catch((error) => {
                    joinedSession.log(`Fullstacker: no se pudieron recargar las extensiones: ${error.message}`, { level: "warning" });
                });
            }, 2500);
        }
    });
    shipJob = job;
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

async function taskFolderOf(session, code) {
    const details = await callCoreTool(session, "get_proa_task", { code });
    if (!details?.task?.folderPath) throw new HttpError(404, "Tarea no encontrada.");
    return details.task.folderPath;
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

        if (requestUrl.pathname.startsWith("/api/dev/") && !isDeveloperUser()) {
            throw new HttpError(403, "La pestaña de desarrollo no está disponible para este usuario.");
        }

        if (request.method === "GET" && requestUrl.pathname === "/api/workspace") {
            const workspace = await callCoreTool(entry.session, "get_workspace", {});
            sendJson(response, 200, { ...workspace, sessionFolder: findSessionFolder(entry.session.sessionId), isDeveloper: isDeveloperUser() });
            return;
        }

        if (request.method === "GET" && requestUrl.pathname === "/api/copilot-quota") {
            sendJson(response, 200, await getCopilotQuota({ forceRefresh: requestUrl.searchParams.get("forceRefresh") === "true" }));
            return;
        }

        if (request.method === "GET" && requestUrl.pathname === "/api/about") {
            sendJson(response, 200, await getAbout(entry.session));
            return;
        }

        if (request.method === "GET" && requestUrl.pathname === "/api/dev/folders") {
            sendJson(response, 200, { ...getDevFolders(), autoCompact: isAutoCompactEnabled(entry.session.sessionId), everyMessages: getCompactEveryMessages(), idleMessages: getIdleMessages(), directives: getDirectives() });
            return;
        }

        if (request.method === "GET" && requestUrl.pathname === "/api/dev/status") {
            sendJson(response, 200, await getDevStatus());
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

        if (request.method === "GET" && requestUrl.pathname === "/api/jira/assigned") {
        sendJson(response, 200, await listAssignedJiraIssues(entry.session));
        return;
    }

    if (request.method === "GET" && requestUrl.pathname === "/api/proa-tasks") {
            sendJson(response, 200, await callCoreTool(entry.session, "list_proa_tasks", {}));
            return;
        }

        const filesGet = /^\/api\/task-files\/([^/]+)\/(scripts|resources)(\/file)?$/.exec(requestUrl.pathname);
        const notesGet = /^\/api\/task-notes\/([^/]+)$/.exec(requestUrl.pathname);
        if (request.method === "GET" && (filesGet || notesGet)) {
            const folder = await taskFolderOf(entry.session, decodeURIComponent((filesGet ?? notesGet)[1]));
            const path = requestUrl.searchParams.get("path") ?? "";
            sendJson(response, 200, notesGet
                ? taskFiles.listNotes(folder)
                : filesGet[3] ? taskFiles.readFileText(folder, filesGet[2], path) : taskFiles.listFiles(folder, filesGet[2], path));
            return;
        }

        const reposGet = /^\/api\/task-repos\/([^/]+)$/.exec(requestUrl.pathname);
        if (request.method === "GET" && reposGet) {
            const code = decodeURIComponent(reposGet[1]);
            sendJson(response, 200, await taskGit.listRepos(await taskFolderOf(entry.session, code), code));
            return;
        }

        const proaMatch = /^\/api\/proa-tasks\/([^/]+)$/.exec(requestUrl.pathname);
        if (request.method === "GET" && proaMatch) {
            const details = await callCoreTool(entry.session, "get_proa_task", { code: decodeURIComponent(proaMatch[1]) });
            if (!details) {
                throw new HttpError(404, "Tarea no encontrada.");
            }
            sendJson(response, 200, { ...details, parentSessionId: readParentSession(details.task?.folderPath) });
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
        if (requestUrl.pathname === "/api/dev/ship") {
            startShip(body?.message);
            sendJson(response, 202, describeShipJob());
            return;
        }

        const sessionMatch = /^\/api\/proa-tasks\/([^/]+)\/(launch-session|open-session)$/.exec(requestUrl.pathname);
        if (requestUrl.pathname === "/api/dev/launch-session") {
            sendJson(response, 202, await requestDevSubsession(entry.session, String(body?.repo ?? ""), body?.purpose));
            return;
        }

        if (requestUrl.pathname === "/api/dev/directives") {
            sendJson(response, 200, { directives: setDirectives(body?.directives) });
            return;
        }

        if (requestUrl.pathname === "/api/dev/autocompact") {
            if (body?.enabled !== undefined) setAutoCompact(entry.session.sessionId, Boolean(body.enabled));
            if (body?.everyMessages !== undefined) setCompactEveryMessages(body.everyMessages);
            sendJson(response, 200, { enabled: isAutoCompactEnabled(entry.session.sessionId), everyMessages: getCompactEveryMessages() });
            return;
        }

        if (requestUrl.pathname === "/api/dev/compact") {
            sendJson(response, 200, await compactContext(entry.session));
            return;
        }

        if (requestUrl.pathname === "/api/dev/reset") {
            sendJson(response, 200, await requestContextReset(entry.session));
            return;
        }

        if (requestUrl.pathname === "/api/open-folder") {
            openFolder(body?.path);
            sendJson(response, 200, { opened: true });
            return;
        }

        if (requestUrl.pathname === "/api/open-jira") {
            const key = String(body?.key ?? "").trim().toUpperCase();
            if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) {
                throw new HttpError(400, "Esta tarea no tiene un requerimiento de Jira.");
            }
            spawn("cmd.exe", ["/c", "start", "", `https://signe.atlassian.net/browse/${key}`], { windowsHide: true, stdio: "ignore", detached: true }).unref();
            sendJson(response, 200, { opened: true });
            return;
        }

        if (requestUrl.pathname === "/api/open-parent") {
            const details = await callCoreTool(entry.session, "get_proa_task", { code: String(body?.code ?? "") });
            const parent = readParentSession(details?.task?.folderPath);
            if (!parent) {
                throw new HttpError(404, "Esta tarea no tiene sesión general de origen.");
            }
            openAppSession(parent);
            sendJson(response, 200, { opened: true });
            return;
        }

        const filesPost = /^\/api\/task-files\/([^/]+)\/(scripts|resources)\/(create|save|mkdir|rename|delete|open|open-default)$/.exec(requestUrl.pathname);
        if (filesPost) {
            const folder = await taskFolderOf(entry.session, decodeURIComponent(filesPost[1]));
            const area = filesPost[2];
            const path = String(body?.path ?? "");
            const actions = {
                create: () => taskFiles.writeFileText(folder, area, path, body?.content, true),
                save: () => taskFiles.writeFileText(folder, area, path, body?.content, false),
                mkdir: () => taskFiles.makeFolder(folder, area, path, body?.name),
                rename: () => taskFiles.renameEntry(folder, area, path, body?.name),
                delete: () => taskFiles.deleteEntry(folder, area, path),
                open: () => taskFiles.openEntry(folder, area, path),
                "open-default": () => taskFiles.openEntryDefault(folder, area, path),
            };
            sendJson(response, 200, actions[filesPost[3]]());
            return;
        }

        const reposPost = /^\/api\/task-repos\/([^/]+)$/.exec(requestUrl.pathname);
        if (reposPost) {
            const code = decodeURIComponent(reposPost[1]);
            const folder = await taskFolderOf(entry.session, code);
            const name = String(body?.name ?? "");
            const env = String(body?.env ?? "");
            const result = {
                prepare: () => taskGit.prepareBranch(folder, code, name),
                promote: () => taskGit.promoteBranch(folder, code, name, env, body?.push === true),
                "open-mr": () => taskGit.openMergeRequest(folder, code, name, env),
            }[body?.action]?.() ?? taskGit.changeRepos(folder, code, body);
            sendJson(response, 200, await result);
            return;
        }

        const notesPost = /^\/api\/task-notes\/([^/]+)$/.exec(requestUrl.pathname);
        if (notesPost) {
            const folder = await taskFolderOf(entry.session, decodeURIComponent(notesPost[1]));
            sendJson(response, 200, taskFiles.changeNotes(folder, body));
            return;
        }

        const transitionMatch = /^\/api\/proa-tasks\/([^/]+)\/(finalize|reopen)$/.exec(requestUrl.pathname);
        if (transitionMatch) {
            const result = await callCoreTool(entry.session, `${transitionMatch[2]}_proa_task`, {
                code: decodeURIComponent(transitionMatch[1]),
            });
            sendJson(response, 200, result);
            return;
        }

        if (requestUrl.pathname === "/api/proa-tasks/manual") {
            const result = await createManualTask(entry.session, body);
            await recordParentSession(entry.session, result?.task?.code ?? result?.code);
            sendJson(response, result?.alreadyExists ? 200 : 201, result);
            return;
        }

        if (requestUrl.pathname === "/api/proa-tasks") {
            const result = await createProaTask(entry.session, body?.reference);
            await recordParentSession(entry.session, result?.task?.code ?? result?.code);
            sendJson(response, result?.alreadyExists ? 200 : 201, result);
            return;
        }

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

        if (error instanceof FileError) {
            sendJson(response, error.status, { error: error.message });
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

const PARENT_FILE = ".fullstacker-parent";

function readParentSession(folder) {
    try {
        const id = readFileSync(join(folder, PARENT_FILE), "utf8").trim();
        return uuidPattern.test(id) ? id : "";
    } catch {
        return "";
    }
}

function openAppSession(sessionId) {
    spawn("cmd.exe", ["/c", "start", "", `ghapp://sessions/${sessionId}`], { windowsHide: true, stdio: "ignore", detached: true }).unref();
}

// Remembers the general (Full) session that launched task sessions; task-mode sessions never overwrite it.
async function recordParentSession(session, code) {
    try {
        if (!code || sessionTaskCode()) return;
        const details = await callCoreTool(session, "get_proa_task", { code });
        if (details?.task?.folderPath) writeFileSync(join(details.task.folderPath, PARENT_FILE), session.sessionId);
    } catch {
        // Best effort: the back button simply won't appear.
    }
}

async function startHttpServer(instanceId, session, taskCode = "") {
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
    return { server, url: `${entry.origin}/?token=${entry.token}${taskCode ? `&task=${encodeURIComponent(taskCode)}` : ""}`, instanceId };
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
    create_proa_task: async (ctx) => {
        const configuration = getInstanceConfiguration(ctx);
        await ensureCoreServer(ctx.session, configuration);
        return createProaTask(ctx.session, ctx.input?.reference, ctx.input?.launchSession ?? true);
    },
    list_proa_tasks: async (ctx) => invokeCoreAction(ctx, "list_proa_tasks", {}),
    get_proa_task: async (ctx) => invokeCoreAction(ctx, "get_proa_task", ctx.input),
    finalize_proa_task: async (ctx) => invokeCoreAction(ctx, "finalize_proa_task", ctx.input),
    reopen_proa_task: async (ctx) => invokeCoreAction(ctx, "reopen_proa_task", ctx.input),
    list_profiles: async (ctx) => invokeCoreAction(ctx, "list_profiles", {}),
    create_profile: async (ctx) => invokeCoreAction(ctx, "create_profile", ctx.input),
    create_task: async (ctx) => invokeCoreAction(ctx, "create_task", ctx.input),
    list_tasks: async (ctx) => invokeCoreAction(ctx, "list_tasks", ctx.input),
    get_task: async (ctx) => invokeCoreAction(ctx, "get_task", ctx.input),
    launch_task_session: async (ctx) => invokeCoreAction(ctx, "launch_task_session", ctx.input),
    list_task_sessions: async (ctx) => invokeCoreAction(ctx, "list_task_sessions", ctx.input),
};

const evolutiveFileName = "CONTEXTO-EVOLUTIVO.md";

const resetContextTool = {
    name: "fs_reset_context",
    description: "Fullstacker: guarda el resumen contextual evolutivo y limpia por completo el contexto de la conversación, reinyectando ese resumen. Usar solo cuando el canvas de Fullstacker lo pida.",
    parameters: {
        type: "object",
        properties: {
            summary: { type: "string", description: "Resumen evolutivo en markdown (máx. ~30 líneas): últimos 3 pedidos con estado y archivos tocados, decisiones vigentes que no estén en el ancla, pendientes y próximo paso." },
        },
        required: ["summary"],
    },
    skipPermission: true,
    isTerminal: true,
    handler: async (args) => {
        const summary = String(args?.summary ?? "").trim();
        if (!summary) throw new Error("summary es obligatorio.");
        const anchorFile = ensureDesignAnchor();
        const evolutiveFile = join(dirname(anchorFile), evolutiveFileName);
        writeFileSync(evolutiveFile, `${summary}\r\n`, "utf8");
        const anchor = readFileSync(anchorFile, "utf8");
        const prompt = [
            "Contexto reiniciado por Fullstacker. Retomá desde acá sin pedir que te repitan lo anterior.",
            "## Diseño general (ancla)", anchor,
            directivesSection(),
            "## Resumen evolutivo", summary,
            `Archivos de referencia: ${anchorFile} y ${evolutiveFile}. Respondé solo "Contexto restaurado." y esperá instrucciones.`,
        ].filter(Boolean).join("\n\n");
        await joinedSession.rpc.history.clearContext({ prompt });
        return "Contexto limpiado y resumen reinyectado.";
    },
};

const joinedSession = await joinSession({
    tools: { definitions: [resetContextTool] },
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
                    const explicitCode = typeof ctx.input?.taskCode === "string" && /^[A-Za-z0-9-]{3,40}$/.test(ctx.input.taskCode) ? ctx.input.taskCode.toUpperCase() : "";
                    const taskCode = explicitCode || sessionTaskCode();
                    const configuration = getCoreConfiguration(workspaceRoot, ctx.workingDirectory);
                    await ensureCoreServer(ctx.session, configuration);
                    instanceConfigurations.set(ctx.instanceId, configuration);

                    let entry = servers.get(ctx.instanceId);
                    if (!entry) {
                        entry = await startHttpServer(ctx.instanceId, ctx.session, taskCode);
                        servers.set(ctx.instanceId, entry);
                    }

                    return {
                        title: taskCode || declaration.displayName,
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


const developerLogins = new Set(["fadvarela", "fvarela_gss"]);

function isDeveloperUser() {
    const home = process.env.COPILOT_HOME || join(homedir(), ".copilot");
    try {
        const text = readFileSync(join(home, "config.json"), "utf8").replace(/^\s*\/\/.*$/gm, "");
        const login = String(JSON.parse(text).lastLoggedInUser?.login ?? "").toLowerCase();
        return developerLogins.has(login);
    } catch {
        return false;
    }
}

const autoCompactFile = join(dirname(fileURLToPath(import.meta.url)), "autocompact.json");
const defaultCompactEveryMessages = 10;
let compacting = false;

function readAutoCompactConfig() {
    try {
        return JSON.parse(readFileSync(autoCompactFile, "utf8"));
    } catch {
        return {};
    }
}

// El contador se guarda por sesión para que sobreviva a recargas de extensiones.
function getIdleMessages() {
    const value = Number(readAutoCompactConfig().counters?.[joinedSession.sessionId]);
    return Number.isInteger(value) && value > 0 ? value : 0;
}

function setIdleMessages(value) {
    const config = readAutoCompactConfig();
    writeFileSync(autoCompactFile, JSON.stringify({ ...config, counters: { ...config.counters, [joinedSession.sessionId]: value } }, null, 2));
}

const defaultGroups = [
    ["Publicación", [
        "Tras publicar Fullstacker con fs-ship.ps1, recargá las extensiones vos mismo con extensions_reload; no le pidas al usuario desactivar/reactivar ni publicar desde el canvas.",
    ]],
    ["Diseño", [
        "Homogeneidad de diseño del canvas (assets/styles.css, assets/app.js): todo cambio de UI debe reutilizar el sistema existente; no inventar estilos ad hoc ni usar estilos inline.",
        "Tokens: usar solo las variables CSS de :root (--bg, --card, --surface-secondary, --fg, --muted, --border, --accent-purple, --danger, --ok, --warning); no colores hardcodeados. Radio 8px en controles, 12px en tarjetas; tipografía y espaciado heredados del body.",
    ]],
    ["Botones", [
        "Variantes por clase: primary (única acción principal de la vista), secondary (apoyo), ghost (Cancelar, Volver, iconos de fila), danger (destructivas; confirmar con confirmButton).",
        "Tamaños: sm e icon-button. Nunca un botón sin variante; pestañas con .nav-tab/.subtab y píldoras con .task-tabs.",
    ]],
    ["Layout", [
        "Acciones de la vista en una barra superior (.toolbar con .toolbar-actions: Volver a la izquierda, acciones a la derecha, primary al final).",
        "Contenido en tarjetas .card con .stack; filas con .row; cabecera con hero().",
        "Navegación por módulos con el registro `modules` (un módulo por área; subpestañas dentro del módulo).",
    ]],
    ["Textos", [
        "Textos de la UI en español rioplatense, claros y breves.",
        "Sin prompt()/confirm() (usar modales propios); estados vacíos y errores siempre visibles con .muted/.banner.",
        "Accesibilidad: aria-label en botones solo-icono y foco visible.",
    ]],
    ["Validación", [
        "Antes de publicar un cambio de UI: node --check de extension.mjs y assets/app.js; mantener CRLF usando edit.",
    ]],
    ["Arquitectura", []],
    ["Backend", []],
    ["Datos", []],
    ["Seguridad", []],
    ["Git", []],
    ["Comunicación", []],
    ["Contexto", []],
];
const defaultDirectives = defaultGroups
    .map(([title, items]) => `## ${title}\n${items.length ? items.map((item, index) => `${index + 1}. ${item}`).join("\n") : "(sin especificar)"}`)
    .join("\n\n");
function getDirectives() {
    const value = readAutoCompactConfig().directives;
    return typeof value === "string" ? value : defaultDirectives;
}

function setDirectives(value) {
    const text = String(value ?? "").replace(/\r\n/g, "\n").trim();
    if (text.length > 4000) throw new Error("Las directivas admiten hasta 4000 caracteres.");
    writeFileSync(autoCompactFile, JSON.stringify({ ...readAutoCompactConfig(), directives: text }, null, 2));
    return text;
}

function directivesSection() {
    const text = getDirectives().trim();
    return text ? ["## Directivas permanentes del usuario (obligatorias; se conservan en cada limpieza)", text].join("\n") : "";
}

function readAutoCompactSessions() {
    return readAutoCompactConfig().sessions ?? [];
}

function getCompactEveryMessages() {
    const value = Number(readAutoCompactConfig().everyMessages);
    return Number.isInteger(value) && value >= 1 ? value : defaultCompactEveryMessages;
}

function setCompactEveryMessages(value) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1 || number > 100) throw new Error("La cantidad de mensajes debe ser un entero entre 1 y 100.");
    writeFileSync(autoCompactFile, JSON.stringify({ ...readAutoCompactConfig(), everyMessages: number }, null, 2));
}

function isAutoCompactEnabled(sessionId) {
    return readAutoCompactSessions().includes(sessionId) || Boolean(findSessionFolder(sessionId));
}

function setAutoCompact(sessionId, enabled) {
    const sessions = new Set(readAutoCompactSessions());
    if (enabled) sessions.add(sessionId); else sessions.delete(sessionId);
    writeFileSync(autoCompactFile, JSON.stringify({ ...readAutoCompactConfig(), sessions: [...sessions] }, null, 2));
}

function ensureDesignAnchor() {
    const folder = ensureDevFolder();
    const file = join(folder, "DISENO-GENERAL.md");
    if (!existsSync(file)) {
        writeFileSync(file, [
            "# Fullstacker: diseño general (ancla de contexto)",
            "",
            "- Repos: Fullstacker-Agent-Core (MCP .NET 10, fs-ship.ps1), Fullstacker-Agent-Gss (MCP DB), Fullstacker-Canvas (extensión de Copilot App). Todo propio, sin Arty Developer.",
            "- Publicar: `.\\fs-ship.ps1 -Message \"...\" -SkipTests` desde Fullstacker-Agent-Core; luego extensions_reload.",
            "- Workspace: `En curso\\<CÓDIGO>`; desarrollo en `En curso\\DEV-Fullstacker` con una subcarpeta por subsesión (`session.json` la vincula).",
            "- Subsesiones: agente art-fullstack-agent, modelo gpt-6-luna medium, modo interactive.",
            "- Validar con `node --check` antes de publicar. Archivos con CRLF: usar edit.",
            "- Estética del canvas: la ya definida (logo, estilos de fullstacker.css); mantener coherencia.",
            "",
            "## Decisiones vigentes",
            "",
        ].join("\r\n"), "utf8");
    }
    return file;
}

async function compactContext(session) {
    if (compacting) return { skipped: true };
    compacting = true;
    try {
        const anchor = ensureDesignAnchor();
        const result = await session.rpc.history.compact({
            trigger: "manual",
            customInstructions: [
                `Ancla de diseño: el archivo "${anchor}" contiene el lineamiento general de Fullstacker. Al resumir, indicá que debe leerse con la herramienta de lectura al retomar y NO copies su contenido.`,
                "Conservá solo: (1) los últimos 3 pedidos del usuario con su estado y archivos tocados; (2) decisiones vigentes que NO estén en el ancla; (3) pendientes. Si una decisión nueva cambia el diseño general, agregala al ancla (una línea) antes de resumir.",
                "Todo lo anterior a los últimos 3 pedidos: omitilo. Sin salidas de herramientas, logs, diffs, exploraciones ni intentos descartados. Resumen total máximo ~25 líneas.",
                directivesSection() && `Conservá textualmente estas directivas del usuario en el resumen:\n${directivesSection()}`,
            ].filter(Boolean).join("\n"),
        });
        setIdleMessages(0);
        return result;
    } finally {
        compacting = false;
    }
}

let resetPending = false;

async function requestContextReset(session) {
    if (resetPending) return { skipped: true };
    resetPending = true;
    setIdleMessages(0);
    await session.send({
        prompt: [
            "[Fullstacker] Mantenimiento de contexto. Sin hacer nada más, llamá ahora a la herramienta fs_reset_context con un `summary` en markdown (máx. ~30 líneas) que contenga:",
            "1) los últimos 3 pedidos del usuario con su estado y archivos tocados; 2) decisiones vigentes que no estén en el ancla de diseño (DISENO-GENERAL.md; no repitas su contenido); 3) pendientes y próximo paso.",
            "Incorporá lo que ya figure en CONTEXTO-EVOLUTIVO.md si existe, descartando lo obsoleto. No agregues otro texto.",
        ].join("\n"),
    });
    return { requested: true };
}

joinedSession.on("session.idle", () => {
    if (resetPending) {
        resetPending = false;
        setIdleMessages(0);
        return;
    }
    if (compacting || !isAutoCompactEnabled(joinedSession.sessionId)) return;
    const count = getIdleMessages() + 1;
    setIdleMessages(count);
    if (count < getCompactEveryMessages()) return;
    requestContextReset(joinedSession).catch((error) => {
        resetPending = false;
        joinedSession.log(`Fullstacker: no se pudo limpiar el contexto: ${error.message}`, { level: "warning" });
    });
});

function taskCodeFromFolder(folder, workspaceRoot) {
    for (const state of ["En curso", "Finalizado"]) {
        if (samePath(dirname(folder), resolve(workspaceRoot, state))) {
            return basename(folder);
        }
    }
    return "";
}

// Each session runs its own extension process; its working folder is recorded in the session state.
function sessionTaskCode() {
    try {
        const sessionId = process.env.SESSION_ID;
        if (!sessionId) return "";
        const home = process.env.COPILOT_HOME || join(homedir(), ".copilot");
        const yaml = readFileSync(join(home, "session-state", sessionId, "workspace.yaml"), "utf8");
        const cwd = /^cwd:\s*(.+)$/m.exec(yaml)?.[1]?.trim().replace(/^\\\\\?\\/, "");
        return cwd ? taskCodeFromFolder(resolve(cwd), getWorkspaceRoot({})).toUpperCase() : "";
    } catch {
        return "";
    }
}

async function autoOpenTaskCanvas() {
    try {
        const taskCode = sessionTaskCode();
        await joinedSession.log(`Fullstacker: sesión=${process.env.SESSION_ID} tarea=${taskCode || "(ninguna)"}`);
        if (!taskCode) return;
        await joinedSession.rpc.canvas.open({
            canvasId: declaration.id,
            instanceId: `task-${taskCode.toLowerCase()}`,
            input: { taskCode },
        });
    } catch (error) {
        await joinedSession.log(`Fullstacker: no se pudo abrir el canvas de la tarea: ${error.message}`, { level: "warning" });
    }
}

void autoOpenTaskCanvas();
