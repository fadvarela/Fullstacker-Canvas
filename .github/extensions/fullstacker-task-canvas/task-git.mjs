import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FileError } from "./task-files.mjs";

const safeName = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
const safeBranch = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const environments = { tst: { base: "testing", suffix: "-TST" }, pre: { base: "uat", suffix: "-PRE" } };

function git(cwd, args, { allowFail = false } = {}) {
    return new Promise((done, fail) => {
        execFile("git", ["-C", cwd, ...args], { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 120_000 }, (error, stdout, stderr) => {
            const result = { ok: !error, out: String(stdout).trim(), err: String(stderr).trim() };
            if (error && !allowFail) fail(new FileError(409, `git ${args.join(" ")}: ${result.err || error.message}`));
            else done(result);
        });
    });
}

const registryPath = (folder) => join(dirname(dirname(resolve(folder))), "Config", "Global", "repositories.json");
const assignmentPath = (folder) => join(folder, "repos.json");

function readJson(path, fallback) {
    try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}

function loadRegistry(folder) {
    const data = readJson(registryPath(folder), {});
    return Array.isArray(data.repos) ? data.repos.filter((r) => r && safeName.test(r.name) && typeof r.path === "string") : [];
}

function saveRegistry(folder, repos) {
    const path = registryPath(folder);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, repos }, null, 2), "utf8");
}

function loadAssigned(folder) {
    const data = readJson(assignmentPath(folder), {});
    return Array.isArray(data.repos) ? data.repos.filter((n) => typeof n === "string") : [];
}

function saveAssigned(folder, repos) {
    writeFileSync(assignmentPath(folder), JSON.stringify({ version: 1, repos }, null, 2), "utf8");
}

function requireRepo(folder, name) {
    const repo = loadRegistry(folder).find((r) => r.name === name);
    if (!repo) throw new FileError(404, "Repositorio no registrado.");
    if (!existsSync(repo.path)) throw new FileError(404, `No existe la ruta ${repo.path}.`);
    return repo;
}

function requireBranch(code) {
    if (!safeBranch.test(code)) throw new FileError(400, "El código de la tarea no es válido como nombre de rama.");
    return code;
}

async function remoteOf(cwd) {
    const list = (await git(cwd, ["remote"], { allowFail: true })).out.split(/\r?\n/).filter(Boolean);
    return list.includes("origin") ? "origin" : list[0] ?? null;
}

