#!/usr/bin/env node
// check-release.mjs — L0 发布前机械检查（方案 §3.1，2026-11-30 v0.2）
//
// 用法：
//   node scripts/check-release.mjs           # 正式检查：泄漏扫描（git 跟踪文件集）+ pack 清单校验
//   node scripts/check-release.mjs --selftest
//   # 三段自证：① 干净样本零命中 → ② 注入已知坏样本必红 → ③ 撤销（回到干净样本）复绿
//
// 失败语义：任何一项不满足 → 非零退出，CI 红，不解释、不重试。
import { execFileSync, execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')
const SELFTEST = process.argv.includes('--selftest')

// —— 泄漏形态（v0.2 §3.1：密钥带长度与词边界；本机路径双斜杠形态都查；实例地址；键值；凭证文件引用）——
const LEAK_PATTERNS = [
  ['secret sk-', /sk-[A-Za-z0-9_-]{20,}/],
  ['secret sk-ant-', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['secret github_pat_', /github_pat_[A-Za-z0-9_]{20,}/],
  ['secret gh token', /\bgh[opsu]_[A-Za-z0-9]{30,}\b/],
  ['secret AWS AKIA', /\bAKIA[0-9A-Z]{16}\b/],
  ['secret slack xox', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['secret Google AIza', /\bAIza[\w-]{35}\b/],
  ['secret npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['secret glpat-', /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ['secret dop_v1_', /\bdop_v1_[a-f0-9]{40,}\b/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['secret ah-', /(?<![A-Za-z])ah-[A-Za-z0-9]{16,}/],
  ['local path win', /[A-Za-z]:[\\/]Users[\\/]/],
  ['local path posix', /\/home\/\w+\//],
  ['local addr 30xx', /127\.0\.0\.1:30\d\d/],
  ['local addr localhost', /localhost:\d+/],
  ['local addr 192.168', /192\.168\.\d+\.\d+/],
  ['local addr 10.', /(?<![\d.])10\.\d+\.\d+\.\d+(?![\d.])/],
  ['local addr 172.16-31', /172\.(1[6-9]|2\d|3[01])\.\d+\.\d+/],
  ['kv apiKey/secret/password', /"?(apiKey|appSecret|password|secret)"?\s*[:=]/],
  ['credential file ref', /(\.npmrc|credentials\.json|id_rsa)/],
]

// —— pack 白名单/黑名单（§3.1：tarball 内容 = 白名单并集；黑名单零命中）——
const PACK_WHITELIST_PREFIX = ['lib/']
const PACK_WHITELIST_EXACT = ['cordis.patch.yml', 'README.md', 'README.zh-CN.md', 'LICENSE', 'package.json']
const PACK_BLACKLIST = [
  [/^src\//, 'src/**'],
  [/^scripts\//, 'scripts/**'],
  [/\.test\./, '*.test.*'],
  [/^dev/, 'dev*'],
  [/\.log$/, '*.log'],
]

function scanText(text) {
  const hits = []
  const lines = text.split('\n')
  lines.forEach((line, i) => {
    for (const [name, re] of LEAK_PATTERNS) {
      if (re.test(line)) hits.push({ line: i + 1, name, sample: line.trim().slice(0, 80) })
    }
  })
  return hits
}

function checkPackList(entries) {
  const problems = []
  const seen = new Set()
  for (const e of entries) {
    const p = e.path
    if (seen.has(p)) problems.push(`pack: duplicate entry ${p}`)
    seen.add(p)
    const ok =
      PACK_WHITELIST_PREFIX.some((pre) => p.startsWith(pre)) ||
      PACK_WHITELIST_EXACT.includes(p)
    if (!ok) problems.push(`pack: "${p}" not in whitelist`)
    for (const [re, name] of PACK_BLACKLIST) {
      if (re.test(p)) problems.push(`pack: "${p}" hits blacklist ${name}`)
    }
  }
  for (const must of [...PACK_WHITELIST_EXACT, 'lib/index.js', 'lib/client.js']) {
    if (!seen.has(must)) problems.push(`pack: required "${must}" missing from tarball`)
  }
  return problems
}

function runPackDry() {
  // Windows 上 npm 是 npm.cmd，execFileSync 解析不到 → 走 shell 的 execSync
  const out = execSync('npm pack --dry-run --json', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const data = JSON.parse(out)
  const pkg = Array.isArray(data) ? data[0] : data[Object.keys(data)[0]] // 新版 npm 输出按包名键控的对象，旧版是数组
  const list = pkg.entries ?? pkg.files ?? [] // 字段名随 npm 版本变化：entries（旧）/ files（新）
  return list.map((e) => ({ path: e.path }))
}

function runReal() {
  const failures = []
  // 1) 泄漏扫描：范围 = git 跟踪文件集
  const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  let leakHits = 0
  for (const f of files) {
    if (f.replaceAll('\\', '/') === 'scripts/check-release.mjs') continue // 本文件的 --selftest 哨兵样本属设计使然，不扫自身
    let text
    try {
      text = readFileSync(join(ROOT, f), 'utf8')
    } catch {
      continue // 二进制或已删除
    }
    for (const h of scanText(text)) {
      leakHits++
      failures.push(`leak [${h.name}] ${f}:${h.line}: ${h.sample}`)
    }
  }
  console.log(`[check-release] leak scan: ${files.length} tracked files, ${leakHits} hits`)
  // 2) pack 清单校验
  const entries = runPackDry()
  const packProblems = checkPackList(entries)
  console.log(`[check-release] pack check: ${entries.length} entries, ${packProblems.length} problems`)
  failures.push(...packProblems)
  if (failures.length) {
    console.error('[check-release] FAIL')
    for (const f of failures) console.error('  ' + f)
    process.exit(1)
  }
  console.log('[check-release] PASS')
}

function runSelftest() {
  // ① 干净样本零命中
  const clean = [
    'const x = 1',
    'export const en = { description: "Expands imports" }',
    'visit https://example.com/docs for details',
    'port = 3000 # generic port, not an instance address',
    '127.0.0.1 is loopback', // 无端口后缀，不命中
  ]
  for (const t of clean) {
    if (scanText(t).length) {
      console.error('[check-release] SELFTEST ① FAIL: false positive on clean sample: ' + JSON.stringify(t) + ' -> ' + JSON.stringify(scanText(t)))
      process.exit(1)
    }
  }
  console.log('[check-release] SELFTEST ① clean samples zero-hit: PASS')
  // ② 坏样本必红（每个形态至少一个命中；选取可静态构造的形态）
  const bad = [
    ['secret sk-', 'sk-abcdefghijklmnopqrstuvwx'],
    ['secret github_pat_', 'github_pat_aaaaaaaaaaaaaaaaaaaa'],
    ['secret gh token', 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
    ['secret AWS AKIA', 'AKIAABCDEFGHIJKLMNOP'],
    ['secret Google AIza', 'AIzaabcdefghijklmnopqrstuvwxyz_-0123456'],
    ['secret npm token', 'npm_' + 'a'.repeat(36)],
    ['private key block', '-----BEGIN RSA PRIVATE KEY-----'],
    ['local path win', 'see C:/Users/Gamer/Desktop/notes'],
    ['local path posix', 'log at /home/gamer/run.log'],
    ['local addr 30xx', 'instance on 127.0.0.1:3080 refuses'],
    ['local addr 192.168', 'host 192.168.1.10 down'],
    ['local addr 172.16-31', 'host 172.30.0.1 down'],
    ['kv apiKey/secret/password', 'const apiKey = "..."'],
    ['credential file ref', 'read from .npmrc before publish'],
  ]
  for (const [name, sample] of bad) {
    const hits = scanText(sample)
    if (!hits.some((h) => h.name === name)) {
      console.error(`[check-release] SELFTEST ② FAIL: pattern "${name}" missed its bad sample: ${JSON.stringify(sample)}`)
      process.exit(1)
    }
  }
  console.log(`[check-release] SELFTEST ② ${bad.length} bad samples all detected: PASS`)
  // ③ pack 判定器：干净清单过、混入黑名单红、撤销复绿
  const goodList = [
    { path: 'package.json' }, { path: 'README.md' }, { path: 'README.zh-CN.md' },
    { path: 'LICENSE' }, { path: 'cordis.patch.yml' },
    { path: 'lib/index.js' }, { path: 'lib/client.js' }, { path: 'lib/types/index.d.ts' },
  ]
  const p1 = checkPackList(goodList)
  if (p1.length) { console.error('[check-release] SELFTEST ③ FAIL: clean pack list rejected: ' + p1.join('; ')); process.exit(1) }
  const badLists = [
    [{ path: 'package.json' }, { path: 'lib/index.js' }, { path: 'src/client/index.ts' }],
    [{ path: 'package.json' }, { path: 'lib/index.js' }, { path: 'scripts/robustness.test.mjs' }],
    [{ path: 'package.json' }, { path: 'lib/index.js' }, { path: 'debug.log' }],
    [{ path: 'package.json' }, { path: 'lib/index.js' }, { path: 'dev-notes.md' }],
  ]
  for (const bl of badLists) {
    const p = checkPackList(bl)
    if (!p.length) { console.error('[check-release] SELFTEST ③ FAIL: bad pack list accepted: ' + JSON.stringify(bl)); process.exit(1) }
  }
  const p3 = checkPackList(goodList) // 撤销复绿
  if (p3.length) { console.error('[check-release] SELFTEST ③ FAIL: reverted clean list no longer green'); process.exit(1) }
  console.log('[check-release] SELFTEST ③ pack whitelist/blacklist red-green-green: PASS')
  console.log('[check-release] SELFTEST PASS (① clean zero-hit → ② bad red → ③ revert green)')
}

try {
  if (SELFTEST) runSelftest()
  else runReal()
} catch (e) {
  console.error('[check-release] ERROR: ' + (e?.message ?? e))
  if (process.argv.includes('--debug')) console.error(e?.stack)
  process.exit(1)
}
