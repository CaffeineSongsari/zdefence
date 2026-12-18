#!/usr/bin/env node
/**
 * R4 independent static / packaging / deployment / documentation checks.
 * Zero dependencies. Read-only on the repository.
 *
 * Usage: node tests/qa/r4/check-static.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..', '..');

let passed = 0;
let failed = 0;
const failures = [];
const probes = [];

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    failures.push({ name, detail });
    console.log(`  FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail).slice(0, 500)}` : ''}`);
  }
}

function probe(name, detail) {
  probes.push({ name, detail });
  console.log(`  probe ${name} :: ${JSON.stringify(detail).slice(0, 700)}`);
}

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(root, rel));

console.log('== R4 static: package / lockfile ==');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
check('package.json name/version matches lockfile root', pkg.name === lock.name && pkg.version === lock.version, { pkg: [pkg.name, pkg.version], lock: [lock.name, lock.version] });
check('lockfile v3 with root package entry', lock.lockfileVersion === 3 && !!lock.packages?.[''], lock.lockfileVersion);
check(
  'root devDependencies in lock match package.json',
  JSON.stringify(lock.packages[''].devDependencies) === JSON.stringify(pkg.devDependencies),
  { lock: lock.packages['']?.devDependencies, pkg: pkg.devDependencies },
);
check('no runtime dependencies in package.json', !pkg.dependencies || Object.keys(pkg.dependencies).length === 0, pkg.dependencies);
const allDev = Object.entries(lock.packages).filter(([k]) => k.startsWith('node_modules/')).every(([, v]) => v.dev === true);
check('every installed package in lock is dev/optional dev only', allDev);
check('scripts: dev/build/preview/typecheck/test present, test is single-run', pkg.scripts?.dev === 'vite' && typeof pkg.scripts?.build === 'string' && pkg.scripts.build.includes('tsc --noEmit') && pkg.scripts.build.includes('vite build') && pkg.scripts?.preview === 'vite preview' && pkg.scripts?.typecheck === 'tsc --noEmit' && pkg.scripts?.test === 'vitest run', pkg.scripts);
const viteLock = lock.packages['node_modules/vite'];
const vitestLock = lock.packages['node_modules/vitest'];
check('lock resolves vite 7.x and vitest 5.x', /^7\./.test(viteLock?.version ?? '') && /^5\./.test(vitestLock?.version ?? ''), { vite: viteLock?.version, vitest: vitestLock?.version });

console.log('== R4 static: Vite config / entry / dist ==');
const viteCfg = read('vite.config.ts');
check("vite.config.ts sets base: './'", /base\s*:\s*['"]\.\/['"]/.test(viteCfg));
check('vitest runs in node env and excludes .mjs e2e scripts', /environment\s*:\s*['"]node['"]/.test(viteCfg) && /include\s*:\s*\[[^\]]*tests\/\*\*\/\*\.test\.ts/.test(viteCfg));
const indexHtml = read('index.html');
check('index.html: lang=ko, viewport, #game-canvas, #ui-root, module src /src/main.ts', /lang="ko"/.test(indexHtml) && /name="viewport"/.test(indexHtml) && /id="game-canvas"/.test(indexHtml) && /id="ui-root"/.test(indexHtml) && /<script type="module" src="\/src\/main\.ts">/.test(indexHtml));
check('public/.nojekyll exists', exists('public/.nojekyll'));

const distDir = path.join(root, 'dist');
check('dist/ exists (build ran)', fs.existsSync(distDir));
let distHtml = '';
let distFiles = [];
if (fs.existsSync(distDir)) {
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else distFiles.push(path.relative(distDir, full).replace(/\\/g, '/'));
    }
  };
  walk(distDir);
  distFiles.sort();
  distHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  check('dist/.nojekyll exists', exists('dist/.nojekyll'));
  check('dist/index.html uses relative ./assets/ URLs', /src="\.\/assets\//.test(distHtml) && /href="\.\/assets\//.test(distHtml), distHtml.match(/(?:src|href)="[^"]+"/g));
  const htmlAssetRefs = [...distHtml.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  check(
    'dist/index.html has no absolute /assets refs; all refs are relative or data: URIs (no network URLs)',
    htmlAssetRefs.every((u) => !u.startsWith('/') && (u.startsWith('./') || u.startsWith('data:'))) && !/https?:\/\//.test(distHtml.replace(/data:image\/svg\+xml[^"]*/g, 'data:img')),
    htmlAssetRefs,
  );
  const assets = distFiles.filter((f) => f.startsWith('assets/'));
  const js = distFiles.filter((f) => f.endsWith('.js'));
  const css = distFiles.filter((f) => f.endsWith('.css'));
  check('dist contains JS+CSS assets only besides index.html/.nojekyll', distFiles.every((f) => f === 'index.html' || f === '.nojekyll' || f.startsWith('assets/')), distFiles);
  check('no source maps / test / docs / audio / image / font files bundled', !distFiles.some((f) => /\.(map|test\.|spec\.|ts|md|wav|mp3|ogg|png|jpg|woff2?)$/i.test(f)) && !assets.some((f) => /tests|qa|docs/i.test(f)), distFiles);
  let totalBytes = 0;
  for (const f of distFiles) totalBytes += fs.statSync(path.join(distDir, f)).size;
  const sizes = Object.fromEntries(distFiles.map((f) => [f, fs.statSync(path.join(distDir, f)).size]));
  check('dist total size is reasonable (< 1.5 MB)', totalBytes < 1.5 * 1024 * 1024, { totalBytes, sizes });
  check('JS bundle has no sourceMappingURL', js.every((f) => !/sourceMappingURL/.test(fs.readFileSync(path.join(distDir, f), 'utf8'))));
  const allAssetText = [...js, ...css].map((f) => fs.readFileSync(path.join(distDir, f), 'utf8')).join('\n');
  const extUrls = [...allAssetText.matchAll(/https?:\/\/[^\s"'`<>)]+/g)].map((m) => m[0]);
  check('bundle contains no external http(s) URLs', extUrls.length === 0, [...new Set(extUrls)].slice(0, 10));
  check('bundle has no WebAudio external media element/audio files', !/new\s+Audio\s*\(|\.(mp3|ogg|m4a)["'`)]/.test(allAssetText) && !/["'`][^"'`]*\.wav["'`]/.test(allAssetText));
  const debugStringInBundle = /__afterheatDebug/.test(allAssetText);
  const appStringInBundle = /__afterheatApp/.test(allAssetText);
  check(
    'production bundle contains no __afterheatApp / __afterheatDebug identifiers (tree-shaken/DCE)',
    !debugStringInBundle && !appStringInBundle,
    { debugStringInBundle, appStringInBundle },
  );
  probe('production debug hook gate', { debugStringInBundle, appStringInBundle });
}

console.log('== R4 static: workflow ==');
const wf = read('.github/workflows/deploy.yml');
check('workflow triggers on push main + workflow_dispatch', /on:\s*\n\s+push:\s*\n\s+branches:\s*\n\s+-\s*main/.test(wf) && /workflow_dispatch:/.test(wf));
check('workflow permissions: contents read, pages write, id-token write', /permissions:\s*\n\s+contents:\s*read\s*\n\s+pages:\s*write\s*\n\s+id-token:\s*write/.test(wf));
check('workflow concurrency group pages, cancel-in-progress false', /concurrency:\s*\n\s+group:\s*pages\s*\n\s+cancel-in-progress:\s*false/.test(wf));
check('checkout@v4 + setup-node@v4 with node 22 + npm cache', /actions\/checkout@v4/.test(wf) && /actions\/setup-node@v4/.test(wf) && /node-version:\s*['"]22['"]/.test(wf) && /cache:\s*npm/.test(wf));
check('workflow order: npm ci -> npm test -> npm run build', wf.indexOf('run: npm ci') > 0 && wf.indexOf('run: npm test') > wf.indexOf('run: npm ci') && wf.indexOf('run: npm run build') > wf.indexOf('run: npm test'));
check('workflow verifies dist/.nojekyll', /test -f dist\/\.nojekyll/.test(wf));
check('workflow configures pages, uploads dist artifact, deploys pages@v4', /actions\/configure-pages@v5/.test(wf) && /actions\/upload-pages-artifact@v3/.test(wf) && /with:\s*\n\s+path:\s*dist/.test(wf) && /actions\/deploy-pages@v4/.test(wf));
check('deploy job needs build, environment github-pages, url from step output', /deploy:\s*\n\s+name:\s*Deploy\s*\n\s+needs:\s*build/.test(wf) && /environment:\s*\n\s+name:\s*github-pages\s*\n\s+url:\s*\$\{\{\s*steps\.deployment\.outputs\.page_url\s*\}\}/.test(wf));
check('deploy step id is deployment', /id:\s*deployment\s*\n\s+uses:\s*actions\/deploy-pages@v4/.test(wf));
check('workflow has no tab characters and no Python/Windows-only shell', !wf.includes('\t') && !/powershell|\.ps1|npm\.cmd/.test(wf));
const node22 = (() => {
  const m = /node-version:\s*['"](\d+)['"]/.exec(wf);
  return m ? Number(m[1]) : NaN;
})();
check('workflow Node major satisfies vite and vitest engines', node22 === 22 && />=22\.12/.test(viteLock?.engines?.node ?? '') && /22\.12/.test(vitestLock?.engines?.node ?? ''), { node22, vite: viteLock?.engines?.node, vitest: vitestLock?.engines?.node });

console.log('== R4 static: README ==');
const readme = read('README.md');
for (const cmd of ['npm install', 'npm run dev', 'npm run build', 'npm run preview', 'npm test']) {
  const cmdVariant = cmd.startsWith('npm test') ? 'npm.cmd test' : cmd.replace('npm ', 'npm.cmd ');
  check(`README documents "${cmd}" (or "${cmdVariant}")`, readme.includes(cmd) || readme.includes(cmdVariant));
}
check('README documents npm.cmd typecheck', readme.includes('npm.cmd run typecheck'));
check('README shows GitHub Pages Settings -> Pages -> Source: GitHub Actions', /Settings\s*→\s*Pages/.test(readme) && /Source.*GitHub Actions/s.test(readme));
check('README documents deploy.yml order and base ./', /npm ci/.test(readme) && /deploy-pages/.test(readme) && /base:\s*'\.\/'/.test(readme));
check('README lists controls Enter/Space/F/Q/E/1~4/5/Esc', ['`Enter`', '`Space`', '`F`', '`Q`', '`E`', '`1`', '`4`', '`5`', '`Esc`'].every((k) => readme.includes(k)));
check('README documents save keys and prep-only autosave', readme.includes('zdefence.save.v1') && readme.includes('zdefence.meta.v1') && readme.includes('zdefence.settings.v1') && readme.includes('정비 단계에서만'));
check('README mentions no external assets/network calls (matches bundle scan)', /외부 이미지\/음원\/웹폰트\/네트워크 호출/.test(readme));
const readmeNodeLine = readme.split(/\r?\n/).find((l) => /Node\.js/.test(l)) ?? '';
const claimsNode20 = /20\.19\+/.test(readmeNodeLine);
const claimsNode22 = /22\.12\+/.test(readmeNodeLine);
const vitestRequires22 = /^(\^22\.12\.0|\^24|>=26)/.test(vitestLock?.engines?.node ?? '');
check(
  'README Node.js requirement is 22.12+ and matches Vitest 5 engines (no 20.19+ claim)',
  claimsNode22 && !claimsNode20 && vitestRequires22,
  { readmeNodeLine: readmeNodeLine.trim(), viteEngines: viteLock?.engines?.node, vitestEngines: vitestLock?.engines?.node },
);
check(
  'README save section documents victory run-save deletion, endless wave-13 resave and defeat deletion',
  readme.includes('웨이브 12 승리 시에도 런 세이브를 삭제') &&
    readme.includes('잔존 모드') &&
    readme.includes('웨이브 13') &&
    /패배 시에도 런 세이브를 삭제/.test(readme),
  { hasVictoryDelete: readme.includes('웨이브 12 승리 시에도 런 세이브를 삭제') },
);
check(
  'README E2E section documents --mode e2e gate, exact ?e2e=1 and production global absence',
  readme.includes('--mode e2e') &&
    readme.includes('?e2e=1') &&
    readme.includes('__afterheatApp') &&
    readme.includes('__afterheatDebug'),
);
check(
  'README documents keyboard focus (native Enter/Space on focused controls) and Space-pause Esc behavior',
  readme.includes('키보드 포커스') &&
    readme.includes('네이티브 활성화') &&
    readme.includes('Space 일시정지 중') &&
    readme.includes('로만 재개') &&
    readme.includes('일시정지 모달에서') &&
    readme.includes('run-keyboard-e2e.mjs'),
);
check(
  'keyboard E2E script exists and is documented in README + tests/e2e/README',
  exists('tests/e2e/run-keyboard-e2e.mjs') &&
    readme.includes('run-keyboard-e2e.mjs') &&
    read('tests/e2e/README.md').includes('run-keyboard-e2e.mjs'),
);

console.log('== R4 static: source hygiene ==');
const srcFiles = [];
const walkSrc = (dir) => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkSrc(full);
    else srcFiles.push(full);
  }
};
walkSrc(path.join(root, 'src'));
const srcText = srcFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
check('src has no external URL literals (http/https)', !/https?:\/\/(?!www\.w3\.org)/.test(srcText));
check('src uses no fetch/XMLHttpRequest/new Audio', !/\bfetch\s*\(|XMLHttpRequest|new\s+Audio\s*\(/.test(srcText));
check('src audio has no external media file references', !/\.(mp3|wav|ogg|m4a)\b/i.test(srcFiles.filter((f) => f.includes(`${path.sep}audio${path.sep}`)).map((f) => fs.readFileSync(f, 'utf8')).join('\n')));
check(
  'src/index.html have no TODO/FIXME or console.* debug logging',
  !/\b(TODO|FIXME|XXX|HACK)\b/.test(srcText.replace(/icons\.ts[\s\S]*$/m, '')) && !/console\.(log|debug|warn|error)\s*\(/.test(srcText + indexHtml),
  { todo: /\b(TODO|FIXME|XXX|HACK)\b/.test(srcText), console: /console\.(log|debug|warn|error)\s*\(/.test(srcText) },
);
check(
  'public/ contains only .nojekyll; no media/font/log scratch files in repo root/public',
  fs.readdirSync(path.join(root, 'public')).sort().join(',') === '.nojekyll' &&
    !fs.readdirSync(root).some((n) => /\.(log|tmp|bak)$/i.test(n)),
  { public: fs.readdirSync(path.join(root, 'public')) },
);

console.log('== R4 static: FB-06 debug gate / HMR (source + harness) ==');
const mainSrc = read('src/main.ts');
check(
  'src/main.ts never attaches window.__afterheatApp',
  !/window\.__afterheatApp/.test(mainSrc),
  { mentionsAppGlobal: /__afterheatApp/.test(mainSrc) },
);
check(
  'src/main.ts gates __afterheatDebug on (DEV || MODE==="e2e") && exact get("e2e")==="1"',
  /import\.meta\.env\.DEV\s*\|\|\s*import\.meta\.env\.MODE\s*===\s*['"]e2e['"]/.test(mainSrc) &&
    /\.get\(['"]e2e['"]\)\s*===\s*['"]1['"]/.test(mainSrc),
);
check(
  'src/main.ts uses module-scope HMR / duplicate-boot teardown (currentApp + hot.dispose)',
  /let currentApp/.test(mainSrc) && /import\.meta\.hot\.dispose/.test(mainSrc) && /currentApp\.destroy\(\)/.test(mainSrc),
);
const e2eRunSrc = read('tests/e2e/run-e2e.mjs');
const e2eReadme = read('tests/e2e/README.md');
check(
  'tests/e2e/check-prod-globals.mjs exists and docs/run-e2e match the E2E-mode gate',
  exists('tests/e2e/check-prod-globals.mjs') &&
    e2eRunSrc.includes("'--mode', 'e2e'") &&
    e2eReadme.includes('--mode e2e') &&
    e2eReadme.includes('?e2e=1') &&
    e2eReadme.includes('__afterheatApp') &&
    e2eReadme.includes('__afterheatDebug'),
);

console.log('== R4 static: FB-08 audio compressor policy / docs / tests ==');
const coreText = read('src/audio/core.ts');
const audioDoc = exists('docs/AUDIO-REFERENCE.md') ? read('docs/AUDIO-REFERENCE.md') : '';
check('docs/AUDIO-REFERENCE.md exists and is substantive', audioDoc.length > 2000);
check(
  'core.ts COMPRESSOR_POLICY is the safety-limiter tuning (-3 dBFS, knee 4, 4:1, 2 ms, 100 ms)',
  /thresholdDb:\s*-3\b/.test(coreText) &&
    /kneeDb:\s*4\b/.test(coreText) &&
    /ratio:\s*4\b/.test(coreText) &&
    /attackSec:\s*0\.002\b/.test(coreText) &&
    /releaseSec:\s*0\.1\b/.test(coreText) &&
    /compressor\.threshold\.value\s*=\s*COMPRESSOR_THRESHOLD/.test(coreText),
);
check(
  'AUDIO-REFERENCE documents the new compressor policy, headroom model and 124/124 test result',
  audioDoc.includes('−3 dBFS') &&
    audioDoc.includes('4:1') &&
    audioDoc.includes('100 ms') &&
    audioDoc.includes('mixHeadroom.test.ts') &&
    audioDoc.includes('124/124'),
);
const audioTestCounts = ['planMetrics.test.ts', 'gunPlan.test.ts', 'mixHeadroom.test.ts', 'audio.test.ts', 'core.test.ts'].map((f) => ({
  file: f,
  tests: (read(`tests/audio/${f}`).match(/\bit\s*\(/g) ?? []).length,
}));
const audioTestTotal = audioTestCounts.reduce((a, b) => a + b.tests, 0);
check('audio test files total 124 tests (27+26+8+30+33)', audioTestTotal === 124, { total: audioTestTotal, audioTestCounts });

console.log('\n============================================================');
console.log(`STATIC SUMMARY: checks ${passed + failed}, passed ${passed}, failed ${failed}; probes ${probes.length}`);
if (failures.length) {
  console.log('failures:');
  for (const f of failures) console.log(`  - ${f.name} :: ${String(JSON.stringify(f.detail) ?? '').slice(0, 300)}`);
}
console.log('probes:');
for (const p of probes) console.log(`  - ${p.name} :: ${String(JSON.stringify(p.detail) ?? '').slice(0, 400)}`);
console.log('============================================================');
process.exit(failed > 0 ? 1 : 0);
