// Source-level dependencies of the shipped JS/TS applications. One ordered pair per
// consumer and supplier. An unmarked import takes precedence over explicit type-only uses.
// Shell invocations, framework dispatch, network calls, assets and external packages
// are outside this graph. Source locations are 1-based references to the import.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const sourceRoots = [
  'bridge/src/', 'bridge/bin/', 'bridge/hooks/', 'bridge/claude-mod/',
  'bridge/opencode-plugin/', 'bridge/pi-extension/', 'bridge/muse-plugin/',
  'bridge/skills/', 'ui/src/', 'ui/public/',
];
const codeExtension = /\.[cm]?[jt]sx?$/;
const excludedCode = /(?:\.d\.[cm]?ts$|\.(?:test|spec)\.[cm]?[jt]sx?$|\/(?:__tests__|__fixtures__)\/)/;
const assetExtension = /\.(?:css|scss|svg|png|jpe?g|webp|gif|json|woff2?)$/;

function moduleReference(ts, node) {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    const bindings = clause?.namedBindings;
    const allBindingsAreTypes = !clause?.name && bindings && ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 && bindings.elements.every(binding => binding.isTypeOnly);
    return { literal: node.moduleSpecifier, kind: clause?.isTypeOnly || allBindingsAreTypes ? 'type' : 'value' };
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
    const clause = node.exportClause;
    const allBindingsAreTypes = clause && ts.isNamedExports(clause) &&
      clause.elements.length > 0 && clause.elements.every(binding => binding.isTypeOnly);
    return { literal: node.moduleSpecifier, kind: node.isTypeOnly || allBindingsAreTypes ? 'type' : 'value' };
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return { literal: node.argument.literal, kind: 'type' };
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return { literal: node.moduleReference.expression, kind: node.isTypeOnly ? 'type' : 'value' };
  }
  if (ts.isCallExpression(node) && node.arguments.length && (
    node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === 'require')
  )) return { literal: node.arguments[0], kind: 'value' };
}

function packageResolver(ts, root, pkg) {
  const directory = path.join(root, pkg);
  const config = ts.readConfigFile(path.join(directory, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, directory);
  const cache = ts.createModuleResolutionCache(directory, name => name, options);
  const aliases = Object.entries(options.paths ?? {})
    .filter(([, targets]) => targets.some(target => !target.split('/').includes('node_modules')))
    .map(([key]) => key);
  return (name, file) => {
    const local = name.startsWith('./') || name.startsWith('../') || aliases.some(alias =>
      alias.endsWith('*') ? name.startsWith(alias.slice(0, -1)) : name === alias);
    if (!local || assetExtension.test(name)) return undefined;
    const resolution = ts.resolveModuleName(name, path.join(root, file), options, ts.sys, cache).resolvedModule;
    return resolution ? path.relative(root, resolution.resolvedFileName).split(path.sep).join('/') : null;
  };
}

function trackedCode(root, directories) {
  const tracked = execFileSync('git', ['ls-files', '-z', '--', ...directories], { cwd: root, encoding: 'utf8' });
  return tracked.split('\0').filter(file => codeExtension.test(file) &&
    !/\.d\.[cm]?ts$/.test(file) && !/(?:^|\/)(?:dist|build|node_modules|\.next)\//.test(file)).sort();
}

function isProductFile(file) {
  return sourceRoots.some(prefix => file.startsWith(prefix)) && !excludedCode.test(file) &&
    file !== 'bridge/src/security/ledger/testing.ts';
}

function collectGraph(root, files) {
  const ts = createRequire(path.join(root, 'bridge/package.json'))('typescript');
  const included = new Set(files);
  const resolvers = new Map();
  const edges = [];
  const unresolved = [];
  for (const from of files) {
    const source = ts.createSourceFile(from, readFileSync(path.join(root, from), 'utf8'), ts.ScriptTarget.Latest);
    // Repository tooling is plain Node JS and needs no project aliases.
    const pkg = from.startsWith('scripts/') ? 'bridge' : from.split('/')[0];
    if (!resolvers.has(pkg)) resolvers.set(pkg, packageResolver(ts, root, pkg));
    const resolve = resolvers.get(pkg);
    const suppliers = new Map();
    function visit(node) {
      const ref = moduleReference(ts, node);
      if (ref && ts.isStringLiteralLike(ref.literal)) {
        let to = resolve(ref.literal.text, from);
        // Some smoke tests import bridge tsc output. Attribute the reference to
        // its source even on clean checkouts where dist does not exist.
        if (ref.literal.text.startsWith('.')) {
          const target = path.posix.join(path.posix.dirname(from), ref.literal.text);
          if (target.startsWith('bridge/dist/') && target.endsWith('.js')) {
            const original = 'bridge/src/' + target.slice('bridge/dist/'.length, -3) + '.ts';
            if (included.has(original)) to = original;
          }
        }
        const line = source.getLineAndCharacterOfPosition(ref.literal.getStart(source)).line + 1;
        if (to === null) unresolved.push({ from, specifier: ref.literal.text, line });
        if (included.has(to)) {
          const previous = suppliers.get(to);
          if (!previous || (previous.kind === 'type' && ref.kind === 'value')) {
            suppliers.set(to, { from, to, kind: ref.kind, line });
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    edges.push(...suppliers.values());
  }
  return { files, edges, unresolved };
}

export function collectImports(root) {
  root = path.resolve(root);
  return collectGraph(root, trackedCode(root, sourceRoots).filter(isProductFile));
}

export function collectRepositoryMatrix(root) {
  root = path.resolve(root);
  const files = trackedCode(root, ['bridge/', 'ui/', 'e2e/', 'chaos/', 'scripts/'])
    .filter(file => !file.startsWith('scripts/architecture/'));
  const labels = ['Bridge product', 'UI product', 'Bridge checks & tools', 'UI checks & tools', 'End-to-end', 'Chaos', 'Repository tooling'];
  const area = new Map(files.map(file => {
    const pkg = file.split('/')[0];
    const product = isProductFile(file);
    const index = { bridge: product ? 0 : 2, ui: product ? 1 : 3, e2e: 4, chaos: 5, scripts: 6 }[pkg];
    return [file, index];
  }));
  const fileCounts = labels.map(() => 0);
  for (const index of area.values()) fileCounts[index]++;
  const matrix = labels.map(() => labels.map(() => 0));
  const { edges, unresolved } = collectGraph(root, files);
  for (const { from, to } of edges) matrix[area.get(from)][area.get(to)]++;
  return { labels, files: files.length, edges: edges.length, matrix, fileCounts, unresolved };
}
