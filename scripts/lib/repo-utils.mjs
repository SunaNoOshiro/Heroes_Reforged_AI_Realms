import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export const repoRoot = path.resolve(moduleDir, "..", "..");

const ignoredDirectories = new Set([".git", "node_modules"]);

export async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function walkFiles(rootDir, predicate) {
  const results = [];
  const stack = [rootDir];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    const entries = await fs.readdir(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      if (ignoredDirectories.has(entry.name)) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }

      if (!predicate || predicate(fullPath)) {
        results.push(fullPath);
      }
    }
  }

  return results.sort();
}

export function toPosixPath(targetPath) {
  return targetPath.split(path.sep).join("/");
}

export function repoRelative(targetPath) {
  return toPosixPath(path.relative(repoRoot, targetPath));
}

export async function readUtf8(targetPath) {
  return fs.readFile(targetPath, "utf8");
}

// `YYYY-MM-DD_HH-MM-SS` (UTC) — used by every script that creates a
// scratch / debug / run directory under `.tmp/`. One canonical format
// so all generated folder names sort lexically and are readable at a
// glance (date and time visually separated by underscore).
// Returns e.g. "2026-05-24_15-26-15".
export function dateTimeStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
    + `_${pad(date.getUTCHours())}-${pad(date.getUTCMinutes())}-${pad(date.getUTCSeconds())}`
  );
}

// Compute the default debug-bundle directory for a tool invocation.
// When `nearbyPath` is INSIDE the gitignored `.tmp/` tree, the debug
// dir lands NEXT TO the file (under its parent's `debug/` subfolder)
// so all artifacts for one unit-generation are co-located:
//
//   nearbyPath = ".tmp/20260527_143015/ash_hound/sprite/group-1-idle.png"
//   toolKind   = "qc-loop"
//   label      = "idle"
//   →  ".tmp/20260527_143015/ash_hound/sprite/debug/qc-loop-idle-<ts>/"
//
// When `nearbyPath` is anywhere else (committed `resources/`, a test
// temp dir, an absolute path under `/tmp/`), fall back to the
// centralized `.tmp/debug/<toolKind>/...` so we never pollute
// committed paths or scatter artifacts outside the repo's gitignored
// scratch tree.
export function defaultDebugDir(nearbyPath, toolKind, label = null) {
  const ts = dateTimeStamp();
  const safeLabel = label != null
    ? String(label).replace(/[^A-Za-z0-9._-]+/g, "_")
    : null;
  const leaf = safeLabel ? `${toolKind}-${safeLabel}-${ts}` : `${toolKind}-${ts}`;
  if (nearbyPath) {
    const abs = path.resolve(nearbyPath);
    const rel = path.relative(repoRoot, abs);
    if (rel === ".tmp" || rel.startsWith(`.tmp${path.sep}`)) {
      return path.join(path.dirname(abs), "debug", leaf);
    }
  }
  const fallbackLeaf = safeLabel ? `${safeLabel}-${ts}` : ts;
  return path.join(repoRoot, ".tmp", "debug", toolKind, fallbackLeaf);
}
