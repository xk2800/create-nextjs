// `create-nextjs upgrade [version]` — run inside an app scaffolded from the
// template. Bumps @xk2800/nextjs-template, offers to update the packages it moved
// forward (breaking ones are only listed), generates a migration if the template's schema
// changed, offers to apply it, and type-checks the app so breaking changes show
// up straight away.
//
// Same env switches as scaffolding: CREATE_NEXTJS_TAG picks the npm dist-tag
// (`create-nextjs-beta upgrade` → beta), CREATE_NEXTJS_LOCAL installs a packed
// local template working copy (`create-nextjs-beta-local upgrade`) so
// unpublished template changes can be tried in a real app before releasing.
import * as p from '@clack/prompts';
import { execa } from 'execa';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { styleText } from 'node:util';

import { TEMPLATE_PKG, TEMPLATE_TAG, LOCAL, LOCAL_TGZ, CHECK_DEPS_HOOK, packLocal } from './common.mjs';
import { isBreaking, addCommands } from './deps.mjs';

const cwd = process.cwd();
const readJson = (path) => JSON.parse(readFileSync(path, 'utf-8'));

const pkgPath = join(cwd, 'package.json');
const pkg = existsSync(pkgPath) ? readJson(pkgPath) : null;
const spec = pkg?.dependencies?.[TEMPLATE_PKG];
if (!spec) {
  p.cancel(`No ${TEMPLATE_PKG} dependency in ${pkgPath}. Run this from your app's root folder.`);
  process.exit(1);
}

const installedPath = join(cwd, 'node_modules', TEMPLATE_PKG, 'package.json');
const current = existsSync(installedPath) ? readJson(installedPath).version : spec;

