#!/usr/bin/env node
// Build-time sync of the published Internet Court skill package into public/.
//
// The skill is authored in Buró (`internet-court/buro`) and published as the
// public repo `internet-court/internet-court-skill`. That repo is the single
// source of truth: this script downloads it at build time and writes it into
// the static output, so the site can never drift from it.
//
//   SKILL.md          -> public/skill.md   (served at /skill.md)
//   everything else   -> public/<same path> (so /integrations/..., /vendored/...,
//                        /skills-lock.json resolve the relative links in skill.md)
//
// Dotfiles and dot-directories (.github, .gitignore, .claude-plugin) are skipped.
// All written paths are gitignored (see frontend/.gitignore) and recorded in
// public/.skill-sync.json so the next run removes files the skill dropped.
//
// Repo and ref follow the same convention as mcp/lib/skill-source.ts:
//   INTERNET_COURT_SKILL_REPO (default internet-court/internet-court-skill)
//   INTERNET_COURT_SKILL_REF  (default main; a branch, tag or commit sha)
//
// On any failure the build fails (exit 1). We never ship a stale or empty skill.
// `--soft` (used by `npm run dev`) only warns, keeping whatever was synced last.

import { createGunzip } from "node:zlib";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_REPO =
  process.env.INTERNET_COURT_SKILL_REPO ?? "internet-court/internet-court-skill";
const SKILL_REF = process.env.INTERNET_COURT_SKILL_REF ?? "main";
const SOFT = process.argv.includes("--soft");

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, "..", "public");
const MANIFEST = path.join(PUBLIC_DIR, ".skill-sync.json");

// Top-level names we expect in the skill repo. These are gitignored in
// frontend/.gitignore and excluded from the i18n middleware. A new top-level
// entry is still synced (so links to it work) but logs a loud warning: add it
// to this list, to frontend/.gitignore, and (if it holds extensionless files)
// to the matcher in src/middleware.ts.
const KNOWN_TOP = new Set([
  "SKILL.md",
  "README.md",
  "LICENSE",
  "NOTICE.md",
  "skills-lock.json",
  "openclaw.plugin.json",
  "integrations",
  "vendored",
]);

// Sanity floor: the published SKILL.md is ~40 KB. Anything tiny means a broken
// publish or a wrong ref, and we would rather fail than serve it.
const MIN_SKILL_BYTES = 4000;

function fail(msg) {
  if (SOFT) {
    console.warn(`[sync-skill] WARNING: ${msg}`);
    console.warn("[sync-skill] --soft: keeping previously synced files.");
    process.exit(0);
  }
  console.error(`[sync-skill] ERROR: ${msg}`);
  console.error(
    "[sync-skill] Refusing to build with a stale or missing skill. " +
      "Fix the fetch, or set INTERNET_COURT_SKILL_REF to a ref that exists."
  );
  process.exit(1);
}

