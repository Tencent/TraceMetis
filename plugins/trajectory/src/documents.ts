import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import {
  splitLines as lines,
  type Action,
  type ActionFacts,
  type DocumentSnapshot,
  type JsonValue,
  type TraceEvent,
} from '@tracemetis/core';
import { contentText, object, string, type JsonObject } from './json.js';
import { parseSubagentOutput } from './subagents.js';
import { t, type MessageLanguage } from './locales.gen.js';

const REDIRECT = /(?<![0-9&])>{1,2}\s*([^\s|&;<>()]+)|\btee\s+(?:-a\s+)?([^\s|&;<>()]+)/gu;
const HEREDOC = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\b/gu;
// Two expressions, not one alternation: a JS backreference to an unmatched group matches ''.
const HEREDOC_CAT =
  /cat\s*(?:>{1,2}\s*([^\s|&;<>()]+))?\s*<<-?\s*['"]?(\w+)['"]?(?:\s*>{1,2}\s*([^\s|&;<>()]+))?[^\n]*\n([\s\S]*?)\n[ \t]*\2\b/gu;
const HEREDOC_TEE =
  /tee\s+(?:-a\s+)?([^\s|&;<>()]+)\s*<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n[ \t]*\2\b/gu;
const READ_CMD = /(?:^|&&\s*|\|\|\s*|[;&|]\s*)(?:cat|head|tail|sed)\b([^\n;&|]*)/gu;
const LINE_NUMBER = /^[ \t]*\d+\t/gmu;
const FILELIKE = /^[\p{L}\p{N}_./~-]+\.[A-Za-z0-9]{1,8}$/u;
const NOISY = new Set([
  '.log',
  '.stdout',
  '.stderr',
  '.lock',
  '.png',
  '.jpg',
  '.pdf',
  '.dylib',
  '.so',
  '.o',
  '.a',
  '.pyc',
]);
const CODE = new Set([
  '.py',
  '.js',
  '.ts',
  '.tsx',
  '.go',
  '.rs',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.java',
]);
const LIMIT = 40_000;

const chars = (s: string) => Array.from(s).length;
const head = (s: string, n: number) => (s.length <= n ? s : Array.from(s).slice(0, n).join(''));
const words = (s: string) => s.split(/\s+/u).filter(Boolean).join(' ');
const unique = <T>(xs: Iterable<T>) => [...new Set(xs)];
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
function extname(path: string) {
  const body = basename(path).replace(/^\.+/u, '');
  const i = body.lastIndexOf('.');
  return i > 0 ? body.slice(i).toLowerCase() : '';
}
const strip = (s: string, set: string) => {
  let a = 0,
    b = s.length;
  while (a < b && set.includes(s[a]!)) a++;
  while (b > a && set.includes(s[b - 1]!)) b--;
  return s.slice(a, b);
};

/** One line of structure from a document, configuration, schema or code file. */
export function outlineOf(
  path: string,
  content: string,
  limit = 110,
  language: MessageLanguage = 'en',
): string {
  if (!content) return '';
  const ext = extname(path);
  if (NOISY.has(ext)) return '';
  const rows = lines(content)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!rows.length) return '';
  let parts: string[] = [];
  if (['.md', '.markdown', '.rst', '.txt', ''].includes(ext)) {
    const heads: string[] = [];
    for (const ln of rows.slice(0, 120)) {
      const m = /^(#{1,3})\s+(.+)$/u.exec(ln);
      if (m) {
        const h = strip(m[2]!.replace(/\s+/gu, ' '), ' #');
        if (h && !heads.includes(h)) heads.push(m[1]!.length === 1 ? h : '§' + h);
      } else if (
        !heads.length &&
        !parts.length &&
        chars(ln) <= 80 &&
        !['{', '[', '<', '|', '---'].some((x) => ln.startsWith(x))
      )
        parts.push(ln);
      if (heads.length >= 5) break;
    }
    if (heads.length)
      parts = [heads[0]!, ...(heads.length > 1 ? [heads.slice(1, 5).join(', ')] : [])];
  } else if (['.sql', '.prisma', '.proto', '.graphql', '.gql'].includes(ext)) {
    const defs = [
      ...content.matchAll(
        /\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|model|enum|message|service|type)\s+([A-Za-z_][\w.]*)/giu,
      ),
    ].map((m) => m[1]!);
    if (defs.length)
      parts = [t('documents.outlineOf.4', {}, language) + unique(defs).slice(0, 6).join(', ')];
  } else if (['.json', '.yaml', '.yml', '.toml'].includes(ext)) {
    if (ext === '.json') {
      try {
        const o = JSON.parse(content) as unknown;
        if (object(o) && Object.keys(o).length)
          parts = [
            t('documents.outlineOf.3', {}, language) + Object.keys(o).slice(0, 7).join(', '),
          ];
      } catch {
        // Not JSON; fall back to key lines.
      }
    }
    if (!parts.length) {
      const keys: string[] = [];
      for (const ln of rows.slice(0, 60)) {
        const m = /^([A-Za-z_][\w.-]{0,30})\s*[:=]/u.exec(ln) ?? /^\[([^\]]{1,32})\]$/u.exec(ln);
        if (m && !keys.includes(m[1]!)) keys.push(m[1]!);
        if (keys.length >= 6) break;
      }
      if (keys.length) parts = [t('documents.outlineOf.2', {}, language) + keys.join(', ')];
    }
  } else if (CODE.has(ext)) {
    const doc = /^\s*(?:"""|'''|\/\*\*?)([\s\S]*?)(?:"""|'''|\*\/)/u.exec(content);
    const firstLine = doc ? lines(doc[1]!.trim())[0] : undefined;
    if (firstLine !== undefined) {
      const first = strip(words(firstLine), ' *#');
      if (chars(first) >= 4 && chars(first) <= 80) parts.push(first);
    }
    const defs = [
      ...content.matchAll(
        /^[ \t]*(?:async\s+)?(?:def|class|function|interface|struct|fn)\s+([A-Za-z_]\w*)/gmu,
      ),
    ].map((m) => m[1]!);
    if (defs.length)
      parts.push(t('documents.outlineOf.1', {}, language) + unique(defs).slice(0, 5).join(', '));
  }
  if (!parts.length) return '';
  const sep = language === 'zh' ? ' ｜ ' : ' | ';
  const s = parts.join(sep).replace(/\s+/gu, ' ').trim();
  return chars(s) > limit ? head(s, limit - 1) + '…' : s;
}

/** Files a shell command writes through redirection or tee, outside heredoc bodies. */
export function bashWrites(cmd: string): string[] {
  const outside = cmd.replace(HEREDOC, (m) => m.split('\n', 1)[0]!);
  const out: string[] = [];
  for (const m of outside.matchAll(REDIRECT)) {
    const p = strip(m[1] ?? m[2] ?? '', `'"`);
    if (FILELIKE.test(p) && !p.startsWith('/dev/')) out.push(p);
  }
  return out;
}

/** Files read by cat, sed, head or tail. */
export function bashReads(cmd: string): string[] {
  const out: string[] = [];
  for (const m of cmd.replace(HEREDOC, '').matchAll(READ_CMD))
    for (const tok of m[1]!.matchAll(/"([^"]+)"|'([^']+)'|([^\s"'<>|;&]+)/gu)) {
      const t = (tok[1] ?? tok[2] ?? tok[3] ?? '').trim();
      // Sed scripts (s/a/b/g, /re/p) are not files; absolute and s-prefixed paths are.
      if (
        !t ||
        t.startsWith('-') ||
        /^\d+(?:,\d+)?[pPdD]?$/u.test(t) ||
        /^s([^\w\s]).*\1.*\1\w*$/u.test(t) ||
        /^\/.*\/\w?$/u.test(t)
      )
        continue;
      if (FILELIKE.test(t) && !t.startsWith('/dev/')) out.push(t);
    }
  return unique(out);
}

/** (path, content) of files written through a heredoc. */
export function heredocWrites(cmd: string): [string, string][] {
  const found: { index: number; end: number; path: string; body: string }[] = [];
  for (const m of cmd.matchAll(HEREDOC_CAT))
    found.push({
      index: m.index,
      end: m.index + m[0].length,
      path: m[1] ?? m[3] ?? '',
      body: m[4]!,
    });
  for (const m of cmd.matchAll(HEREDOC_TEE))
    found.push({ index: m.index, end: m.index + m[0].length, path: m[1]!, body: m[3]! });
  found.sort((a, b) => a.index - b.index);
  const out: [string, string][] = [];
  let end = 0;
  for (const f of found) {
    if (f.index < end) continue;
    end = f.end;
    const p = strip(f.path, `'"`);
    if (p && FILELIKE.test(p) && !p.startsWith('/dev/') && f.body.trim()) out.push([p, f.body]);
  }
  return out;
}

/** Drop the "  12\t" line numbers of Claude's Read output. */
function cleanRead(text: string) {
  const sample = lines(text).slice(0, 10);
  const numbered = sample.filter((l) => /^[ \t]*\d+\t/u.test(l)).length;
  return sample.length >= 2 && numbered >= Math.floor(sample.length / 2)
    ? text.replace(LINE_NUMBER, '')
    : text;
}

/** Contents of documents in action order, from the log only: never from disk, never from the future. */
class DocTracker {
  readonly latest = new Map<string, string>();
  readonly records: DocumentSnapshot[] = [];
  constructor(
    private readonly root?: string,
    private readonly language: MessageLanguage = 'en',
  ) {}

  path(p: string) {
    return p ? relativeTo(p, this.root) : '';
  }

  write(action: number, path: string, content: string, patch = false): string {
    const p = this.path(path);
    if (!p || !content || NOISY.has(extname(p))) return '';
    let text = content;
    if (patch && this.latest.has(p))
      text = this.latest.get(p)! + '\n\n# --- incremental update ---\n' + head(content, 8000);
    text = head(text, LIMIT);
    this.latest.set(p, text);
    const outline = outlineOf(p, patch ? content : text, 110, this.language);
    this.records.push({
      action,
      op: patch ? 'edit' : 'write',
      path: p,
      paths: [p],
      outline,
      content: text,
    });
    return outline ? t('documents.write.1', { p: basename(p), outline }, this.language) : '';
  }

  replace(action: number, path: string, before: string, after: string): string {
    const p = this.path(path);
    if (!p || !after) return '';
    const current = this.latest.get(p) ?? '';
    if (current && before && current.includes(before))
      return this.write(
        action,
        p,
        current.replace(before, () => after),
      );
    return this.write(action, p, after, true);
  }

  read(action: number, paths: readonly string[], output: string): string {
    const ps = paths.map((x) => this.path(x)).filter((p) => p && !NOISY.has(extname(p)));
    if (!ps.length || !output) return '';
    const cleaned = cleanRead(output).trim();
    if (chars(cleaned) < 20) return '';
    const text = head(cleaned, LIMIT);
    if (ps.length === 1) {
      const p = ps[0]!;
      const previous = this.latest.get(p);
      if (previous === undefined || chars(text) >= chars(previous) * 0.7) this.latest.set(p, text);
      const outline = outlineOf(p, text, 110, this.language);
      this.records.push({ action, op: 'read', path: p, paths: [p], outline, content: text });
      return outline ? t('documents.read.2', { p: basename(p), outline }, this.language) : '';
    }
    const outline = outlineOf(ps[0]!, text, 110, this.language);
    const name = ps.slice(0, 3).map(basename).join('+') + (ps.length > 3 ? '…' : '');
    this.records.push({
      action,
      op: 'read_multi',
      path: ps[0]!,
      paths: ps,
      outline,
      content: text,
    });
    return outline ? t('documents.read.1', { name, outline }, this.language) : '';
  }

  /** A sub-agent's report, kept as a document of its own; it is not shown as an outline. */
  report(action: number, who: string, content: string) {
    const p = `@subagent/${who}.md`;
    this.records.push({
      action,
      op: 'agent_report',
      path: p,
      paths: [p],
      outline: outlineOf(`${who}.md`, content, 110, this.language),
      content,
    });
  }
}

/** Code points of a sub-agent report that make it a document. */
const REPORT_MIN = 200;

export function relativeTo(path: string, root?: string) {
  const p = path === '~' || path.startsWith('~/') ? homedir() + path.slice(1) : path;
  if (!root) return p;
  if (/^(?:[a-z]:[\\/]|\\\\)/iu.test(root)) {
    if (!win32.isAbsolute(p)) return win32.normalize(p).replaceAll('\\', '/');
    const rel = win32.relative(root, p);
    if (win32.isAbsolute(rel) || rel === '..' || rel.startsWith('..\\')) return p;
    return rel.replaceAll('\\', '/') || '.';
  }
  return p.startsWith(root) ? posix.relative(root, p) || '.' : p;
}

// ---------- Codex ----------

const NESTED_CMD = /\bcmd\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/gu;
const PATCH_LITERAL = /apply_patch\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/gu;
const PATCH_FILE = /\*\*\* (Add|Update|Delete) File: ([^\n\\"'`]+)/gu;
const PY_PATH_VAR =
  /^\s*([A-Za-z_]\w*)\s*=\s*(?:pathlib\.)?Path\(\s*['"]([^'"]+)['"]\s*\)(?:\.resolve\(\))?/gmu;
const PY_PATH_JOIN =
  /^\s*([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*\/\s*['"]([^'"]+)['"](?:\.resolve\(\))?/gmu;
const PY_WRITE_TEXT =
  /\(\s*([A-Za-z_]\w*)\s*\/\s*['"]([^'"]+)['"]\s*\)\.write_text\(\s*f?('''[\s\S]*?'''|"""[\s\S]*?"""|'[^'\n]{20,}'|"[^"\n]{20,}")\s*\)|(?:pathlib\.)?Path\(\s*['"]([^'"]+)['"]\s*\)\.write_text\(\s*f?('''[\s\S]*?'''|"""[\s\S]*?"""|'[^'\n]{20,}'|"[^"\n]{20,}")\s*\)/gu;

/** Decode a JavaScript string literal from an exec cell. */
function unquote(literal: string): string {
  if (literal.startsWith('"'))
    try {
      return JSON.parse(literal) as string;
    } catch {
      // Not strict JSON; decode the escapes below.
    }
  return literal
    .slice(1, -1)
    .replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/gu, (_, e: string) => {
      if (e[0] === 'u' && e.length > 1)
        return String.fromCodePoint(parseInt(e.replace(/[u{}]/gu, ''), 16));
      if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
      return { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' }[e] ?? e;
    });
}

function patchFiles(patch: string, root?: string) {
  const out = [];
  const parts = patch.split(/^\*\*\* (Add|Update|Delete) File: ([^\n]+)\n/mu);
  for (let i = 1; i + 2 < parts.length; i += 3) {
    const op = parts[i]!,
      p = relativeTo(parts[i + 1]!.trim(), root),
      body = parts[i + 2]!;
    const move = op === 'Update' ? /^\*\*\* Move to: ([^\n]+)\n/u.exec(body) : null;
    const path = move ? relativeTo(move[1]!.trim(), root) : p;
    const kept: string[] = [];
    for (const ln of body.slice(move?.[0].length ?? 0).split('\n')) {
      if (ln.startsWith('*** ')) break;
      if (op === 'Add') kept.push(ln.startsWith('+') ? ln.slice(1) : ln);
      else if ((ln.startsWith('+') && !ln.startsWith('+++')) || ln.startsWith(' '))
        kept.push(ln.slice(1));
    }
    const text = kept.join('\n').trim();
    out.push({ op, source: p, path, text });
  }
  return out;
}

function execPatches(
  code: string,
  root: string | undefined,
  writes: string[],
  patch: (text: string) => void,
) {
  const fallback = (text: string) => {
    for (const m of text.matchAll(PATCH_FILE))
      if (m[1] !== 'Delete') writes.push(relativeTo(m[2]!.trim(), root));
  };
  let start = 0;
  for (const m of code.matchAll(PATCH_LITERAL)) {
    fallback(code.slice(start, m.index));
    patch(unquote(m[1]!));
    start = m.index + m[0].length;
  }
  fallback(code.slice(start));
}

function patchWrites(code: string, root?: string) {
  const writes: string[] = [];
  execPatches(code, root, writes, (patch) => {
    for (const file of patchFiles(patch, root)) if (file.op !== 'Delete') writes.push(file.path);
  });
  return writes;
}

/** (path, content) of explicit Path(...).write_text('''...''') calls in inline Python. */
function pythonWrites(cmd: string, root?: string): [string, string][] {
  if (!cmd.includes('write_text')) return [];
  const env = new Map<string, string>();
  for (const m of cmd.matchAll(PY_PATH_VAR)) env.set(m[1]!, m[2]!.replace(/\/+$/u, ''));
  for (let pass = 0; pass < 3; pass++)
    for (const m of cmd.matchAll(PY_PATH_JOIN))
      if (env.has(m[2]!)) env.set(m[1]!, `${env.get(m[2]!)}/${strip(m[3]!, '/')}`);
  const out: [string, string][] = [];
  for (const m of cmd.matchAll(PY_WRITE_TEXT)) {
    let path: string, literal: string;
    if (m[1]) {
      const base = env.get(m[1]);
      if (!base) continue;
      [path, literal] = [`${base}/${m[2]!.replace(/^\/+/u, '')}`, m[3]!];
    } else [path, literal] = [m[4]!, m[5]!];
    const q = literal.startsWith("'''") || literal.startsWith('"""') ? 3 : 1;
    const body = literal.slice(q, -q).replaceAll('\\n', '\n').replaceAll('\\t', '\t').trim();
    if (path && body) out.push([relativeTo(path, root), body]);
  }
  return out;
}

