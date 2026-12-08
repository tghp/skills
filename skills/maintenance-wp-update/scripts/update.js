#!/usr/bin/env bun
// Apply the notified WordPress updates in each site's local checkout.
//
// "Notified" = exactly what maintenance-notify sends: findings at or above its
// minSeverity (default High), plugin CVEs combined per installed version, each
// with one target version. For every repo with such findings:
//
//   1. find the local checkout (`localPath` in the maintenance-wp repo entry,
//      else the ~/Sites/* folder whose origin is github.com/<owner>/<name>)
//   2. skip any update whose target is already in composer.lock on origin's
//      default branch, on staging (or the repo's "preReleaseBranches") or on
//      any local/remote wp-upgrades/* branch, so a scan never redoes work that
//      is committed but not merged, or merged but not released
//   3. check it out on wp-upgrades/<mon>-01 (reused if it exists, else created
//      from origin's default branch)
//   4. run composer: pinned packages get `composer require pkg:<target>
//      --no-update`, then one `composer update <pkgs> -W`
//   5. check composer.lock reached every target, commit composer.json/lock
//   6. return to the branch it started on. Never merges, never pushes: merging
//      into staging is done by hand, to avoid conflicts with work in progress.
//
// Usage:
//   ./scripts/update.js [--plan] [--repo <repo>[,<repo>…]] [--json]
//   ./scripts/update.js --apply [--repo <repo>[,<repo>…]] [--report <path>]
//
// --repo takes owner/name, name, or the local folder name. --plan (default)
// only reads and runs `git fetch`. Exit codes: 0 ok · 2 a site failed · 1 usage error.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import {
  CFG, SOURCES, compareVersions, arg, die, readJson, qualifyingFindings, severityRank,
} from "../../maintenance-notify/scripts/lib.js";

const SITES_DIR = join(homedir(), "Sites");
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sept", "oct", "nov", "dec"];
const BRANCH = `wp-upgrades/${MONTHS[new Date().getMonth()]}-01`;

const apply = process.argv.includes("--apply");
const asJson = process.argv.includes("--json");
const reportPath = arg("--report");
const repoFilter = (arg("--repo") || "").split(",").map(s => s.trim()).filter(Boolean);
const src = SOURCES.wordpress;

// --- Findings → per-repo package targets -------------------------------------
const findings = [];
const stale = [];
for (const path of src.findings) {
  if (!existsSync(path)) { stale.push(`${path} missing`); continue; }
  const data = JSON.parse(readFileSync(path, "utf8"));
  findings.push(...(data.findings || []).map(f => ({ f, attribution: "" })));
}
const minSeverity = readJson(CFG, {}).wordpress?.minSeverity || "High";
const notified = qualifyingFindings(findings, severityRank(minSeverity) < 0 ? "High" : minSeverity).map(x => x.f);

const repoCfg = Object.fromEntries((readJson(src.reposConfig, {}).repos || []).map(r => [r.repo, r]));
const byRepo = new Map();
for (const f of notified) {
  if (!byRepo.has(f.repo)) byRepo.set(f.repo, []);
  byRepo.get(f.repo).push(f);
}

