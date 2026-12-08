// What `vite build` wrote to .vercel/output, which is all Vercel deploys of the site. It refuses a
// node_modules/{next,payload,@payloadcms} anywhere in it, and an import, export, import() or require call left in the
// output that names one of those packages (or a path into their node_modules). It does not recognise their code by its
// content: bundled code is the containment plugin's (`@pebbletech/cms-site/vite`).
//
// A BEST-EFFORT scan, not a proof. It sees what is written as a literal in the output: a `node_modules/{next,payload,
// @payloadcms}` folder, a static import or export, `import('x')`, `require('x')`, `module.require('x')`, and a call
// through `createRequire` (by its name, a namespace member, or a local alias of it from an import or a destructuring).
// A load whose specifier or loader is computed or passed around (`import(name)`, a `createRequire` result stored and
// returned by another function) is not recognised, and no static scan can recognise every such indirection. Flagging
// every `createRequire` would refuse the legitimate ones in bundled dependencies, so the limit is stated instead. What
// closes the gap is the other two guards: the plugin keeps these packages out of the bundle, and `containment` keeps
// them out of the install.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const BARE = /^(next|payload|@payloadcms\/[^/]+)(\/|$)/;
const PATH = /(^|\/)node_modules\/(next|payload|@payloadcms)\//;

/** Parses a module to an ESTree AST: `parseAst` of the consumer's own Vite. */
export type ParseAst = (code: string) => unknown;

type Node = { type?: string; [key: string]: any };

function specifier(node: Node | undefined, requireLike: boolean): string | null {
  const value = node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
  return value !== null && (PATH.test(value) || (requireLike && BARE.test(value))) ? value : null;
}

// The local names a file gives `createRequire`: `import { createRequire as cr }` and `const { createRequire: cr } = x`.
function createRequireAliases(node: unknown, found = new Set<string>()): Set<string> {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    node.forEach((child) => createRequireAliases(child, found));
    return found;
  }
  const n = node as Node;
  if (n.type === 'ImportSpecifier' && (n.imported?.name ?? n.imported?.value) === 'createRequire' && n.local?.name) {
    found.add(n.local.name);
  }
  if (n.type === 'Property' && n.key?.name === 'createRequire' && n.value?.type === 'Identifier') {
    found.add(n.value.name);
  }
  for (const child of Object.values(n)) createRequireAliases(child, found);
  return found;
}

function visit(node: unknown, file: string, failures: string[], aliases: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) return node.forEach((child) => visit(child, file, failures, aliases));
  const n = node as Node;
  const callee: Node | null = n.type === 'CallExpression' ? n.callee : null;
  // require(x), module.require(x), createRequire(...)(x): a bare name counts only there, so f()('next') is not a load.
  const name = (c: Node | null | undefined) =>
    c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' ? c.property?.name : null;
  const requireLike =
    name(callee) === 'require' || (callee?.type === 'CallExpression' && aliases.has(name(callee.callee) ?? ''));
  const hit = n.source ? specifier(n.source, true) : callee ? specifier(n.arguments[0], requireLike) : null;
  if (hit) failures.push(`${file}: loads '${hit}' at run time`);
  for (const [key, child] of Object.entries(n)) if (key !== 'source') visit(child, file, failures, aliases);
}

/** One line per refusal under `out`; empty when the output is clean. */
export function checkOutput(out: string, parseAst: ParseAst): string[] {
  if (!existsSync(out)) return [`${out}: does not exist (run the build first)`];
  const failures: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.name === 'node_modules') {
        for (const name of ['next', 'payload', '@payloadcms']) {
          if (existsSync(join(path, name))) failures.push(`${join(path, name)}: ships ${name}`);
        }
      }
      if (entry.isDirectory()) walk(path);
      else if (/\.[cm]?js$/.test(entry.name)) {
        const ast = parseAst(readFileSync(path, 'utf8'));
        visit(ast, path, failures, createRequireAliases(ast).add('createRequire'));
      }
    }
  };
  walk(out);
  return failures;
}