/** Each command's output in an exec cell result: (index, text). */
function execOutputs(raw: JsonValue | undefined): [number | undefined, string][] {
  const blocks = Array.isArray(raw) ? raw : [{ text: typeof raw === 'string' ? raw : '' }];
  const outs: [number | undefined, string][] = [];
  for (const b of blocks) {
    const t = object(b) && typeof b.text === 'string' ? b.text : typeof b === 'string' ? b : '';
    if (!t || t.startsWith('Script completed')) continue;
    let text = t;
    if (text.startsWith('Warning:')) {
      const i = text.indexOf('\n\n');
      if (i >= 0) text = text.slice(i + 2);
    }
    let parsed = false;
    const candidates =
      text.trimStart().startsWith('{') && !text.includes('\n{') ? [text] : text.split('\n');
    for (const line of candidates) {
      const s = line.trim();
      if (!s.startsWith('{')) continue;
      let value: unknown;
      try {
        value = JSON.parse(s);
      } catch {
        continue;
      }
      if (!object(value)) continue;
      let v: JsonObject = value;
      if (object(v.result)) v = v.result;
      if (object(v.value)) v = v.value;
      if (typeof v.output === 'string') {
        outs.push([typeof v.i === 'number' ? v.i : undefined, v.output]);
        parsed = true;
      }
    }
    if (!parsed && text.trim()) outs.push([undefined, text]);
  }
  return outs;
}

