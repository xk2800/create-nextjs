import { test, expect } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { patchTemplate, moveIntoTarget, removeFailed } from '../src/patch.mjs';
import { TEMPLATE_PKG, LOCAL, CHECK_DEPS_HOOK, hasAdminEmail } from '../src/common.mjs';

const opts = { pkgName: 'my-app', templateVersion: '1.2.3', modules: [], dbDriver: 'neon', adminEmail: 'a$&$1@b.co' }; // `$` patterns must stay literal

// Copy a template into a temp dir, patch it, hand back a reader for the result.
function scaffold(src) {
  const dir = mkdtempSync(join(tmpdir(), 'create-nextjs-test-'));
  cpSync(src, dir, { recursive: true, filter: (f) => !/[/\\](node_modules|\.git|\.next|dist)$/.test(f) });
  patchTemplate(dir, opts);
  const read = (f) => readFileSync(join(dir, f), 'utf-8');
  return { dir, read, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function expectCommon(read) {
  expect(read('next.config.ts')).toContain(`transpilePackages: ["${TEMPLATE_PKG}"]`);
  expect(read('app/globals.css')).toContain(`@source "../node_modules/${TEMPLATE_PKG}";`);
  expect(read('.env.development')).toMatch(/^BETTER_AUTH_SECRET=\S{40,}$/m);
  const pkg = JSON.parse(read('package.json'));
  expect(pkg.name).toBe('my-app');
  expect(pkg.exports).toBeUndefined();
}

test('patches the fixture template', () => {
  const { dir, read, done } = scaffold(join(import.meta.dir, 'fixture'));
  try {
    expectCommon(read);
    // shims: tsup entry (single-quoted), exports .ts entry, shipped component
    expect(read('server/auth/index.ts')).toBe(`export * from '${TEMPLATE_PKG}/server/auth';\nexport { default } from '${TEMPLATE_PKG}/server/auth';\n`);
    expect(read('lib/util.ts')).toBe(`export * from '${TEMPLATE_PKG}/lib/util';\n`);
    expect(read('components/ui/button.tsx')).toBe(`export * from '${TEMPLATE_PKG}/components/ui/button';\n`);
    expect(read('app/page.tsx')).not.toContain('/features');
    // website-only demo code: folder and spec deleted, layout loses every @demo line and still reads fine
    expect(existsSync(join(dir, 'components/demo'))).toBe(false);
    expect(existsSync(join(dir, 'cypress/e2e/mobile-nav-demo.cy.ts'))).toBe(false);
    expect(read('app/dashboard/layout.tsx')).not.toMatch(/demo/i);
    expect(read('app/dashboard/layout.tsx')).toContain('let mobileNav = "tabs"');
    expect(read('.env.development')).toContain('DATABASE_URL=\nDB_DRIVER=neon\n');
    expect(read('.env.development')).toContain('ADMIN_EMAIL=a$&$1@b.co\n');
    expect(read('.env.development')).toStartWith('PORT=3000\n'); // trailing comment replaced too
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.dependencies[TEMPLATE_PKG]).toBe(LOCAL ? 'file:./nextjs-template-local.tgz' : '^1.2.3');
    expect(pkg.scripts.test).toBe('bun test');
    expect(pkg.scripts['dev:doppler']).toBeUndefined();
    expect(pkg.scripts.postinstall).toBeUndefined(); // this template version doesn't ship check-deps
    expect(pkg.devDependencies.tsup).toBeUndefined();
    for (const gone of ['.github', 'maintainer notes', '.create-nextjs-ignore', 'tsup.config.ts']) expect(existsSync(join(dir, gone))).toBe(false);
  } finally { done(); }
});

test('adds the postinstall check only when the template ships it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-nextjs-test-'));
  try {
    cpSync(join(import.meta.dir, 'fixture'), dir, { recursive: true });
    const pkgPath = join(dir, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    pkg.exports = { ...pkg.exports, './check-deps': './scripts/check-deps.mjs' };
    pkg.scripts.postinstall = 'echo mine';
    writeFileSync(pkgPath, JSON.stringify(pkg));
    patchTemplate(dir, opts);
    expect(JSON.parse(readFileSync(pkgPath, 'utf-8')).scripts.postinstall).toBe(`echo mine && ${CHECK_DEPS_HOOK}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fails loudly when a required patch no longer matches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-nextjs-test-'));
  try {
    cpSync(join(import.meta.dir, 'fixture'), dir, { recursive: true });
    writeFileSync(join(dir, 'next.config.ts'), 'export default {};\n');
    expect(() => patchTemplate(dir, opts)).toThrow('could not patch next.config.ts');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fails loudly when the env example loses a key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-nextjs-test-'));
  try {
    cpSync(join(import.meta.dir, 'fixture'), dir, { recursive: true });
    writeFileSync(join(dir, '.env.development.example'), 'PORT=\nBASE_URL=\nBETTER_AUTH_URL=\nDATABASE_URL=\n');
    expect(() => patchTemplate(dir, opts)).toThrow('no BETTER_AUTH_SECRET= line');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('asks for an admin email only on templates that support it', () => {
  for (const v of ['0.7.2', '0.7.2-beta.12', '0.10.0', '1.0.0']) expect(hasAdminEmail(v)).toBe(true);
  for (const v of ['0.7.0', '0.7.1-beta.18', '0.6.9']) expect(hasAdminEmail(v)).toBe(false);
});

test('refuses .create-nextjs-ignore entries outside the project', () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-nextjs-test-'));
  try {
    cpSync(join(import.meta.dir, 'fixture'), dir, { recursive: true });
    writeFileSync(join(dir, '.create-nextjs-ignore'), '..\n');
    expect(() => patchTemplate(dir, opts)).toThrow('not inside the project');
    expect(existsSync(dir)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Scaffolding into "." with leftovers: the template lands in a scratch dir inside the user's folder.
function userFolderWithClone() {
  const target = mkdtempSync(join(tmpdir(), 'create-nextjs-test-'));
  mkdirSync(join(target, '.git'));
  writeFileSync(join(target, '.git/HEAD'), 'ref: refs/heads/mine\n');
  writeFileSync(join(target, '.gitignore'), 'my-secret.txt\n');
  const clone = join(target, '.create-nextjs-1');
  mkdirSync(join(clone, '.git'), { recursive: true });
  writeFileSync(join(clone, '.git/HEAD'), 'ref: refs/heads/template\n');
  writeFileSync(join(clone, '.gitignore'), '.env.development\n/node_modules\n');
  writeFileSync(join(clone, 'package.json'), '{}\n');
  return { target, clone };
}

test('merging into the user folder keeps their .git and .gitignore', () => {
  const { target, clone } = userFolderWithClone();
  try {
    moveIntoTarget(clone, target);
    expect(readFileSync(join(target, '.git/HEAD'), 'utf-8')).toBe('ref: refs/heads/mine\n');
    expect(readFileSync(join(target, '.gitignore'), 'utf-8')).toBe('my-secret.txt\n\n.env.development\n/node_modules\n');
    expect(existsSync(join(target, 'package.json'))).toBe(true);
    expect(existsSync(clone)).toBe(false);
  } finally { rmSync(target, { recursive: true, force: true }); }
});

test('a plain clone only loses the template .git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-nextjs-test-'));
  try {
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, 'package.json'), '{}\n');
    moveIntoTarget(dir, dir);
    expect(existsSync(join(dir, '.git'))).toBe(false);
    expect(existsSync(join(dir, 'package.json'))).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failure cleanup never deletes the user folder', () => {
  const { target, clone } = userFolderWithClone();
  try {
    removeFailed(clone, target, true);
    expect(existsSync(clone)).toBe(false);
    expect(readFileSync(join(target, '.git/HEAD'), 'utf-8')).toBe('ref: refs/heads/mine\n');
    removeFailed(target, target, true); // "." with no leftovers: clone dir is the user folder itself
    expect(existsSync(join(target, '.gitignore'))).toBe(true);
    removeFailed(target, target, false); // a new project folder is removed
    expect(existsSync(target)).toBe(false);
  } finally { rmSync(target, { recursive: true, force: true }); }
});

// Catches real template drift: CREATE_NEXTJS_LOCAL=../nextjs-template bun test
test.skipIf(!LOCAL)('patches the real template at CREATE_NEXTJS_LOCAL', () => {
  const { dir, read, done } = scaffold(LOCAL);
  try {
    expectCommon(read);
    for (const gone of ['.github', 'gemini files', '.create-nextjs-ignore']) expect(existsSync(join(dir, gone))).toBe(false);
  } finally { done(); }
});

test('fails loudly when the layout uses components/demo outside @demo lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-nextjs-test-'));
  cpSync(join(import.meta.dir, 'fixture'), dir, { recursive: true });
  const layout = join(dir, 'app/dashboard/layout.tsx');
  writeFileSync(layout, readFileSync(layout, 'utf-8') + 'import "@/components/demo/other"\n');
  try { expect(() => patchTemplate(dir, opts)).toThrow(/components\/demo/); } finally { rmSync(dir, { recursive: true, force: true }); }
});
