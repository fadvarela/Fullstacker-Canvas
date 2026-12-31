import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15 * 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const quotaCache = new WeakMap();
const defaultGhRunner = args => runGh(args);

async function runGh(args, ghPath = "gh") {
    try {
        return await execFileAsync(ghPath, args, {
            encoding: "utf8",
            maxBuffer: MAX_RESPONSE_BYTES,
            shell: false,
            timeout: REQUEST_TIMEOUT_MS,
            windowsHide: true,
        });
    } catch (error) {
        if (error.code === "ENOENT") {
            throw new Error("GitHub CLI (gh) no está instalado o no está disponible en PATH.");
        }
        if (error.killed || error.code === "ETIMEDOUT") {
            throw new Error("La consulta de cuota de GitHub Copilot excedió el tiempo de espera.");
        }
        const message = `${error.stderr || ""} ${error.message || ""}`;
        if (/HTTP 401|not logged in|authentication required/i.test(message)) {
            throw new Error("GitHub CLI no tiene una cuenta autenticada. Ejecutá `gh auth login` en una terminal.");
        }
        if (/HTTP (403|404)/i.test(message)) {
            throw new Error("GitHub rechazó la consulta de cuota de Copilot para la cuenta activa de gh.");
        }
        throw new Error("No se pudo consultar la cuota de GitHub Copilot con gh.");
    }
}

async function readJson(args, runner) {
    const result = await runner(args);
    const output = typeof result === "string" ? result : result?.stdout;
    if (typeof output !== "string" || !output.trim()) {
        throw new Error("GitHub CLI no devolvió datos para la consulta de cuota.");
    }
    try {
        return JSON.parse(output);
    } catch {
        throw new Error("GitHub devolvió una respuesta de cuota inválida.");
    }
}

function getString(value) {
    return typeof value === "string" ? value : "";
}

function getCount(value, field) {
    const number = typeof value === "number"
        ? value
        : typeof value === "string" && /^\d+$/.test(value)
            ? Number(value)
            : NaN;
    if (!Number.isSafeInteger(number) || number < 0) {
        throw new Error(`GitHub devolvió un valor inválido para ${field}.`);
    }
    return number;
}

function getPercentRemaining(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
        return Number(value);
    }
    return null;
}

function parseMetric(snapshot, key) {
    const raw = snapshot?.[key];
    if (raw == null) {
        return {
            entitlement: 0,
            used: 0,
            remaining: 0,
            percentage: 0,
            available: false,
            unlimited: false,
            overage: 0,
        };
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`GitHub devolvió un formato de cuota inválido para ${key}.`);
    }
    const entitlement = getCount(raw.entitlement ?? 0, `${key}.entitlement`);
    const remaining = getCount(raw.remaining ?? 0, `${key}.remaining`);
    const used = entitlement > 0 ? Math.max(0, entitlement - remaining) : 0;
    const unlimited = raw.unlimited === true || raw.unlimited === "true";
    const percentRemaining = getPercentRemaining(raw.percent_remaining);
    const percentage = unlimited
        ? 0
        : percentRemaining !== null
            ? Math.min(100, Math.max(0, 100 - percentRemaining))
            : entitlement > 0
                ? Math.min(100, Math.max(0, (used / entitlement) * 100))
                : 0;
    return {
        entitlement,
        used,
        remaining,
        percentage: Math.round(percentage * 10) / 10,
        available: entitlement > 0 || unlimited,
        unlimited,
        overage: getCount(raw.overage_count ?? 0, `${key}.overage_count`),
    };
}

function getPlanLabel(planCode, sku) {
    const plan = planCode.toLowerCase();
    const product = sku.toLowerCase();
    if (plan.startsWith("free")) return "Copilot Free";
    if (plan.startsWith("student")) return "Copilot Student";
    if (plan.startsWith("individual_pro")) return product.includes("plus") ? "Copilot Pro+" : "Copilot Pro";
    if (plan.startsWith("individual_max")) return "Copilot Max";
    if (plan.startsWith("business")) return "Copilot Business";
    if (plan.startsWith("enterprise")) return "Copilot Enterprise";
    return planCode || "GitHub Copilot";
}

function parseQuota(response, updatedAt) {
    const snapshots = response?.quota_snapshots;
    if (!snapshots || typeof snapshots !== "object" || Array.isArray(snapshots)) {
        throw new Error("GitHub no incluyó datos de cuota en la respuesta.");
    }
    const premiumInteractions = parseMetric(snapshots, "premium_interactions");
    const completions = parseMetric(snapshots, "completions");
    const chat = parseMetric(snapshots, "chat");
    const availableMetric = [
        ["premium_interactions", premiumInteractions],
        ["completions", completions],
        ["chat", chat],
    ].find(([, metric]) => metric.available);
    const [mainMetric, mainQuota] = availableMetric || ["premium_interactions", premiumInteractions];
    const planCode = getString(response.copilot_plan);
    const sku = getString(response.access_type_sku);
    return {
        plan: getPlanLabel(planCode, sku),
        mainMetric,
        mainQuota,
        premiumInteractions,
        completions,
        chat,
        resetDate: getString(response.quota_reset_date),
        updatedAt,
    };
}

export async function getCopilotQuota(options = {}) {
    const runner = options.runGh
        || (options.ghPath ? args => runGh(args, options.ghPath) : defaultGhRunner);
    const now = options.now ?? Date.now();
    const cached = quotaCache.get(runner);
    if (!options.forceRefresh && cached && now - cached.fetchedAt < CACHE_TTL_MS) {
        return cached.value;
    }

    const user = await readJson(["api", "user"], runner);
    const account = getString(user?.login).trim().replace(/^@+/, "");
    if (!account) throw new Error("GitHub CLI no identificó la cuenta autenticada.");

    const response = await readJson([
        "api",
        "copilot_internal/user",
        "-H",
        "X-GitHub-Api-Version: 2022-11-28",
    ], runner);
    const value = {
        account,
        quota: parseQuota(response, new Date(now).toISOString()),
    };
    quotaCache.set(runner, { fetchedAt: now, value });
    return value;
}