const NESTED_TOOL = /tools\.(\w+)\(/gu;
const QUIET_TOOLS = new Set([
  'clock__curr_time',
  'mcp__codex_app__get_usage_limits',
  'write_stdin',
]);
const firstLine = (cmd: string) => words(cmd.split('\n', 1)[0]!);

/** The tool an exec cell stands for, named after the nested tools it calls, and its label. */
export function execCall(
  code: string,
  root?: string,
  language: MessageLanguage = 'en',
): { tool: string; label: string } {
  const names = [...code.matchAll(NESTED_TOOL)].map((m) => m[1]!);
  const cmds = [...code.matchAll(NESTED_CMD)].map((m) => unquote(m[1]!));
  const writes = unique([
    ...patchWrites(code, root),
    ...cmds.flatMap((c) => [
      ...bashWrites(c).map((p) => relativeTo(p, root)),
      ...pythonWrites(c, root).map(([p]) => p),
    ]),
  ]);
  const real = names.filter((n) => !QUIET_TOOLS.has(n));
  if (!real.length && names.includes('mcp__codex_app__get_usage_limits'))
    return { tool: 'Quota', label: t('documents.label.3', {}, language) };
  if (!real.length) return { tool: 'Clock', label: t('documents.label.2', {}, language) };
  if (real.every((n) => n === 'apply_patch'))
    return { tool: 'Edit', label: writes.join(' / ') || t('documents.label.1', {}, language) };
  if (real.every((n) => n === 'exec_command') && cmds.length)
    return { tool: 'Bash', label: head(cmds.map(firstLine).join(' / '), 300) };
  const other = unique(real).filter((n) => n !== 'exec_command');
  const label = [...other, ...(cmds.length ? [firstLine(cmds[0]!)] : [])].join(' / ');
  return { tool: 'Exec', label: head(label, 300) };
}

/** A script from `bash -lc '...'` or an argv list. */
function shellScript(command: JsonValue | undefined): string {
  if (Array.isArray(command)) {
    const argv = command.filter((x): x is string => typeof x === 'string');
    const i = argv.findIndex((x) => x === '-c' || x === '-lc');
    return i >= 0 && i + 1 < argv.length ? argv[i + 1]! : argv.join(' ');
  }
  if (typeof command !== 'string') return '';
  const m = /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/u.exec(command.trim());
  return m ? m[2]! : command;
}

/** Codex prefixes command output with status lines up to "Output:". */
const commandOutput = (text: string) => {
  const m = /^(?:[^\n]*\n){0,8}?Output:\n/u.exec(text);
  return m ? text.slice(m[0].length) : text;
};

/** Antigravity reports the exit code above a command's output. */
const antigravityCommandOutput = (text: string) =>
  text.replace(/^Command exited with code -?\d+\.\r?\n(?:\r?\nCommand output:\r?\n)?/u, '');

/** Antigravity shows the lines it read as `12: text`, below the range they come from. */
function antigravityRead(text: string) {
  const body = text.replace(/^Showing lines \d+-\d+ of \d+\r?\n/u, '');
  const sample = lines(body).slice(0, 10);
  const numbered = sample.filter((l) => /^\d+: /u.test(l)).length;
  return sample.length && numbered >= Math.ceil(sample.length / 2)
    ? body.replace(/^\d+: /gmu, '')
    : body;
}

/** Pi ends a partial read with a note in brackets on where to continue. */
const piRead = (text: string) =>
  text.replace(/\n\n\[(?:Showing lines \d+-\d+ of \d+|\d+ more lines in file)[^\]\n]*\]\s*$/u, '');