let target;
if (LOCAL) {
  target = readJson(join(LOCAL, 'package.json')).version;
} else if (process.argv[3] && !process.argv[3].startsWith('-')) {
  target = process.argv[3].replace(/^v/, '');
} else {
  try {
    const res = await fetch(`https://registry.npmjs.org/${TEMPLATE_PKG}/${TEMPLATE_TAG}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`registry responded ${res.status}`);
    target = (await res.json()).version;
  } catch (err) {
    p.cancel(`Could not look up ${TEMPLATE_PKG} on npm: ${err.message}`);
    process.exit(1);
  }
}

// Already there (e.g. upgraded by hand): skip the template install, still check the other packages.
const upToDate = !LOCAL && target === current;
if (upToDate) {
  p.log.info(`Already on ${TEMPLATE_PKG}@${current}. Checking your other packages.`);
} else {
  const go = await p.confirm({
    message: `Upgrade ${TEMPLATE_PKG} ${current} → ${LOCAL ? `local working copy (${target}, ${LOCAL})` : target}?`,
  });
  if (p.isCancel(go) || !go) { p.cancel('Cancelled'); process.exit(0); }
}

const s = p.spinner();

// --- install ---
if (!upToDate) {
  if (LOCAL) {
    s.start('Building local template package');
    await packLocal(cwd);
    s.stop('Built');
  }
  s.start('Installing');
  // Keep the app's existing range style: ^/~ stay, an exact pin stays exact.
  const prefix = spec.match(/^[\^~]/)?.[0] ?? '';
  const addArgs = LOCAL
    ? ['add', `${TEMPLATE_PKG}@file:./${LOCAL_TGZ}`]
    : ['add', `${TEMPLATE_PKG}@${prefix}${target}`, ...(prefix ? [] : ['--exact'])];
  const install = await execa('bun', addArgs, { cwd, reject: false });
  if (install.exitCode !== 0) {
    s.stop('Install failed');
    p.cancel(install.stderr || install.stdout);
    process.exit(1);
  }
  s.stop(`Installed ${TEMPLATE_PKG}@${target}`);
}

// --- other packages ---
// Before migrations and the type-check, so both run against the final versions.
const checkDeps = join(cwd, 'node_modules', TEMPLATE_PKG, 'scripts/check-deps.mjs');
const hasCheck = existsSync(checkDeps);
let breaking = [];
let failed = [];
let skipped = []; // the user said no
let report = ''; // text from a release whose check can't give JSON
if (hasCheck) {
  const { stdout } = await execa(process.execPath, [checkDeps, '--json'], { cwd, reject: false });
  let outdated = [];
  try { outdated = JSON.parse(stdout || '[]'); } catch { report = stdout.trim(); }
  breaking = outdated.filter(isBreaking);
  const safe = outdated.filter((o) => !isBreaking(o));
  let update = false;
  if (safe.length) {
    p.log.warn([
      `${safe.length} package(s) need a version update:`,
      ...safe.map((o) => `  ${o.name}  ${o.installed} → ${o.wanted}`),
    ].join('\n'));
    const answer = await p.confirm({ message: 'Update them all now?' });
    update = !p.isCancel(answer) && answer;
    if (!update) skipped = addCommands(safe);
  }
  if (update) {
    const failures = [];
    s.start(`Updating ${safe.length} package(s)`);
    for (const args of addCommands(safe)) {
      const add = await execa('bun', args, { cwd, reject: false });
      if (add.exitCode !== 0) failures.push({ args, output: add.stderr || add.stdout });
    }
    s.stop(failures.length ? 'Some package updates failed' : 'Packages updated');
    for (const f of failures) p.log.error(`bun ${f.args.join(' ')}\n${f.output}`);
    failed = failures.map((f) => f.args);
  }
}

// --- migrations ---
// `generate` only diffs the schema against the migrations folder; no DB needed.
const drizzleConfig = ['drizzle.config.ts', 'drizzle.config.js', 'drizzle.config.mjs'].find((f) => existsSync(join(cwd, f)));
let newMigrations = [];
if (drizzleConfig) {
  const outDir = join(cwd, readFileSync(join(cwd, drizzleConfig), 'utf-8').match(/out:\s*["'`](.+?)["'`]/)?.[1] ?? './drizzle');
  const sqlFiles = () => (existsSync(outDir) ? readdirSync(outDir).filter((f) => f.endsWith('.sql')) : []);
  const before = new Set(sqlFiles());
  // No spinner and inherited stdio: drizzle-kit may ask "was this column renamed?".
  p.log.step('Checking for schema changes');
  const gen = await execa('bunx', ['drizzle-kit', 'generate'], { cwd, stdio: 'inherit', reject: false });
  newMigrations = sqlFiles().filter((f) => !before.has(f));
  if (gen.exitCode !== 0) p.log.error('drizzle-kit generate failed (output above)');
  else p.log.success(newMigrations.length ? `New migration: ${newMigrations.join(', ')}` : 'No schema changes');

  // Applying touches a real database, so it's opt-in and uses the app's own script.
  const migrateScript = ['migrate:dev', 'db:migrate', 'migrate'].find((name) => pkg.scripts?.[name]);
  if (newMigrations.length && migrateScript) {
    const apply = await p.confirm({ message: `Apply it now with \`bun run ${migrateScript}\`?`, initialValue: false });
    if (!p.isCancel(apply) && apply) {
      const migrate = await execa('bun', ['run', migrateScript], { cwd, stdio: 'inherit', reject: false });
      if (migrate.exitCode !== 0) p.log.error('Migration failed. Fix the error above, then run it again.');
    }
  }
}

// --- type-check ---
s.start('Type-checking');
const tsc = pkg.scripts?.typecheck
  ? await execa('bun', ['run', 'typecheck'], { cwd, reject: false })
  : await execa('bunx', ['tsc', '--noEmit'], { cwd, reject: false });
if (tsc.exitCode === 0) {
  s.stop('No type errors');
} else {
  s.stop('Type errors after the upgrade');
  p.log.warn((tsc.stdout || tsc.stderr).split('\n').slice(0, 30).join('\n'));
}

// --- postinstall check ---
const notes = [];
if (hasCheck) {
  const appPkg = readJson(pkgPath); // re-read: `bun add` rewrote it
  if (!appPkg.scripts?.postinstall?.includes(`${TEMPLATE_PKG}/check-deps`)) {
    // An existing postinstall is the user's to edit.
    if (appPkg.scripts?.postinstall) {
      notes.push(`To check versions after manual upgrades too, add to your postinstall script: ${CHECK_DEPS_HOOK}`);
    } else {
      const add = await p.confirm({ message: 'Add a postinstall script so this check also runs after manual upgrades?' });
      if (!p.isCancel(add) && add) {
        appPkg.scripts = { ...appPkg.scripts, postinstall: CHECK_DEPS_HOOK };
        writeFileSync(pkgPath, JSON.stringify(appPkg, null, 2) + '\n');
      }
    }
  }
}
if (skipped.length) notes.push('Update the packages later with:', ...skipped.map((args) => `  bun ${args.join(' ')}`));
if (newMigrations.length) notes.push(`Commit the new migration: ${newMigrations.join(', ')}`);
if (tsc.exitCode !== 0) notes.push('Fix the type errors above — the template API changed');
if (LOCAL) notes.push(`Don't commit ${LOCAL_TGZ} or the file: dependency — run \`create-nextjs upgrade\` again once the template is published`);
notes.push('What changed: https://github.com/xk2800/nextjs-template/releases');
p.note(notes.join('\n'), 'Next steps');
p.outro('Upgrade done');

// Last, so it isn't scrolled away by anything above.
const red = (text) => console.log(styleText('red', text));
if (report) red(report);
if (failed.length) red(`These updates failed. Run them yourself:\n${failed.map((args) => `  bun ${args.join(' ')}`).join('\n')}\n`);
if (breaking.length) {
  red([
    'Not updated, these may have breaking changes. Check their release notes, then update one at a time:',
    ...breaking.map((o) => `  ${o.name}  ${o.installed} → ${o.wanted}    bun ${addCommands([o])[0].join(' ')}`),
  ].join('\n'));
}
