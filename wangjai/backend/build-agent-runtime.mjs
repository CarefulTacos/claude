#!/usr/bin/env node
// Builds the code package for the four agents on AgentCore Runtime (NODE_22, direct code deployment):
//   <outDir>/main.mjs                    our agent code + Strands + AWS SDK, bundled with esbuild
//   <outDir>/node_modules/bedrock-agentcore   installed as a real package (it loads its server plugins at runtime)
// Used by the CDK agents stack (infra/lib/agents-stack.ts) and runnable by hand:
//   node backend/build-agent-runtime.mjs /tmp/agent-runtime
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[2] || path.join(ROOT, 'backend', 'dist-agent-runtime'));
mkdirSync(outDir, { recursive: true });

const lock = JSON.parse(readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
const agentcoreVersion = lock.packages['node_modules/bedrock-agentcore'].version;

const esbuild = path.join(ROOT, 'node_modules', '.bin', 'esbuild');
execFileSync(esbuild, [
  path.join(ROOT, 'backend', 'src', 'agentcore', 'runtime.mjs'),
  '--bundle', '--platform=node', '--target=node22', '--format=esm', '--minify',
  '--external:bedrock-agentcore',
  "--banner:js=import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);",
  `--outfile=${path.join(outDir, 'main.mjs')}`,
], { stdio: 'inherit', cwd: ROOT });

writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({
  name: 'wangjai-agent-runtime', private: true, type: 'module', dependencies: { 'bedrock-agentcore': agentcoreVersion },
}, null, 2));
execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], { stdio: 'inherit', cwd: outDir });
console.log(`agent runtime package ready in ${outDir}`);