// ---------- facts ----------

interface Call {
  readonly name: string;
  readonly input: JsonValue;
  output?: JsonValue;
  outputText?: string;
  failed: boolean;
}

/**
 * Files written and read by each action, outlines of the documents it wrote or read, and
 * document snapshots, rebuilt from Claude Code, Codex, Cursor, WorkBuddy, Antigravity and Pi
 * tool calls. Cursor logs no tool output, so its reads list files without their contents.
 * `root` makes paths under the agent's working directory relative.
 */
/** Characters of a non-Codex tool output kept before a document is rebuilt from it. */
const OUTPUT_LIMIT = 50_000;

export function documentFacts(
  events: readonly TraceEvent[],
  actions: readonly Action[],
  root?: string,
  language: MessageLanguage = 'en',
): { facts: ActionFacts[]; documents: DocumentSnapshot[] } {
  const byId = new Map(events.map((e) => [e.id, e]));
  const tracker = new DocTracker(root, language);
  const rel = (p: string) => relativeTo(p, root);
  const facts = actions.map((action, index): ActionFacts => {
    const n = index + 1;
    const calls: Call[] = [];
    const pending = new Map<string, Call>();
    for (const id of action.eventIds) {
      const e = byId.get(id);
      const payload = e && object(e.payload) ? e.payload : {};
      if (e?.kind === 'tool-call') {
        const call: Call = {
          name: string(payload.name) ?? '',
          input: payload.input ?? null,
          failed: false,
        };
        calls.push(call);
        if (e.toolCallId) pending.set(e.toolCallId, call);
      } else if (e?.kind === 'tool-result' && e.toolCallId && pending.has(e.toolCallId)) {
        const call = pending.get(e.toolCallId)!;
        call.failed = payload.isError === true;
        call.output = payload.output ?? null;
        call.outputText =
          e.text ??
          contentText(payload.output) ??
          (typeof payload.output === 'string' ? payload.output : '');
      }
    }
    const writes: string[] = [],
      reads: string[] = [],
      outlines: string[] = [];
    const note = (outline: string) => {
      if (outline && !outlines.includes(outline)) outlines.push(outline);
    };
    for (const call of calls) {
      const input: JsonObject = object(call.input) ? call.input : {};
      const out = call.failed ? '' : (call.outputText ?? '');
      const cut = out.length > OUTPUT_LIMIT ? Array.from(out).slice(0, OUTPUT_LIMIT).join('') : out;
      const shell = (script: string, codex: boolean, output = codex ? commandOutput(out) : cut) => {
        const r = bashReads(script).map(rel);
        writes.push(...bashWrites(script).map(rel));
        reads.push(...r);
        const python = codex ? pythonWrites(script, root) : [];
        writes.push(...python.map(([p]) => p));
        if (call.failed) return;
        for (const [p, body] of python) note(tracker.write(n, p, body));
        for (const [p, body] of heredocWrites(script)) note(tracker.write(n, p, body));
        if (r.length && output) note(tracker.read(n, r, output));
      };
      const patch = (text: string) => {
        for (const { op, source, path, text: body } of patchFiles(text, root)) {
          if (op !== 'Delete') writes.push(path);
          if (call.failed) continue;
          if (op === 'Delete') {
            tracker.latest.delete(source);
            continue;
          }
          if (source !== path) {
            const previous = tracker.latest.get(source);
            tracker.latest.delete(source);
            if (previous === undefined) tracker.latest.delete(path);
            else tracker.latest.set(path, previous);
          }
          if (body) note(tracker.write(n, path, body, op === 'Update'));
        }
      };
      // Cursor names the file `path`; Claude Code `file_path`.
      const path = string(input.file_path) ?? string(input.notebook_path) ?? string(input.path);
      switch (call.name) {
        case 'Bash':
        case 'Shell':
        case 'mcp__terminal__run_in_terminal':
          shell(string(input.command) ?? '', false);
          break;
        case 'StrReplace':
          if (!path) break;
          writes.push(rel(path));
          if (!call.failed && typeof input.new_string === 'string')
            note(tracker.replace(n, path, string(input.old_string) ?? '', input.new_string));
          break;
        case 'Delete':
          if (path) writes.push(rel(path));
          break;
        case 'Read':
          if (path) {
            reads.push(rel(path));
            if (out) note(tracker.read(n, [path], cut));
          }
          break;
        case 'Write':
        case 'Edit':
        case 'MultiEdit':
        case 'NotebookEdit':
          if (!path) break;
          writes.push(rel(path));
          if (call.failed) break;
          if (call.name === 'Write' && typeof (input.content ?? input.contents) === 'string')
            note(tracker.write(n, path, (input.content ?? input.contents) as string));
          else if (call.name === 'Edit' && typeof input.new_string === 'string')
            note(tracker.replace(n, path, string(input.old_string) ?? '', input.new_string));
          else if (call.name === 'MultiEdit' && Array.isArray(input.edits)) {
            let outline = '';
            for (const edit of input.edits)
              if (object(edit) && string(edit.new_string))
                outline =
                  tracker.replace(
                    n,
                    path,
                    string(edit.old_string) ?? '',
                    edit.new_string as string,
                  ) || outline;
            note(outline);
          }
          break;
        case 'exec_command':
          shell(
            typeof input.cmd === 'string' ? input.cmd : shellScript(input.cmd ?? input.command),
            true,
          );
          break;
        case 'shell':
        case 'local_shell_call':
          shell(shellScript(input.command), true);
          break;
        case 'command_execution':
          shell(shellScript(call.input), true);
          break;
        // Antigravity names its file inputs `Path`.
        case 'run_command':
          shell(string(input.CommandLine) ?? '', false, antigravityCommandOutput(cut));
          break;
        case 'read_file': {
          const file = string(input.Path);
          if (!file) break;
          reads.push(rel(file));
          if (out) note(tracker.read(n, [file], antigravityRead(cut)));
          break;
        }
        case 'write_file': {
          const file = string(input.Path);
          if (!file) break;
          writes.push(rel(file));
          if (!call.failed && typeof input.Content === 'string')
            note(tracker.write(n, file, input.Content));
          break;
        }
        case 'edit_file': {
          const file = string(input.Path);
          if (!file) break;
          writes.push(rel(file));
          if (!call.failed && typeof input.Replacement === 'string')
            note(tracker.replace(n, file, string(input.Target) ?? '', input.Replacement));
          break;
        }
        // Pi's tools are lowercase and name the file `path`.
        case 'bash':
          shell(string(input.command) ?? '', false);
          break;
        case 'read':
          if (path) {
            reads.push(rel(path));
            if (out) note(tracker.read(n, [path], piRead(cut)));
          }
          break;
        case 'write':
          if (!path) break;
          writes.push(rel(path));
          if (!call.failed && typeof input.content === 'string')
            note(tracker.write(n, path, input.content));
          break;
        case 'edit': {
          if (!path) break;
          writes.push(rel(path));
          if (call.failed) break;
          const edits = Array.isArray(input.edits) ? input.edits : [input];
          let outline = '';
          for (const edit of edits)
            if (object(edit) && typeof edit.newText === 'string')
              outline =
                tracker.replace(n, path, string(edit.oldText) ?? '', edit.newText) || outline;
          note(outline);
          break;
        }
        case 'apply_patch':
          patch(
            typeof call.input === 'string'
              ? call.input
              : (string(input.input) ?? string(input.patch) ?? ''),
          );
          break;
        case 'Agent':
        case 'Task': {
          if (call.failed || typeof call.output !== 'string') break;
          const parsed = parseSubagentOutput(call.output);
          if (parsed.report && chars(parsed.report) >= REPORT_MIN) {
            const who =
              parsed.nativeAgentId ??
              string(input.subagent_type) ??
              string(input.name) ??
              `subagent-${n}`;
            tracker.report(n, who, parsed.report);
          }
          break;
        }
        case 'AgentReport': {
          const who = string(input.who) || 'subagent';
          const text = string(input.text) ?? '';
          if (chars(text) >= REPORT_MIN) tracker.report(n, who, text);
          break;
        }
        case 'file_change':
          for (const c of Array.isArray(input.changes) ? input.changes : [])
            if (object(c) && string(c.path) && c.kind !== 'delete')
              writes.push(rel(c.path as string));
          break;
        case 'exec': {
          const code = typeof call.input === 'string' ? call.input : '';
          const cmds = [...code.matchAll(NESTED_CMD)].map((m) => unquote(m[1]!));
          execPatches(code, root, writes, patch);
          for (const c of cmds) {
            writes.push(...bashWrites(c).map(rel), ...pythonWrites(c, root).map(([p]) => p));
            reads.push(...bashReads(c).map(rel));
          }
          if (call.failed) break;
          for (const c of cmds) {
            for (const [p, body] of pythonWrites(c, root)) note(tracker.write(n, p, body));
            for (const [p, body] of heredocWrites(c)) note(tracker.write(n, p, body));
          }
          if (!cmds.length || call.output === undefined) break;
          const outs = execOutputs(call.output);
          if (cmds.length === 1 && outs.length) {
            const r = bashReads(cmds[0]!);
            if (r.length)
              note(
                tracker.read(
                  n,
                  r,
                  outs
                    .map(([, t]) => t)
                    .filter(Boolean)
                    .join('\n'),
                ),
              );
          } else {
            const byIndex = new Map(
              outs.filter(([i]) => typeof i === 'number') as [number, string][],
            );
            cmds.forEach((c, i) => {
              const r = bashReads(c);
              const text = byIndex.size ? byIndex.get(i) : outs[i]?.[1];
              if (r.length && text) note(tracker.read(n, r, text));
            });
          }
          break;
        }
      }
    }
    return { writes: unique(writes), reads: unique(reads), outlines: outlines.slice(0, 2) };
  });
  return { facts, documents: tracker.records };
}