// --- Helpers -------------------------------------------------------------------
function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, COMPOSER_NO_INTERACTION: "1" } });
  return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}`.trim(), code: r.status };
}
const git = (cwd, ...a) => run("git", a, cwd);
const gitOut = (cwd, ...a) => { const r = git(cwd, ...a); return r.ok ? r.out : null; };
const tail = (s, n = 15) => s.split("\n").slice(-n).join("\n");
const branchExists = (cwd, ref) => git(cwd, "rev-parse", "--verify", "--quiet", ref).ok;
// [ahead, behind] of a relative to b
const aheadBehind = (cwd, a, b) => (gitOut(cwd, "rev-list", "--left-right", "--count", `${a}...${b}`) || "0 0").split(/\s+/).map(Number);

let checkouts = null; // origin "owner/name" (lowercase) → folder
function findCheckout(repo) {
  const local = repoCfg[repo]?.localPath;
  if (local) return local.replace(/^~(?=\/|$)/, homedir());
  if (!checkouts) {
    checkouts = new Map();
    for (const d of readdirSync(SITES_DIR, { withFileTypes: true })) {
      if (!d.isDirectory() || !existsSync(join(SITES_DIR, d.name, ".git"))) continue;
      const url = gitOut(join(SITES_DIR, d.name), "remote", "get-url", "origin");
      const m = url?.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
      if (m && !checkouts.has(m[1].toLowerCase())) checkouts.set(m[1].toLowerCase(), join(SITES_DIR, d.name));
    }
  }
  return checkouts.get(repo.toLowerCase()) || null;
}

const lockedPackage = (lock, pkg) => [...(lock.packages || []), ...(lock["packages-dev"] || [])].find(x => x.name === pkg);
function lockedVersion(lock, pkg) {
  const p = lockedPackage(lock, pkg);
  return p ? String(p.version).replace(/^v/, "") : null;
}
function inlinePackage(json, pkg) {
  return Object.values(json.repositories || {}).some(r => r?.type === "package" && [].concat(r.package || []).some(p => p?.name === pkg));
}
const displayName = f => f.component === "wordpress-core" ? "WordPress core" : (f.name || f.component);

// --- Plan one repo ----------------------------------------------------------------
function planRepo(repo, fs) {
  const p = { repo, dir: null, composerDir: repoCfg[repo]?.composerDir || "", branch: BRANCH, packages: [], manual: [], done: [], skip: null };
  p.dir = findCheckout(repo);
  if (!p.dir || !existsSync(join(p.dir, ".git"))) return { ...p, skip: `no local checkout found (set "localPath" for ${repo} in ${src.reposConfig})` };
  if (gitOut(p.dir, "status", "--porcelain")) return { ...p, skip: "uncommitted changes" };
  const fetch = git(p.dir, "fetch", "--quiet", "origin");
  if (!fetch.ok) return { ...p, skip: `git fetch failed: ${tail(fetch.out, 3)}` };

  p.current = gitOut(p.dir, "rev-parse", "--abbrev-ref", "HEAD");
  if (p.current === "HEAD") return { ...p, skip: "detached HEAD" };
  p.base = (gitOut(p.dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD") || "").replace(/^origin\//, "")
    || ["main", "master"].find(b => branchExists(p.dir, `origin/${b}`));
  if (!p.base) return { ...p, skip: "can't tell the default branch (set it with `git remote set-head origin -a`)" };
  p.branchExists = branchExists(p.dir, `refs/heads/${BRANCH}`);

  // Where an update may already be: live, then pre-release, then any
  // wp-upgrades branch (newest commit first). The first match is reported.
  p.preRelease = (repoCfg[repo]?.preReleaseBranches || ["staging"]).filter(b => b !== p.base && branchExists(p.dir, `origin/${b}`));
  const upgradeRefs = (gitOut(p.dir, "for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads/wp-upgrades/", "refs/remotes/origin/wp-upgrades/") || "")
    .split("\n").filter(Boolean);
  const doneRefs = [
    { ref: `origin/${p.base}`, status: "live" },
    ...p.preRelease.map(b => ({ ref: `origin/${b}`, status: "staging" })),
    ...upgradeRefs.map(ref => ({ ref, status: "pending" })),
  ];

  const cdir = join(p.dir, p.composerDir);
  const jsonPath = join(cdir, "composer.json"), lockPath = join(cdir, "composer.lock");
  if (!existsSync(jsonPath) || !existsSync(lockPath)) return { ...p, skip: `no composer.json/composer.lock in ${cdir}` };
  // Read composer files from the branch we'll work on, not whatever is checked out.
  const ref = p.branchExists ? BRANCH : `origin/${p.base}`;
  const rel = f => (p.composerDir ? `${p.composerDir}/${f}` : f);
  let json, lock;
  try {
    json = JSON.parse(gitOut(p.dir, "show", `${ref}:${rel("composer.json")}`));
    lock = JSON.parse(gitOut(p.dir, "show", `${ref}:${rel("composer.lock")}`));
  } catch { return { ...p, skip: `can't read composer.json/lock on ${ref}` }; }
  const locks = new Map([[ref, lock]]);
  const lockAt = r => {
    if (!locks.has(r)) { try { locks.set(r, JSON.parse(gitOut(p.dir, "show", `${r}:${rel("composer.lock")}`))); } catch { locks.set(r, null); } }
    return locks.get(r);
  };
  const doneAt = (pkg, target) => {
    for (const d of doneRefs) {
      const l = lockAt(d.ref), v = l && lockedVersion(l, pkg);
      if (v && compareVersions(v, target) >= 0) return { ...d, now: v };
    }
    return null;
  };

  for (const f of fs) {
    const target = f.fixedIn?.[0];
    const item = { name: displayName(f), pkg: f.composer, installed: f.installed, target, severity: f.severity, title: f.title };
    if (!target) { p.manual.push({ ...item, why: "no patched version yet" }); continue; }
    if (f.via) { p.manual.push({ ...item, why: `${f.via}: update ${f.composer} to a release that bundles ${f.component} ${target}` }); continue; }
    if (!f.composer) { p.manual.push({ ...item, why: "no composer package known" }); continue; }
    const done = doneAt(f.composer, target);
    if (done) { p.done.push({ ...item, ...done }); continue; }
    const dist = lockedPackage(lock, f.composer)?.dist;
    if (dist?.type === "path") { p.manual.push({ ...item, why: `vendored in the repo (${dist.url}): replace the plugin files there` }); continue; }
    if (inlinePackage(json, f.composer)) { p.manual.push({ ...item, why: "inline \"package\" repository: edit its version/URL in composer.json" }); continue; }
    const constraint = json.require?.[f.composer] ?? json["require-dev"]?.[f.composer] ?? null;
    item.constraint = constraint;
    item.pin = !!constraint && /^v?\d+(\.\d+)*$/.test(constraint.trim());
    p.packages.push(item);
  }

  p.commands = [
    ...p.packages.filter(x => x.pin).map(x => ["require", `${x.pkg}:${x.target}`, "--no-update"]),
    ...(p.packages.length ? [["update", ...p.packages.map(x => x.pkg), "-W"]] : []),
  ];
  return p;
}

