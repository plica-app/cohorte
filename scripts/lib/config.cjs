'use strict';
// What the scripts read from the project and the machine — through the parser the CLI and the engine already use.
//
//   yaml()                       lib/yaml.js itself ({ parse, parseProfileBlock, profileJsonText }) — never a second parser
//   readYamlFile(p)              a YAML file parsed (the machine's cohorte.config.yaml) · undefined absent · null when
//                                it is not a YAML mapping (invalid, a list, a scalar)
//   configPath(env)              where cohorte.config.yaml is (COHORTE_CONFIG, CLAUDE_CONFIG_DIR, ~/.claude)
//   readProfile(dirs, opts)      the pipeline profile: .claude/profile.json of the first folder that has one, else the
//                                `yaml pipeline-profile` block of its PIPELINE.md · null
//   profileBlock(file)           that block of one PIPELINE.md, parsed · profileBlockText(md) its text, the fence found
//                                the tolerant way (spaces around `yaml`)
//   pick(obj, 'a.b.c', dflt)     a nested value by path · usable(v) a filled-in string (not empty, not a <placeholder>)
//   frontMatter(text)            the `key: value` lines between the first two `---` of a spec
//
// The .sh files read these with awk, each its own way: kanban-move.sh skipped a board key holding a space or
// quotes, which the engine (lib/yaml.js) resolves. One reader removes that class of difference.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readText, readJson } = require('./files.cjs');

let yamlLib;
/** lib/yaml.js: `<package>/lib/` in the repo and the published package, `<core>/lib/` once installed. */
function yaml() {
  if (yamlLib) return yamlLib;
  const tried = [];
  // scripts/lib/ → <package>/lib/yaml.js · <core>/pipeline/scripts/lib/ → <core>/lib/yaml.js
  for (const rel of [['..', '..', 'lib', 'yaml.js'], ['..', '..', '..', 'lib', 'yaml.js']]) {
    const p = path.join(__dirname, ...rel);
    tried.push(p);
    if (fs.existsSync(p)) { yamlLib = require(p); return yamlLib; }
  }
  throw new Error(`cohorte: lib/yaml.js not found (looked at ${tried.join(', ')}) — re-run \`cohorte install\``);
}

function readYamlFile(p) {
  const text = readText(p);
  if (text === null) return undefined;
  const parser = yaml(); // outside the try: a missing lib/yaml.js is a broken install, not "this file is not valid YAML"
  try { const v = parser.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

/** One config per human; COHORTE_CONFIG overrides it (tests, a second board set). */
function configPath(env = process.env) {
  return env.COHORTE_CONFIG || path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'cohorte.config.yaml');
}

/**
 * The profile of the project. `dirs`: folders to look in, in order (the main checkout, then the worktree).
 * opts.pipeline: the PIPELINE.md name or path to fall back on (default 'PIPELINE.md'); false ⇒ profile.json only.
 */
function readProfile(dirs, opts = {}) {
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
  for (const d of list) {
    const j = readJson(path.join(d, '.claude', 'profile.json'));
    if (j && typeof j === 'object' && !Array.isArray(j)) return j;
  }
  if (opts.pipeline === false) return null;
  for (const d of list) {
    const p = profileBlock(path.resolve(d, opts.pipeline || 'PIPELINE.md'));
    if (p) return p;
  }
  return null;
}
/**
 * The text inside the ```yaml pipeline-profile fence of a PIPELINE.md · null when there is none. The fence is found
 * the way the .sh files found it with awk: spaces around `yaml` are tolerated, which lib/yaml.js's exact match is not.
 */
function profileBlockText(md) {
  if (typeof md !== 'string') return null;
  const block = [];
  let inside = false;
  for (const line of md.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')) {
    if (!inside) { if (/^```[ \t]*yaml[ \t]+pipeline-profile/.test(line)) inside = true; continue; }
    if (line.startsWith('```')) break;
    block.push(line);
  }
  return inside ? block.join('\n') : null;
}
/** The `yaml pipeline-profile` block of one PIPELINE.md file, parsed · null. lib/yaml.js first (what the engine reads), then the tolerant fence. */
function profileBlock(file) {
  const md = readText(file);
  if (md === null) return null;
  const object = (p) => (p && typeof p === 'object' && !Array.isArray(p) ? p : null);
  const parser = yaml();
  try { const p = object(parser.parseProfileBlock(md)); if (p) return p; } catch { /* the tolerant way, below */ }
  const text = profileBlockText(md);
  if (text === null) return null;
  try { return object(parser.parse(text)); } catch { return null; }
}

function pick(obj, dotted, dflt) {
  const v = dotted.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
  return v === undefined || v === null ? dflt : v;
}
const usable = (v) => (typeof v === 'string' && v.trim() && !v.trim().startsWith('<') ? v.trim() : null);

/** A spec's front-matter as strings (quotes and a trailing # comment dropped) — {} when there is none. */
function frontMatter(text) {
  const fm = {};
  if (typeof text !== 'string') return fm;
  const lines = text.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  if (lines[0] !== '---') return fm;
  for (let i = 1; i < lines.length && lines[i] !== '---'; i++) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*?)\s*(#.*)?$/.exec(lines[i]);
    if (m) fm[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return fm;
}

module.exports = { yaml, readYamlFile, configPath, readProfile, profileBlock, profileBlockText, pick, usable, frontMatter };
