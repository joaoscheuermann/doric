/**
 * Builds the shared platform packages every desktop window loads once, as
 * browser ESM under `<out>/platform/`, writes `importmap.platform.json` from
 * the files actually emitted, and copies the bundle JSON schemas to
 * `<out>/schemas/`.
 *
 *   node app/desktop/doric-platform/build.mjs --out dist/app/desktop/doric/assets [--mode production|development]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';
import { PLATFORM_ASSETS_VERSION } from 'bundle/runtime';
import * as esbuild from 'esbuild';

import {
  bundleContracts,
  desktopUi,
  esmPackages,
  lexicalRoots,
  platformUrl,
  react,
  schemas,
  workspaceModules,
} from './packages.config.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(join(workspace, 'package.json'));

const { values } = parseArgs({
  options: {
    out: { type: 'string', default: 'dist/app/desktop/doric/assets' },
    mode: { type: 'string' },
  },
});
const mode =
  values.mode ??
  (process.env.NODE_ENV === 'development' ? 'development' : 'production');

if (mode !== 'production' && mode !== 'development') {
  throw new Error(`Unknown mode ${mode}; use production or development.`);
}

const out = resolve(workspace, values.out);
const platformOut = join(out, 'platform');

/** Hoisted install folder (some packages do not export `./package.json`). */
const packageDir = (name) => {
  const dir = join(workspace, 'node_modules', name);
  if (!existsSync(join(dir, 'package.json'))) {
    throw new Error(`${name} is not installed in the workspace root.`);
  }
  return dir;
};
const packageJson = (name) =>
  JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8'));
const folder = (name, version) => `${name}@${version}`;

/**
 * One served group: one esbuild call, one folder. `entries` maps each import
 * specifier to the file it is served as inside the folder.
 */
const groups = [];

// React and ReactDOM.
for (const name of ['react', 'react-dom']) {
  groups.push({
    kind: 'cjs',
    package: name,
    dir: folder(name, packageJson(name).version),
    entries: react
      .filter((entry) => entry.package === name)
      .map((entry) => ({
        specifier: entry.specifier,
        file: entry.file,
        source: require.resolve(entry.specifier),
      })),
  });
}

// Lexical: the renderer's packages and every @lexical/* they depend on.
const lexical = [];
const pending = [...lexicalRoots];
while (pending.length > 0) {
  const name = pending.shift();
  if (lexical.includes(name)) continue;
  lexical.push(name);
  for (const dependency of Object.keys(packageJson(name).dependencies ?? {})) {
    if (dependency === 'lexical' || dependency.startsWith('@lexical/')) {
      pending.push(dependency);
    }
  }
}

/** The bare-specifier subpaths a package exports, wildcards expanded. */
const exportedSubpaths = (name) => {
  const manifest = packageJson(name);
  const keys = Object.keys(manifest.exports ?? { '.': manifest.module });
  const subpaths = [];
  for (const key of keys) {
    if (key === './package.json') continue;
    if (!key.includes('*')) {
      subpaths.push(key);
      continue;
    }
    const target = conditionTarget(manifest.exports[key]);
    const [prefix, suffix] = target.split('*');
    const [keyPrefix, keySuffix] = key.split('*');
    const dir = join(packageDir(name), prefix);
    for (const file of readdirSync(dir)) {
      if (!statSync(join(dir, file)).isFile()) continue;
      if (suffix === '' ? !file.endsWith('.js') : !file.endsWith(suffix)) {
        continue;
      }
      const stem = suffix === '' ? file : file.slice(0, -suffix.length);
      subpaths.push(`${keyPrefix}${stem}${keySuffix}`);
    }
  }
  return subpaths;
};

const conditionTarget = (value) => {
  if (typeof value === 'string') return value;
  for (const condition of [mode, 'import', 'default']) {
    if (condition in value) return conditionTarget(value[condition]);
  }
  throw new Error(`No import target in ${JSON.stringify(value)}`);
};

/** Out file for a subpath: `.` is `index.js`; a `./x.js` twin of `./x` aliases it. */
const esmGroup = (name) => {
  const subpaths = exportedSubpaths(name);
  const entries = subpaths.map((subpath) => {
    const bare = subpath === '.' ? 'index' : subpath.slice(2);
    const stem =
      bare.endsWith('.js') && subpaths.includes(subpath.slice(0, -3))
        ? bare.slice(0, -3)
        : bare.replace(/\.js$/, '');
    return {
      specifier: subpath === '.' ? name : `${name}/${subpath.slice(2)}`,
      file: `${stem}.js`,
      source: subpath === '.' ? name : `${name}/${subpath.slice(2)}`,
    };
  });
  return {
    kind: 'esm',
    package: name,
    dir: folder(name, packageJson(name).version),
    entries,
  };
};