// --- Apply one repo -----------------------------------------------------------
function applyRepo(p) {
  const r = { repo: p.repo, dir: p.dir, branch: BRANCH, ok: false };
  const cdir = join(p.dir, p.composerDir);
  const rel = f => (p.composerDir ? `${p.composerDir}/${f}` : f);
  const back = () => { if (gitOut(p.dir, "rev-parse", "--abbrev-ref", "HEAD") !== p.current) git(p.dir, "checkout", "--quiet", p.current); };
  const failWith = (error, out = "") => {
    git(p.dir, "checkout", "--quiet", "--", rel("composer.json"), rel("composer.lock"));
    back();
    // A branch this run created with nothing on it is removed again.
    if (createdBranch && aheadBehind(p.dir, BRANCH, `origin/${p.base}`)[0] === 0) git(p.dir, "branch", "-D", BRANCH);
    return { ...r, error, output: out ? tail(out) : undefined };
  };

  let createdBranch = false;
  const co = p.branchExists
    ? git(p.dir, "checkout", "--quiet", BRANCH)
    : (createdBranch = true, git(p.dir, "checkout", "--quiet", "--no-track", "-b", BRANCH, `origin/${p.base}`));
  if (!co.ok) { createdBranch = false; back(); return { ...r, error: `couldn't check out ${BRANCH}`, output: tail(co.out) }; }

  for (const c of p.commands) {
    const res = run("composer", [...c, "--no-interaction"], cdir);
    if (!res.ok) return failWith(`composer ${c.join(" ")} failed`, res.out);
  }
  const lock = readJson(join(cdir, "composer.lock"), {});
  const results = p.packages.map(x => ({ ...x, now: lockedVersion(lock, x.pkg) }));
  const short = results.filter(x => !x.now || compareVersions(x.now, x.target) < 0);
  if (short.length) return failWith(`composer didn't reach the target: ${short.map(x => `${x.pkg} is ${x.now || "missing"}, needs ${x.target}${x.constraint ? ` (constraint "${x.constraint}")` : ""}`).join("; ")}`);

  git(p.dir, "add", "--", rel("composer.json"), rel("composer.lock"));
  if (git(p.dir, "diff", "--cached", "--quiet").ok) return failWith("composer made no changes");
  const list = results.map(x => `${x.name} to ${x.now}`);
  const subject = `chore(deps): upgrade ${list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : list[0]}`;
  const commit = git(p.dir, "commit", "--quiet", "-m", subject);
  if (!commit.ok) {
    git(p.dir, "reset", "--quiet");
    return failWith("git commit failed", commit.out);
  }
  r.ok = true;
  r.commit = gitOut(p.dir, "rev-parse", "--short", "HEAD");
  r.subject = subject;
  r.updated = results;

  back();
  return r;
}

