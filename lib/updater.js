import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { atomicWrite, dataHome, ensureHome, logAudit, storePaths, VERSION } from "./core.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_UPDATE_REPO = "Katercong/pi-gemini-purge";
export const DEFAULT_UPDATE_BRANCH = "main";
export const DEFAULT_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 8000;

function cachePath(home = dataHome()) {
  return path.join(storePaths(home).home, "update-check.json");
}

function readCache(home = dataHome()) {
  try {
    const raw = fs.readFileSync(cachePath(home), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeCache(home = dataHome(), payload = {}) {
  try {
    ensureHome(home);
    atomicWrite(cachePath(home), `${JSON.stringify(payload, null, 2)}\n`, { bumpGeneration: false });
  } catch { /* best effort */ }
}

function parseRepoSlug(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return "";
  const match = text.match(/github\.com[:/]([^/\s]+\/[^/\s#?]+?)(?:\.git)?$/i);
  if (match) return match[1];
  if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(text)) return text;
  return "";
}

async function runGit(root, args, timeout = CHECK_TIMEOUT_MS) {
  const { stdout } = await execFileAsync("git", ["-C", root, ...args], {
    timeout,
    maxBuffer: 512 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return String(stdout || "").trim();
}

export async function readLocalRepoInfo(root) {
  const info = {
    isGitRepo: false,
    root,
    version: VERSION,
    commit: "",
    shortCommit: "",
    branch: DEFAULT_UPDATE_BRANCH,
    remoteUrl: "",
    repo: DEFAULT_UPDATE_REPO,
    dirty: false,
  };
  if (!root || !fs.existsSync(path.join(root, ".git"))) return info;
  info.isGitRepo = true;
  try {
    info.commit = await runGit(root, ["rev-parse", "HEAD"], 3000);
    info.shortCommit = info.commit.slice(0, 7);
  } catch { /* ignore */ }
  try {
    const branch = await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"], 3000);
    if (branch && branch !== "HEAD") info.branch = branch;
  } catch { /* ignore */ }
  try {
    info.remoteUrl = await runGit(root, ["remote", "get-url", "origin"], 3000);
    info.repo = parseRepoSlug(info.remoteUrl) || DEFAULT_UPDATE_REPO;
  } catch { /* ignore */ }
  try {
    const porcelain = await runGit(root, ["status", "--porcelain", "--untracked-files=no"], 3000);
    info.dirty = porcelain.length > 0;
  } catch { /* ignore */ }
  return info;
}

async function fetchRemoteHeadViaApi(repo, branch, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const url = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`;
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `pi-gemini-purge/${VERSION}`,
      },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const sha = typeof data?.sha === "string" ? data.sha.trim() : "";
    if (!sha) return null;
    const message = String(data?.commit?.message || "").split("\n")[0].trim();
    const date = String(data?.commit?.committer?.date || data?.commit?.author?.date || "");
    return {
      source: "github-api",
      commit: sha,
      shortCommit: sha.slice(0, 7),
      message,
      date,
      url: `https://github.com/${repo}`,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRemoteHeadViaGit(root, branch) {
  if (!root || !fs.existsSync(path.join(root, ".git"))) return null;
  try {
    const out = await runGit(root, ["ls-remote", "origin", `refs/heads/${branch}`]);
    const first = out.split(/\r?\n/)[0] || "";
    const sha = first.split(/\s+/)[0] || "";
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) return null;
    return {
      source: "git-ls-remote",
      commit: sha,
      shortCommit: sha.slice(0, 7),
      message: "",
      date: "",
      url: "",
    };
  } catch {
    return null;
  }
}

export async function checkForUpdates({
  root,
  home = dataHome(),
  force = false,
  intervalMs = DEFAULT_UPDATE_INTERVAL_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const now = Date.now();
  const cached = readCache(home);
  if (!force && cached && Number.isFinite(cached.checkedAt) && (now - cached.checkedAt) < intervalMs) {
    return { ...cached, fromCache: true };
  }

  const local = await readLocalRepoInfo(root);
  const repo = local.repo || DEFAULT_UPDATE_REPO;
  const branch = local.branch || DEFAULT_UPDATE_BRANCH;

  const remote = (await fetchRemoteHeadViaApi(repo, branch, fetchImpl))
    || (await fetchRemoteHeadViaGit(root, branch));

  if (!remote) {
    const failed = {
      ok: false,
      checkedAt: now,
      checkedAtIso: new Date(now).toISOString(),
      repo,
      branch,
      localVersion: VERSION,
      localCommit: local.commit,
      localShortCommit: local.shortCommit,
      isGitRepo: local.isGitRepo,
      dirty: local.dirty,
      updateAvailable: false,
      error: "无法连接远端仓库检查更新",
      fromCache: false,
    };
    return failed;
  }

  const updateAvailable = Boolean(local.commit && remote.commit && local.commit !== remote.commit);
  const result = {
    ok: true,
    checkedAt: now,
    checkedAtIso: new Date(now).toISOString(),
    repo,
    branch,
    source: remote.source,
    localVersion: VERSION,
    localCommit: local.commit,
    localShortCommit: local.shortCommit,
    remoteCommit: remote.commit,
    remoteShortCommit: remote.shortCommit,
    remoteMessage: remote.message,
    remoteDate: remote.date,
    repoUrl: remote.url || `https://github.com/${repo}`,
    isGitRepo: local.isGitRepo,
    dirty: local.dirty,
    updateAvailable,
    hint: updateAvailable
      ? `发现新版本 (${local.shortCommit || local.version} -> ${remote.shortCommit}${remote.message ? `: ${remote.message}` : ""})，可运行 /gemini-purge update 或 pi update 更新`
      : `当前已是最新版本 (${local.shortCommit || local.version})`,
    fromCache: false,
  };
  writeCache(home, result);
  logAudit(home, "update_check", {
    repo,
    branch,
    localCommit: local.shortCommit,
    remoteCommit: remote.shortCommit,
    updateAvailable,
    source: remote.source,
  });
  return result;
}

function updateSettingsPinIfPresent(home = dataHome(), repo = "", fromCommit = "", toCommit = "") {
  const settingsFile = path.join(path.dirname(storePaths(home).home), "settings.json");
  if (!toCommit || !repo) return { updated: false, settingsFile };
  try {
    if (!fs.existsSync(settingsFile)) return { updated: false, settingsFile };
    const raw = fs.readFileSync(settingsFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { updated: false, settingsFile };
    const suffix = `github.com/${repo}@`;
    let changed = false;
    const rewriteSpec = (spec) => {
      if (typeof spec !== "string" || !spec.includes(suffix)) return spec;
      const idx = spec.indexOf(suffix);
      const ref = spec.slice(idx + suffix.length);
      // Only rewrite commit-hash pins (not branch/tag names like @main).
      if (!/^[0-9a-f]{7,40}$/i.test(ref)) return spec;
      if (fromCommit && !fromCommit.startsWith(ref) && ref !== fromCommit) return spec;
      if (ref === toCommit) return spec;
      changed = true;
      return `${spec.slice(0, idx + suffix.length)}${toCommit}`;
    };
    if (Array.isArray(parsed.packages)) {
      parsed.packages = parsed.packages.map(rewriteSpec);
    }
    if (parsed.webuiPackageNames && typeof parsed.webuiPackageNames === "object" && !Array.isArray(parsed.webuiPackageNames)) {
      const nextMap = {};
      for (const [k, v] of Object.entries(parsed.webuiPackageNames)) {
        nextMap[rewriteSpec(k)] = v;
      }
      parsed.webuiPackageNames = nextMap;
    }
    if (changed) {
      atomicWrite(settingsFile, `${JSON.stringify(parsed, null, 2)}\n`, { bumpGeneration: false });
    }
    return { updated: changed, settingsFile };
  } catch {
    return { updated: false, settingsFile };
  }
}

export async function applyUpdate({ root, home = dataHome(), branch = "" } = {}) {
  const local = await readLocalRepoInfo(root);
  if (!local.isGitRepo) {
    return {
      ok: false,
      error: "当前安装目录不是 git 仓库，请使用 `pi update` 更新",
      localVersion: VERSION,
    };
  }
  if (local.dirty) {
    return {
      ok: false,
      error: "工作区存在已跟踪文件的未提交改动，已中止自动拉取；请先清理/提交后再执行更新",
      localCommit: local.commit,
      localShortCommit: local.shortCommit,
    };
  }
  const targetBranch = branch || local.branch || DEFAULT_UPDATE_BRANCH;
  try {
    await runGit(root, ["fetch", "origin", targetBranch], 20000);
    const remoteCommit = await runGit(root, ["rev-parse", `origin/${targetBranch}`], 5000);
    if (remoteCommit === local.commit) {
      return {
        ok: true,
        updated: false,
        branch: targetBranch,
        localCommit: local.commit,
        localShortCommit: local.shortCommit,
        remoteCommit,
        remoteShortCommit: remoteCommit.slice(0, 7),
        hint: `当前已是最新版本 (${local.shortCommit})`,
      };
    }
    const currentBranch = await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"], 3000).catch(() => "HEAD");
    if (currentBranch === "HEAD") {
      await runGit(root, ["checkout", "--detach", `origin/${targetBranch}`], 20000);
    } else {
      await runGit(root, ["pull", "--ff-only", "origin", targetBranch], 20000);
    }
    const afterCommit = await runGit(root, ["rev-parse", "HEAD"], 5000);
    const now = Date.now();
    writeCache(home, {
      ok: true,
      checkedAt: now,
      checkedAtIso: new Date(now).toISOString(),
      repo: local.repo,
      branch: targetBranch,
      source: "git-pull",
      localVersion: VERSION,
      localCommit: afterCommit,
      localShortCommit: afterCommit.slice(0, 7),
      remoteCommit: afterCommit,
      remoteShortCommit: afterCommit.slice(0, 7),
      updateAvailable: false,
    });
    const settingsSync = updateSettingsPinIfPresent(home, local.repo, local.commit, afterCommit);
    logAudit(home, "update_apply", {
      branch: targetBranch,
      from: local.shortCommit,
      to: afterCommit.slice(0, 7),
      settingsUpdated: settingsSync.updated,
    });
    return {
      ok: true,
      updated: true,
      branch: targetBranch,
      fromCommit: local.commit,
      fromShortCommit: local.shortCommit,
      toCommit: afterCommit,
      toShortCommit: afterCommit.slice(0, 7),
      settingsUpdated: settingsSync.updated,
      hint: `已更新 ${local.shortCommit} -> ${afterCommit.slice(0, 7)}${settingsSync.updated ? "（已同步更新 settings.json）" : ""}，重载或重启 Pi / WebUI 面板后生效`,
    };
  } catch (error) {
    return {
      ok: false,
      branch: targetBranch,
      localCommit: local.commit,
      localShortCommit: local.shortCommit,
      error: `更新失败: ${error?.stderr || error?.message || error}`,
    };
  }
}