for (const name of lexical) groups.push(esmGroup(name));
for (const name of esmPackages) groups.push(esmGroup(name));

/** `bundle`'s generated files, `<path>_pb.ts` relative to `dir`, sorted. */
const generatedFiles = (dir, prefix = '') =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .flatMap((entry) =>
          entry.isDirectory()
            ? generatedFiles(join(dir, entry.name), `${prefix}${entry.name}/`)
            : entry.isFile() && entry.name.endsWith('_pb.ts')
              ? [`${prefix}${entry.name}`]
              : [],
        )
    : [];

const generatedSource = join(workspace, bundleContracts.generated.source);
const bundleGenerated = generatedFiles(generatedSource);
if (bundleGenerated.length === 0) {
  throw new Error(
    `${bundleContracts.generated.source} has no generated files; run npx nx run bundle:generate-proto first.`,
  );
}

groups.push({
  kind: 'contracts',
  package: bundleContracts.package,
  dir: folder(bundleContracts.package, PLATFORM_ASSETS_VERSION),
  entries: [
    {
      specifier: bundleContracts.specifier,
      file: bundleContracts.file,
      source: join(workspace, bundleContracts.source),
    },
    {
      specifier: bundleContracts.client.specifier,
      file: bundleContracts.client.file,
      source: join(workspace, bundleContracts.client.source),
    },
    ...bundleGenerated.map((path) => {
      const file = path.replace(/\.ts$/, '.js');
      return {
        specifier: `${bundleContracts.generated.specifier}${file}`,
        file: `${bundleContracts.generated.dir}/${file}`,
        source: join(generatedSource, path),
      };
    }),
  ],
});

// Workspace modules a window-loaded `<id>/contracts` imports, one folder per
// package, built like the contracts group (platform-neutral: a `node:` import
// fails the build).
for (const name of [...new Set(workspaceModules.map((entry) => entry.package))]) {
  groups.push({
    kind: 'contracts',
    package: name,
    dir: folder(name, PLATFORM_ASSETS_VERSION),
    entries: workspaceModules
      .filter((entry) => entry.package === name)
      .map((entry) => ({
        specifier: entry.specifier,
        file: entry.file,
        source: join(workspace, entry.source),
      })),
  });
}

// desktop/ui: every UI code subpath of its export map (CSS and JSON excluded).
const desktopUiRoot = join(workspace, desktopUi.root);
const desktopUiManifest = JSON.parse(
  readFileSync(join(desktopUiRoot, 'package.json'), 'utf8'),
);
const desktopUiEntries = [];
for (const [key, value] of Object.entries(desktopUiManifest.exports)) {
  if (typeof value === 'string' || !key.startsWith('./ui')) continue;
  const source = value['@org/source'];
  if (!key.includes('*')) {
    const bare = key === './ui' ? 'index' : key.slice('./ui/'.length);
    desktopUiEntries.push({
      specifier: key === './ui' ? 'desktop/ui' : `desktop/ui/${bare}`,
      file: `${bare}.js`,
      source: join(desktopUiRoot, source),
    });
    continue;
  }
  const [prefix, suffix] = source.split('*');
  const dir = join(desktopUiRoot, prefix);
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(suffix)) continue;
    const stem = file.slice(0, -suffix.length);
    const bare = stem;
    desktopUiEntries.push({
      specifier: `desktop/ui/${bare}`,
      file: `${bare}.js`,
      source: join(dir, file),
    });
  }
}
groups.push({
  kind: 'ui',
  package: desktopUi.package,
  dir: folder(desktopUi.package, PLATFORM_ASSETS_VERSION),
  entries: desktopUiEntries,
});

for (const group of groups) {
  const files = new Set();
  for (const entry of group.entries) {
    if (files.has(entry.file) && !entry.specifier.endsWith('.js')) {
      throw new Error(`${group.dir}: two entries emit ${entry.file}.`);
    }
    files.add(entry.file);
  }
}

/** Every specifier the import map serves: external to every other build. */
const platformSpecifiers = new Set(
  groups.flatMap((group) => group.entries.map((entry) => entry.specifier)),
);

const isBare = (path) => !/^(\.|\/|[a-zA-Z]:[\\/]|node:)/.test(path);