// --- Main ------------------------------------------------------------------------
const matches = (repo, dir) => !repoFilter.length || repoFilter.some(q =>
  q.toLowerCase() === repo.toLowerCase() || q.toLowerCase() === repo.split("/")[1].toLowerCase() || (dir && q === dir.split("/").pop()));

const plans = [];
for (const [repo, fs] of [...byRepo].sort(([a], [b]) => a.localeCompare(b))) {
  if (!matches(repo, findCheckout(repo))) continue;
  plans.push(planRepo(repo, fs));
}
if (repoFilter.length && !plans.length) die(`No notified updates for ${repoFilter.join(", ")}. Repos with notified updates: ${[...byRepo.keys()].join(", ") || "none"}.`);

const fmtPkg = x => `${x.name} (${x.pkg}) ${x.installed} → ${x.target}`;
const fmtDone = (p, x) => x.status === "live" ? `✓ ${x.name} already ${x.now} on ${x.ref}`
  : x.status === "staging" ? `✓ ${x.name} already ${x.now} on ${x.ref} (not released yet)`
  : `⏳ ${x.name} already ${x.now} on ${x.ref} (not merged into ${p.preRelease.length ? p.preRelease.map(b => `origin/${b}`).join("/") : `origin/${p.base}`} yet)`;
if (!apply) {
  if (asJson) { console.log(JSON.stringify({ branch: BRANCH, minSeverity, stale, plans }, null, 2)); process.exit(0); }
  console.log(`Update plan: ${minSeverity}+ notified findings · branch ${BRANCH} · nothing is pushed${stale.length ? `\n⚠️  ${stale.join("; ")}` : ""}\n`);
  for (const p of plans) {
    console.log(`■ ${p.repo}${p.dir ? `  (${p.dir}${p.composerDir ? `/${p.composerDir}` : ""})` : ""}`);
    if (p.skip) { console.log(`  SKIP: ${p.skip}\n`); continue; }
    for (const x of p.packages) console.log(`  • ${fmtPkg(x)}  [${x.severity}]`);
    for (const x of p.done) console.log(`  ${fmtDone(p, x)}`);
    for (const x of p.manual) console.log(`  ✋ manual: ${fmtPkg(x)}: ${x.why}`);
    if (p.packages.length) {
      console.log(`  branch: ${BRANCH} (${p.branchExists ? "exists, will add a commit" : `new, from origin/${p.base}`})`);
      for (const c of p.commands) console.log(`  $ composer ${c.join(" ")}`);
    } else console.log("  nothing to run");
    console.log("");
  }
  process.exit(0);
}

const results = [];
for (const p of plans) {
  if (p.skip) { results.push({ repo: p.repo, skip: p.skip }); continue; }
  const pending = p.done.filter(x => x.status === "pending").map(x => fmtDone(p, x));
  if (!p.packages.length) { results.push({ repo: p.repo, skip: "nothing to run", manual: p.manual, pending }); continue; }
  console.error(`… ${p.repo}`);
  results.push({ ...applyRepo(p), manual: p.manual, pending });
}

const md = ["## Updates", "", `Branch \`${BRANCH}\` in each local checkout. Nothing was merged or pushed: review, then merge and push it yourself.`, ""];
const failed = results.filter(r => r.error);
for (const r of results) {
  if (r.skip) md.push(`- **${r.repo}**: skipped (${r.skip})`);
  else if (r.error) md.push(`- **${r.repo}**: ❌ ${r.error}${r.output ? `\n\n  \`\`\`\n${r.output.split("\n").map(l => `  ${l}`).join("\n")}\n  \`\`\`` : ""}`);
  else md.push(`- **${r.repo}**: committed \`${r.commit}\` "${r.subject}"`);
  for (const x of r.pending || []) md.push(`  - ${x}`);
  for (const x of r.manual || []) md.push(`  - ✋ manual: ${fmtPkg(x)}: ${x.why}`);
}
const summary = md.join("\n");
console.log(summary);

if (reportPath) {
  if (!existsSync(reportPath)) console.error(`⚠️  Report ${reportPath} not found, summary not added.`);
  else {
    let rpt = readFileSync(reportPath, "utf8").replace(/\n?<!-- update:section -->[\s\S]*?<!-- \/update:section -->\n?/g, "\n");
    writeFileSync(reportPath, `${rpt.trimEnd()}\n\n<!-- update:section -->\n${summary.trimEnd()}\n<!-- /update:section -->\n`);
    console.log(`\nUpdated ${reportPath}`);
  }
}
process.exit(failed.length ? 2 : 0);