/** Minimal tar reader: ustar + pax ('x'/'g') + GNU long names ('L'). */
function* readTar(buf) {
  let off = 0;
  let paxPath = null;
  let longName = null;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const str = (s, e) => header.subarray(s, e).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(str(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = str(345, 500);
    let name = str(0, 100);
    if (prefix) name = `${prefix}/${name}`;
    const dataStart = off + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;

    if (type === "x" || type === "g") {
      if (type === "x") {
        const m = data.toString("utf8").match(/^\d+ path=(.*)$/m);
        if (m) paxPath = m[1];
      }
      continue;
    }
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    const fullName = paxPath ?? longName ?? name;
    paxPath = null;
    longName = null;
    yield { name: fullName, type, data };
  }
}

async function main() {
  const url = `https://codeload.github.com/${SKILL_REPO}/tar.gz/${SKILL_REF}`;
  console.log(`[sync-skill] Fetching ${SKILL_REPO}@${SKILL_REF}`);

  let res;
  try {
    res = await fetch(url, {
      headers: { "user-agent": "internetcourt-website-build" },
      // Whole download incl. body. The tarball is ~1 MB; GitHub codeload can
      // be slow, so allow generous time before failing the build.
      signal: AbortSignal.timeout(300_000),
    });
  } catch (err) {
    return fail(`network error fetching ${url}: ${err.message}`);
  }
  if (!res.ok) return fail(`HTTP ${res.status} fetching ${url}`);

  let tar;
  try {
    const chunks = [];
    await pipeline(Readable.fromWeb(res.body), createGunzip(), async function (src) {
      for await (const c of src) chunks.push(c);
    });
    tar = Buffer.concat(chunks);
  } catch (err) {
    return fail(`could not decompress ${url}: ${err.message}`);
  }

  // Collect files, stripping the "<repo>-<ref>/" root directory.
  const files = new Map();
  for (const entry of readTar(tar)) {
    if (entry.type !== "0" && entry.type !== "\0") continue; // regular files only
    const rel = entry.name.split("/").slice(1).join("/");
    if (!rel) continue;
    const parts = rel.split("/");
    if (parts.some((p) => p.startsWith(".") || p === "" || p === "..")) continue;
    files.set(rel, entry.data);
  }

  const skill = files.get("SKILL.md");
  if (!skill) return fail(`SKILL.md not found in ${SKILL_REPO}@${SKILL_REF}`);
  if (skill.length < MIN_SKILL_BYTES)
    return fail(`SKILL.md is only ${skill.length} bytes (expected > ${MIN_SKILL_BYTES})`);
  if (!files.has("skills-lock.json"))
    return fail(`skills-lock.json not found in ${SKILL_REPO}@${SKILL_REF}`);

  const unknownTop = [...new Set([...files.keys()].map((f) => f.split("/")[0]))].filter(
    (t) => !KNOWN_TOP.has(t)
  );
  if (unknownTop.length)
    console.warn(
      `[sync-skill] WARNING: new top-level entries in the skill repo: ${unknownTop.join(", ")}. ` +
        "Add them to KNOWN_TOP in scripts/sync-skill.mjs, to frontend/.gitignore, " +
        "and (for extensionless paths) to the matcher in src/middleware.ts."
    );

  // Remove what the previous sync wrote, so dropped skills do not linger.
  let prevFiles = [];
  try {
    prevFiles = JSON.parse(fs.readFileSync(MANIFEST, "utf8")).files ?? [];
  } catch {
    // first sync in this checkout
  }
  for (const f of prevFiles) fs.rmSync(path.join(PUBLIC_DIR, f), { force: true });
  for (const d of ["integrations", "vendored"])
    fs.rmSync(path.join(PUBLIC_DIR, d), { recursive: true, force: true });

  // Never overwrite a file the site itself ships (e.g. a future skill-repo
  // "logos/" dir). Anything still present now belongs to the site.
  for (const rel of files.keys()) {
    const out = rel === "SKILL.md" ? "skill.md" : rel;
    if (fs.existsSync(path.join(PUBLIC_DIR, out)))
      return fail(`skill file ${rel} would overwrite the site's own public/${out}`);
  }

  const written = [];
  for (const [rel, data] of files) {
    // SKILL.md is served lowercase at /skill.md. Not also written as SKILL.md:
    // on case-insensitive filesystems the two would collide.
    const out = rel === "SKILL.md" ? "skill.md" : rel;
    const dest = path.join(PUBLIC_DIR, out);
    if (!dest.startsWith(PUBLIC_DIR + path.sep)) return fail(`unsafe path ${rel}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    written.push(out);
  }

  // Resolve the commit actually built, for the manifest (best effort).
  let commit = null;
  try {
    const r = await fetch(
      `https://api.github.com/repos/${SKILL_REPO}/commits/${SKILL_REF}`,
      {
        headers: { "user-agent": "internetcourt-website-build", accept: "application/vnd.github.sha" },
        signal: AbortSignal.timeout(15_000),
      }
    );
    if (r.ok) commit = (await r.text()).trim();
  } catch {
    // optional
  }

  fs.writeFileSync(
    MANIFEST,
    JSON.stringify(
      { repo: SKILL_REPO, ref: SKILL_REF, commit, syncedAt: new Date().toISOString(), files: written.sort() },
      null,
      2
    ) + "\n"
  );

  console.log(
    `[sync-skill] Wrote ${written.length} files (skill.md ${skill.length} bytes` +
      `${commit ? `, commit ${commit.slice(0, 7)}` : ""}).`
  );
}

main().catch((err) => fail(err.stack || String(err)));