/**
 * Keeps every platform specifier a static external import. A CommonJS
 * `require('react')` inside react-dom becomes a virtual ESM module that
 * imports `react`, since esbuild cannot turn an external `require` into an
 * import on its own.
 */
const platformExternals = {
  name: 'platform-externals',
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === 'entry-point' || !isBare(args.path)) return undefined;
      if (!platformSpecifiers.has(args.path)) return undefined;
      if (args.kind === 'require-call') {
        return { path: args.path, namespace: 'cjs-external-interop' };
      }
      return { path: args.path, external: true };
    });
    build.onLoad(
      { filter: /.*/, namespace: 'cjs-external-interop' },
      (args) => ({
        contents: `import * as ns from ${JSON.stringify(args.path)};\nexport default ns;\nexport * from ${JSON.stringify(args.path)};\n`,
        loader: 'js',
        resolveDir: workspace,
      }),
    );
  },
};

/** The CommonJS module's export names, evaluated in the build's mode. */
const cjsNames = (source) => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = mode;
  try {
    return Object.keys(require(source)).filter(
      (name) => name !== 'default' && /^[A-Za-z_$][\w$]*$/.test(name),
    );
  } finally {
    process.env.NODE_ENV = previous;
  }
};

const probing = Symbol('probing');

/**
 * Leaves a bare import the workspace cannot resolve external and records it
 * in `missing`, so an ESM package's build can tell which of its subpaths need
 * a package that is not installed (an optional peer, such as the `date-fns`
 * and `luxon` behind Base UI's temporal adapters) instead of failing.
 */
const missingPackages = (missing) => ({
  name: 'missing-packages',
  setup(build) {
    build.onResolve({ filter: /.*/ }, async (args) => {
      if (args.kind === 'entry-point' || args.pluginData === probing) {
        return undefined;
      }
      if (!isBare(args.path)) return undefined;
      const resolved = await build.resolve(args.path, {
        kind: args.kind,
        importer: args.importer,
        namespace: args.namespace,
        resolveDir: args.resolveDir,
        pluginData: probing,
      });
      if (resolved.errors.length === 0) return undefined;
      missing.add(args.path);
      return { path: args.path, external: true };
    });
  },
});

/** The package a bare specifier names: `@scope/name` or `name`. */
const packageName = (specifier) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

/**
 * The entries of a build whose module graph reaches one of the `missing`
 * imports, read from its metafile.
 */
const entriesNeeding = (group, outdir, metafile, missing) => {
  const reaches = (input, seen) => {
    if (seen.has(input)) return false;
    seen.add(input);
    return (metafile.inputs[input]?.imports ?? []).some((imported) =>
      imported.external
        ? missing.has(imported.path)
        : reaches(imported.path, seen),
    );
  };
  return group.entries.filter((entry) => {
    const output = relative(workspace, join(outdir, entry.file)).replaceAll(
      '\\',
      '/',
    );
    const input = metafile.outputs[output]?.entryPoint;
    return input !== undefined && reaches(input, new Set());
  });
};

const cjsEntry = {
  name: 'cjs-entry',
  setup(build) {
    build.onResolve({ filter: /^cjs-entry:/ }, (args) => ({
      path: args.path.slice('cjs-entry:'.length),
      namespace: 'cjs-entry',
    }));
    build.onLoad({ filter: /.*/, namespace: 'cjs-entry' }, (args) => {
      const names = cjsNames(args.path);
      return {
        contents: `import m from ${JSON.stringify(args.path)};\nexport const { ${names.join(', ')} } = m;\nexport default m;\n`,
        loader: 'js',
        resolveDir: dirname(args.path),
      };
    });
  },
};

const common = {
  bundle: true,
  format: 'esm',
  splitting: true,
  write: true,
  metafile: true,
  minify: mode === 'production',
  legalComments: 'none',
  logLevel: 'warning',
  absWorkingDir: workspace,
  target: 'es2022',
  conditions: [mode, 'module'],
  define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
  chunkNames: 'chunk-[hash]',
  entryNames: '[dir]/[name]',
};

/** The installed package folder a `node_modules/<pkg>/...` input belongs to. */
const inputPackage = (input) => {
  const path = input.replaceAll('\\', '/');
  const match = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(path);
  return match === null
    ? undefined
    : { name: match[2], dir: resolve(workspace, match[1]) };
};

const licenseFile = (dir) =>
  ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'LICENCE']
    .map((name) => join(dir, name))
    .find((path) => existsSync(path));

