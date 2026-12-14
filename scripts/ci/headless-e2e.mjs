#!/usr/bin/env node
// headless E2E — 方案 §6.4（移植 WeKnora run-in-dsh.mjs 模式）：
// 一次性 DSH_HOME → dsh plugin add（真实安装路径）→ profile patch 把模型指向假模型
// → `dsh --profile headless` 单轮 → 断言假模型收到的 messages 含 <file path=…> 注入块。
// 场景 A：出厂默认注入（夹具 AGENTS.md 三类引用）。
// 场景 B：profile patch 显式 config（maxFileBytes 调小 → 注入文本截断、尾部引用仍展开——铁律 14）。
// 用法：node scripts/ci/headless-e2e.mjs  （DSH_BIN=/path/to/dsh 可指定宿主）
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFakeModel } from './fake-model.mjs'

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const transcript = []
function log(line) { transcript.push(line); process.stdout.write(`${line}\n`) }

function run(command, args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const shell = process.platform === 'win32' // node≥20 拒绝无 shell 地 spawn .cmd
    const argv = shell ? args.map((a) => (/[\s"]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a)) : args
    const child = spawn(command, argv, { cwd: options.cwd ?? packageDir, env: { ...process.env, ...options.env }, shell })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', (p) => { stdout += p })
    child.stderr.on('data', (p) => { stderr += p })
    child.on('error', rejectRun)
    child.on('close', (code) => resolveRun({ code, stdout, stderr }))
  })
}

async function resolveDsh() {
  if (process.env.DSH_BIN) return process.env.DSH_BIN
  // CI 已 npm i -g @deepseek-ai/dsh；Windows 走 npm.cmd 由 shell 解析
  const probe = await run(process.platform === 'win32' ? 'dsh.cmd' : 'dsh', ['--version'])
  if (probe.code !== 0) throw new Error('dsh not on PATH; set DSH_BIN')
  return process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
}

/** 让 dsh 与假模型对话的两行 host patch（行 id 为宿主内部约定，与 WeKnora 同源） */
function modelPatchRows(modelUrl) {
  return [
    { id: 'agent-default-model', config: { provider: 'e2e-provider', model: 'e2e-model' } },
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          'e2e-provider': {
            displayName: 'dsh-context-imports e2e gateway',
            apiKeyEnv: 'E2E_MODEL_KEY',
            api: 'openai-completions',
            baseURL: modelUrl,
            models: [{ id: 'e2e-model', name: 'e2e model', contextWindow: 65536, maxTokens: 4096 }],
          },
        },
      },
    },
  ]
}

async function makeFixture(root, bigBody) {
  const dir = join(root, 'fixture')
  await mkdir(join(dir, 'imports'), { recursive: true })
  await mkdir(join(dir, 'deep'), { recursive: true })
  await writeFile(join(dir, 'AGENTS.md'), '项目说明。@imports/extra.md\n参考：@"a b.md" 与 @deep/nested.md\n', 'utf8')
  await writeFile(join(dir, 'imports', 'extra.md'), 'extra 内容 E2E-EXTRA-MARKER。', 'utf8')
  await writeFile(join(dir, 'a b.md'), '带空格文件 E2E-SPACE-MARKER。', 'utf8')
  await writeFile(join(dir, 'deep', 'nested.md'), '深层文件 E2E-DEEP-MARKER。', 'utf8')
  if (bigBody !== undefined) await writeFile(join(dir, 'imports', 'big.md'), bigBody, 'utf8')
  return dir
}

const QUESTION = '列出本轮上下文导入的文件。'

async function scenario({ label, dsh, home, env, patchRows, fixtureDir }) {
  const model = await startFakeModel()
  try {
    await writeFile(
      join(home, 'profiles', 'headless', 'cordis.patch.yml'),
      JSON.stringify([...patchRows, ...modelPatchRows(model.url)], null, 2),
    )
    log(`\n=== ${label} ===`)
    const boot = await run(dsh, ['--profile', 'headless', QUESTION], { env, cwd: fixtureDir })
    log(`--- stdout ---\n${boot.stdout.trim().slice(0, 500)}`)
    assert.equal(boot.code, 0, `headless run must exit 0:\n${boot.stderr}`)
    const req = model.requests.at(0)
    assert.ok(req, 'fake model must receive at least one request')
    // DSH 0.3.0 serializes a user message as an array of `{ type: 'text', text }` parts; 0.2.x sent a plain string.
    const messageText = (m) => typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content) ? m.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : ''
    const injected = req.messages.map(messageText).join('\n')
    assert.match(injected, /<file path=/, 'injected context must contain <file path=…> blocks')
    return { injected }
  } finally {
    await model.close()
  }
}

async function main() {
  if (!existsSync(join(packageDir, 'lib', 'index.js'))) throw new Error('build first: npm run build && npm run build:client')
  const home = await mkdtemp(join(tmpdir(), 'dsh-ci-home-'))
  const root = await mkdtemp(join(tmpdir(), 'dsh-ci-fixtures-'))
  const dsh = await resolveDsh()
  const env = { DSH_HOME: home, E2E_MODEL_KEY: 'not-a-real-key' }
  log(`# DSH_HOME ${home}\n# dsh ${dsh}`)
  try {
    const install = await run(dsh, ['plugin', '--profile', 'headless', 'add', packageDir], { env })
    log(`$ dsh plugin --profile headless add\n${install.stdout.trim()}\n${install.stderr.trim()}`)
    assert.equal(install.code, 0, 'dsh plugin add must succeed')
    const manifest = JSON.parse(await readFile(join(home, 'profiles', 'headless', 'package.json'), 'utf8'))
    assert.ok(manifest.dsh.profile.bundles.includes('dsh-context-imports'), 'bundle must join profile layer list')

    // A. 出厂默认注入
    const fixtureA = await makeFixture(root)
    const a = await scenario({ label: 'A · factory-default injection', dsh, home, env, patchRows: [], fixtureDir: fixtureA })
    assert.match(a.injected, /E2E-EXTRA-MARKER/, 'imported file content must reach the model')
    assert.match(a.injected, /E2E-SPACE-MARKER/, 'quoted spaced path must be imported')
    assert.match(a.injected, /E2E-DEEP-MARKER/, 'nested reference must be imported')

    // B. patch 显式 config：maxFileBytes 调小 → 截断注明 + 尾部引用仍展开（铁律 14）
    const big = `头 ${'x'.repeat(2000)} 尾部 TAIL-MARKER-BIG\n@other.md\n`
    const fixtureDirB = await makeFixture(await mkdtemp(join(tmpdir(), 'dsh-ci-fixb-')), big)
    await writeFile(join(fixtureDirB, 'AGENTS.md'), '超大文件：@imports/big.md\n', 'utf8')
    // 嵌套引用相对被引用文件所在目录解析：big.md 在 imports/，其 @other.md 也在 imports/
    await writeFile(join(fixtureDirB, 'imports', 'other.md'), 'other 内容 E2E-OTHER-MARKER。', 'utf8')
    const b = await scenario({
      label: 'B · profile override maxFileBytes',
      dsh, home, env, fixtureDir: fixtureDirB,
      patchRows: [{ id: 'dsh-context-imports', config: { maxFileBytes: 512, liveMode: 'inject', injectOn: ['startup', 'resume', 'clear', 'compact'] } }],
    })
    assert.ok(!b.injected.includes('TAIL-MARKER-BIG'), 'oversized file body must be truncated away')
    assert.match(b.injected, /E2E-OTHER-MARKER/, 'tail reference of truncated file must still be imported')

    log('\n# ALL HEADLESS SCENARIOS PASSED')
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
}

await main()