async function defaultBranchOf(cwd, remote) {
    if (remote) {
        const head = await git(cwd, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`], { allowFail: true });
        if (head.ok && head.out.startsWith(`${remote}/`)) return head.out.slice(remote.length + 1);
    }
    for (const candidate of ["master", "main"]) {
        const found = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`], { allowFail: true });
        const remoteFound = remote && (await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${candidate}`], { allowFail: true })).ok;
        if (found.ok || remoteFound) return candidate;
    }
    return null;
}

const hasRef = async (cwd, ref) => (await git(cwd, ["rev-parse", "--verify", "--quiet", ref], { allowFail: true })).ok;

async function inspect(repo, code) {
    const cwd = repo.path;
    const info = { name: repo.name, path: repo.path, available: true };
    const top = await git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true });
    if (!top.ok) return { ...info, available: false, error: "No es un repositorio Git." };
    const remote = await remoteOf(cwd);
    const base = await defaultBranchOf(cwd, remote);
    const status = (await git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"])).out;
    const gitDir = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).out;
    const exists = async (name) => ({
        local: await hasRef(cwd, `refs/heads/${name}`),
        remote: remote ? await hasRef(cwd, `refs/remotes/${remote}/${name}`) : false,
    });
    const branches = {};
    if (safeBranch.test(code)) {
        branches.dev = { name: code, ...(await exists(code)) };
        for (const [key, env] of Object.entries(environments)) {
            branches[key] = { name: `${code}${env.suffix}`, base: env.base, ...(await exists(`${code}${env.suffix}`)), baseRemote: remote ? await hasRef(cwd, `refs/remotes/${remote}/${env.base}`) : false };
        }
    }
    return {
        ...info,
        branch: (await git(cwd, ["branch", "--show-current"])).out || "(HEAD suelto)",
        dirty: status ? status.split(/\r?\n/).length : 0,
        merging: existsSync(join(gitDir, "MERGE_HEAD")),
        remote,
        remoteUrl: remote ? (await git(cwd, ["remote", "get-url", remote], { allowFail: true })).out : "",
        base,
        branches,
    };
}

export async function listRepos(folder, code) {
    const registry = loadRegistry(folder);
    const assigned = loadAssigned(folder).filter((n) => registry.some((r) => r.name === n));
    const items = [];
    for (const name of assigned) {
        const repo = registry.find((r) => r.name === name);
        items.push(existsSync(repo.path) ? await inspect(repo, code) : { name, path: repo.path, available: false, error: "La ruta ya no existe." });
    }
    return { registry: registry.map((r) => ({ name: r.name, path: r.path })), assigned: items, environments: Object.keys(environments) };
}

export async function changeRepos(folder, code, body) {
    const action = String(body?.action ?? "");
    const name = String(body?.name ?? "").trim();
    if (action === "register") {
        const path = resolve(String(body?.path ?? "").trim());
        if (!safeName.test(name)) throw new FileError(400, "Nombre inválido (letras, números, espacios, . _ -).");
        if (!existsSync(path) || !statSync(path).isDirectory()) throw new FileError(400, "La ruta no existe o no es una carpeta.");
        const top = await git(path, ["rev-parse", "--show-toplevel"], { allowFail: true });
        if (!top.ok) throw new FileError(400, "La carpeta no es un repositorio Git.");
        const registry = loadRegistry(folder).filter((r) => r.name !== name);
        registry.push({ name, path: resolve(top.out) });
        saveRegistry(folder, registry);
        const assigned = loadAssigned(folder);
        if (!assigned.includes(name)) saveAssigned(folder, [...assigned, name]);
        return listRepos(folder, code);
    }
    if (action === "assign" || action === "unassign") {
        requireRepoEntry(folder, name);
        const assigned = loadAssigned(folder).filter((n) => n !== name);
        saveAssigned(folder, action === "assign" ? [...assigned, name] : assigned);
        return listRepos(folder, code);
    }
    if (action === "forget") {
        saveRegistry(folder, loadRegistry(folder).filter((r) => r.name !== name));
        return listRepos(folder, code);
    }
    throw new FileError(400, "Acción desconocida.");
}

function requireRepoEntry(folder, name) {
    if (!loadRegistry(folder).some((r) => r.name === name)) throw new FileError(404, "Repositorio no registrado.");
}

async function requireCleanStart(cwd) {
    const gitDir = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).out;
    if (existsSync(join(gitDir, "MERGE_HEAD"))) throw new FileError(409, "Hay un merge en curso. Resolvelo y finalizalo antes de continuar.");
    const status = (await git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"])).out;
    if (status) throw new FileError(409, "El repositorio tiene cambios sin confirmar. Dejalo limpio antes de cambiar de rama.");
}

// Runs a merge; conflicts are left in progress for the user, never resolved or aborted.
async function mergeInto(cwd, ref, log) {
    const result = await git(cwd, ["merge", "--no-edit", ref], { allowFail: true });
    if (result.ok) {
        log.push(`merge ${ref}: ${/Already up to date/i.test(result.out) ? "sin cambios" : "integrado"}`);
        return true;
    }
    const conflicts = (await git(cwd, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true })).out.split(/\r?\n/).filter(Boolean);
    if (conflicts.length) {
        log.push(`CONFLICTO al integrar ${ref}: ${conflicts.join(", ")}. El merge quedó en curso para que lo resuelvas.`);
        return false;
    }
    throw new FileError(409, `git merge ${ref}: ${result.err || result.out}`);
}

async function updateDevBranch(cwd, code, remote, base, log) {
    const dev = requireBranch(code);
    const devExists = await hasRef(cwd, `refs/heads/${dev}`);
    const baseRef = `${remote}/${base}`;
    if (!devExists) {
        const remoteDev = await hasRef(cwd, `refs/remotes/${remote}/${dev}`);
        const from = remoteDev ? `${remote}/${dev}` : baseRef;
        await git(cwd, ["switch", "-c", dev, "--no-track", from]);
        log.push(`rama ${dev} creada desde ${from}`);
        return true;
    }
    if (await hasRef(cwd, `refs/heads/${base}`)) {
        await git(cwd, ["switch", base]);
        await git(cwd, ["merge", "--ff-only", baseRef]);
        log.push(`${base} actualizada (fast-forward)`);
    }
    await git(cwd, ["switch", dev]);
    log.push(`checkout en ${dev}`);
    return mergeInto(cwd, baseRef, log);
}

export async function prepareBranch(folder, code, name) {
    const repo = requireRepo(folder, name);
    const cwd = repo.path;
    const log = [];
    await requireCleanStart(cwd);
    const remote = await remoteOf(cwd);
    if (!remote) throw new FileError(409, "El repositorio no tiene remoto configurado.");
    await git(cwd, ["fetch", "--prune", remote]);
    log.push(`fetch ${remote}`);
    const base = await defaultBranchOf(cwd, remote);
    if (!base) throw new FileError(409, "No se detectó la rama principal (master/main).");
    const ok = await updateDevBranch(cwd, code, remote, base, log);
    return { log, ok, repo: await inspect(repo, code) };
}

export async function promoteBranch(folder, code, name, env, push) {
    const target = environments[env];
    if (!target) throw new FileError(400, "Entorno inválido (tst o pre).");
    const repo = requireRepo(folder, name);
    const cwd = repo.path;
    const log = [];
    const dev = requireBranch(code);
    await requireCleanStart(cwd);
    const remote = await remoteOf(cwd);
    if (!remote) throw new FileError(409, "El repositorio no tiene remoto configurado.");
    await git(cwd, ["fetch", "--prune", remote]);
    log.push(`fetch ${remote}`);
    const main = await defaultBranchOf(cwd, remote);
    if (!main) throw new FileError(409, "No se detectó la rama principal (master/main).");
    if (!(await hasRef(cwd, `refs/remotes/${remote}/${target.base}`))) {
        throw new FileError(409, `No existe ${remote}/${target.base}. Verificá el nombre de la rama de entorno.`);
    }
    if (!(await hasRef(cwd, `refs/heads/${dev}`)) && !(await hasRef(cwd, `refs/remotes/${remote}/${dev}`))) {
        throw new FileError(409, `Todavía no existe la rama ${dev}. Preparala primero.`);
    }
    if (!(await updateDevBranch(cwd, code, remote, main, log))) return { log, ok: false, repo: await inspect(repo, code) };

    const mid = `${dev}${target.suffix}`;
    const baseRef = `${remote}/${target.base}`;
    if (await hasRef(cwd, `refs/heads/${mid}`)) {
        await git(cwd, ["switch", mid]);
        log.push(`checkout en ${mid}`);
        if (!(await mergeInto(cwd, baseRef, log))) return { log, ok: false, repo: await inspect(repo, code) };
    } else {
        const remoteMid = await hasRef(cwd, `refs/remotes/${remote}/${mid}`);
        await git(cwd, ["switch", "-c", mid, "--no-track", remoteMid ? `${remote}/${mid}` : baseRef]);
        log.push(`rama ${mid} creada desde ${remoteMid ? `${remote}/${mid}` : baseRef}`);
    }
    if (!(await mergeInto(cwd, dev, log))) return { log, ok: false, repo: await inspect(repo, code) };

    let url = null;
    if (push) {
        await git(cwd, ["push", "-u", remote, mid]);
        log.push(`push ${remote}/${mid}`);
        url = mergeRequestUrl((await git(cwd, ["remote", "get-url", remote])).out, mid, target.base);
        try {
            if (url) openInChrome(url);
            log.push(url ? "Se abrió el formulario de merge request en Chrome (no se crea ni se mergea)." : "El remoto no es una URL GitLab interpretable; no se abrió el MR.");
        } catch (error) {
            log.push(error.message);
        }
    }
    await git(cwd, ["switch", dev]);
    log.push(`checkout de vuelta en ${dev}`);
    return { log, ok: true, url, repo: await inspect(repo, code) };
}

export async function openMergeRequest(folder, code, name, env) {
    const target = environments[env];
    if (!target) throw new FileError(400, "Entorno inválido (tst o pre).");
    const repo = requireRepo(folder, name);
    const remote = await remoteOf(repo.path);
    if (!remote) throw new FileError(409, "El repositorio no tiene remoto configurado.");
    const mid = `${requireBranch(code)}${target.suffix}`;
    if (!(await hasRef(repo.path, `refs/remotes/${remote}/${mid}`))) throw new FileError(409, `La rama ${mid} todavía no está publicada en ${remote}.`);
    const url = mergeRequestUrl((await git(repo.path, ["remote", "get-url", remote])).out, mid, target.base);
    if (!url) throw new FileError(409, "El remoto no es una URL GitLab interpretable.");
    openInChrome(url);
    return { opened: true, url };
}

export function mergeRequestUrl(remoteUrl, source, target) {
    const match = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/\s]+@)([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/.exec(remoteUrl.trim());
    if (!match) return null;
    const query = `merge_request[source_branch]=${encodeURIComponent(source)}&merge_request[target_branch]=${encodeURIComponent(target)}`;
    return `https://${match[1]}/${match[2]}/-/merge_requests/new/diffs?${query.replaceAll("[", "%5B").replaceAll("]", "%5D")}`;
}

function openInChrome(url) {
    const candidates = [
        join(process.env.ProgramFiles ?? "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
        join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
        join(process.env.LOCALAPPDATA ?? "", "Google\\Chrome\\Application\\chrome.exe"),
    ];
    const chrome = candidates.find((path) => existsSync(path));
    if (!chrome) throw new FileError(409, `No se encontró Chrome. Enlace: ${url}`);
    spawn(chrome, [url], { stdio: "ignore", detached: true }).unref();
}