/**
 * Each folder carries its package's license as `LICENSE` and, under
 * `licenses/`, the license of every package bundled into its files. A bundled
 * package that ships no license file is recorded by its manifest's `license`.
 */
const copyLicenses = async (group, metafile) => {
  const target = join(platformOut, group.dir);
  const own = licenseFile(
    group.kind === 'contracts' || group.kind === 'ui'
      ? join(workspace, 'packages', group.package)
      : packageDir(group.package),
  );
  if (own !== undefined) await cp(own, join(target, 'LICENSE'));
  const bundled = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const found = inputPackage(input);
    if (found !== undefined && found.name !== group.package) {
      bundled.set(found.dir, found.name);
    }
  }
  if (bundled.size === 0) return;
  await mkdir(join(target, 'licenses'), { recursive: true });
  for (const [dir, name] of [...bundled].sort(([, a], [, b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const manifest = JSON.parse(
      readFileSync(join(dir, 'package.json'), 'utf8'),
    );
    const file = join(
      target,
      'licenses',
      `${name.replace('/', '__')}@${manifest.version}.txt`,
    );
    const license = licenseFile(dir);
    if (license !== undefined) {
      await cp(license, file);
    } else {
      await writeFile(
        file,
        `${name}@${manifest.version}\nLicense: ${manifest.license ?? 'UNKNOWN'} (the package ships no license file)\n`,
      );
    }
  }
};

const bundleGroup = (group, outdir, missing) =>
  esbuild.build({
    ...common,
    entryPoints: group.entries
      .filter(
        (entry, index, all) =>
          all.findIndex((other) => other.file === entry.file) === index,
      )
      .map((entry) => ({
        in: group.kind === 'cjs' ? `cjs-entry:${entry.source}` : entry.source,
        out: entry.file.slice(0, -'.js'.length),
      })),
    outdir,
    platform: group.kind === 'contracts' ? 'neutral' : 'browser',
    mainFields: group.kind === 'contracts' ? [] : ['browser', 'module', 'main'],
    jsx: 'automatic',
    plugins: [
      platformExternals,
      cjsEntry,
      ...(group.kind === 'esm' ? [missingPackages(missing)] : []),
    ],
    // Monaco's stylesheets name the codicon face; it ships beside the files.
    ...(group.kind === 'ui'
      ? {
          loader: { '.ttf': 'file' },
          assetNames: 'assets/[name]-[hash]',
        }
      : {}),
  });

/**
 * Builds one group. A subpath of an ESM package whose code imports a package
 * the workspace does not install cannot load in a window, so the map leaves
 * it out: the group is built again without it, and the groups built after it
 * (`bundle/contracts` and `desktop/ui`) no longer keep it external.
 */
const buildGroup = async (group) => {
  const outdir = join(platformOut, group.dir);
  const missing = new Set();
  let result = await bundleGroup(group, outdir, missing);
  const unservable = entriesNeeding(group, outdir, result.metafile, missing);
  if (unservable.length > 0) {
    console.log(
      `doric-platform: ${group.dir} leaves out ${unservable.map((entry) => entry.specifier).join(', ')}: they import ${[...new Set([...missing].map(packageName))].sort().join(', ')}, which the workspace does not install.`,
    );
    group.entries = group.entries.filter(
      (entry) => !unservable.includes(entry),
    );
    for (const entry of unservable) platformSpecifiers.delete(entry.specifier);
    await rm(outdir, { recursive: true, force: true });
    missing.clear();
    result = await bundleGroup(group, outdir, missing);
  }
  if (missing.size > 0) {
    throw new Error(
      `${group.dir}: imports ${[...missing].join(', ')}, which the workspace does not install.`,
    );
  }
  const emitted = new Set(
    Object.keys(result.metafile.outputs).map((path) =>
      relative(outdir, resolve(workspace, path)).replaceAll('\\', '/'),
    ),
  );
  await copyLicenses(group, result.metafile);
  if (group.kind === 'ui') {
    await collectDesktopUiStyles(outdir, emitted, group.entries);
    await buildDesktopUiWorkers(outdir);
  }
  return emitted;
};

/**
 * The CSS desktop/ui's JS imports (Monaco's, through `desktop/ui/code`). The
 * split build emits it per chunk, overlapping, as files no window links; those
 * are dropped, and one unsplit pass over every entry collects each stylesheet
 * once, in import order, to be appended to `theme.css`, which every window
 * loads once. The fonts it names are written beside the files.
 */
let desktopUiImportedCss = '';
const collectDesktopUiStyles = async (outdir, emitted, entries) => {
  for (const file of [...emitted].filter((name) => name.endsWith('.css'))) {
    await rm(join(outdir, file), { force: true });
    emitted.delete(file);
  }
  const result = await esbuild.build({
    ...common,
    splitting: false,
    write: false,
    metafile: false,
    stdin: {
      contents: entries
        .map((entry) => `import ${JSON.stringify(entry.source)};`)
        .join('\n'),
      resolveDir: workspace,
      loader: 'ts',
    },
    outdir,
    entryNames: 'styles',
    platform: 'browser',
    mainFields: ['browser', 'module', 'main'],
    jsx: 'automatic',
    plugins: [platformExternals],
    loader: { '.ttf': 'file' },
    assetNames: 'assets/[name]-[hash]',
  });
  for (const file of result.outputFiles) {
    if (file.path.endsWith('.css')) {
      desktopUiImportedCss = file.text;
    } else if (!file.path.endsWith('.js')) {
      await mkdir(dirname(file.path), { recursive: true });
      await writeFile(file.path, file.contents);
    }
  }
};

/** Module workers desktop/ui starts by URL: self-contained, nothing external. */
const buildDesktopUiWorkers = async (outdir) => {
  for (const worker of desktopUi.workers) {
    await esbuild.build({
      bundle: true,
      format: 'esm',
      write: true,
      minify: mode === 'production',
      legalComments: 'none',
      logLevel: 'warning',
      absWorkingDir: workspace,
      target: 'es2022',
      platform: 'browser',
      conditions: [mode, 'module'],
      define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
      entryPoints: [join(workspace, desktopUi.root, worker.source)],
      outfile: join(outdir, worker.file),
    });
  }
};

const buildTheme = async () => {
  const source = join(workspace, desktopUi.theme);
  const base = dirname(source);
  const compiler = await compile(await readFile(source, 'utf8'), {
    base,
    from: source,
    onDependency: () => undefined,
  });
  const sources = [
    ...(compiler.root === null
      ? [{ base, pattern: '**/*', negated: false }]
      : compiler.root === 'none'
        ? []
        : [{ ...compiler.root, negated: false }]),
    ...compiler.sources,
  ];
  const tailwind = compiler
    .build(new Scanner({ sources }).scan())
    .replaceAll(desktopUi.fontsUrlPrefix, 'fonts/');
  const css =
    desktopUiImportedCss === ''
      ? tailwind
      : `${tailwind.replace(/\n*$/, '\n')}${desktopUiImportedCss}`;
  const target = join(
    platformOut,
    folder(desktopUi.package, PLATFORM_ASSETS_VERSION),
  );
  await writeFile(join(target, 'theme.css'), css);
  await cp(join(workspace, desktopUi.fonts), join(target, 'fonts'), {
    recursive: true,
  });
  await cp(join(workspace, desktopUi.tokens), join(target, 'tokens.json'));
};

// Clean only what this build owns: other steps write `splash@<v>/` here.
await mkdir(platformOut, { recursive: true });
for (const dir of new Set(groups.map((group) => group.dir.split('/')[0]))) {
  if (dir.startsWith('@')) {
    for (const group of groups.filter((g) => g.dir.startsWith(`${dir}/`))) {
      await rm(join(platformOut, group.dir), { recursive: true, force: true });
    }
  } else {
    await rm(join(platformOut, dir), { recursive: true, force: true });
  }
}
await rm(join(platformOut, 'importmap.platform.json'), { force: true });

const imports = {};
for (const group of groups) {
  const emitted = await buildGroup(group);
  for (const entry of group.entries) {
    if (!emitted.has(entry.file)) {
      throw new Error(`${group.dir}: ${entry.file} was not emitted.`);
    }
    imports[entry.specifier] =
      `${platformUrl}${posix.join(group.dir, entry.file)}`;
  }
  if (group.kind === 'ui') {
    imports['desktop/ui/'] = `${platformUrl}${group.dir}/`;
  }
}
await buildTheme();

const sorted = Object.fromEntries(
  Object.entries(imports).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);
await writeFile(
  join(platformOut, 'importmap.platform.json'),
  `${JSON.stringify({ imports: sorted }, null, 2)}\n`,
);

await rm(join(out, 'schemas'), { recursive: true, force: true });
await cp(join(workspace, schemas), join(out, 'schemas'), { recursive: true });

console.log(
  `doric-platform: ${Object.keys(sorted).length} import-map entries (${mode}) in ${relative(workspace, platformOut)}`,
);
